import { describeMove, makeArrow, maskArrowFingerprints, createGridMapper } from './arrow-geometry.js';
import { cleanCapture, waitForCaptureFrame } from './desktop-capture.js';
import { recognizeBoard as recognizeOCR, fingerprints, releaseRecognition, learnBoard, clearLearnedPieces } from './vision.js';
import {
  matchRecognizedMoves,
  createObservationGate,
  createProbabilitySmoother,
  buildPonderCache,
  inferValidSide,
} from './model-tracking.js';
import { recognizeModelBoard, detectModelBoards, modelAvailable } from './vision-model.js';
import { boardDifference, stableFrame, inferMove, criticalHint } from './vision-core.js';
import { START_FEN, readFen, splitMove, chineseMove, lineNotation, writeFen, opposite, square, placementErrors } from './domain.js';

const recognizeBoard = (source, points, options) =>
  modelAvailable() ? recognizeModelBoard(source, points, options) : recognizeOCR(source, points, options);
const $ = s => document.querySelector(s);
const delay = ms => new Promise(r => setTimeout(r, ms));
const START_PLACEMENT = START_FEN.split(' ')[0];

export async function mountDesktop(chess) {
  const api = window.desktopAPI;
  document.body.classList.add('desktop-mode');
  document.title = '象棋屏幕助手';
  if (!document.querySelector('link[href="/desktop.css"]')) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/desktop.css';
    document.head.append(css);
  }

  // Desktop-specific concise help instructions.
  const helpContent = $('#help-content');
  if (helpContent) {
    helpContent.innerHTML = `
      <ol>
        <li>点击左上角 <strong>读屏跟踪</strong> 后切回你的象棋窗口，软件会在后台自动寻找、识别并锁定棋盘，弹出置顶小窗与绿色走法箭头，无需手动框选。</li>
        <li>若有多块显示器或需捕获单个窗口，可点击 <strong>读屏跟踪</strong> 旁边的 <strong>▾</strong> 选择目标来源。</li>
        <li>直接在棋盘上点击或拖拽即可走棋推演并自动分析；棋盘上方提供 <strong>撤销</strong>、<strong>翻转</strong> 与 <strong>摆子</strong> 快捷操作。</li>
        <li>点击右侧的 <strong>引擎与思考设置</strong> 按钮，可调整思考时间、线程、一键挂载外部 <strong>Pikafish</strong> 原生引擎，或管理 FEN / 已存局面。</li>
        <li>全局快捷键 <strong>Ctrl / ⌘ + Shift + X</strong> 可随时暂停或继续屏幕跟踪。</li>
      </ol>
      <p>内置原生 C++ 引擎（Fairy-Stockfish + CC0 象棋神经网络）与专用视觉模型，全程本机计算，不上传任何画面。</p>
      <p class="subtle">软件仅提供局面分析提示，不代替点击棋子。请遵守各对弈平台规则。</p>
    `;
  }

  const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);

  // 1. Unified 46px Native Integrated Topbar (screen tracking + quiet mini toggle + help)
  const topbar = document.createElement('header');
  topbar.className = 'desktop-topbar' + (isMac ? '' : ' non-mac');
  topbar.dataset.state = 'idle';
  topbar.innerHTML = `
    <div class="topbar-left">
      <div id="capture-start-group" class="topbar-split">
        <button id="capture-start" class="primary">读屏跟踪</button>
        <button id="capture-pick-source" class="primary" title="选择特定显示器或窗口" aria-label="选择屏幕来源">▾</button>
      </div>
      <span id="topbar-status-pill" class="topbar-status-pill" hidden>
        <span class="topbar-dot"></span>
        <span id="capture-state">未开始</span>
      </span>
      <button id="capture-pause" hidden>暂停</button>
      <button id="capture-stop" hidden>结束</button>
      <button id="capture-mini" class="topbar-quiet" aria-pressed="false" title="手动显示或隐藏置顶局势小窗">显示小窗</button>
    </div>
    <div class="topbar-right">
      <button id="topbar-help" class="topbar-icon-btn" aria-label="使用说明" title="使用说明与开源许可">?</button>
    </div>
  `;
  document.querySelector('.workspace').before(topbar);

  // Board-local quick action bar right above the chessboard
  const boardBar = document.createElement('div');
  boardBar.className = 'board-stage-bar';
  boardBar.innerHTML = `
    <span id="board-stage-hint" class="board-stage-hint"></span>
    <div class="board-stage-actions">
      <button id="board-undo" title="撤销上一步" disabled>撤销</button>
      <button id="board-flip" title="翻转棋盘视角">翻转</button>
      <button id="board-edit" aria-pressed="false" title="展开棋子托盘，自由摆局或修正棋子">摆子</button>
    </div>
  `;
  document.querySelector('.board-wrap').before(boardBar);

  // Confirmation banner (only shown when recognition has missing/uncertain pieces)
  const confirmBar = document.createElement('div');
  confirmBar.id = 'capture-confirm';
  confirmBar.className = 'desktop-confirm';
  confirmBar.hidden = true;
  confirmBar.innerHTML = `
    <span id="capture-confirm-text">识别存在待核对位置，请微调棋子并确认轮到哪方走。</span>
    <label class="capture-learn" hidden><input id="capture-learn" type="checkbox" checked disabled>记住字形</label>
    <button id="capture-accept" class="primary">确认并继续跟踪</button>
  `;
  document.querySelector('.board-panel').prepend(confirmBar);

  // Enhance inline board editor tray with compact quick actions
  const trayActions = $('.tray-actions');
  if (trayActions) {
    const startBtn = document.createElement('button');
    startBtn.textContent = '初始局';
    startBtn.onclick = () => $('#start-btn').click();
    const clearBtn = document.createElement('button');
    clearBtn.textContent = '清空';
    clearBtn.onclick = () => $('#clear-btn').click();
    const doneBtn = document.createElement('button');
    doneBtn.className = 'primary';
    doneBtn.textContent = '完成';
    doneBtn.onclick = () => toggleEditBoard(false);
    trayActions.prepend(startBtn, clearBtn);
    trayActions.append(doneBtn);
  }

  // 2. Unified Editorial Right Analysis Rail (decluttered, no trial mode, single explicit engine/settings control)
  const rail = document.createElement('div');
  rail.className = 'studio-rail';
  rail.innerHTML = `
    <div class="rail-top">
      <div class="rail-side-bar">
        <div class="side-seg" role="group" aria-label="我执哪方">
          <button data-my-side="w" aria-pressed="true">我执红</button>
          <button data-my-side="b" aria-pressed="false">我执黑</button>
        </div>
        <button id="rail-turn-switch" class="turn-switch-btn" data-turn-side="w" title="点击切换当前先走方">红方走</button>
      </div>
      <div class="desktop-eval-bar" aria-label="红黑局势条">
        <div class="desktop-eval-track"><div id="rail-eval-fill" class="desktop-eval-fill" style="width:50%"></div></div>
        <span id="rail-eval-badge" class="desktop-eval-badge">均势</span>
      </div>
      <div class="rail-eval-sub">
        <span id="rail-eval-text">等待分析</span>
        <span id="rail-engine-tag"></span>
      </div>
    </div>
    <div class="rail-hero">
      <div id="rail-hero-label" class="hero-turn-label">红方走</div>
      <div id="rail-hero-move" class="hero-move">—</div>
      <div id="rail-hero-instruction" class="hero-instruction" hidden></div>
      <div id="rail-hero-threat" class="hero-threat" hidden></div>
      <div id="rail-hero-hint" class="hero-hint" data-level="pending">点击棋盘走棋，或点左上角「读屏跟踪」。</div>
      <div id="rail-hero-actions" class="hero-actions">
        <button id="rail-analyze-btn" class="primary">立即分析</button>
      </div>
    </div>
    <div class="rail-engine-wrap">
      <button id="rail-engine-summary" class="rail-engine-card" title="点击调整思考时间、计算线程或挂载外部引擎（如 Pikafish）">
        <span class="engine-card-main">
          <span class="engine-card-icon" aria-hidden="true">⚙</span>
          <span id="rail-engine-text">内置 Fairy-Stockfish · 3秒 · 2线程</span>
        </span>
        <span class="engine-card-action">设置 ▸</span>
      </button>
    </div>
    <div class="rail-candidates">
      <div class="rail-section-head">
        <span class="rail-section-title">候选着法</span>
        <span class="rail-section-tip">点击切换箭头</span>
      </div>
      <div id="rail-cand-empty" class="rail-empty-hint">
        分析完成后显示前 3 个推荐着法与后续参考；点击候选卡片可切换棋盘箭头。
      </div>
      <div id="rail-cand-list" class="rail-cand-list" hidden></div>
    </div>
  `;
  const analysisPanel = document.querySelector('.analysis-panel');
  const validationEl = $('#validation');
  analysisPanel.prepend(rail);
  rail.querySelector('.rail-hero').after(validationEl);

  // 3. Unified Compact Settings Dialog (Time, Threads, Native/External Pikafish, Capture Rate, FEN, Library)
  const settingsDialog = document.createElement('dialog');
  settingsDialog.id = 'desktop-settings-dialog';
  settingsDialog.className = 'settings-dialog';
  settingsDialog.innerHTML = `
    <form method="dialog" class="dialog-heading"><h2>设置与引擎</h2><button aria-label="关闭">×</button></form>
    <div class="settings-group">
      <div class="settings-row"><span>思考时间</span><span id="settings-time-slot"></span></div>
      <div class="settings-row"><span>计算线程</span><span id="settings-threads-slot"></span></div>
      <div class="settings-row"><span>屏幕检查频率</span>
        <select id="capture-rate">
          <option value="450">标准（约 2 次/秒）</option>
          <option value="900">节能（约 1 次/秒）</option>
          <option value="250">极速（4 次/秒）</option>
        </select>
      </div>
    </div>
    <div class="settings-group">
      <div class="native-engine-header">
        <strong>本地原生引擎</strong>
        <span id="native-engine-badge" class="subtle">检测中…</span>
      </div>
      <div id="native-engine-note" class="subtle">默认使用内置原生 Fairy-Stockfish；也可一键挂载外部 Pikafish（仅运行单个引擎，不额外占内存）。</div>
      <div class="settings-btn-row">
        <button id="native-engine-pick" type="button">挂载外部引擎（如 Pikafish）</button>
        <button id="native-engine-nnue" type="button" hidden>选择权重 (.nnue)</button>
        <button id="native-engine-builtin" type="button" hidden>切回内置原生引擎</button>
      </div>
    </div>
    <div class="settings-group">
      <div class="native-engine-header"><strong>局面与屏幕校准</strong></div>
      <div class="settings-btn-row">
        <button id="settings-fen" type="button">导入 / 导出 FEN</button>
        <button id="settings-save" type="button">保存当前局面</button>
        <button id="settings-library" type="button">已存局面</button>
        <button id="settings-recalibrate" type="button" hidden>手动框选棋盘</button>
      </div>
    </div>
  `;
  document.body.append(settingsDialog);
  $('#settings-time-slot').append($('#time-select'));
  $('#settings-threads-slot').append($('#threads-select'));

  // 4. Screen Source & Manual Fallback Calibration Dialog (only shown when needed)
  const dialog = document.createElement('dialog');
  dialog.className = 'screen-dialog';
  dialog.innerHTML = `
    <form method="dialog" class="dialog-heading"><h2 id="capture-dialog-title">选择读取来源</h2><button aria-label="关闭">×</button></form>
    <p id="capture-instruction">选择显示器或棋局窗口后，切回游戏界面将自动寻找并锁定棋盘。</p>
    <div id="capture-permission" class="capture-permission" hidden>
      <span>Mac 屏幕录制权限未开启。允许“象棋屏幕助手”后，退出并重新打开应用。</span>
      <button id="capture-settings">打开屏幕录制设置</button>
    </div>
    <div id="capture-source-tabs" class="source-tabs">
      <button id="capture-displays" aria-pressed="true">显示器 · 推荐</button>
      <button id="capture-windows" aria-pressed="false">单个窗口</button>
    </div>
    <div id="capture-sources" class="screen-sources"></div>
    <div id="capture-calibration" hidden>
      <canvas id="capture-canvas" class="screen-preview" aria-label="标记左上和右下棋盘交叉点"></canvas>
      <div class="capture-tools">
        <button id="capture-auto">自动寻找棋盘</button>
        <button id="capture-first" aria-pressed="true">标记左上交叉点</button>
        <button id="capture-last" aria-pressed="false">标记右下交叉点</button>
        <label><input id="capture-flip" type="checkbox">红方在上</label>
        <button id="capture-refresh">刷新画面</button>
        <button id="capture-recognize" class="primary" disabled>识别棋子</button>
      </div>
    </div>
    <div id="capture-progress" class="capture-progress" aria-live="polite"></div>
  `;
  document.body.append(dialog);

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  const frame = document.createElement('canvas');
  const calibration = document.createElement('canvas');
  const preview = $('#capture-canvas');
  const pctx = preview.getContext('2d');

  let modelCorners = null;
  let frameStamp = 0;
  let analysisPendingFen = null;
  let lastObservation = null;
  let stream = null;
  let source = null;
  let points = [];
  let corner = 0;
  let candidates = [];
  let state = 'idle';
  let baseline = null;
  let previous = null;
  let stableCount = 0;
  let misses = 0;
  let token = 0;
  let recognizing = false;
  let mutating = false;
  let dirty = false;
  let lastGood = null;
  let timer = null;
  let detectWorker = null;
  let detectionId = 0;
  const detectorWaiters = new Map();
  let lastDetection = 0;
  let unavailableAt = 0;
  let accepting = false;
  let sourceKind = 'screen';
  let sourceList = [];
  let lastVideoTime = -1;
  let lastVideoAt = 0;
  let lastClean = 0;
  let lastAnalysisSummary = null;
  let lastAnalysisFen = null;
  let lastAnalysisResults = null;
  let lastSemantic = 0;
  let manualSidePinned = false;
  let activeEngineShort = '原生';
  let activeEngineLabel = '内置原生 Fairy-Stockfish';
  let mySideValue = 'w';
  let arrowEnabled = true;
  let lastSourceId = '';
  let autoLockCandidate = null;
  let autoLocateStartedAt = 0;
  let autoLocateBadSince = 0;

  const liveDebug = new URLSearchParams(location.search).has('liveDebug');
  const trace = (event, data = {}) => {
    if (liveDebug) api.trace({ event, ...data }).catch(() => {});
  };

  try {
    const saved = JSON.parse(localStorage.getItem('xq-desktop-options') || 'null');
    if (saved?.side === 'b') mySideValue = 'b';
    if (['250', '450', '500', '900', '1000'].includes(saved?.rate)) {
      const normalized = saved.rate === '500' ? '450' : saved.rate === '1000' ? '900' : saved.rate;
      $('#capture-rate').value = normalized;
    }
    if (typeof saved?.arrowEnabled === 'boolean') arrowEnabled = saved.arrowEnabled;
    if (typeof saved?.lastSourceId === 'string') lastSourceId = saved.lastSourceId;
  } catch {}

  const mySide = () => mySideValue;
  const saveOptions = () =>
    localStorage.setItem(
      'xq-desktop-options',
      JSON.stringify({ side: mySideValue, rate: $('#capture-rate').value, arrowEnabled, lastSourceId })
    );

  function renderMySideUI() {
    for (const btn of document.querySelectorAll('[data-my-side]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.mySide === mySideValue));
    }
  }
  renderMySideUI();

  function updateEngineFooter() {
    const sec = Math.round(Number($('#time-select').value) / 1000) || 3;
    const threads = Number($('#threads-select').value) || 2;
    const shortName = activeEngineLabel.replace(/^内置原生\s*/, '内置 ');
    $('#rail-engine-text').textContent = `${shortName} · ${sec}秒 · ${threads}线程`;
  }

  const fileBase = p => (p ? p.split(/[/\\]/).pop() : '');
  async function refreshEngineBox(feedback = '') {
    if (!api.engineConfig) return;
    const cfg = await api.engineConfig();
    const isExt = cfg.mode === 'external';
    activeEngineShort = isExt
      ? (cfg.engineName || fileBase(cfg.binaryPath)).split(/\s+/)[0].slice(0, 12)
      : cfg.builtinAvailable
        ? '原生'
        : 'WASM';
    activeEngineLabel = isExt
      ? `外部 ${cfg.engineName || fileBase(cfg.binaryPath)}`
      : cfg.builtinAvailable
        ? '内置原生 Fairy-Stockfish'
        : 'WASM 引擎';
    $('#native-engine-badge').textContent = activeEngineLabel;
    $('#native-engine-nnue').hidden = !isExt;
    $('#native-engine-builtin').hidden = !isExt || !cfg.builtinAvailable;
    if (feedback) {
      $('#native-engine-note').textContent = feedback;
    } else if (isExt) {
      const net = cfg.evalFile ? ` · 权重 ${fileBase(cfg.evalFile)}` : '';
      $('#native-engine-note').textContent = `已挂载 ${fileBase(cfg.binaryPath)}${net}（内置引擎已停用）`;
    } else if (cfg.builtinAvailable) {
      $('#native-engine-note').textContent = '默认使用内置原生 Fairy-Stockfish + CC0 权重；也可点下方一键挂载外部 Pikafish。';
    } else {
      $('#native-engine-note').textContent = '当前平台使用 WASM 引擎；也可挂载本机原生 UCI 象棋引擎。';
    }
    updateEngineFooter();
  }
  refreshEngineBox().catch(() => {});

  const renderMiniState = value => {
    const button = $('#capture-mini');
    button.textContent = value.visible ? '隐藏小窗' : '显示小窗';
    button.setAttribute('aria-pressed', String(value.visible));
  };
  api.onMiniState(renderMiniState);
  renderMiniState(await api.getMiniState());

  const observationGate = createObservationGate();
  const probSmoother = createProbabilitySmoother(0.62);
  let ponderCache = new Map();
  let overlayAnnotation = null;
  let lastTrackedMove = '';
  let currentSummary = {
    status: '未开始',
    move: '—',
    evaluation: '等待分析',
    hint: '点击棋盘走棋，或点左上角「读屏跟踪」',
    level: 'pending',
    opponentThreat: '',
    evalPercent: 50,
    evalBadge: '均势',
    pvText: '',
    altMove: '',
    engineTag: '',
    arrowEnabled,
  };

  const sideName = side => (side === 'w' ? '红方' : '黑方');

  function evalBarMetrics(best, side) {
    if (!best || best.unscored) return { evalPercent: 50, evalBadge: '—' };
    if (best.scoreType === 'mate') {
      if (best.score === 0) {
        return { evalPercent: side === 'w' ? 4 : 96, evalBadge: side === 'w' ? '红被杀' : '黑被杀' };
      }
      const winner = best.score > 0 ? side : opposite(side);
      return { evalPercent: winner === 'w' ? 96 : 4, evalBadge: winner === 'w' ? '红将杀' : '黑将杀' };
    }
    const red = side === 'w' ? best.score : -best.score;
    const pct = Math.max(6, Math.min(94, Math.round(50 + 44 * Math.tanh(red / 420))));
    const badge = Math.abs(red) < 25 ? '均势' : (red > 0 ? '+' : '') + (red / 100).toFixed(2);
    return { evalPercent: pct, evalBadge: badge };
  }

  function renderTurnAndRail() {
    const pos = chess.displayPosition();
    const side = pos.side;
    const isLive = state === 'tracking' && !dirty;
    const ours = side === mySide();

    const turnBtn = $('#rail-turn-switch');
    turnBtn.dataset.turnSide = side;
    turnBtn.textContent = side === 'w' ? '红方走' : '黑方走';
    turnBtn.disabled = false;

    const undoEl = $('#board-undo');
    if (undoEl) undoEl.disabled = $('#undo-btn').disabled || ['tracking', 'locating', 'waiting', 'recovering'].includes(state);

    const turnLabel = isLive
      ? (ours ? '轮到我方 · ' : '等待对方 · ') + sideName(side)
      : state === 'locating'
        ? '自动寻找棋盘中…'
        : state === 'confirm'
          ? '核对棋盘与先走方'
          : sideName(side) + '走';

    currentSummary = {
      ...currentSummary,
      turn: isLive ? (ours ? '轮到我方 · ' : '等待对方 · ') + sideName(side) : state === 'locating' ? '寻盘中' : state === 'confirm' ? '核对先走方' : '等待棋盘同步',
      turnSide: isLive ? side : '',
      mySide: mySide(),
      lastMove: lastTrackedMove,
    };

    document.body.dataset.tracking = String(['tracking', 'locating', 'waiting', 'recovering'].includes(state));
    document.body.dataset.turn = isLive ? (ours ? 'ours' : 'opponent') : 'ours';

    $('#rail-eval-fill').style.width = `${currentSummary.evalPercent ?? 50}%`;
    $('#rail-eval-badge').textContent = currentSummary.evalBadge || '均势';
    $('#rail-eval-text').textContent = currentSummary.evaluation || '等待分析';
    $('#rail-engine-tag').textContent = currentSummary.engineTag || '';

    $('#rail-hero-label').textContent = lastTrackedMove && isLive ? `${turnLabel} · ${lastTrackedMove}` : turnLabel;
    $('#rail-hero-move').textContent = currentSummary.move || '—';

    const instr = $('#rail-hero-instruction');
    const instrText = currentSummary.instruction || '';
    instr.hidden = !instrText;
    instr.textContent = instrText;

    const threat = $('#rail-hero-threat');
    threat.hidden = !currentSummary.opponentThreat;
    threat.textContent = currentSummary.opponentThreat || '';

    const hintEl = $('#rail-hero-hint');
    const rawHint = currentSummary.hint || '';
    hintEl.textContent = rawHint;
    hintEl.hidden = !rawHint;
    hintEl.dataset.level = currentSummary.level || 'pending';

    const analyzeBtn = $('#rail-analyze-btn');
    const trackingActive = ['tracking', 'locating', 'waiting', 'recovering'].includes(state);
    analyzeBtn.hidden = trackingActive;
    $('#rail-hero-actions').hidden = trackingActive;
    analyzeBtn.textContent = chess.isBusy() ? '停止分析' : '立即分析';
  }

  function renderRailCandidates(results, board, side) {
    const empty = $('#rail-cand-empty');
    const list = $('#rail-cand-list');
    list.replaceChildren();
    const seen = new Set();
    const ranked = (results || [])
      .slice()
      .sort((a, b) => a.rank - b.rank)
      .filter(r => {
        if (!r.pv?.length || seen.has(r.pv[0])) return false;
        seen.add(r.pv[0]);
        return true;
      });

    const hasMain = ranked.length > 0;
    empty.hidden = hasMain;
    list.hidden = !hasMain;

    const chosenRank = chess.chosenRank();
    ranked.slice(0, 3).forEach((r, idx) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'rail-cand' + (r.rank === chosenRank ? ' active' : '');
      const head = document.createElement('div');
      head.className = 'rail-cand-head';
      const moveEl = document.createElement('span');
      moveEl.className = 'rail-cand-move';
      moveEl.textContent = `${idx + 1}. ${chineseMove(board, r.pv[0])}`;
      const scoreEl = document.createElement('span');
      scoreEl.className = 'rail-cand-score';
      if (r.scoreType === 'mate') {
        scoreEl.textContent = (r.score > 0 ? '将杀' : '被杀') + ` · 深度 ${r.depth}`;
      } else {
        const red = side === 'w' ? r.score : -r.score;
        scoreEl.textContent = `${red > 0 ? '+' : ''}${(red / 100).toFixed(2)} · 深度 ${r.depth}`;
      }
      head.append(moveEl, scoreEl);

      const steps = lineNotation(board, r.pv.slice(0, 4));
      const pvText = document.createElement('div');
      pvText.className = 'rail-cand-pv-text';
      pvText.textContent = steps.length > 1 ? '接：' + steps.join(' → ') : '单步推荐';

      card.append(head, pvText);
      card.onclick = () => {
        chess.selectCandidate(r.rank);
        for (const el of list.children) el.classList.remove('active');
        card.classList.add('active');
      };
      list.append(card);
    });
  }

  const publish = patch => {
    currentSummary = { ...currentSummary, arrowEnabled, ...patch };
    renderTurnAndRail();
    const posted = { ...currentSummary, arrow: arrowEnabled ? currentSummary.arrow : null, arrowEnabled };
    trace('summary', { status: posted.status, move: posted.move, arrow: posted.arrow, evaluation: posted.evaluation });
    api
      .updateSummary(posted)
      .then(result => {
        if (currentSummary.move === posted.move && currentSummary.status === posted.status) {
          overlayAnnotation = result?.arrowVisible ? posted.arrow : null;
        }
      })
      .catch(() => {
        overlayAnnotation = null;
      });
  };

  function syncSideFromFlip(flip) {
    if (manualSidePinned) return;
    const expected = flip ? 'b' : 'w';
    if (mySideValue !== expected) {
      mySideValue = expected;
      renderMySideUI();
      saveOptions();
    }
    chess.setFlipped(flip);
    renderTurnAndRail();
  }

  function toggleEditBoard(force) {
    const next = typeof force === 'boolean' ? force : !document.body.classList.contains('editing-board');
    if (next && ['tracking', 'locating', 'waiting', 'recovering'].includes(state)) {
      pause();
    }
    if (!next) {
      if (!chess.setMode('play')) return;
      document.body.classList.remove('editing-board');
      $('#board-edit').setAttribute('aria-pressed', 'false');
      $('#board-stage-hint').textContent = '';
      if (state === 'idle' || state === 'paused') {
        requestManualAnalysis();
      }
      return;
    }
    chess.setMode('edit');
    document.body.classList.add('editing-board');
    $('#board-edit').setAttribute('aria-pressed', 'true');
    $('#board-stage-hint').textContent = '摆子模式：点下方棋子后点击棋盘放置';
  }

  function applyMatch(match) {
    const before = chess.position();
    chess.syncMoves(match);
    observationGate.reset();
    probSmoother.reset();
    lastTrackedMove =
      match.moves.length === 1
        ? sideName(match.startSide) + '刚走 ' + chineseMove(before.board, match.moves[0])
        : '已跟进连续两步';
    if (match.correctedTurn) lastTrackedMove += ' · 已自动校正行棋方';
  }

  const setState = (next, text) => {
    trace('state', { next, text });
    state = next;
    topbar.dataset.state = next;
    const names = {
      idle: '未开始',
      selecting: '选择来源',
      locating: '寻盘中',
      calibration: '框选棋盘',
      recognizing: '识别中',
      confirm: '待核对',
      tracking: '跟踪中',
      paused: '已暂停',
      lost: '待重新确认',
      recovering: '等候棋盘',
      waiting: '等候棋盘',
    };
    $('#capture-state').textContent = names[next] || next;
    document.body.dataset.captureState = next;
    document.body.classList.toggle('desktop-review', ['confirm', 'lost'].includes(next));

    const idleOrSelecting = ['idle', 'selecting'].includes(next);
    $('#capture-start-group').hidden = !idleOrSelecting;
    $('#topbar-status-pill').hidden = idleOrSelecting;
    $('#capture-pause').hidden = idleOrSelecting;
    $('#capture-stop').hidden = idleOrSelecting;
    $('#settings-recalibrate').hidden = !stream;

    $('#capture-pause').disabled = !['tracking', 'locating', 'paused', 'lost', 'recovering', 'waiting'].includes(next);
    $('#capture-pause').textContent = ['tracking', 'locating', 'waiting', 'recovering'].includes(next) ? '暂停' : '继续';

    publish({
      status: names[next] || next,
      arrow: next === 'tracking' && !dirty ? currentSummary.arrow : null,
      detail: text || '',
    });
  };

  function invalidate(text) {
    dirty = true;
    analysisPendingFen = null;
    chess.stop();
    overlayAnnotation = null;
    publish({
      arrow: null,
      instruction: '',
      fromText: '',
      toText: '',
      opponentThreat: '',
      pvText: '',
      altMove: '',
      move: '—',
      evaluation: '等待确认当前画面',
      hint: text,
      level: 'pending',
    });
  }

  function resetTrack() {
    observationGate.reset();
    probSmoother.reset();
    ponderCache = new Map();
    autoLockCandidate = null;
    autoLocateStartedAt = 0;
    autoLocateBadSince = 0;
    lastSemantic = 0;
    lastTrackedMove = '';
    modelCorners = null;
    $('#capture-learn').disabled = true;
    baseline = null;
    previous = null;
    stableCount = 0;
    misses = 0;
    lastGood = null;
    unavailableAt = 0;
    lastVideoTime = -1;
    lastVideoAt = 0;
    lastClean = 0;
    lastAnalysisSummary = null;
    lastAnalysisFen = null;
    lastAnalysisResults = null;
  }

  async function stop() {
    token++;
    clearTimeout(timer);
    timer = null;
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    video.srcObject = null;
    source = null;
    resetTrack();
    points = [];
    $('#capture-confirm').hidden = true;
    invalidate('点左上角「读屏跟踪」自动读取屏幕，或直接走棋分析');
    setState('idle', '');
    if (!recognizing) await releaseRecognition();
  }

  function grab() {
    if (!video.videoWidth || video.readyState < 2) throw Error('还没有收到屏幕画面，请重试');
    if (frame.width !== video.videoWidth || frame.height !== video.videoHeight) {
      frame.width = video.videoWidth;
      frame.height = video.videoHeight;
    }
    frame.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0);
    frameStamp = video.currentTime;
    return frame;
  }

  async function cleanFrame() {
    const id = token;
    let hold;
    lastClean = performance.now();
    try {
      hold = await api.prepareFrame();
      if (!(await waitForCaptureFrame(video)) || id !== token) return false;
      grab();
      if (modelAvailable()) return true;
      return await cleanCapture(api, source.id, frame, () => id !== token);
    } catch {
      return false;
    } finally {
      if (hold !== undefined) await api.restoreFrame(hold);
    }
  }

  async function freshCalibration(hide = false) {
    let hold;
    try {
      if (hide) {
        hold = await api.prepareFrame();
        await delay(450);
      }
      grab();
      calibration.width = frame.width;
      calibration.height = frame.height;
      calibration.getContext('2d').drawImage(frame, 0, 0);
    } finally {
      if (hold !== undefined) await api.restoreFrame(hold);
    }
    draw();
  }

  function layout() {
    const [a, b] = points;
    const dx = (b.x - a.x) / 8;
    const dy = (b.y - a.y) / 9;
    const x = Math.max(0, a.x - dx / 2);
    const y = Math.max(0, a.y - dy / 2);
    const right = Math.min(calibration.width, b.x + dx / 2);
    const bottom = Math.min(calibration.height, b.y + dy / 2);
    return {
      sourceId: source.id,
      board: {
        x: x / calibration.width,
        y: y / calibration.height,
        width: (right - x) / calibration.width,
        height: (bottom - y) / calibration.height,
      },
    };
  }

  function draw() {
    preview.width = calibration.width;
    preview.height = calibration.height;
    pctx.drawImage(calibration, 0, 0);
    const line = Math.max(2, preview.width / 500);
    pctx.lineWidth = line;
    if (points.length === 2) {
      const grid = createGridMapper(points, modelCorners);
      pctx.strokeStyle = '#1d8a68';
      pctx.beginPath();
      for (let x = 0; x < 9; x++) {
        const [sx, sy] = grid.point(x, 0);
        const [ex, ey] = grid.point(x, 9);
        pctx.moveTo(sx, sy);
        pctx.lineTo(ex, ey);
      }
      for (let y = 0; y < 10; y++) {
        const [sx, sy] = grid.point(0, y);
        const [ex, ey] = grid.point(8, y);
        pctx.moveTo(sx, sy);
        pctx.lineTo(ex, ey);
      }
      pctx.stroke();
    } else {
      for (const [c, i] of candidates.map((c, i) => [c, i])) {
        pctx.strokeStyle = '#1d8a68';
        pctx.strokeRect(c.x, c.y, c.right - c.x, c.bottom - c.y);
        pctx.fillStyle = '#1d8a68';
        pctx.font = `${Math.max(18, preview.width / 60)}px sans-serif`;
        pctx.fillText('棋盘 ' + (i + 1), c.x, c.y - 8);
      }
    }
    for (const [i, p] of points.entries()) {
      pctx.fillStyle = i ? '#b2281e' : '#1d5747';
      pctx.beginPath();
      pctx.arc(p.x, p.y, Math.max(5, preview.width / 150), 0, Math.PI * 2);
      pctx.fill();
    }
    $('#capture-recognize').disabled = points.length !== 2 || recognizing;
  }

  function chooseCorner(n) {
    corner = n;
    $('#capture-first').setAttribute('aria-pressed', n === 0);
    $('#capture-last').setAttribute('aria-pressed', n === 1);
  }

  function pick(c) {
    modelCorners = c.corners || null;
    if (c.model) {
      $('#capture-flip').checked = c.flip;
      syncSideFromFlip(c.flip);
    }
    points = [{ x: c.x, y: c.y }, { x: c.right, y: c.bottom }];
    candidates = [];
    draw();
    $('#capture-progress').textContent = '绿线应与棋盘交叉点重合，点击“识别棋子”即可。';
  }

  function workerDetection(image) {
    if (!detectWorker) {
      detectWorker = new Worker('/board-detection-worker.js', { type: 'module' });
      detectWorker.onmessage = ({ data }) => {
        const task = detectorWaiters.get(data.id);
        if (task) {
          clearTimeout(task.timer);
          detectorWaiters.delete(data.id);
          if (data.error) task.reject(Error(data.error));
          else task.resolve(data.boards);
        }
      };
      detectWorker.onerror = () => {
        for (const task of detectorWaiters.values()) {
          clearTimeout(task.timer);
          task.reject(Error('自动定位组件未能运行，请手动标记角点'));
        }
        detectorWaiters.clear();
        detectWorker.terminate();
        detectWorker = null;
      };
    }
    return new Promise((resolve, reject) => {
      const id = ++detectionId;
      const t = setTimeout(() => {
        detectorWaiters.delete(id);
        reject(Error('定位超时，请手动框选棋盘'));
      }, 5000);
      detectorWaiters.set(id, { resolve, reject, timer: t });
      detectWorker.postMessage({ id, image }, [image.data.buffer]);
    });
  }

  async function findBoards(sourceFrame, mask = false) {
    if (modelAvailable()) return detectModelBoards(sourceFrame);
    const scale = Math.min(1, 1280 / sourceFrame.width, 1000 / sourceFrame.height);
    const small = document.createElement('canvas');
    small.width = Math.round(sourceFrame.width * scale);
    small.height = Math.round(sourceFrame.height * scale);
    const c = small.getContext('2d', { willReadFrequently: true });
    c.drawImage(sourceFrame, 0, 0, small.width, small.height);
    if (mask) {
      for (const r of await api.occlusions(source.id)) {
        c.fillStyle = '#eeeeee';
        c.fillRect(r.x * small.width, r.y * small.height, r.width * small.width, r.height * small.height);
      }
    }
    const boards = await workerDetection(c.getImageData(0, 0, small.width, small.height));
    return boards.map(b => ({
      x: b.x / scale,
      y: b.y / scale,
      right: b.right / scale,
      bottom: b.bottom / scale,
      score: b.score,
    }));
  }

  async function autoFind() {
    const id = token;
    $('#capture-auto').disabled = true;
    $('#capture-progress').textContent = '寻找九列十行的棋盘网格…';
    try {
      const found = await findBoards(calibration);
      if (id !== token) return;
      candidates = found;
      points = [];
      if (found.length === 1) pick(found[0]);
      else {
        draw();
        $('#capture-progress').textContent = found.length
          ? '找到多个棋盘，请点击一个框选区域。'
          : '没有找到清晰棋盘，请依次标记左上、右下交叉点。';
      }
    } catch (e) {
      $('#capture-progress').textContent = e.message;
    } finally {
      $('#capture-auto').disabled = false;
    }
  }

  // Manual calibration fallback (only used if auto-lock fails or user explicitly requests it)
  async function openCalibration() {
    if (!stream) return;
    const id = ++token;
    clearTimeout(timer);
    invalidate('手动框选棋盘');
    resetTrack();
    $('#capture-confirm').hidden = true;
    points = [];
    candidates = [];
    chooseCorner(0);
    $('#capture-source-tabs').hidden = true;
    $('#capture-permission').hidden = true;
    $('#capture-sources').hidden = true;
    $('#capture-calibration').hidden = false;
    $('#capture-dialog-title').textContent = '手动框选棋盘';
    $('#capture-instruction').textContent = '若自动识别不准确，可手动标记左上和右下交叉点。';
    await freshCalibration(true);
    if (id !== token) return;
    const found = await findBoards(calibration);
    if (id !== token) return;
    setState('calibration', '手动框选棋盘');
    await api.showMain();
    if (!dialog.open) dialog.showModal();
    candidates = found;
    if (found.length === 1) pick(found[0]);
    else {
      draw();
      $('#capture-progress').textContent = found.length ? '点击一个棋盘框选区域。' : '请依次标记左上、右下交叉点。';
    }
  }

  // Zero-friction silent auto-locate & auto-lock loop (no countdown, no forced pop-back!)
  async function autoLocateTick() {
    if (state !== 'locating') return;
    const id = token;
    try {
      grab();
      const found = await findBoards(frame, true);
      if (id !== token || state !== 'locating') return;
      if (found.length === 1 && modelAvailable()) {
        const box = found[0];
        const p = [{ x: box.x, y: box.y }, { x: box.right, y: box.bottom }];
        const result = await recognizeModelBoard(frame, p, {
          flip: box.flip,
          corners: box.corners,
          isCancelled: () => id !== token,
        });
        if (id !== token || state !== 'locating') return;
        const boardPlacement = writeFen(result.board, 'w').split(' ')[0];
        const isStart = boardPlacement === START_PLACEMENT;
        const rules = await chess.ready;
        if (id !== token || state !== 'locating') return;
        const sideCheck = inferValidSide(rules, result.board, isStart ? 'w' : mySide());
        const clean = result.missing.length === 0 && sideCheck.valid;

        if (clean) {
          autoLocateBadSince = 0;
          if (autoLockCandidate && autoLockCandidate.placement === boardPlacement && autoLockCandidate.stamp !== frameStamp) {
            // 2 consecutive consistent clean frames -> lock immediately!
            points = p;
            modelCorners = box.corners || null;
            $('#capture-flip').checked = Boolean(box.flip);
            syncSideFromFlip(Boolean(box.flip));
            calibration.width = frame.width;
            calibration.height = frame.height;
            calibration.getContext('2d').drawImage(frame, 0, 0);
            const initialSide = sideCheck.side;
            mutating = true;
            try {
              chess.setPosition({ board: result.board, side: initialSide }, { keepPlay: true });
            } finally {
              mutating = false;
            }
            probSmoother.reset(result.probs);
            observationGate.reset();
            baseline = fingerprints(frame, points, Boolean(box.flip), modelCorners);
            previous = baseline;
            lastGood = { width: frame.width, height: frame.height };
            dirty = false;
            misses = 0;
            unavailableAt = 0;
            autoLockCandidate = null;
            lastTrackedMove = isStart
              ? '已自动锁定开局'
              : sideCheck.inferred
                ? `已自动锁定棋盘（${sideName(initialSide)}正被将军）`
                : '已自动锁定棋盘（走一步自动校正先走方）';
            await api.startViewing(layout());
            setState('tracking', '已自动锁定 · ' + source.name);
            await requestAnalysis();
            schedule();
            return;
          }
          autoLockCandidate = { placement: boardPlacement, stamp: frameStamp };
          publish({ evaluation: '已发现棋盘，正在确认稳定…', hint: '保持画面半秒即自动开始' });
        } else {
          autoLockCandidate = null;
          if (!autoLocateBadSince) autoLocateBadSince = performance.now();
          if (performance.now() - autoLocateBadSince > 3500) {
            // Fall back to review on main window only when recognition genuinely has missing/invalid pieces
            points = p;
            modelCorners = box.corners || null;
            $('#capture-flip').checked = Boolean(box.flip);
            syncSideFromFlip(Boolean(box.flip));
            calibration.width = frame.width;
            calibration.height = frame.height;
            calibration.getContext('2d').drawImage(frame, 0, 0);
            mutating = true;
            try {
              chess.setPosition({ board: result.board, uncertain: result.uncertain, missing: result.missing, side: mySide() });
            } finally {
              mutating = false;
            }
            baseline = fingerprints(frame, points, Boolean(box.flip), modelCorners);
            $('#capture-confirm').hidden = false;
            $('#capture-confirm-text').textContent = `自动识别到 ${result.missing.length} 处缺子或冲突，请微调后点击确认。`;
            setState('confirm', '识别存在疑点，请微调棋盘');
            await api.showMain();
            return;
          }
        }
      } else {
        autoLockCandidate = null;
        autoLocateBadSince = 0;
      }
    } catch (e) {
      if (id === token) {
        invalidate(e.message);
        setState('lost', e.message);
        return;
      }
    }
    if (id === token && state === 'locating') {
      timer = setTimeout(autoLocateTick, 350);
    }
  }

  async function chooseSource(s, manualCalibrate = false) {
    const id = ++token;
    if (dialog.open) dialog.close();
    try {
      stream?.getTracks().forEach(t => t.stop());
      stream = null;
      await api.selectSource(s.id);
      const capture = await navigator.mediaDevices.getDisplayMedia({
        audio: false,
        video: { cursor: 'never', frameRate: { ideal: 4, max: 4 }, width: { ideal: 3840 }, height: { ideal: 2160 } },
      });
      if (id !== token) {
        capture.getTracks().forEach(t => t.stop());
        return;
      }
      stream = capture;
      source = s;
      if (s.id.startsWith('screen:')) {
        lastSourceId = s.id;
        saveOptions();
      }
      video.srcObject = capture;
      await video.play();
      capture.getVideoTracks()[0].addEventListener('ended', () => {
        if (stream === capture) stop();
      });

      if (manualCalibrate || !modelAvailable()) {
        await openCalibration();
        return;
      }
      // Seamless one-click auto-locate: hide main window, show floating overlay, silently find board!
      resetTrack();
      autoLocateStartedAt = performance.now();
      setState('locating', '请切回棋局窗口，正在自动识别棋盘…');
      publish({
        arrow: null,
        move: '—',
        evaluation: '正在寻找棋盘…',
        hint: '切回你的象棋窗口，识别到棋盘后自动锁定出箭',
        level: 'pending',
      });
      await api.hideMain();
      timer = setTimeout(autoLocateTick, 350);
    } catch (e) {
      await api.showMain();
      $('#capture-progress').textContent = '无法读取：' + e.message + '。Mac 请在屏幕录制设置中允许此应用，然后退出重开。';
      $('#capture-permission').hidden = false;
      setState('selecting', '请检查屏幕录制权限');
      if (!dialog.open) dialog.showModal();
    }
  }

  function renderSources() {
    for (const kind of ['screen', 'window']) {
      $('#capture-' + (kind === 'screen' ? 'displays' : 'windows')).setAttribute('aria-pressed', kind === sourceKind);
    }
    $('#capture-sources').replaceChildren();
    for (const s of sourceList.filter(s => s.id.startsWith(sourceKind + ':'))) {
      const b = document.createElement('button');
      b.className = 'screen-source';
      b.dataset.sourceId = s.id;
      const img = document.createElement('img');
      img.src = s.thumbnail;
      img.alt = '';
      const name = document.createElement('span');
      name.textContent = s.id.startsWith('screen:') ? '显示器 · ' + s.name : s.name;
      b.append(img, name);
      b.onclick = () => chooseSource(s, false);
      $('#capture-sources').append(b);
    }
    if (!$('#capture-sources').childElementCount) {
      $('#capture-progress').textContent =
        sourceKind === 'window' ? '没有可读取的窗口，全屏下棋请选择“显示器”。' : '没有可读取的显示器，请检查屏幕录制权限。';
    }
  }

  async function openSourcePicker() {
    if (recognizing) return;
    await stop();
    await api.showMain();
    setState('selecting', '选择显示器或窗口');
    sourceKind = 'screen';
    $('#capture-calibration').hidden = true;
    $('#capture-source-tabs').hidden = false;
    $('#capture-sources').hidden = false;
    $('#capture-permission').hidden = true;
    $('#capture-sources').replaceChildren();
    $('#capture-dialog-title').textContent = '选择读取来源';
    $('#capture-instruction').textContent = '选择后自动隐藏主窗口并静默寻盘，切回棋局即可直接出箭。';
    $('#capture-progress').textContent = '获取显示器和窗口…';
    if (!dialog.open) dialog.showModal();
    try {
      const { sources, permission } = await api.sources();
      sourceList = sources;
      $('#capture-permission').hidden = permission === 'granted';
      $('#capture-progress').textContent =
        permission === 'denied' ? '屏幕录制权限未开启，请在系统设置中允许并重启应用。' : '点击目标显示器或窗口即可开始。';
      renderSources();
    } catch (e) {
      $('#capture-progress').textContent = '无法列出来源：' + e.message;
    }
  }

  // One-click smart start: skips source picker when there's a single display or remembered display!
  async function startScreenAuto() {
    if (recognizing) return;
    await stop();
    try {
      const { sources, permission } = await api.sources();
      sourceList = sources;
      if (permission === 'denied') {
        await openSourcePicker();
        return;
      }
      const screens = sources.filter(s => s.id.startsWith('screen:'));
      const preferred =
        screens.find(s => s.id === lastSourceId) || (screens.length === 1 ? screens[0] : null);
      if (preferred) {
        await chooseSource(preferred, false);
        return;
      }
      await openSourcePicker();
    } catch {
      await openSourcePicker();
    }
  }

  async function recognize() {
    if (recognizing || points.length !== 2) return;
    const id = token;
    recognizing = true;
    setState('recognizing', '正在识别棋子…');
    $('#capture-recognize').disabled = true;
    try {
      const rules = await chess.ready;
      const result = await recognizeBoard(calibration, points, {
        flip: $('#capture-flip').checked,
        corners: modelCorners,
        isCancelled: () => id !== token,
        onProgress: text => ($('#capture-progress').textContent = text),
      });
      if (id !== token) return;
      const count = result.board.filter(Boolean).length;
      if (!count) throw Error('没有识别到棋子，请检查角点。');
      const sideCheck = inferValidSide(rules, result.board, chess.position().side);
      mutating = true;
      chess.setPosition({ board: result.board, uncertain: result.uncertain, missing: result.missing, side: sideCheck.side });
      mutating = false;
      baseline = fingerprints(calibration, points, $('#capture-flip').checked, modelCorners);
      dialog.close();
      if (!result.missing.length && sideCheck.valid) {
        await accept();
        return;
      }
      $('#capture-confirm').hidden = false;
      $('#capture-confirm-text').textContent = `识别到 ${count} 枚棋子，${result.missing.length} 处未识别。微调后点确认继续。`;
      setState('confirm', '核对棋盘');
    } catch (e) {
      if (id === token) {
        $('#capture-progress').textContent = e.message;
        setState('calibration', '识别未完成，可修正角点后重试。');
      }
    } finally {
      mutating = false;
      recognizing = false;
      draw();
      await releaseRecognition();
    }
  }

  async function accept() {
    if (accepting || !baseline || !stream) return;
    const errors = chess.validate();
    if (errors.length) {
      $('#capture-confirm-text').textContent = errors.join(' ');
      return;
    }
    if ($('#capture-learn').checked && !$('#capture-learn').disabled) {
      try {
        learnBoard(calibration, points, chess.position().board, { flip: $('#capture-flip').checked });
      } catch {}
    }
    $('#capture-learn').disabled = true;
    chess.clearRecognitionIssues();
    chess.setMode('play');
    document.body.classList.remove('editing-board');
    $('#board-edit').setAttribute('aria-pressed', 'false');
    $('#board-stage-hint').textContent = '';
    accepting = true;
    const id = ++token;
    clearTimeout(timer);
    dirty = true;
    chess.stop();
    $('#capture-confirm').hidden = true;
    observationGate.reset();
    probSmoother.reset();
    ponderCache = new Map();
    previous = null;
    stableCount = 0;
    misses = 0;
    setState('waiting', '请切回棋局，画面同步后自动开始。');
    publish({ move: '—', evaluation: '等待棋盘重新出现', hint: '切回棋局窗口即可，无需打开主窗口', level: 'pending' });
    try {
      await api.startViewing(layout());
      await delay(500);
      if (id === token) schedule();
    } catch (e) {
      $('#capture-confirm').hidden = false;
      $('#capture-confirm-text').textContent = e.message;
      setState('confirm', e.message);
      await api.showMain();
    } finally {
      accepting = false;
    }
  }

  async function handleNewGame(current) {
    mutating = true;
    try {
      chess.setPosition(readFen(START_FEN), { keepPlay: true });
    } finally {
      mutating = false;
    }
    observationGate.reset();
    probSmoother.reset();
    ponderCache = new Map();
    lastTrackedMove = '检测到新开局 · 已自动重置';
    if (current) {
      baseline = current;
      previous = current;
    }
    stableCount = 0;
    misses = 0;
    dirty = false;
    unavailableAt = 0;
    lastAnalysisSummary = null;
    lastAnalysisFen = null;
    lastAnalysisResults = null;
    syncSideFromFlip($('#capture-flip').checked);
    setState('tracking', '检测到新开局 · ' + source.name);
    await requestAnalysis();
  }

  async function waitForBoard() {
    const id = token;
    try {
      grab();
      if (frame.width !== calibration.width || frame.height !== calibration.height) {
        if (modelAvailable()) {
          setState('recovering', '画面尺寸变化，正在重新定位棋盘…');
          await relocate();
          return;
        }
        setState('lost', '显示器尺寸已变化，请重新读取。');
        return;
      }
      let current = modelAvailable() ? null : fingerprints(frame, points, $('#capture-flip').checked, modelCorners);
      if (modelAvailable()) {
        const rawResult = await recognizeModelBoard(frame, points, {
          flip: $('#capture-flip').checked,
          corners: modelCorners,
          isCancelled: () => id !== token,
        });
        const smoothed = probSmoother.update(rawResult, frameStamp);
        const match = matchRecognizedMoves(await chess.ready, chess.position(), smoothed, 6000, { tolerateNoise: true });
        if (id !== token) return;
        const confirmed = observationGate.observe(match, frameStamp);
        if (confirmed.state === 'pending') {
          publish({ hint: confirmed.reason });
          return;
        }
        lastSemantic = performance.now();
        if (match.state === 'new-game') {
          lastGood = { width: frame.width, height: frame.height };
          await handleNewGame(current);
          return;
        }
        if (['unchanged', 'move'].includes(match.state)) {
          mutating = true;
          try {
            if (match.moves.length) applyMatch(match);
          } finally {
            mutating = false;
          }
          probSmoother.reset(rawResult.probs);
          if (current) {
            baseline = current;
            previous = current;
          }
          stableCount = 0;
          lastGood = { width: frame.width, height: frame.height };
          dirty = false;
          misses = 0;
          unavailableAt = 0;
          setState('tracking', '正在跟踪 ' + source.name);
          await requestAnalysis();
          return;
        }
        if (!unavailableAt) unavailableAt = performance.now();
        if (performance.now() - unavailableAt > 3000) {
          setState('recovering', '等待原棋盘重新出现…');
          await relocate();
        }
        return;
      }
      if (!stableFrame(baseline, current, 6) && performance.now() - lastClean > 1500 && (await cleanFrame())) {
        current = fingerprints(frame, points, $('#capture-flip').checked, modelCorners);
      }
      if (id !== token) return;
      if (stableFrame(baseline, current, 6)) {
        baseline = current;
        previous = current;
        stableCount = 0;
        lastGood = { width: frame.width, height: frame.height };
        dirty = false;
        misses = 0;
        unavailableAt = 0;
        setState('tracking', '正在跟踪 ' + source.name);
        await requestAnalysis();
      } else {
        previous = current;
        if (!unavailableAt) unavailableAt = performance.now();
      }
    } catch (e) {
      if (id === token) {
        invalidate(e.message);
        setState('lost', e.message);
      }
    } finally {
      schedule();
    }
  }

  function applyPonderHit(cached) {
    const position = chess.position();
    const fen = writeFen(position.board, position.side);
    if (!cached || cached.fenAfter !== fen || position.side !== mySide()) return false;
    const flip = $('#capture-flip').checked;
    const bestNotation = chineseMove(position.board, cached.replyMove);
    const guide = describeMove(position.board, cached.replyMove, flip);
    if (!guide) return false;
    const arrow = source?.id?.startsWith('screen:')
      ? makeArrow(cached.replyMove, points, calibration.width, calibration.height, flip, source.id, modelCorners)
      : null;
    let evaluation = `预判秒出 · 深度 ${cached.depth}`;
    if (cached.scoreType === 'mate') {
      const winner = cached.score > 0 ? position.side : opposite(position.side);
      evaluation = (winner === 'w' ? '红方' : '黑方') + '有将杀路线（预判秒出）';
    } else if (Number.isFinite(cached.score)) {
      const red = position.side === 'w' ? cached.score : -cached.score;
      evaluation =
        (Math.abs(red) < 60
          ? '双方接近均衡'
          : (red > 0 ? '红方' : '黑方') + (Math.abs(red) < 180 ? '略优' : Math.abs(red) < 500 ? '较优' : '明显占优')) +
        `（红 ${(red > 0 ? '+' : '') + (red / 100).toFixed(2)} · 精算中）`;
    }
    const bar = evalBarMetrics(cached, position.side);
    const pvLine = cached.pv?.length > 1 ? '接：' + lineNotation(position.board, cached.pv.slice(0, 4)).join(' → ') : '';
    publish({
      arrow,
      ...guide,
      ...bar,
      pvText: pvLine,
      altMove: '',
      engineTag: `深度 ${cached.depth} · ${activeEngineShort}`,
      opponentThreat: '',
      evaluation,
      move: sideName(position.side) + ' · ' + bestNotation,
      hint: '预判命中，后台正在继续精算确认…',
      level: 'normal',
    });
    return true;
  }

  async function requestAnalysis({ keepDisplay = false } = {}) {
    if (state !== 'tracking' || dirty) return;
    const fen = writeFen(chess.position().board, chess.position().side);
    const { over, result } = chess.gameOver();
    if (over || !chess.legalMoves().length) {
      analysisPendingFen = null;
      const isDraw = result === '1/2-1/2';
      publish({
        arrow: null,
        instruction: '',
        fromText: '',
        toText: '',
        opponentThreat: '',
        pvText: '',
        altMove: '',
        move: '—',
        evaluation: isDraw ? '对局已和棋' : '对局已结束',
        hint: isDraw ? '此局面按规则已判和棋' : '当前先走方没有合法走法',
        level: 'normal',
      });
      return;
    }
    analysisPendingFen = fen;
    if (!keepDisplay) {
      publish({
        arrow: null,
        instruction: '',
        fromText: '',
        toText: '',
        opponentThreat: '',
        pvText: '',
        altMove: '',
        move: '—',
        evaluation: '正在分析当前局面',
        hint: chess.position().side === mySide() ? '正在计算我方走法…' : '等待对方落子，后台评估双方局势',
        level: 'pending',
      });
    }
    try {
      let started = await chess.analyze();
      if (!started && analysisPendingFen === fen) {
        // Safety net: if the opponent's king is currently in check, automatically switch to their turn and analyze.
        const posNow = chess.position();
        const sideCheck = inferValidSide(await chess.ready, posNow.board, posNow.side);
        if (sideCheck.valid && sideCheck.side !== posNow.side) {
          mutating = true;
          try {
            chess.setSide(sideCheck.side);
          } finally {
            mutating = false;
          }
          lastTrackedMove = `已自动校正为${sideName(sideCheck.side)}应将`;
          analysisPendingFen = writeFen(posNow.board, sideCheck.side);
          started = await chess.analyze();
        }
      }
      if (!started) {
        analysisPendingFen = null;
        const reason = $('#validation')?.textContent?.trim() || '请核对棋盘合法性后重试';
        publish({ evaluation: '无法启动分析', hint: reason, level: 'warning' });
      }
    } catch (e) {
      invalidate(e.message);
      setState('lost', '分析未完成，请核对局面后重新尝试。');
    }
  }

  async function requestManualAnalysis() {
    if (['tracking', 'locating', 'waiting', 'recovering'].includes(state)) return;
    if (chess.getMode() === 'edit') {
      if (!chess.setMode('play')) return;
      document.body.classList.remove('editing-board');
      $('#board-edit').setAttribute('aria-pressed', 'false');
      $('#board-stage-hint').textContent = '';
    }
    const pos = chess.displayPosition();
    analysisPendingFen = writeFen(pos.board, pos.side);
    publish({
      arrow: null,
      instruction: '',
      fromText: '',
      toText: '',
      opponentThreat: '',
      evaluation: '正在分析当前局面…',
      hint: '原生引擎高速搜索中',
      level: 'pending',
    });
    const started = await chess.analyzeManual();
    if (!started) {
      analysisPendingFen = null;
      renderTurnAndRail();
    }
  }

  const onAnalysis = async event => {
    if (event.type === 'error') {
      if (state === 'tracking') {
        invalidate(event.text);
        setState('lost', '引擎计算中断，请重新确认。');
      } else {
        publish({ evaluation: '分析中断', hint: event.text, level: 'warning' });
      }
      return;
    }
    if (!['progress', 'done'].includes(event.type)) return;
    const isLive = state === 'tracking' && !dirty;
    const pos = isLive ? chess.position() : chess.displayPosition();
    if (event.fen !== writeFen(pos.board, pos.side) || event.side !== pos.side) return;

    const isFinal = event.type === 'done';
    if (isFinal) analysisPendingFen = null;
    const best = event.results.find(r => r.rank === 1);
    if (!best || !best.pv?.length) return;
    const board = pos.board;
    renderRailCandidates(event.results, board, event.side);

    const hint =
      event.mode === 'compatible'
        ? { level: 'pending', text: '兼容引擎棋力较低' }
        : isLive
          ? criticalHint(event.results, event.side, mySide())
          : { level: 'normal', text: isFinal ? '' : '初步推荐，后台精算中…' };

    let evaluation = '评分尚未返回';
    if (!best.unscored) {
      if (best.scoreType === 'mate') {
        if (best.score === 0) {
          evaluation = (event.side === 'w' ? '红方' : '黑方') + '已被将死';
        } else {
          const winner = best.score > 0 ? event.side : opposite(event.side);
          evaluation = (winner === 'w' ? '红方' : '黑方') + `将杀（${Math.abs(best.score)} 回合）`;
        }
      } else {
        const red = event.side === 'w' ? best.score : -best.score;
        evaluation =
          Math.abs(red) < 60
            ? '双方均势'
            : (red > 0 ? '红方' : '黑方') + (Math.abs(red) < 180 ? '略优' : Math.abs(red) < 500 ? '较优' : '明显占优');
      }
    }
    if (!isFinal) evaluation += ` · 精算中`;

    const ourTurn = !isLive || event.side === mySide();
    if (isLive && !ourTurn && best.depth >= 8) {
      const rules = await chess.ready;
      if (writeFen(chess.position().board, chess.position().side) === event.fen) {
        ponderCache = buildPonderCache(rules, pos, event.results);
      }
    }

    const flip = isLive ? $('#capture-flip').checked : chess.isFlipped();
    const bestNotation = chineseMove(board, best.pv[0]);
    const guide = ourTurn
      ? describeMove(board, best.pv[0], flip)
      : { instruction: '', fromText: '', toText: '', coordinateNote: '' };
    const arrow =
      isLive && ourTurn && source?.id?.startsWith('screen:')
        ? makeArrow(best.pv[0], points, calibration.width, calibration.height, flip, source.id, modelCorners)
        : null;
    const opponentThreat = isLive && !ourTurn && best.pv[0] ? `防对方最佳：${bestNotation}` : '';
    const bar = evalBarMetrics(best, event.side);
    const pvMoves = lineNotation(board, best.pv.slice(0, 4));
    const pvText = pvMoves.length > 1 ? '接：' + pvMoves.join(' → ') : '';
    const second = event.results.find(r => r.rank === 2 && r.pv?.length && r.pv[0] !== best.pv[0]);
    let altMove = '';
    if (ourTurn && second) {
      const sRed = event.side === 'w' ? second.score : -second.score;
      const sLabel =
        second.scoreType === 'mate'
          ? second.score > 0
            ? '杀'
            : '被杀'
          : (sRed > 0 ? '+' : '') + (sRed / 100).toFixed(2);
      altMove = `次选：${chineseMove(board, second.pv[0])} (${sLabel})`;
    }
    const engineTag = `深度 ${best.depth} · ${activeEngineShort}`;
    publish({
      arrow,
      ...guide,
      ...bar,
      pvText,
      altMove,
      engineTag,
      opponentThreat,
      evaluation,
      move: ourTurn ? sideName(event.side) + ' · ' + bestNotation : '等待' + sideName(event.side) + '落子',
      hint: isFinal ? hint.text : ourTurn ? '已出初步推荐，后台精算确认中…' : hint.text,
      level: hint.level,
    });
    if (isFinal && isLive) {
      lastAnalysisSummary = { ...currentSummary };
      lastAnalysisFen = event.fen;
      lastAnalysisResults = event.results;
    }
  };
  chess.subscribe(onAnalysis);

  function schedule() {
    clearTimeout(timer);
    if (['tracking', 'waiting', 'recovering'].includes(state)) {
      timer = setTimeout(state === 'waiting' ? waitForBoard : tick, Number($('#capture-rate').value));
    }
  }

  async function relocate() {
    if (performance.now() - lastDetection < 4000) return false;
    lastDetection = performance.now();
    const id = token;
    const found = await findBoards(frame, true);
    if (id !== token || !['tracking', 'recovering'].includes(state)) return false;
    const matches = [];
    const position = chess.position();
    for (const b of found) {
      const p = [{ x: b.x, y: b.y }, { x: b.right, y: b.bottom }];
      if (modelAvailable()) {
        const r = await recognizeModelBoard(frame, p, { flip: b.flip, corners: b.corners });
        const match = matchRecognizedMoves(await chess.ready, position, r, 6000, { tolerateNoise: true });
        if (['unchanged', 'move', 'new-game'].includes(match.state)) matches.push({ p, b, match });
      } else if (stableFrame(baseline, fingerprints(frame, p, $('#capture-flip').checked), 7)) {
        matches.push({ p, b, match: { state: 'unchanged', moves: [] } });
      }
    }
    if (id !== token || matches.length !== 1) return false;
    const { p, b, match } = matches[0];
    const confirmed = observationGate.observe(match, frameStamp);
    if (confirmed.state === 'pending') return false;
    points = p;
    modelCorners = b.corners || null;
    if (b.model) {
      $('#capture-flip').checked = b.flip;
      if (match.state === 'new-game') syncSideFromFlip(b.flip);
    }
    if (calibration.width !== frame.width || calibration.height !== frame.height) {
      calibration.width = frame.width;
      calibration.height = frame.height;
      calibration.getContext('2d').drawImage(frame, 0, 0);
    }
    const freshFingerprints = fingerprints(frame, points, $('#capture-flip').checked, modelCorners);
    if (match.state === 'new-game') {
      lastGood = { width: frame.width, height: frame.height };
      await api.startViewing(layout());
      await handleNewGame(freshFingerprints);
      return true;
    }
    mutating = true;
    try {
      if (match.moves.length) applyMatch(match);
    } finally {
      mutating = false;
    }
    baseline = freshFingerprints;
    previous = baseline;
    stableCount = 0;
    misses = 0;
    dirty = false;
    unavailableAt = 0;
    lastGood = { width: frame.width, height: frame.height };
    await api.startViewing(layout());
    setState('tracking', '已重新定位棋盘');
    await requestAnalysis();
    return true;
  }

  async function semanticFrame(current, id, arrowVisible = false) {
    lastSemantic = performance.now();
    const flip = $('#capture-flip').checked;
    const rawResult = await recognizeModelBoard(frame, points, {
      flip,
      corners: modelCorners,
      isCancelled: () => id !== token,
    });
    const rules = await chess.ready;
    if (id !== token || !['tracking', 'recovering'].includes(state)) return;
    const position = chess.position();
    const smoothed = probSmoother.update(rawResult, frameStamp);
    const observed = matchRecognizedMoves(rules, position, smoothed, 6000, { tolerateNoise: true });

    if (arrowVisible && observed.state === 'uncertain' && misses >= 2 && performance.now() - lastClean > 2000) {
      if (await cleanFrame()) {
        if (id !== token) return;
        await semanticFrame(null, id, false);
        return;
      }
    }

    const match = observationGate.observe(observed, frameStamp);
    lastObservation = {
      fen: writeFen(smoothed.board, position.side),
      uncertain: smoothed.uncertain,
      missing: smoothed.missing,
      match,
    };
    trace('recognition', lastObservation);

    if (match.state === 'pending') return;
    if (match.state === 'new-game') {
      probSmoother.reset(rawResult.probs);
      await handleNewGame(current);
      return;
    }
    if (match.state === 'move') {
      const cachedReply = match.moves.length === 1 ? ponderCache.get(match.moves[0]) : null;
      ponderCache = new Map();
      mutating = true;
      try {
        if (match.moves.length) applyMatch(match);
      } finally {
        mutating = false;
      }
      probSmoother.reset(rawResult.probs);
      if (current) {
        baseline = current;
        previous = current;
      }
      stableCount = 0;
      misses = 0;
      dirty = false;
      unavailableAt = 0;
      setState('tracking', '已跟进 ' + (match.moves.length === 1 ? chineseMove(position.board, match.moves[0]) : '连续两步'));
      const hit = applyPonderHit(cachedReply);
      await requestAnalysis({ keepDisplay: hit });
    } else if (match.state === 'unchanged') {
      const resuming = dirty;
      if (current) {
        baseline = current;
        previous = current;
      }
      dirty = false;
      misses = 0;
      unavailableAt = 0;
      if (state === 'recovering' || resuming) setState('tracking', '棋盘已同步');
      const currentFenStr = writeFen(position.board, position.side);
      if (lastAnalysisFen === currentFenStr && lastAnalysisSummary) {
        if (resuming) {
          publish(lastAnalysisSummary);
          if (lastAnalysisResults) renderRailCandidates(lastAnalysisResults, position.board, position.side);
        }
      } else if (analysisPendingFen !== currentFenStr) {
        await requestAnalysis();
      }
    } else {
      if (!unavailableAt) unavailableAt = performance.now();
      misses++;
      const elapsed = performance.now() - unavailableAt;
      if (misses < 5 && elapsed < 2500) return;
      if (!dirty) invalidate(match.reason);
      if (await relocate()) return;
      if (id !== token) return;
      if (elapsed > 5000) {
        setState('recovering', '棋盘暂时不可用，自动重试中');
        publish({ hint: '切回棋盘后自动恢复，也可随时重新读取' });
      }
    }
  }

  async function tick() {
    if (!['tracking', 'recovering'].includes(state)) return;
    const id = token;
    try {
      grab();
      if (video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        lastVideoAt = performance.now();
      } else if (lastVideoAt && performance.now() - lastVideoAt > 5000) {
        throw Error('采集画面停止更新，请恢复棋局窗口或重新读取');
      }
      if (!lastGood || frame.width !== lastGood.width || frame.height !== lastGood.height) {
        if (!dirty) invalidate('画面尺寸变化，正在重新定位');
        if (await relocate()) return;
        if (state !== 'recovering') setState('recovering', '正在重新定位棋盘…');
        return;
      }
      const flip = $('#capture-flip').checked;
      const arrowWasVisible = Boolean(overlayAnnotation);

      if (modelAvailable()) {
        await semanticFrame(null, id, arrowWasVisible);
        return;
      }

      let current = maskArrowFingerprints(
        fingerprints(frame, points, flip, modelCorners),
        baseline,
        points,
        flip,
        overlayAnnotation,
        modelCorners
      );
      const change = boardDifference(baseline, current).filter(d => d > 7).length;
      if (change && !dirty) invalidate('画面正在变化，等待棋子稳定');
      if (stableFrame(previous, current, 3)) stableCount++;
      else stableCount = 0;
      previous = current;
      if (change && stableCount >= 1) {
        if (arrowWasVisible) {
          if (!(await cleanFrame())) {
            invalidate('等候新的屏幕画面');
            return;
          }
          current = fingerprints(frame, points, flip, modelCorners);
        }
        if (id !== token) return;
        const position = chess.position();
        const empty = baseline.filter((_, i) => !position.board[i]);
        let move = inferMove(baseline, current, chess.legalMoves(), splitMove, empty);
        if (move.state === 'move') {
          mutating = true;
          chess.move(move.move);
          mutating = false;
          baseline = current;
          misses = 0;
          dirty = false;
          unavailableAt = 0;
          setState('tracking', '已跟进 ' + chineseMove(position.board, move.move));
          await requestAnalysis();
        } else if (move.state === 'uncertain') {
          if (!unavailableAt) unavailableAt = performance.now();
          misses++;
          if (misses >= 3 && (await relocate())) return;
          if (id !== token) return;
          if (performance.now() - unavailableAt > 5000) {
            setState('lost', move.reason);
          }
        }
      }
      if (!change && dirty) {
        dirty = false;
        misses = 0;
        unavailableAt = 0;
        await requestAnalysis();
      }
    } catch (e) {
      mutating = false;
      if (id === token) {
        invalidate(e.message);
        setState('lost', e.message);
      }
    } finally {
      schedule();
    }
  }

  async function pause() {
    if (['tracking', 'locating', 'waiting', 'recovering'].includes(state)) {
      token++;
      observationGate.reset();
      clearTimeout(timer);
      invalidate('跟踪已暂停，可直接在棋盘上试走或分析');
      setState('paused', '已暂停');
    } else if (state === 'paused' && baseline) {
      const id = ++token;
      previous = null;
      stableCount = 0;
      unavailableAt = 0;
      dirty = true;
      await api.startViewing(layout());
      await delay(450);
      if (id !== token) return;
      if (lastGood) {
        setState('tracking', '等待重新同步画面…');
        schedule();
      } else {
        setState('waiting', '切回棋局后自动开始');
        schedule();
      }
    } else if (state === 'lost' || (state === 'paused' && !baseline)) {
      if (stream && modelAvailable()) {
        resetTrack();
        setState('locating', '正在自动寻找棋盘…');
        await api.hideMain();
        timer = setTimeout(autoLocateTick, 350);
      } else {
        await openCalibration();
      }
    }
  }

  // Event wiring
  $('#capture-start').onclick = startScreenAuto;
  $('#capture-pick-source').onclick = openSourcePicker;
  $('#capture-pause').onclick = pause;
  $('#capture-stop').onclick = () => {
    if (dialog.open) dialog.close();
    stop();
  };
  $('#capture-mini').onclick = () => api.toggleMini();
  $('#board-undo').onclick = () => {
    $('#undo-btn').click();
    renderTurnAndRail();
  };
  $('#board-flip').onclick = () => $('#flip-btn').click();
  $('#board-edit').onclick = () => toggleEditBoard();
  $('#topbar-help').onclick = () => $('#help-dialog').showModal();
  $('#rail-engine-summary').onclick = () => {
    refreshEngineBox().catch(() => {});
    settingsDialog.showModal();
  };
  $('#rail-analyze-btn').onclick = requestManualAnalysis;

  for (const btn of document.querySelectorAll('[data-my-side]')) {
    btn.onclick = () => {
      const nextSide = btn.dataset.mySide;
      if (mySideValue === nextSide) return;
      mySideValue = nextSide;
      manualSidePinned = true;
      renderMySideUI();
      saveOptions();
      lastAnalysisSummary = null;
      lastAnalysisFen = null;
      lastAnalysisResults = null;
      renderTurnAndRail();
      if (state === 'tracking' && !dirty) requestAnalysis();
      else publish({});
    };
  }

  $('#rail-turn-switch').onclick = () => {
    const next = opposite(chess.displayPosition().side);
    chess.setSide(next);
    lastAnalysisSummary = null;
    lastAnalysisFen = null;
    lastAnalysisResults = null;
    renderTurnAndRail();
    if (state === 'tracking' && !dirty) requestAnalysis();
    else if (state === 'idle' || state === 'paused') requestManualAnalysis();
  };

  $('#capture-displays').onclick = () => {
    sourceKind = 'screen';
    renderSources();
  };
  $('#capture-windows').onclick = () => {
    sourceKind = 'window';
    renderSources();
  };
  $('#capture-settings').onclick = () => api.openCaptureSettings();
  $('#capture-accept').onclick = accept;
  $('#capture-auto').onclick = autoFind;
  $('#capture-recognize').onclick = recognize;
  $('#capture-first').onclick = () => chooseCorner(0);
  $('#capture-last').onclick = () => chooseCorner(1);
  $('#capture-flip').onchange = () => syncSideFromFlip($('#capture-flip').checked);
  $('#capture-refresh').onclick = async () => {
    try {
      const id = token;
      await freshCalibration(true);
      if (id !== token) return;
      await api.showMain();
      await autoFind();
    } catch (e) {
      $('#capture-progress').textContent = e.message;
    }
  };

  $('#time-select').addEventListener('change', updateEngineFooter);
  $('#threads-select').addEventListener('change', updateEngineFooter);
  $('#capture-rate').onchange = () => {
    saveOptions();
    schedule();
  };

  const triggerEngineReload = () => {
    chess.resetEngine?.();
    lastAnalysisSummary = null;
    lastAnalysisFen = null;
    lastAnalysisResults = null;
    ponderCache = new Map();
    if (state === 'tracking' && !dirty) requestAnalysis();
  };

  $('#native-engine-pick').onclick = async () => {
    const btn = $('#native-engine-pick');
    btn.disabled = true;
    $('#native-engine-note').textContent = '正在选择并验证外部引擎（自动匹配同目录 .nnue 权重）…';
    try {
      const res = await api.enginePickExternal();
      if (res?.canceled) {
        await refreshEngineBox();
        return;
      }
      await refreshEngineBox(`挂载成功：${res.status.engineName || fileBase(res.status.binaryPath)} 已启用。`);
      triggerEngineReload();
    } catch (e) {
      await refreshEngineBox('挂载未完成：' + e.message);
    } finally {
      btn.disabled = false;
    }
  };

  $('#native-engine-nnue').onclick = async () => {
    const btn = $('#native-engine-nnue');
    btn.disabled = true;
    $('#native-engine-note').textContent = '正在验证新权重文件…';
    try {
      const res = await api.enginePickNnue();
      if (res?.canceled) {
        await refreshEngineBox();
        return;
      }
      await refreshEngineBox(`已更新权重：${fileBase(res.status.evalFile)}。`);
      triggerEngineReload();
    } catch (e) {
      await refreshEngineBox('权重加载失败：' + e.message);
    } finally {
      btn.disabled = false;
    }
  };

  $('#native-engine-builtin').onclick = async () => {
    const btn = $('#native-engine-builtin');
    btn.disabled = true;
    try {
      await api.engineUseBuiltin();
      await refreshEngineBox('已切回内置原生 Fairy-Stockfish。');
      triggerEngineReload();
    } catch (e) {
      await refreshEngineBox('切换失败：' + e.message);
    } finally {
      btn.disabled = false;
    }
  };

  $('#settings-fen').onclick = () => {
    settingsDialog.close();
    $('#fen-btn').click();
  };
  $('#settings-save').onclick = () => {
    settingsDialog.close();
    $('#save-btn').click();
  };
  $('#settings-library').onclick = () => {
    settingsDialog.close();
    $('#library-btn').click();
  };
  $('#settings-recalibrate').onclick = () => {
    settingsDialog.close();
    openCalibration().catch(e => ($('#capture-progress').textContent = e.message));
  };

  preview.onclick = e => {
    if (recognizing) return;
    const bounds = preview.getBoundingClientRect();
    const p = {
      x: ((e.clientX - bounds.left) * preview.width) / bounds.width,
      y: ((e.clientY - bounds.top) * preview.height) / bounds.height,
    };
    if (candidates.length) {
      const match = candidates.find(b => p.x >= b.x && p.x <= b.right && p.y >= b.y && p.y <= b.bottom);
      if (match) {
        pick(match);
        return;
      }
    }
    candidates = [];
    modelCorners = null;
    if (corner === 0) {
      points = [p];
      chooseCorner(1);
    } else if (points[0] && p.x > points[0].x + 80 && p.y > points[0].y + 90) {
      points[1] = p;
    } else {
      $('#capture-progress').textContent = '请先标记左上，再标记位于右下方的交叉点。';
      return;
    }
    draw();
    $('#capture-progress').textContent = points.length === 2 ? '核对绿线和红方朝向后识别。' : '再点击右下交叉点。';
  };

  dialog.addEventListener('close', () => {
    if (state === 'recognizing') {
      token++;
      setState('calibration', '识别已取消');
    } else if (state === 'calibration') {
      setState('paused', '已关闭框选');
    } else if (state === 'selecting' && !stream) {
      setState('idle', '');
    }
  });

  window.addEventListener('xq-position-change', () => {
    if (mutating) return;
    if (['tracking', 'paused', 'waiting', 'recovering'].includes(state) && baseline && points.length === 2) {
      token++;
      clearTimeout(timer);
      invalidate('棋盘已修改，请确认后继续跟踪');
      setState('confirm', '核对棋盘');
      $('#capture-confirm').hidden = false;
    } else {
      renderTurnAndRail();
    }
  });

  window.addEventListener('xq-manual-move', () => {
    if (state === 'idle' || state === 'paused') {
      requestManualAnalysis();
    }
  });

  window.addEventListener('xq-trial-start', () => {
    if (state === 'tracking') pause();
    renderTurnAndRail();
  });

  api.onCommand(command => {
    if (command === 'pause') pause().catch(e => setState('lost', e.message));
    if (command === 'review' && ['tracking', 'locating', 'waiting', 'recovering'].includes(state)) pause();
    if (command === 'stop') {
      if (dialog.open) dialog.close();
      stop();
    }
    if (command === 'restart') {
      if (state === 'idle') startScreenAuto();
      else openSourcePicker();
    }
    if (command === 'side:w' || command === 'side:b') {
      const nextSide = command.slice(5);
      if (mySideValue !== nextSide) {
        mySideValue = nextSide;
        manualSidePinned = true;
        renderMySideUI();
        saveOptions();
        lastAnalysisSummary = null;
        lastAnalysisFen = null;
        lastAnalysisResults = null;
        renderTurnAndRail();
        if (state === 'tracking' && !dirty) requestAnalysis();
        else publish({});
      } else {
        publish({});
      }
    }
    if (command === 'toggle-arrow') {
      arrowEnabled = !arrowEnabled;
      saveOptions();
      publish({});
    }
    if (command === 'flip-turn') {
      const next = opposite(chess.position().side);
      mutating = true;
      try {
        chess.setSide(next);
      } finally {
        mutating = false;
      }
      lastAnalysisSummary = null;
      lastAnalysisFen = null;
      lastAnalysisResults = null;
      ponderCache = new Map();
      renderTurnAndRail();
      if (state === 'tracking' && !dirty) requestAnalysis();
    }
  });

  window.addEventListener('pagehide', () => {
    token++;
    stream?.getTracks().forEach(t => t.stop());
    detectWorker?.terminate();
    releaseRecognition();
  });

  // Development-only harness: a real video stream feeds the production tracking loop.
  if (new URLSearchParams(location.search).has('smoke')) {
    window.__xqTrackingTest = {
      async seed(options) {
        await stop();
        stream = options.stream;
        source = { id: options.sourceId, name: '连续走棋回归测试' };
        video.srcObject = stream;
        await video.play();
        await waitForCaptureFrame(video);
        grab();
        calibration.width = frame.width;
        calibration.height = frame.height;
        calibration.getContext('2d').drawImage(frame, 0, 0);
        points = options.points;
        modelCorners = options.corners || null;
        $('#capture-flip').checked = !!options.flip;
        mutating = true;
        try {
          chess.setPosition(options.position, { keepPlay: true });
        } finally {
          mutating = false;
        }
        baseline = fingerprints(frame, points, $('#capture-flip').checked, modelCorners);
        setState('confirm', '测试视频已接通');
        await accept();
      },
      position: () => chess.position(),
      summary: () => currentSummary,
      state: () => state,
      stop,
      diagnostic: () => ({ lastSemantic, analysisPendingFen, dirty, frameStamp, lastObservation }),
    };
  }

  await chess.ready;
  chess.setMode('play');
  updateEngineFooter();
  renderTurnAndRail();
  document.documentElement.dataset.desktopReady = 'true';
}
