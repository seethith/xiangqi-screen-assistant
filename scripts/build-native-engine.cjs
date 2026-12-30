// GPL-3.0-or-later. Build native Fairy-Stockfish from the archived GPL C++ source.
// Output: desktop/vendor/engine/<platform>-<arch>/fairy-stockfish[.exe]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const archive = path.join(root, 'dist/compliance/sources/fairy-stockfish-nnue.wasm-1.1.12-source.tar.gz');
const targetKey = `${process.platform}-${process.arch}`;
const exeName = process.platform === 'win32' ? 'fairy-stockfish.exe' : 'fairy-stockfish';
const outDir = path.join(root, 'desktop/vendor/engine', targetKey);
const outBin = path.join(outDir, exeName);
const manifestPath = path.join(root, 'desktop/vendor/engine/manifest.json');

function run(cmd, args, cwd) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) throw Error(`${cmd} failed with exit code ${res.status}`);
}

function selectArch() {
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'apple-silicon';
  if (process.arch === 'x64') return 'x86-64-modern';
  if (process.arch === 'arm64') return 'armv8';
  return 'general-64';
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xq-native-fsf-'));
try {
  run('tar', ['-xzf', archive, '-C', tmpDir], root);
  const unpacked = fs.readdirSync(tmpDir).find(name => name.startsWith('fairy-stockfish'));
  if (!unpacked) throw Error('Unpacked Fairy-Stockfish source directory not found');
  const srcDir = path.join(tmpDir, unpacked, 'src');
  const jobs = String(Math.max(1, os.cpus().length));
  const arch = selectArch();
  const comp = process.platform === 'darwin' ? 'clang' : 'gcc';
  // nnue=no disables embedding the default international-chess NNUE (-DNNUE_EMBEDDING_OFF)
  // while retaining full runtime NNUE evaluation for our CC0 Xiangqi .nnue file.
  run('make', [`-j${jobs}`, 'build', `ARCH=${arch}`, `COMP=${comp}`, 'largeboards=yes', 'all=no', 'nnue=no', 'load_net='], srcDir);
  const built = path.join(srcDir, process.platform === 'win32' ? 'stockfish.exe' : 'stockfish');
  if (!fs.existsSync(built)) throw Error('Built binary not found: ' + built);
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(built, outBin);
  if (process.platform !== 'win32') {
    fs.chmodSync(outBin, 0o755);
    spawnSync('strip', [outBin], { stdio: 'ignore' });
  }
  const bytes = fs.readFileSync(outBin);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  let manifest = { sourceArchive: 'dist/compliance/sources/fairy-stockfish-nnue.wasm-1.1.12-source.tar.gz', files: [] };
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {}
  }
  const relFile = `${targetKey}/${exeName}`;
  manifest.files = (manifest.files || []).filter(f => f.file !== relFile);
  manifest.files.push({ file: relFile, platform: process.platform, arch: process.arch, bytes: bytes.length, sha256 });
  manifest.files.sort((a, b) => a.file.localeCompare(b.file));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ built: relFile, bytes: bytes.length, sha256 }));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
