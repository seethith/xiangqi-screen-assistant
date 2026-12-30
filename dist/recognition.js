import { createGridMapper } from './arrow-geometry.js';
import { modelAvailable, detectModelBoards, recognizeModelBoard } from './vision-model.js';

const $ = s => document.querySelector(s);
let image = null;
let url = null;
let points = [];
let modelCorners = null;
let corner = 0;
let onImport = null;
let onReference = null;
let running = false;
let cancelled = false;
let recognized = null;
let currentFile = null;

const canvas = $('#image-canvas');
const ctx = canvas.getContext('2d');

function message(text) {
  $('#image-progress').textContent = text;
}

function redraw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0);
  if (points.length === 2) {
    const grid = createGridMapper(points, modelCorners);
    ctx.strokeStyle = '#1b8e70';
    ctx.lineWidth = Math.max(2, canvas.width / 400);
    ctx.beginPath();
    for (let x = 0; x < 9; x++) {
      const [sx, sy] = grid.point(x, 0);
      const [ex, ey] = grid.point(x, 9);
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
    }
    for (let y = 0; y < 10; y++) {
      const [sx, sy] = grid.point(0, y);
      const [ex, ey] = grid.point(8, y);
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
    }
    ctx.stroke();
  }
  points.forEach((p, i) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(7, canvas.width / 70), 0, Math.PI * 2);
    ctx.fillStyle = i === 0 ? '#207858' : '#c44830';
    ctx.fill();
    ctx.strokeStyle = 'white';
    ctx.lineWidth = 2;
    ctx.stroke();
  });
  $('#recognize-btn').disabled = points.length !== 2 || running;
}

function choose(n) {
  corner = n;
  $('#corner-top').setAttribute('aria-pressed', n === 0);
  $('#corner-bottom').setAttribute('aria-pressed', n === 1);
}

async function autoLocate() {
  if (!modelAvailable() || !image || running) return;
  const autoBtn = $('#image-auto');
  autoBtn.disabled = true;
  message('正在用本机模型自动定位棋盘…');
  try {
    const found = await detectModelBoards(image);
    if (cancelled) return;
    if (found.length >= 1) {
      const box = found[0];
      points = [{ x: box.x, y: box.y }, { x: box.right, y: box.bottom }];
      modelCorners = box.corners || null;
      $('#image-flip').checked = Boolean(box.flip);
      recognized = null;
      $('#recognize-btn').textContent = '本机模型识别并载入';
      redraw();
      message('已自动定位棋盘。核对绿线与红方朝向后即可直接识别，也可点击重新标记角点。');
    } else {
      message('未自动检测到清晰棋盘，请依次点击左上、右下交叉点。');
    }
  } catch (e) {
    if (!cancelled) message('自动定位未完成：' + e.message + '，可手动标记角点。');
  } finally {
    autoBtn.disabled = false;
  }
}

export async function openImage(file, importCallback, referenceCallback) {
  if (running) throw Error('正在识别，请等本次识别结束。');
  if (file.size > 20 * 1048576) throw Error('图片过大，请使用 20 MB 以内的截图。');
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(file);
  const decoded = new Image();
  await new Promise((resolve, reject) => {
    decoded.onload = resolve;
    decoded.onerror = () => reject(Error('无法读取图片，请使用 PNG、JPEG 或 WebP。'));
    decoded.src = url;
  });
  if (decoded.naturalWidth * decoded.naturalHeight > 30000000) {
    throw Error('图片尺寸过大，请裁剪到棋盘区域。');
  }
  image = decoded;
  canvas.width = decoded.naturalWidth;
  canvas.height = decoded.naturalHeight;
  points = [];
  modelCorners = null;
  choose(0);
  cancelled = false;
  recognized = null;
  currentFile = file;
  onImport = importCallback;
  onReference = referenceCallback;
  $('#image-flip').checked = false;

  const hasModel = modelAvailable();
  $('#image-auto').hidden = !hasModel;
  $('#recognize-btn').textContent = hasModel ? '本机模型识别并载入' : '本地识别并载入';
  $('#image-instruction').textContent = hasModel
    ? '将自动用本机模型定位棋盘；也可手动标记左上、右下交叉点。'
    : '先标记棋盘的左上、右下交叉点，再识别棋子。';
  $('#image-hint').textContent = hasModel
    ? '使用本机内置专用模型识别，无需联网。载入后请核对棋子、颜色和先走方。'
    : '首次识别需下载约 6 MB 识别资源。载入后请核对棋子、颜色和先走方。';

  message(hasModel ? '正在自动寻找棋盘…' : '请点击左上角的棋盘交叉点（不是图片边缘）。');
  redraw();
  $('#image-dialog').showModal();
  if (hasModel) await autoLocate();
}

