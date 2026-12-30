const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeEngine, resolveBuiltin, probeBinary } = require('../desktop/native-engine.cjs');

const MATE = '4k4/3R1R3/2N1P4/9/9/9/9/9/9/4K4 w - - 0 1';

test('builtin native Fairy-Stockfish runs UCI with CC0 NNUE, streams depth, and delivers mate in one', async () => {
  const builtin = resolveBuiltin();
  assert.ok(builtin && fs.existsSync(builtin.binaryPath), 'compiled native binary missing');
  assert.ok(builtin.evalFile && fs.existsSync(builtin.evalFile), 'CC0 NNUE missing');

  const probed = await probeBinary(builtin.binaryPath, builtin.evalFile);
  assert.match(probed.engineName, /Fairy-Stockfish/i);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xq-native-test-'));
  const events = [];
  let resolveDone;
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = { resolve, reject };
  });
  const engine = createNativeEngine({
    userDataPath: tmp,
    onEvent: e => {
      events.push(e);
      if (e.type === 'done') resolveDone.resolve(e);
      if (e.type === 'error') resolveDone.reject(Error(e.text));
    },
  });
  try {
    const status = engine.getStatus();
    assert.equal(status.available, true);
    assert.equal(status.mode, 'builtin');
    await engine.analyze({ id: 1, baseFen: MATE, moves: [], time: 200, hash: 16, threads: 2, multi: true, strength: 'enhanced' });
    const done = await donePromise;
    assert.equal(done.mode, 'enhanced');
    assert.ok(['d9e9', 'f9e9', 'd9d10', 'f9f10'].includes(done.bestmove), 'unexpected move: ' + done.bestmove);
    assert.ok(events.some(e => e.type === 'ready' && e.native === true));
    assert.ok(events.some(e => e.type === 'info' && e.line.includes(' pv ')));

    // Mounting an external binary switches exclusively and persists; switching back restores builtin.
    const mounted = await engine.mountExternal(builtin.binaryPath, builtin.evalFile);
    assert.equal(mounted.mode, 'external');
    assert.equal(mounted.binaryPath, builtin.binaryPath);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmp, 'native-engine.json'), 'utf8'));
    assert.equal(persisted.mode, 'external');

    const restored = await engine.useBuiltin();
    assert.equal(restored.mode, 'builtin');
    assert.equal(restored.binaryPath, '');
  } finally {
    await engine.destroy();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
