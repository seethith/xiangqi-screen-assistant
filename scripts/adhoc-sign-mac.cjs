// GPL-3.0-or-later. Ensure macOS .app bundles have a complete, valid ad-hoc code signature when no Apple Developer ID certificate is configured.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
]);

function isMachO(filePath) {
  let fd;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size < 4) return false;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    if (fs.readSync(fd, buf, 0, 4, 0) < 4) return false;
    const magicBE = buf.readUInt32BE(0);
    // Exclude Java .class files which also start with 0xCAFEBABE (followed by class version >= 45 in u16 at offset 6)
    if (magicBE === 0xcafebabe && stat.size >= 8) {
      const rest = Buffer.alloc(4);
      fs.readSync(fd, rest, 0, 4, 4);
      const nfatArch = rest.readUInt32BE(0);
      if (nfatArch === 0 || nfatArch > 20) return false;
    }
    return MACHO_MAGICS.has(magicBE);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function signItem(targetPath) {
  run('codesign', ['--force', '--sign', '-', '--timestamp=none', targetPath]);
}

function hasValidCertificateSignature(appPath) {
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8' });
  if (verify.status !== 0) return false;
  const info = spawnSync('codesign', ['-dvv', appPath], { encoding: 'utf8' });
  const text = `${info.stdout || ''}\n${info.stderr || ''}`;
  return text.includes('Authority=') && !text.includes('Signature=adhoc');
}

function walkMachOFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkMachOFiles(full, out);
    } else if (entry.isFile() && isMachO(full)) {
      out.push(full);
    }
  }
  return out;
}

function signFramework(frameworkPath) {
  const versionsDir = path.join(frameworkPath, 'Versions');
  if (fs.existsSync(versionsDir)) {
    for (const ver of fs.readdirSync(versionsDir, { withFileTypes: true })) {
      if (ver.isSymbolicLink() || !ver.isDirectory()) continue;
      const verDir = path.join(versionsDir, ver.name);
      const helpersDir = path.join(verDir, 'Helpers');
      if (fs.existsSync(helpersDir)) {
        for (const helper of fs.readdirSync(helpersDir, { withFileTypes: true })) {
          const helperPath = path.join(helpersDir, helper.name);
          if (!helper.isSymbolicLink() && (helper.isDirectory() || isMachO(helperPath))) {
            signItem(helperPath);
          }
        }
      }
      const libsDir = path.join(verDir, 'Libraries');
      if (fs.existsSync(libsDir)) {
        for (const lib of walkMachOFiles(libsDir)) {
          signItem(lib);
        }
      }
    }
  }
  signItem(frameworkPath);
}

exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') {
    return;
  }
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`Expected macOS app bundle at ${appPath}`);
  }
  if (hasValidCertificateSignature(appPath)) {
    console.log(`macOS bundle already has a valid certificate signature: ${appPath}`);
    return;
  }

  console.log(`Applying complete inside-out ad-hoc signature to ${appPath}...`);

  // 1. Sign any unpacked Mach-O native binaries/libraries (ONNX Runtime, Fairy-Stockfish, etc.)
  const unpackedDir = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked');
  for (const binPath of walkMachOFiles(unpackedDir)) {
    signItem(binPath);
  }

  // 2. Sign Frameworks and nested Helper apps inside-out
  const frameworksDir = path.join(appPath, 'Contents', 'Frameworks');
  if (fs.existsSync(frameworksDir)) {
    const entries = fs.readdirSync(frameworksDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(frameworksDir, entry.name);
      if (entry.isDirectory() && entry.name.endsWith('.framework')) {
        signFramework(full);
      } else if (entry.isFile() && isMachO(full)) {
        signItem(full);
      }
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(frameworksDir, entry.name);
      if (entry.isDirectory() && entry.name.endsWith('.app')) {
        signItem(full);
      }
    }
  }

  // 3. Sign the top-level .app bundle
  signItem(appPath);

  // 4. Strictly verify the signed bundle so broken signatures fail the build
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
    stdio: 'inherit',
  });
  console.log(`Verified ad-hoc code signature for ${appPath}`);
};
