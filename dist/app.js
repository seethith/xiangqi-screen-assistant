import {
  START_FEN,
  LABELS,
  color,
  opposite,
  square,
  splitMove,
  readFen,
  writeFen,
  placementErrors,
  chineseMove,
  lineNotation,
  moveBoard,
  parseInfo,
} from './domain.js';
import { AnalysisEngine } from './engine-client.js';
import { reconcileTrackedPosition } from './model-tracking.js';

const $ = s => document.querySelector(s);
const $$ = s => document.querySelectorAll(s);
const clone = o => JSON.parse(JSON.stringify(o));
const STORAGE = 'xq-position-v2';
const LIBRARY = 'xq-library-v2';

let game = { ...readFen(START_FEN), baseFen: START_FEN, moves: [], names: [] };
let mode = 'edit';
let flipped = false;
let tool = null;
let selected = null;
let legal = [];
let history = [];
let trial = null;
let results = [];
let chosen = 1;
let lastMove = null;
let rules = null;
let ruleBoard = null;
let busy = false;
let analysisSide = 'w';
let toastTimer = null;
let referenceUrl = null;
let recognitionIssues = new Set();
let engineMode = null;
let engineMemory = 0;
let engineThreads = 1;
let renderTimer = null;
let analysisStarted = 0;
let engineFailed = false;
let analysisFen = null;
let lastProgressAt = 0;
let lastProgressMove = '';
let lastProgressDepth = 0;

function toast(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => ($('#toast').hidden = true), 3400);
}

function snapshot() {
  history.push({ game: clone(game), mode, trial: trial ? clone(trial) : null, lastMove });
  if (history.length > 100) history.shift();
}

function defaultThreads() {
  const cores = navigator.hardwareConcurrency || 2;
  if (window.desktopAPI && cores >= 4) return '2';
  return '1';
}

let nativeAvailable = false;

function updateResourceNote() {
  const t = Number($('#threads-select').value) || 1;
  if (nativeAvailable) {
    $('#resource-note').textContent = `原生 C++ 引擎（${t} 线程），低内存高速计算。`;
    return;
  }
  const enhanced = $('#strength-select').value === 'enhanced';
  $('#resource-note').textContent = enhanced
    ? `当前 ${t} 线程 + 神经网络增强模式（约 430–500 MB 引擎内存）。`
    : `当前 ${t} 线程 + 轻量模式（约 156 MB 引擎内存，更省电）。`;
}

function persist() {
  try {
    const current = trial ? trial.actual : game;
    localStorage.setItem(
      STORAGE,
      JSON.stringify({
        game: current,
        mode: trial ? 'play' : mode,
        flipped,
        time: $('#time-select').value,
        hash: $('#hash-select').value,
        threads: $('#threads-select').value,
        multi: $('#multi-check').checked,
        strength: $('#strength-select').value,
      })
    );
  } catch {
    toast('此浏览器无法保存，请导出局面文件备份。');
  }
}

function load() {
  const maxCores = navigator.hardwareConcurrency || 2;
  for (const opt of $('#threads-select').options) {
    if (Number(opt.value) > maxCores) opt.disabled = true;
  }
  $('#threads-select').value = defaultThreads();
  if (window.desktopAPI) {
    // Desktop builds bundle the native engine + 11 MB CC0 NNUE network locally.
    mode = 'play';
    $('#strength-select').value = 'enhanced';
    $('#hash-select').value = '32';
    $('#multi-check').checked = true;
    window.desktopAPI.engineConfig?.().then(cfg => {
      if (cfg?.available) {
        nativeAvailable = true;
        document.body.classList.add('desktop-native');
        updateResourceNote();
        const label = cfg.mode === 'external' ? `外部原生引擎（${cfg.engineName || 'Pikafish'}）` : '内置原生 Fairy-Stockfish';
        if (!engineMode) $('#engine-status').textContent = `${label} · 就绪`;
      }
    }).catch(() => {});
  }
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE) || 'null');
    if (!saved) {
      updateResourceNote();
      return;
    }
    const g = saved.game;
    if (
      g &&
      Array.isArray(g.board) &&
      g.board.length === 90 &&
      !g.board.some(p => p && !LABELS[p]) &&
      ['w', 'b'].includes(g.side) &&
      Array.isArray(g.moves) &&
      !g.moves.some(m => !splitMove(m))
    ) {
      readFen(g.baseFen);
      g.names = Array.isArray(g.names) ? g.names : [];
      game = g;
      mode = saved.mode === 'play' ? 'play' : 'edit';
      flipped = !!saved.flipped;
    }
    if (['1000', '3000', '10000', '30000'].includes(saved.time)) $('#time-select').value = saved.time;
    if (['16', '32', '64'].includes(saved.hash)) $('#hash-select').value = saved.hash;
    if (['1', '2', '4'].includes(saved.threads) && Number(saved.threads) <= maxCores) {
      $('#threads-select').value = saved.threads;
    }
    $('#multi-check').checked = !!saved.multi;
    if (['standard', 'enhanced'].includes(saved.strength)) $('#strength-select').value = saved.strength;
  } catch {}
  updateResourceNote();
}

function showErrors(errors) {
  $('#validation').hidden = !errors.length;
  $('#validation').textContent = errors.join(' ');
}

function currentFen() {
  return writeFen(game.board, game.side);
}

