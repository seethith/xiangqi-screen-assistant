// GPL-3.0-or-later. Exclusive native UCI engine manager (builtin Fairy-Stockfish + optional external Pikafish/UCI).
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const unpack = p => p.replace(/\.asar([/\\])/g, '.asar.unpacked$1');
const MATE_TEST_FEN = '4k4/3R1R3/2N1P4/9/9/9/9/9/9/4K4 w - - 0 1';

function resolveBuiltin() {
  const exe = process.platform === 'win32' ? 'fairy-stockfish.exe' : 'fairy-stockfish';
  const binaryPath = unpack(path.join(__dirname, 'vendor/engine', `${process.platform}-${process.arch}`, exe));
  const evalFile = unpack(path.join(__dirname, '../dist/engine/xiangqi-c07e94a5c7cb.nnue'));
  if (!fs.existsSync(binaryPath)) return null;
  return {
    binaryPath,
    evalFile: fs.existsSync(evalFile) ? evalFile : '',
    engineName: 'Fairy-Stockfish（内置原生）',
  };
}

function findSiblingNnue(binaryPath) {
  if (!binaryPath) return '';
  const dir = path.dirname(binaryPath);
  try {
    const entries = fs.readdirSync(dir).filter(name => name.toLowerCase().endsWith('.nnue'));
    const preferred = entries.find(name => name.toLowerCase() === 'pikafish.nnue');
    if (preferred) return path.join(dir, preferred);
    if (entries.length === 1) return path.join(dir, entries[0]);
    const xq = entries.find(name => /pikafish|xiangqi/i.test(name));
    if (xq) return path.join(dir, xq);
  } catch {}
  return '';
}

function killProcess(child) {
  if (!child || child.exitCode !== null || child.killed) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish();
    }, 300);
    child.once('exit', finish);
    try {
      child.stdin?.write('stop\nquit\n');
      child.stdin?.end();
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
  });
}

function parseCapabilities(lines) {
  const caps = {
    name: '',
    hasVariant: false,
    hasEvalFile: false,
    hasUseNnue: false,
    hasMultiPV: false,
    hasThreads: false,
    hasHash: false,
  };
  for (const line of lines) {
    if (line.startsWith('id name ')) caps.name = line.slice(8).trim();
    if (line.startsWith('option name UCI_Variant ')) caps.hasVariant = true;
    if (line.startsWith('option name EvalFile ')) caps.hasEvalFile = true;
    if (line.startsWith('option name Use NNUE ')) caps.hasUseNnue = true;
    if (line.startsWith('option name MultiPV ')) caps.hasMultiPV = true;
    if (line.startsWith('option name Threads ')) caps.hasThreads = true;
    if (line.startsWith('option name Hash ')) caps.hasHash = true;
  }
  return caps;
}

function attachLineReader(child, onLine) {
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || '';
    for (const raw of parts) {
      const line = raw.trim();
      if (line) onLine(line);
    }
  });
}