canvas.onclick = e => {
  if (running) return;
  recognized = null;
  modelCorners = null;
  $('#recognize-btn').textContent = modelAvailable() ? '本机模型识别并载入' : '本地识别并载入';
  const r = canvas.getBoundingClientRect();
  points[corner] = {
    x: ((e.clientX - r.left) * canvas.width) / r.width,
    y: ((e.clientY - r.top) * canvas.height) / r.height,
  };
  if (!points[0]) {
    points = [];
    message('请先标记左上交叉点。');
    choose(0);
    return;
  }
  if (points.length === 2 && (points[1].x <= points[0].x + 40 || points[1].y <= points[0].y + 45)) {
    points.splice(1);
    message('右下交叉点必须在左上交叉点的右下方，请重新标记。');
    choose(1);
  } else if (points.length < 2) {
    choose(1);
    message('再点击右下角交叉点。');
  } else {
    if (corner === 0) choose(1);
    message('绿线应与截图棋盘重合。确认红方朝向后，开始识别。');
  }
  redraw();
};

$('#image-auto').onclick = autoLocate;
$('#corner-top').onclick = () => choose(0);
$('#corner-bottom').onclick = () => choose(1);
$('#image-reference').onclick = () => onReference?.(URL.createObjectURL(currentFile));
$('#image-flip').onchange = () => {
  recognized = null;
  $('#recognize-btn').textContent = modelAvailable() ? '本机模型识别并载入' : '本地识别并载入';
};
$('#image-dialog').addEventListener('close', () => {
  cancelled = true;
});

$('#recognize-btn').onclick = async () => {
  if (running || points.length !== 2) return;
  if (recognized) {
    onReference?.(URL.createObjectURL(currentFile));
    onImport?.(recognized);
    $('#image-dialog').close();
    return;
  }
  running = true;
  cancelled = false;
  redraw();
  $('#image-reference').disabled = true;
  $('#image-auto').disabled = true;
  try {
    let result;
    if (modelAvailable()) {
      result = await recognizeModelBoard(image, points, {
        flip: $('#image-flip').checked,
        corners: modelCorners,
        onProgress: message,
        isCancelled: () => cancelled,
      });
    } else {
      const { recognizeBoard } = await import('./vision.js');
      result = await recognizeBoard(image, points, {
        flip: $('#image-flip').checked,
        onProgress: message,
        isCancelled: () => cancelled,
      });
    }
    if (cancelled) return;
    const count = result.board.filter(Boolean).length;
    if (!count) {
      message('没有识别到棋子，请检查角点或用截图对照手动摆盘。');
      return;
    }
    message(
      `识别到 ${count} 枚棋子，${result.missing.length} 个位置待补齐，${result.uncertain.length} 枚需重点核对（颜色不确定 ${result.sideUncertain.length} 枚）。载入后橙色虚线圈标出待核对位置，请检查全部棋子。`
    );
    recognized = { board: result.board, uncertain: result.uncertain, missing: result.missing };
    $('#recognize-btn').textContent = `确认载入 ${count} 枚棋子`;
  } catch (e) {
    if (!cancelled) message('识别未完成：' + e.message);
  } finally {
    if (!modelAvailable()) {
      const { releaseRecognition } = await import('./vision.js');
      await releaseRecognition();
    }
    running = false;
    $('#image-reference').disabled = false;
    $('#image-auto').disabled = false;
    redraw();
  }
};