function createBoard(g = game) {
  if (!rules) throw Error('棋规仍在准备，请稍候。');
  const b = new rules.Board('xiangqi', g.baseFen);
  try {
    for (const m of g.moves) {
      if (!b.push(m)) throw Error('保存的走棋记录不合法，请重新确认局面。');
    }
    return b;
  } catch (e) {
    b.delete();
    throw e;
  }
}

function validate() {
  const errors = placementErrors(game.board);
  if (errors.length) return errors;
  const fen = currentFen();
  let b = null;
  try {
    if (rules.validateFen(fen, 'xiangqi') !== 1) return ['这不是合法局面，请检查棋子位置和轮到哪方走。'];
    b = createBoard();
    if (b.fen().split(' ').slice(0, 2).join(' ') !== fen.split(' ').slice(0, 2).join(' ')) {
      return ['走棋记录与棋盘不一致，请重新摆盘。'];
    }
    const otherFen = writeFen(game.board, opposite(game.side));
    const other = new rules.Board('xiangqi', otherFen);
    try {
      if (other.isCheck()) return ['未轮到走棋的一方正被将军，请检查先走方或棋子位置。'];
    } finally {
      other.delete();
    }
    return [];
  } catch (e) {
    return [e.message];
  } finally {
    b?.delete();
  }
}

function updateRules() {
  ruleBoard?.delete();
  ruleBoard = null;
  legal = [];
  if (!rules || placementErrors(game.board).length) return;
  try {
    ruleBoard = createBoard();
    legal = ruleBoard.legalMoves().trim().split(/\s+/).filter(Boolean);
  } catch {}
}

function resetResults() {
  engine.stop();
  busy = false;
  results = [];
  chosen = 1;
  analysisStarted = 0;
  lastProgressAt = 0;
  lastProgressMove = '';
  lastProgressDepth = 0;
  clearTimeout(renderTimer);
  renderTimer = null;
  $('#result-state').textContent = '等待分析';
  $('#search-detail').hidden = true;
  renderResults();
  updateButton();
}

function changed() {
  window.dispatchEvent(new Event('xq-position-change'));
  resetResults();
  showErrors([]);
  selected = null;
  lastMove = null;
  persist();
  updateRules();
  render();
}

function mutateEdit(fn) {
  snapshot();
  const previous = game.board.slice();
  fn();
  for (const i of recognitionIssues) {
    if (previous[i] !== game.board[i]) recognitionIssues.delete(i);
  }
  game.baseFen = currentFen();
  game.moves = [];
  game.names = [];
  changed();
}

function updateButton() {
  const b = $('#analyze-btn');
  b.disabled = !rules;
  b.textContent = !rules ? '准备棋规中…' : busy ? '停止分析' : '分析这一局面';
  $('#retry-btn').hidden = !engineFailed || busy;
}

function displayIndex(i) {
  return flipped ? 89 - i : i;
}

function renderBoard() {
  const checks =
    mode === 'play' && ruleBoard?.isCheck()
      ? game.board.map((p, i) => (p && p.toLowerCase() === 'k' && color(p) === game.side ? i : -1)).filter(i => i >= 0)
      : [];
  const targets =
    mode === 'play' && selected !== null
      ? legal.filter(m => splitMove(m)?.[0] === selected).map(m => splitMove(m)[1])
      : [];
  $$('.square').forEach((b, d) => {
    const i = displayIndex(d);
    const p = game.board[i];
    b.dataset.i = i;
    b.className =
      'square' +
      (selected === i ? ' selected' : '') +
      (targets.includes(i) ? ' legal' : '') +
      (lastMove?.includes(i) ? ' last' : '') +
      (checks.includes(i) ? ' check' : '') +
      (recognitionIssues.has(i) ? ' needs-review' : '');
    b.setAttribute(
      'aria-label',
      `${square(i)} ${p ? (color(p) === 'w' ? '红' : '黑') + LABELS[p] : '空位'}${recognitionIssues.has(i) ? '，识别待核对' : ''}`
    );
    const old = b.firstElementChild;
    if (p) {
      if (!old) {
        const s = document.createElement('span');
        s.className = 'piece';
        b.append(s);
      }
      b.firstElementChild.className = 'piece ' + (color(p) === 'w' ? 'red' : 'black');
      b.firstElementChild.textContent = LABELS[p];
      b.draggable = true;
    } else {
      old?.remove();
      b.draggable = false;
    }
  });
  $('#file-labels').textContent = '';
  [...(flipped ? '１２３４５６７８９' : '九八七六五四三二一')].forEach(t => {
    const s = document.createElement('span');
    s.textContent = t;
    $('#file-labels').append(s);
  });
  drawArrow();
}

function drawArrow() {
  const candidate = results.find(r => r.rank === chosen) || results[0];
  const move = candidate?.pv[0] || (trial ? trial.line[trial.cursor] : null);
  const pair = splitMove(move || '');
  $('#arrows').replaceChildren();
  if (!pair || !game.board[pair[0]]) return;
  const [a, b] = pair.map(displayIndex);
  const x = i => (i % 9) * 100 + 50;
  const y = i => Math.floor(i / 9) * 100 + 50;
  const dx = x(b) - x(a);
  const dy = y(b) - y(a);
  const length = Math.hypot(dx, dy);
  if (length < 1) return;
  const offset = 35;
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    `M${x(a) + (dx / length) * offset},${y(a) + (dy / length) * offset}L${x(b) - (dx / length) * offset},${y(b) - (dy / length) * offset}`
  );
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '9');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('fill', 'none');
  path.setAttribute('marker-end', 'url(#move-tip)');
  path.setAttribute('opacity', '.78');
  $('#arrows').append(path);
}