async function probeBinary(binaryPath, evalFile = '') {
  if (!binaryPath || !fs.existsSync(binaryPath)) throw Error('找不到所选引擎文件');
  const stat = fs.statSync(binaryPath);
  if (!stat.isFile()) throw Error('所选路径不是可执行文件');
  if (evalFile && !fs.existsSync(evalFile)) throw Error('找不到对应的 .nnue 权重文件');

  const cwd = path.dirname(binaryPath);
  const child = spawn(binaryPath, [], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });

  try {
    const uciLines = [];
    let stage = 'uci';
    let nnueError = '';
    let bestmove = '';
    let resolveStage = null;
    let rejectStage = null;

    const waitForStage = (nextStage, timeoutMs = 8000) =>
      new Promise((resolve, reject) => {
        stage = nextStage;
        const timer = setTimeout(() => reject(Error('外部引擎响应超时，请确认其支持 UCI 协议')), timeoutMs);
        resolveStage = value => {
          clearTimeout(timer);
          resolve(value);
        };
        rejectStage = err => {
          clearTimeout(timer);
          reject(err);
        };
      });

    child.once('error', err => rejectStage?.(Error('无法启动引擎：' + err.message)));
    child.once('exit', code => {
      if (stage !== 'done') {
        const extra = (nnueError || stderr.trim()).slice(0, 200);
        rejectStage?.(Error(`引擎意外退出（代码 ${code}）${extra ? '：' + extra : ''}`));
      }
    });

    attachLineReader(child, line => {
      if (/error:|unable to open|cannot open|failed to load|network file .* not found/i.test(line)) {
        nnueError = line;
      }
      if (stage === 'uci') {
        uciLines.push(line);
        if (line === 'uciok') resolveStage?.(uciLines);
      } else if (stage === 'ready') {
        if (line === 'readyok') resolveStage?.(true);
      } else if (stage === 'move') {
        if (line.startsWith('bestmove ')) {
          bestmove = line.split(' ')[1] || '';
          resolveStage?.(bestmove);
        }
      }
    });

    const pUci = waitForStage('uci');
    child.stdin.write('uci\n');
    await pUci;

    const caps = parseCapabilities(uciLines);
    const pReady = waitForStage('ready');
    if (caps.hasVariant) child.stdin.write('setoption name UCI_Variant value xiangqi\n');
    if (caps.hasThreads) child.stdin.write('setoption name Threads value 1\n');
    if (caps.hasHash) child.stdin.write('setoption name Hash value 16\n');
    if (evalFile && caps.hasEvalFile) child.stdin.write(`setoption name EvalFile value ${evalFile}\n`);
    if (caps.hasUseNnue) child.stdin.write(`setoption name Use NNUE value ${evalFile ? 'true' : 'false'}\n`);
    child.stdin.write('isready\n');
    await pReady;

    const pMove = waitForStage('move');
    child.stdin.write(`position fen ${MATE_TEST_FEN}\ngo movetime 120\n`);
    await pMove;

    if (nnueError) {
      throw Error('引擎加载权重失败（可能需要匹配版本的 .nnue 文件）：' + nnueError);
    }
    if (!bestmove || bestmove === '(none)' || bestmove === '0000') {
      throw Error('引擎未能返回合法象棋走法，请确认它是中国象棋 UCI 引擎');
    }
    stage = 'done';
    return {
      engineName: caps.name || path.basename(binaryPath),
      evalFile,
      caps,
    };
  } finally {
    await killProcess(child);
  }
}

