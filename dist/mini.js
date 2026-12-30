const api = window.desktopAPI;
const $ = s => document.querySelector(s);

let currentSide = 'w';

function update(s) {
  const status = s.status || '未开始';
  const isIdle = status.includes('未开始');
  currentSide = s.mySide === 'b' ? 'b' : 'w';

  const sideBtn = $('#mini-side');
  sideBtn.dataset.side = currentSide;
  sideBtn.textContent = currentSide === 'w' ? '我执红' : '我执黑';

  $('#mini-status').textContent = status;
  $('#mini-turn').textContent = s.turn || (isIdle ? '准备就绪' : '等待棋盘同步');

  const tagEl = $('#mini-engine-tag');
  tagEl.hidden = !s.engineTag;
  tagEl.textContent = s.engineTag || '';

  const pct = Number.isFinite(Number(s.evalPercent)) ? Math.max(4, Math.min(96, Number(s.evalPercent))) : 50;
  $('#mini-eval-fill').style.width = `${pct}%`;
  $('#mini-eval-badge').textContent = s.evalBadge || (isIdle ? '未开始' : '均势');
  $('#mini-eval').textContent = s.evaluation || '等待分析';
  $('#mini-eval').hidden = isIdle;

  $('#mini-idle-tips').hidden = !isIdle;
  $('#mini-active-view').hidden = isIdle;

  $('#mini-move').textContent = s.move || '—';
  const threat = $('#mini-threat');
  threat.hidden = !s.opponentThreat;
  threat.textContent = s.opponentThreat || '';

  $('#mini-guide').hidden = !s.instruction;
  $('#mini-from').textContent = s.fromText || '';
  $('#mini-to').textContent = s.toText || '';
  $('#mini-instruction').textContent = s.instruction || '';

  const pvEl = $('#mini-pv');
  pvEl.hidden = !s.pvText;
  pvEl.textContent = s.pvText || '';

  const altEl = $('#mini-alt');
  altEl.hidden = !s.altMove;
  altEl.textContent = s.altMove || '';

  $('#mini-hint').textContent = s.hint || '切回棋局窗口即可自动锁定棋盘';
  $('#mini-hint').hidden = Boolean(s.pvText && s.level === 'normal');

  $('#mini-detail').textContent = s.lastMove || s.detail || '';
  document.body.dataset.level = s.level || 'pending';

  $('#mini-start').hidden = !isIdle;
  $('#mini-pause').hidden = isIdle;
  $('#mini-pause').disabled = !['跟踪中', '已暂停', '待重新确认', '等候棋盘', '寻盘中', '切回棋局'].includes(status);
  $('#mini-pause').textContent = ['跟踪中', '等候棋盘', '寻盘中', '切回棋局'].includes(status) ? '暂停' : '继续';

  const arrowBtn = $('#mini-arrow-toggle');
  arrowBtn.hidden = isIdle;
  const arrowOn = s.arrowEnabled !== false;
  arrowBtn.setAttribute('aria-pressed', String(arrowOn));
  arrowBtn.textContent = arrowOn ? '箭头 开' : '箭头 关';

  $('#mini-flip-turn').disabled = isIdle;
  $('#mini-stop').disabled = isIdle;
}

api.onSummary(update);
update(await api.getSummary());

$('#mini-close').onclick = () => api.closeMini();
$('#mini-show').onclick = () => api.showMain();
$('#mini-start').onclick = () => api.restart();
$('#mini-pause').onclick = () => api.pause();
$('#mini-flip-turn').onclick = () => {
  $('.mini-more').open = false;
  api.flipTurn?.();
};
$('#mini-restart').onclick = () => {
  $('.mini-more').open = false;
  api.restart();
};
$('#mini-stop').onclick = () => {
  $('.mini-more').open = false;
  api.stop();
};
$('#mini-reset-size').onclick = () => {
  api.resetMiniSize();
  $('.mini-more').open = false;
};
$('#mini-side').onclick = () => {
  const next = currentSide === 'w' ? 'b' : 'w';
  api.setMySide?.(next);
};
$('#mini-arrow-toggle').onclick = () => {
  api.toggleArrow?.();
};

let gesture = null;
function endGesture() {
  if (!gesture) return;
  const current = gesture;
  gesture = null;
  if (current.element.hasPointerCapture(current.id)) {
    current.element.releasePointerCapture(current.id);
  }
  api.endMiniGesture();
}

const resizeHandle = $('#mini-resize');
resizeHandle.onpointerdown = event => {
  if (event.button !== 0) return;
  event.preventDefault();
  endGesture();
  resizeHandle.setPointerCapture(event.pointerId);
  gesture = { element: resizeHandle, id: event.pointerId };
  api
    .beginMiniGesture('resize', { x: event.screenX, y: event.screenY })
    .then(started => {
      if (!started) endGesture();
    })
    .catch(endGesture);
};
resizeHandle.onpointermove = event => {
  if (gesture?.element === resizeHandle) {
    api.moveMiniGesture({ x: event.screenX, y: event.screenY });
  }
};
resizeHandle.onpointerup = event => {
  if (gesture?.element === resizeHandle) {
    api.moveMiniGesture({ x: event.screenX, y: event.screenY });
  }
  endGesture();
};
resizeHandle.onpointercancel = endGesture;
resizeHandle.onlostpointercapture = endGesture;

window.addEventListener('blur', endGesture);
window.addEventListener('pagehide', endGesture);

resizeHandle.onkeydown = event => {
  const delta = {
    ArrowLeft: [-10, 0],
    ArrowRight: [10, 0],
    ArrowUp: [0, -10],
    ArrowDown: [0, 10],
  }[event.key];
  if (delta) {
    event.preventDefault();
    api.resizeMiniBy(...delta);
  }
};