function render() {
  renderBoard();
  $$('[data-mode]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === mode));
  $$('[data-side]').forEach(b => b.setAttribute('aria-pressed', b.dataset.side === game.side));
  $$('[data-piece]').forEach(b => b.setAttribute('aria-pressed', b.dataset.piece === tool));
  $('#erase-btn').setAttribute('aria-pressed', tool === 'erase');
  $('#tray-area').hidden = mode !== 'edit';
  $('#undo-btn').disabled = !history.length;
  $('#preview-banner').hidden = !trial;
  $('#trial-controls').hidden = !trial;
  $('#side-note').textContent = trial ? '试走局面' : mode === 'edit' ? '请按实际对局选择' : '';
  if (mode === 'edit') {
    $('#board-status').textContent =
      tool === 'erase'
        ? '点棋子即可删除；再次点橡皮擦可退出'
        : tool
          ? `正在放置${color(tool) === 'w' ? '红' : '黑'}${LABELS[tool]}，可连续点选位置`
          : '点棋子再点目标位置，或从下方选择棋子放置';
  } else if (ruleBoard?.isGameOver(true)) {
    $('#board-status').textContent = ruleBoard.result(true) === '1/2-1/2' ? '此局面按引擎规则为和棋' : '对局已结束';
  } else {
    $('#board-status').textContent =
      (game.side === 'w' ? '红方' : '黑方') +
      '走' +
      (ruleBoard?.isCheck() ? ' · 正被将军' : '') +
      (trial ? ' · 试走中' : ' · 可录入实际走法');
  }
  $('#move-strip').replaceChildren();
  $('#move-strip').hidden = mode === 'edit' || !game.names.length;
  game.names.slice(-14).forEach(n => {
    const s = document.createElement('span');
    s.textContent = n;
    $('#move-strip').append(s);
  });
  if (trial) {
    $('#trial-progress').textContent = `试走 ${trial.cursor} / ${trial.line.length} 步`;
    $('#trial-prev').disabled = trial.cursor <= 0;
    $('#trial-next').disabled = trial.cursor >= trial.line.length;
  }
  updateButton();
}

function putPiece(i) {
  if (mode === 'edit') {
    if (tool === 'erase') {
      if (game.board[i]) mutateEdit(() => (game.board[i] = null));
      return;
    }
    if (tool) {
      mutateEdit(() => (game.board[i] = tool));
      return;
    }
    if (selected !== null && selected !== i) {
      const from = selected;
      mutateEdit(() => {
        game.board[i] = game.board[from];
        game.board[from] = null;
      });
      return;
    }
    selected = game.board[i] ? (selected === i ? null : i) : null;
    renderBoard();
    return;
  }
  if (game.board[i] && color(game.board[i]) === game.side) {
    selected = selected === i ? null : i;
    renderBoard();
    return;
  }
  if (selected === null) return;
  const m = square(selected) + square(i);
  if (!legal.includes(m)) {
    toast('这一步不合法，请检查走法或将军情况。');
    return;
  }
  snapshot();
  applyMove(m);
  if (!trial) window.dispatchEvent(new Event('xq-position-change'));
  if (trial) {
    trial.line = [];
    trial.cursor = 0;
    trial.startGame = clone(game);
  }
  resetResults();
  persist();
  render();
  if (window.desktopAPI) window.dispatchEvent(new Event('xq-manual-move'));
}

function applyMove(m) {
  const b = createBoard();
  try {
    const text = chineseMove(game.board, m);
    if (!b.push(m)) throw Error('这一步不合法。');
    game.moves.push(m);
    game.names.push(text);
    const now = readFen(b.fen());
    game.board = now.board;
    game.side = now.side;
    lastMove = splitMove(m);
    selected = null;
    updateRules();
  } finally {
    b.delete();
  }
}

function formatEval(r) {
  if (r.unscored) return '评分未返回';
  if (r.scoreType === 'mate') {
    if (r.score === 0) return (analysisSide === 'w' ? '红方' : '黑方') + '已被将死';
    const winner = r.score > 0 ? analysisSide : opposite(analysisSide);
    return (winner === 'w' ? '红方' : '黑方') + `可将杀 · ${Math.abs(r.score)} 回合`;
  }
  const redScore = analysisSide === 'w' ? r.score : -r.score;
  return Math.abs(redScore) < 60
    ? '局势接近均衡'
    : (redScore > 0 ? '红方' : '黑方') + (Math.abs(redScore) < 180 ? '略优' : Math.abs(redScore) < 500 ? '较优' : '明显占优');
}

function renderResults() {
  const root = $('#results');
  root.replaceChildren();
  const seen = new Set();
  const candidates = results
    .slice()
    .sort((a, b) => a.rank - b.rank)
    .filter(r => {
      if (seen.has(r.pv[0])) return false;
      seen.add(r.pv[0]);
      return true;
    });
  const main = candidates.find(r => r.rank === chosen) || candidates[0];
  if (main) chosen = main.rank;
  root.hidden = !main;
  $('#empty-result').hidden = !!main;
  if (!main) {
    if (!trial) {
      $('#empty-result').innerHTML =
        '<div class="empty-symbol" aria-hidden="true">车</div><p>摆好局面，点击分析</p><span class="subtle">用箭头查看走法，再试走后续变化</span>';
    }
    drawArrow();
    return;
  }
  const text = chineseMove(game.board, main.pv[0]);
  const pair = splitMove(main.pv[0]);
  const move = document.createElement('div');
  move.className = 'main-move';
  move.textContent = text;
  root.append(move);

  const desc = document.createElement('div');
  desc.className = 'move-description';
  desc.textContent = pair ? `${color(game.board[pair[0]] || 'K') === 'w' ? '红' : '黑'}${LABELS[game.board[pair[0]]]}：${square(pair[0])} → ${square(pair[1])}` : '';
  root.append(desc);

  const evaluation = document.createElement('div');
  evaluation.className = 'evaluation';
  const pill = document.createElement('span');
  pill.className = 'eval-pill';
  pill.textContent = formatEval(main);
  evaluation.append(pill);
  const score = document.createElement('span');
  score.className = 'subtle';
  score.textContent = !main.unscored && main.scoreType === 'cp' ? `评估 ${(main.score / 100).toFixed(2)} · ${analysisSide === 'w' ? '红方' : '黑方'}视角` : '';
  evaluation.append(score);
  root.append(evaluation);

  const actions = document.createElement('div');
  actions.className = 'result-actions';
  [['试走这一步', 1], ['看对手应对', 2]].forEach(([label, n]) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.disabled = n > main.pv.length;
    b.onclick = () => enterTrial(main, n);
    actions.append(b);
  });
  root.append(actions);

  const variation = document.createElement('div');
  variation.className = 'variation';
  const vlabel = document.createElement('span');
  vlabel.className = 'subtle';
  vlabel.textContent = '推荐变化 · 点击逐步推演';
  variation.append(vlabel);
  lineNotation(game.board, main.pv.slice(0, 10)).forEach((stepText, i) => {
    const b = document.createElement('button');
    b.textContent = `${i + 1}. ${stepText}`;
    b.onclick = () => enterTrial(main, i + 1);
    variation.append(b);
  });
  root.append(variation);

  if (candidates.length > 1) {
    const group = document.createElement('div');
    group.className = 'candidates';
    candidates.forEach((r, i) => {
      const b = document.createElement('button');
      b.className = 'candidate' + (r.rank === chosen ? ' active' : '');
      const label = document.createElement('span');
      label.textContent = `${i + 1}. ${chineseMove(game.board, r.pv[0])}`;
      const scoreEl = document.createElement('small');
      scoreEl.textContent = (r.scoreType === 'mate' ? (r.score > 0 ? '可将杀' : '被将杀') : (r.score / 100).toFixed(2)) + ` · 深度 ${r.depth}`;
      b.append(label, scoreEl);
      b.onclick = () => {
        chosen = r.rank;
        renderResults();
      };
      group.append(b);
    });
    root.append(group);
  }
  $('#search-detail').hidden = false;
  $('#search-detail').textContent =
    `深度 ${main.depth} · ${(main.time / 1000).toFixed(1)} 秒 · ${Math.round(main.nodes / 1000).toLocaleString()} 千局面` +
    (engineMemory ? ` · 引擎内存 ${Math.round(engineMemory / 1048576)} MB` : '');
  drawArrow();
}