function createNativeEngine({ userDataPath, onEvent }) {
  const configFile = path.join(userDataPath, 'native-engine.json');
  let config = { mode: 'builtin', binaryPath: '', evalFile: '', engineName: '' };
  let proc = null;
  let procKey = '';
  let caps = null;
  let ready = false;
  let booting = null;
  let active = null;
  let pending = null;
  let barrier = null;
  let watchdog = null;
  let stopped = false;
  let timedOut = false;

  const emit = payload => {
    try {
      onEvent(payload);
    } catch {}
  };

  function loadConfigSync() {
    try {
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (saved && ['builtin', 'external'].includes(saved.mode)) {
        config = {
          mode: saved.mode,
          binaryPath: typeof saved.binaryPath === 'string' ? saved.binaryPath : '',
          evalFile: typeof saved.evalFile === 'string' ? saved.evalFile : '',
          engineName: typeof saved.engineName === 'string' ? saved.engineName : '',
        };
      }
    } catch {}
  }

  async function saveConfig() {
    try {
      await fsp.mkdir(path.dirname(configFile), { recursive: true });
      await fsp.writeFile(configFile, JSON.stringify(config, null, 2) + '\n');
    } catch {}
  }

  function resolveActiveSpec() {
    const builtin = resolveBuiltin();
    if (config.mode === 'external' && config.binaryPath && fs.existsSync(config.binaryPath)) {
      const evalFile = config.evalFile && fs.existsSync(config.evalFile) ? config.evalFile : findSiblingNnue(config.binaryPath);
      return {
        source: 'external',
        binaryPath: config.binaryPath,
        evalFile,
        engineName: config.engineName || path.basename(config.binaryPath),
      };
    }
    if (builtin) {
      return {
        source: 'builtin',
        binaryPath: builtin.binaryPath,
        evalFile: builtin.evalFile,
        engineName: builtin.engineName,
      };
    }
    return null;
  }

  function getStatus() {
    const builtin = resolveBuiltin();
    const spec = resolveActiveSpec();
    return {
      available: Boolean(spec),
      builtinAvailable: Boolean(builtin),
      mode: spec?.source || 'none',
      configuredMode: config.mode,
      engineName: spec?.engineName || '',
      binaryPath: config.mode === 'external' ? config.binaryPath : '',
      evalFile: config.mode === 'external' ? (config.evalFile || findSiblingNnue(config.binaryPath)) : '',
    };
  }

  function sendCommand(line) {
    if (proc && !proc.killed && proc.exitCode === null) {
      proc.stdin.write(line + '\n');
    }
  }

  function waitWord(word, command, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        barrier = null;
        reject(Error('原生引擎握手超时'));
      }, timeoutMs);
      barrier = {
        word,
        lines: [],
        resolve: lines => {
          clearTimeout(timer);
          resolve(lines);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        },
      };
      if (command) sendCommand(command);
    });
  }

  function settle() {
    clearTimeout(watchdog);
    watchdog = null;
    active = null;
    timedOut = false;
    if (pending) {
      const job = pending;
      pending = null;
      startJob(job);
    }
  }

  function onStdoutLine(line) {
    if (barrier) {
      barrier.lines.push(line);
      if (line === barrier.word) {
        const { resolve, lines } = barrier;
        barrier = null;
        resolve(lines);
        return;
      }
    }
    if (!active) return;
    if (line.startsWith('info ') && !timedOut) {
      emit({ type: 'info', id: active.id, line });
    }
    if (line.startsWith('bestmove ')) {
      if (!timedOut) {
        emit({
          type: 'done',
          id: active.id,
          bestmove: line.split(' ')[1],
          mode: active.mode,
          memory: 0,
        });
      }
      settle();
    }
  }

  async function shutdown() {
    clearTimeout(watchdog);
    watchdog = null;
    pending = null;
    active = null;
    stopped = true;
    timedOut = false;
    if (barrier) {
      barrier.reject(Error('引擎已重置'));
      barrier = null;
    }
    const old = proc;
    proc = null;
    procKey = '';
    caps = null;
    ready = false;
    booting = null;
    await killProcess(old);
  }

  async function ensureBoot(strength = 'enhanced', threads = 2) {
    const spec = resolveActiveSpec();
    if (!spec) throw Error('当前平台暂无内置原生引擎');
    const wantNnue = spec.source === 'external' ? Boolean(spec.evalFile) : strength === 'enhanced' && Boolean(spec.evalFile);
    const key = `${spec.source}|${spec.binaryPath}|${wantNnue ? spec.evalFile : ''}`;
    if (ready && proc && proc.exitCode === null && procKey === key) return spec;
    if (booting && procKey === key) {
      await booting;
      return spec;
    }
    await shutdown();
    procKey = key;
    booting = (async () => {
      emit({ type: 'status', text: `正在启动原生引擎（${spec.engineName}）…` });
      const child = spawn(spec.binaryPath, [], {
        cwd: path.dirname(spec.binaryPath),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      proc = child;
      let bootErr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        bootErr += chunk;
      });
      child.once('error', err => {
        if (proc !== child) return;
        const msg = '原生引擎启动失败：' + err.message;
        if (barrier) {
          barrier.reject(Error(msg));
          barrier = null;
        }
        if (active) emit({ type: 'error', id: active.id, text: msg });
        proc = null;
        ready = false;
        active = null;
      });
      child.once('exit', code => {
        if (proc !== child) return;
        const extra = bootErr.trim().slice(0, 160);
        const msg = `原生引擎意外退出（${code}）${extra ? '：' + extra : ''}`;
        if (barrier) {
          barrier.reject(Error(msg));
          barrier = null;
        }
        if (active) {
          emit({ type: 'error', id: active.id, text: msg });
        }
        proc = null;
        ready = false;
        active = null;
        clearTimeout(watchdog);
        watchdog = null;
      });
      attachLineReader(child, onStdoutLine);

      const uciLines = await waitWord('uciok', 'uci', 10000);
      caps = parseCapabilities(uciLines);
      if (caps.hasVariant) sendCommand('setoption name UCI_Variant value xiangqi');
      if (caps.hasHash) sendCommand('setoption name Hash value 32');
      const safeThreads = [1, 2, 4].includes(Number(threads)) ? Number(threads) : 2;
      if (caps.hasThreads) sendCommand(`setoption name Threads value ${safeThreads}`);
      if (wantNnue && spec.evalFile && caps.hasEvalFile) {
        sendCommand(`setoption name EvalFile value ${spec.evalFile}`);
      }
      if (caps.hasUseNnue) {
        sendCommand(`setoption name Use NNUE value ${wantNnue ? 'true' : 'false'}`);
      }
      await waitWord('readyok', 'isready', 10000);
      ready = true;
      const mode = wantNnue || spec.source === 'external' ? 'enhanced' : 'standard';
      emit({
        type: 'ready',
        mode,
        memory: 0,
        native: true,
        source: spec.source,
        engineName: caps.name || spec.engineName,
      });
    })().catch(async err => {
      await shutdown();
      throw err;
    });
    await booting;
    return spec;
  }

  async function startJob(job) {
    try {
      const spec = await ensureBoot(job.strength, job.threads);
      if (pending && pending.id !== job.id) {
        const next = pending;
        pending = null;
        startJob(next);
        return;
      }
      const mode = spec.source === 'external' || (job.strength === 'enhanced' && spec.evalFile) ? 'enhanced' : 'standard';
      active = { ...job, mode };
      stopped = false;
      timedOut = false;

      const safeHash = [16, 32, 64].includes(Number(job.hash)) ? Number(job.hash) : 32;
      const safeThreads = [1, 2, 4].includes(Number(job.threads)) ? Number(job.threads) : 2;
      const safeTime = Math.max(50, Math.min(120000, Number(job.time) || 3000));

      if (caps?.hasHash) sendCommand(`setoption name Hash value ${safeHash}`);
      if (caps?.hasThreads) sendCommand(`setoption name Threads value ${safeThreads}`);
      if (caps?.hasMultiPV) sendCommand(`setoption name MultiPV value ${job.multi ? 3 : 1}`);
      sendCommand(`position fen ${job.baseFen}${job.moves?.length ? ' moves ' + job.moves.join(' ') : ''}`);
      await waitWord('readyok', 'isready', 10000);
      if (!active || active.id !== job.id) return;
      if (stopped) {
        settle();
        return;
      }
      emit({ type: 'started', id: job.id, mode, native: true });
      watchdog = setTimeout(() => {
        if (active?.id === job.id) {
          timedOut = true;
          sendCommand('stop');
          emit({ type: 'error', id: job.id, text: '原生引擎计算超时，请重试。' });
        }
      }, safeTime + 12000);
      sendCommand(`go movetime ${safeTime}`);
    } catch (err) {
      emit({ type: 'error', id: job.id, text: err.message || '原生引擎计算失败' });
      settle();
    }
  }

  async function analyze(job) {
    if (!job || typeof job.baseFen !== 'string' || !Number.isInteger(job.id)) {
      throw Error('无效的分析请求');
    }
    if (active) {
      pending = job;
      stopped = true;
      sendCommand('stop');
      return true;
    }
    await startJob(job);
    return true;
  }

  function stop() {
    pending = null;
    stopped = true;
    if (active) sendCommand('stop');
  }

  async function mountExternal(binaryPath, explicitEvalFile = '') {
    const evalFile = explicitEvalFile || findSiblingNnue(binaryPath);
    const verified = await probeBinary(binaryPath, evalFile);
    await shutdown();
    config = {
      mode: 'external',
      binaryPath,
      evalFile: verified.evalFile,
      engineName: verified.engineName,
    };
    await saveConfig();
    return getStatus();
  }

  async function useBuiltin() {
    await shutdown();
    config = { mode: 'builtin', binaryPath: '', evalFile: '', engineName: '' };
    await saveConfig();
    return getStatus();
  }

  loadConfigSync();

  return {
    getStatus,
    analyze,
    stop,
    reset: shutdown,
    destroy: shutdown,
    mountExternal,
    useBuiltin,
    findSiblingNnue,
    probeBinary,
  };
}

module.exports = { createNativeEngine, resolveBuiltin, findSiblingNnue, probeBinary };