function showTrial() {
  renderResults();
  $('#empty-result').hidden = false;
  $('#empty-result').replaceChildren();
  const h = document.createElement('p');
  h.textContent = '在棋盘上查看后续变化';
  const sub = document.createElement('span');
  sub.className = 'subtle';
  sub.textContent = '可继续分析试走局面，或返回实际棋盘';
  $('#empty-result').append(h, sub);
  $('#result-state').textContent = '试走中';
  $('#search-detail').hidden = true;
  render();
}

function enterTrial(candidate, n) {
  window.dispatchEvent(new Event('xq-trial-start'));
  snapshot();
  const actual = trial ? trial.actual : clone(game);
  trial = { actual, startGame: clone(game), line: candidate.pv.slice(), cursor: 0 };
  resetResults();
  tool = null;
  mode = 'play';
  for (let i = 0; i < n; i++) {
    try {
      applyMove(trial.line[i]);
      trial.cursor++;
    } catch {
      break;
    }
  }
  showTrial();
  persist();
}

function stepTrial(n) {
  if (!trial) return;
  const next = Math.max(0, Math.min(trial.line.length, trial.cursor + n));
  resetResults();
  game = clone(trial.startGame);
  lastMove = null;
  for (let i = 0; i < next; i++) applyMove(trial.line[i]);
  trial.cursor = next;
  updateRules();
  showTrial();
}

function returnActual() {
  if (!trial) return;
  snapshot();
  game = clone(trial.actual);
  trial = null;
  mode = 'play';
  changed();
  $('#empty-result').innerHTML =
    '<div class="empty-symbol" aria-hidden="true">车</div><p>摆好局面，点击分析</p><span class="subtle">用箭头查看走法，再试走后续变化</span>';
}

const analysisListeners = new Set();
const engine = new AnalysisEngine(event => {
  if (event.type === 'status') $('#engine-status').textContent = event.text;
  if (event.type === 'ready') {
    engineMode = event.mode;
    engineMemory = event.memory;
    const threadText = engineMode === 'compatible' ? '' : ` · ${engineThreads} 线程`;
    if (event.native) {
      nativeAvailable = true;
      document.body.classList.add('desktop-native');
      const tag = event.source === 'external' ? '外部原生引擎' : '内置原生引擎';
      const label = event.engineName ? `${tag}（${event.engineName}）` : tag;
      $('#engine-status').textContent = `${label}${threadText} · ${engineMode === 'enhanced' ? 'NNUE 已就绪' : '已就绪'}`;
      updateResourceNote();
    } else {
      $('#engine-status').textContent =
        engineMode === 'enhanced'
          ? `神经网络增强${threadText} · 模型已就绪`
          : engineMode === 'standard'
            ? `轻量分析${threadText} · 本机计算`
            : '兼容分析 · 当前浏览器的棋力较低';
    }
  }
  if (event.type === 'started') {
    analysisStarted = performance.now();
    $('#result-state').textContent = '计算中…';
  }
  if (event.type === 'info') {
    const r = parseInfo(event.line);
    if (!r || r.bound) return;
    const previous = results.findIndex(v => v.rank === r.rank);
    if (previous < 0) results.push(r);
    else if (results[previous].depth <= r.depth) results[previous] = r;
    if (!renderTimer) {
      renderTimer = setTimeout(() => {
        renderTimer = null;
        renderResults();
      }, 100);
    }
    const best = results.find(v => v.rank === 1);
    if (best && best.depth >= 8 && best.pv?.length && analysisListeners.size) {
      const now = performance.now();
      const moveChanged = best.pv[0] !== lastProgressMove;
      const depthImproved = best.depth >= lastProgressDepth + 2;
      if (!lastProgressAt || moveChanged || (depthImproved && now - lastProgressAt >= 320)) {
        lastProgressAt = now;
        lastProgressMove = best.pv[0];
        lastProgressDepth = best.depth;
        for (const listener of analysisListeners) {
          listener({
            type: 'progress',
            fen: analysisFen,
            side: analysisSide,
            results: clone(results),
            mode: engineMode,
          });
        }
      }
    }
  }
  if (event.type === 'done') {
    busy = false;
    engineMemory = event.memory || engineMemory;
    const match = results.find(r => r.pv[0] === event.bestmove);
    if (match) chosen = match.rank;
    if (event.bestmove === '(none)' || event.bestmove === '0000') {
      toast('此局面没有合法走法，对局已结束。');
      $('#result-state').textContent = '对局结束';
    } else if (!results.length && splitMove(event.bestmove)) {
      const b = createBoard();
      try {
        if (b.legalMoves().split(' ').includes(event.bestmove)) {
          results = [{ rank: 1, pv: [event.bestmove], depth: 0, time: 0, nodes: 0, score: 0, scoreType: 'cp', unscored: true }];
          $('#result-state').textContent = '走法已找到 · 评分未返回';
        }
      } finally {
        b.delete();
      }
    } else {
      $('#result-state').textContent = '分析完成';
    }
    renderResults();
    updateButton();
    for (const listener of analysisListeners) {
      listener({ type: 'done', fen: analysisFen, side: analysisSide, results: clone(results), mode: engineMode });
    }
  }
  if (event.type === 'error') {
    for (const listener of analysisListeners) listener({ type: 'error', text: event.text });
    busy = false;
    engineFailed = true;
    showErrors([event.text]);
    $('#result-state').textContent = '分析中断';
    $('#retry-btn').hidden = false;
    updateButton();
  }
});

async function analyze({ forceMulti = false } = {}) {
  if (busy) {
    engine.stop();
    busy = false;
    $('#result-state').textContent = results.length ? '已停止' : '已取消';
    updateButton();
    return false;
  }
  if (!rules) return false;
  if (mode === 'edit') {
    game.baseFen = currentFen();
    game.moves = [];
    game.names = [];
  }
  const errors = validate();
  showErrors(errors);
  if (errors.length) return false;
  updateRules();
  if (!legal.length || ruleBoard?.isGameOver(true)) {
    toast(ruleBoard?.result(true) === '1/2-1/2' ? '当前局面已和棋。' : '当前局面已结束，没有可分析的走法。');
    return false;
  }
  mode = 'play';
  tool = null;
  selected = null;
  results = [];
  chosen = 1;
  analysisSide = game.side;
  analysisFen = currentFen();
  lastProgressAt = 0;
  lastProgressMove = '';
  lastProgressDepth = 0;
  busy = true;
  engineFailed = false;
  engineThreads = Number($('#threads-select').value) || 1;
  render();
  renderResults();
  $('#result-state').textContent = engine.ready ? '计算中…' : '加载引擎…';
  try {
    await engine.analyze(
      { baseFen: game.baseFen, moves: game.moves.slice() },
      {
        time: Number($('#time-select').value),
        hash: Number($('#hash-select').value),
        threads: engineThreads,
        multi: forceMulti || $('#multi-check').checked,
        strength: $('#strength-select').value,
      }
    );
    persist();
    return true;
  } catch (e) {
    busy = false;
    engineFailed = true;
    showErrors([e.message]);
    $('#engine-status').textContent = '引擎启动失败';
    $('#retry-btn').hidden = false;
    updateButton();
    return false;
  }
}

function replacePosition(g) {
  recognitionIssues = new Set([...(g.uncertain || []), ...(g.missing || [])]);
  snapshot();
  trial = null;
  const { uncertain, missing, ...position } = g;
  game = { ...position, baseFen: writeFen(g.board, g.side), moves: [], names: [] };
  mode = 'edit';
  tool = null;
  changed();
}

function sample() {
  let board = readFen(START_FEN).board;
  for (const m of ['h3e3', 'b10c8', 'h1g3', 'h10g8', 'i1h1', 'a10b10', 'c4c5', 'c7c6', 'h1h2', 'h8h6', 'g4g5', 'g7g6']) {
    board = moveBoard(board, m);
  }
  replacePosition({ board, side: 'w' });
}

function library() {
  try {
    const a = JSON.parse(localStorage.getItem(LIBRARY) || '[]');
    return Array.isArray(a) ? a.filter(v => v && typeof v.name === 'string' && typeof v.fen === 'string') : [];
  } catch {
    return [];
  }
}

function drawLibrary() {
  const root = $('#library-list');
  root.replaceChildren();
  const saved = library();
  if (!saved.length) {
    const p = document.createElement('p');
    p.className = 'subtle';
    p.textContent = '还没有保存局面。';
    root.append(p);
  }
  saved
    .slice()
    .reverse()
    .forEach(item => {
      const row = document.createElement('div');
      row.className = 'library-item';
      const label = document.createElement('div');
      const name = document.createElement('strong');
      const date = document.createElement('span');
      name.textContent = item.name;
      date.className = 'subtle';
      date.textContent = new Date(item.date).toLocaleString('zh-CN');
      label.append(name, date);
      const actions = document.createElement('div');
      const open = document.createElement('button');
      open.textContent = '载入';
      open.onclick = () => {
        try {
          const g = item.game;
          if (g && readFen(g.baseFen) && Array.isArray(g.moves)) {
            snapshot();
            trial = null;
            game = clone(g);
            tool = null;
            const validForPlay =
              !placementErrors(game.board).length &&
              rules?.validateFen(writeFen(game.board, game.side), 'xiangqi') === 1;
            mode = validForPlay ? 'play' : 'edit';
            changed();
            if (!validForPlay) toast('已载入摆盘模式，请补全合法局面后再走棋。');
            else toast('局面已载入。');
          } else {
            replacePosition(readFen(item.fen));
            toast('局面已载入。');
          }
          $('#library-dialog').close();
        } catch {
          toast('保存数据有误，请用导出文件恢复。');
        }
      };
      const del = document.createElement('button');
      del.textContent = '删除';
      del.className = 'danger';
      del.onclick = () => {
        if (!confirm(`删除“${item.name}”？`)) return;
        try {
          localStorage.setItem(LIBRARY, JSON.stringify(library().filter(v => v.id !== item.id)));
          drawLibrary();
        } catch {
          toast('删除失败。');
        }
      };
      actions.append(open, del);
      row.append(label, actions);
      root.append(row);
    });
}

function wire() {
  for (let d = 0; d < 90; d++) {
    const b = document.createElement('button');
    b.className = 'square';
    b.type = 'button';
    b.onclick = () => putPiece(Number(b.dataset.i));
    b.ondragstart = e => {
      if (!game.board[Number(b.dataset.i)]) return;
      e.dataTransfer.setData('text/plain', 'square:' + b.dataset.i);
    };
    b.ondragover = e => e.preventDefault();
    b.ondrop = e => {
      e.preventDefault();
      const value = e.dataTransfer.getData('text/plain');
      const i = Number(b.dataset.i);
      if (value.startsWith('piece:') && mode === 'edit') {
        const p = value.slice(6);
        if (LABELS[p]) mutateEdit(() => (game.board[i] = p));
      } else if (value.startsWith('square:')) {
        const from = Number(value.slice(7));
        if (from < 0 || from >= 90 || from === i) return;
        if (mode === 'edit') {
          mutateEdit(() => {
            game.board[i] = game.board[from];
            game.board[from] = null;
          });
        } else {
          selected = from;
          putPiece(i);
        }
      }
    };
    $('#squares').append(b);
  }

  for (const side of ['w', 'b']) {
    for (const type of 'KABNRCP') {
      const p = side === 'w' ? type : type.toLowerCase();
      const b = document.createElement('button');
      b.textContent = LABELS[p];
      b.dataset.piece = p;
      b.setAttribute('aria-label', (side === 'w' ? '红' : '黑') + LABELS[p]);
      b.setAttribute('aria-pressed', 'false');
      b.draggable = true;
      b.ondragstart = e => e.dataTransfer.setData('text/plain', 'piece:' + p);
      b.onclick = () => {
        tool = tool === p ? null : p;
        selected = null;
        render();
      };
      $(side === 'w' ? '#red-tray' : '#black-tray').append(b);
    }
  }

  $$('[data-mode]').forEach(b => {
    b.onclick = () => {
      if (trial && b.dataset.mode === 'edit') {
        toast('先返回实际局面，或采用此试走局面。');
        return;
      }
      if (b.dataset.mode === 'play') {
        if (!rules) return;
        const errors = validate();
        showErrors(errors);
        if (errors.length) return;
        updateRules();
      }
      mode = b.dataset.mode;
      tool = null;
      selected = null;
      render();
      persist();
    };
  });

  $$('[data-side]').forEach(b => {
    b.onclick = () => {
      if (game.side === b.dataset.side) return;
      if (trial) {
        toast('请返回实际局面后修改先走方。');
        return;
      }
      mutateEdit(() => (game.side = b.dataset.side));
    };
  });

  $('#erase-btn').onclick = () => {
    tool = tool === 'erase' ? null : 'erase';
    selected = null;
    render();
  };
  $('#flip-btn').onclick = () => {
    flipped = !flipped;
    renderBoard();
    persist();
  };
  $('#undo-btn').onclick = () => {
    if (!history.length) return;
    const h = history.pop();
    game = h.game;
    mode = h.mode;
    trial = h.trial;
    lastMove = h.lastMove;
    tool = null;
    window.dispatchEvent(new Event('xq-position-change'));
    resetResults();
    showErrors([]);
    updateRules();
    selected = null;
    render();
    persist();
  };

  $('#more-btn').onclick = () => {
    $('#more-menu').hidden = !$('#more-menu').hidden;
    $('#more-btn').setAttribute('aria-expanded', !$('#more-menu').hidden);
  };
  document.addEventListener('click', e => {
    if (!e.target.closest('#more-menu') && !e.target.closest('#more-btn')) {
      $('#more-menu').hidden = true;
      $('#more-btn').setAttribute('aria-expanded', 'false');
    }
  });

  $('#start-btn').onclick = () => replacePosition(readFen(START_FEN));
  $('#sample-btn').onclick = sample;
  $('#clear-btn').onclick = () => {
    if (game.board.filter(Boolean).length > 4 && !confirm('清空当前棋盘？可用“撤销”恢复。')) return;
    replacePosition({ board: Array(90).fill(null), side: game.side });
  };
  $('#analyze-btn').onclick = () => analyze();
  $('#retry-btn').onclick = () => {
    engine.reset();
    analyze();
  };
  $('#time-select').onchange = persist;
  $('#hash-select').onchange = persist;
  $('#threads-select').onchange = () => {
    updateResourceNote();
    resetResults();
    engine.reset();
    engineMode = null;
    engineFailed = false;
    $('#engine-status').textContent = '已切换线程数，将在下次分析生效';
    persist();
  };
  $('#multi-check').onchange = persist;
  $('#strength-select').onchange = () => {
    updateResourceNote();
    resetResults();
    engine.reset();
    engineMode = null;
    engineFailed = false;
    $('#engine-status').textContent = '引擎在开始分析时加载';
    persist();
  };
  $('#return-btn').onclick = returnActual;
  $('#adopt-btn').onclick = () => {
    snapshot();
    trial = null;
    changed();
    toast('已采用当前局面。');
  };
  $('#trial-prev').onclick = () => stepTrial(-1);
  $('#trial-next').onclick = () => stepTrial(1);

  $('#fen-btn').onclick = () => {
    $('#fen-input').value = currentFen();
    $('#fen-error').hidden = true;
    $('#fen-dialog').showModal();
  };
  $('#import-fen').onclick = () => {
    try {
      replacePosition(readFen($('#fen-input').value));
      $('#fen-dialog').close();
      toast('局面已载入，请确认先走方。');
    } catch (e) {
      $('#fen-error').textContent = e.message;
      $('#fen-error').hidden = false;
    }
  };
  $('#copy-fen').onclick = async () => {
    try {
      await navigator.clipboard.writeText(currentFen());
      toast('已复制局面。');
    } catch {
      $('#fen-input').select();
      toast('请复制已选中的局面代码。');
    }
  };
  $('#export-file').onclick = () => {
    const url = URL.createObjectURL(new Blob([currentFen() + '\n'], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = '象棋局面.fen';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  $('#save-btn').onclick = () => {
    $('#save-name').value = '局面 ' + new Date().toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    $('#save-dialog').showModal();
  };
  $('#confirm-save').onclick = () => {
    const name = $('#save-name').value.trim();
    if (!name) {
      $('#save-name').focus();
      return;
    }
    try {
      const data = library();
      data.push({
        id: crypto.randomUUID?.() || Date.now() + '-' + Math.random().toString(16).slice(2),
        name,
        date: Date.now(),
        fen: currentFen(),
        game: clone(game),
      });
      localStorage.setItem(LIBRARY, JSON.stringify(data.slice(-100)));
      $('#save-dialog').close();
      toast('已保存到当前设备。');
    } catch {
      toast('保存失败，请导出局面文件。');
    }
  };
  $('#library-btn').onclick = () => {
    drawLibrary();
    $('#library-dialog').showModal();
  };
  $('#help-btn').onclick = () => $('#help-dialog').showModal();

  $('#image-btn').onclick = () => $('#image-file').click();
  $('#image-file').onchange = async () => {
    const f = $('#image-file').files[0];
    if (!f) return;
    try {
      const { openImage } = await import('./recognition.js');
      await openImage(
        f,
        ({ board, uncertain, missing }) => {
          replacePosition({ board, uncertain, missing, side: game.side });
          toast('识别结果已载入，请核对棋子和先走方。');
        },
        url => {
          if (referenceUrl) URL.revokeObjectURL(referenceUrl);
          referenceUrl = url;
          $('#reference-image').src = url;
          $('#image-dialog').close();
          toast('截图已保留，可随时打开对照。');
          addReferenceButton();
        }
      );
    } catch (e) {
      toast(e.message || '无法读取这张截图。');
    } finally {
      $('#image-file').value = '';
    }
  };
  $('#resume-reference').onclick = () => $('#reference-dialog').close();

  document.addEventListener('paste', async e => {
    if (window.desktopAPI) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    const file = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'))?.getAsFile();
    if (!file) return;
    e.preventDefault();
    try {
      const { openImage } = await import('./recognition.js');
      await openImage(
        file,
        ({ board, uncertain, missing }) => {
          replacePosition({ board, uncertain, missing, side: game.side });
          toast('识别结果已载入，请核对。');
        },
        url => {
          if (referenceUrl) URL.revokeObjectURL(referenceUrl);
          referenceUrl = url;
          $('#reference-image').src = url;
          $('#image-dialog').close();
          addReferenceButton();
        }
      );
    } catch (e) {
      toast(e.message);
    }
  });

  document.addEventListener('keydown', e => {
    if (
      document.querySelector('dialog[open]') ||
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      e.target instanceof HTMLSelectElement
    ) {
      return;
    }
    if (e.key === 'Escape') {
      tool = null;
      selected = null;
      render();
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      // Prevent accidental undo from silently mutating a live screen-tracked board.
      if (document.body.dataset.tracking === 'true' && !document.body.classList.contains('desktop-review')) {
        return;
      }
      e.preventDefault();
      $('#undo-btn').click();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!window.desktopAPI && document.hidden && busy) {
      engine.stop();
      busy = false;
      $('#result-state').textContent = results.length ? '切到后台，已停止' : '已取消';
      updateButton();
    }
  });
  window.addEventListener('pagehide', () => engine.reset());
}

function addReferenceButton() {
  if ($('.reference-trigger')) return;
  const b = document.createElement('button');
  b.className = 'reference-trigger';
  b.textContent = '截图对照';
  b.onclick = () => {
    $('#reference-image').src = referenceUrl;
    $('#reference-dialog').showModal();
  };
  $('.tray-heading').append(b);
}

load();
wire();
render();

window.rulesReady
  .then(module => {
    rules = module;
    updateRules();
    render();
  })
  .catch(() => {
    $('#board-status').textContent = '棋规加载失败，请刷新页面或检查网络。';
    $('#analyze-btn').textContent = '棋规加载失败';
    showErrors(['无法加载棋规，当前只能编辑棋盘。请刷新页面重试。']);
  });

if (window.desktopAPI) {
  const bridge = {
    position: () => clone(trial ? trial.actual : game),
    displayPosition: () => clone(game),
    setPosition: (g, { keepPlay = false } = {}) => {
      replacePosition(g);
      if (keepPlay && !placementErrors(g.board).length) {
        mode = 'play';
        updateRules();
        render();
      }
    },
    setMode: nextMode => {
      if (nextMode === 'play') {
        if (rules) {
          const errs = validate();
          showErrors(errs);
          if (errs.length) return false;
          updateRules();
        }
      }
      mode = nextMode;
      tool = null;
      selected = null;
      render();
      persist();
      return true;
    },
    getMode: () => mode,
    setSide: nextSide => {
      if (trial) return false;
      if (game.side === nextSide) return true;
      mutateEdit(() => (game.side = nextSide));
      if (!placementErrors(game.board).length) {
        mode = 'play';
        updateRules();
        render();
      }
      return true;
    },
    setFlipped: value => {
      flipped = Boolean(value);
      renderBoard();
      persist();
    },
    isFlipped: () => flipped,
    selectCandidate: rank => {
      chosen = rank;
      renderResults();
    },
    chosenRank: () => chosen,
    isTrial: () => Boolean(trial),
    isBusy: () => busy,
    clearRecognitionIssues: () => {
      recognitionIssues.clear();
      renderBoard();
    },
    validate: () => validate(),
    legalMoves: () => {
      const b = createBoard(trial ? trial.actual : game);
      try {
        return b.legalMoves().trim().split(/\s+/).filter(Boolean);
      } finally {
        b.delete();
      }
    },
    gameOver: () => {
      const b = createBoard(trial ? trial.actual : game);
      try {
        const over = b.isGameOver(true);
        return { over, result: over ? b.result(true) : '' };
      } finally {
        b.delete();
      }
    },
    move: m => {
      if (trial) {
        game = clone(trial.actual);
        trial = null;
      }
      snapshot();
      resetResults();
      applyMove(m);
      mode = 'play';
      persist();
      render();
    },
    syncMoves: match => {
      const next = reconcileTrackedPosition(rules, trial ? trial.actual : game, match);
      snapshot();
      resetResults();
      trial = null;
      game = next;
      lastMove = splitMove(match.moves.at(-1));
      selected = null;
      mode = 'play';
      updateRules();
      persist();
      render();
    },
    enterTrial: (candidate, n = 1) => enterTrial(candidate, n),
    analyze: async () => {
      if (trial) return false;
      resetResults();
      return analyze({ forceMulti: true });
    },
    analyzeManual: async () => {
      if (busy) {
        resetResults();
        return false;
      }
      resetResults();
      return analyze({ forceMulti: true });
    },
    stop: () => resetResults(),
    resetEngine: () => {
      resetResults();
      engine.reset();
      engineMode = null;
      engineFailed = false;
      $('#engine-status').textContent = '引擎已切换，下次分析自动启用';
    },
    subscribe: listener => {
      analysisListeners.add(listener);
      return () => analysisListeners.delete(listener);
    },
    ready: window.rulesReady,
  };
  import('./desktop-controller.js')
    .then(({ mountDesktop }) => mountDesktop(bridge))
    .catch(e => {
      toast('桌面读取组件未启动：' + e.message);
      console.error(e);
    });
}
