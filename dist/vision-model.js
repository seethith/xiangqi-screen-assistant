// Adapter for the pretrained models published by TheOne / yolo12138.
// Preprocessing follows Chinese_Chess_Recognition/core/runonnx and helper_4_kpt.
// The upstream Space declares MIT. See desktop/models/manifest.json for pinned sources.
// Modified 2026-10-20: JS/IPC adapter, confidence checks, local-only inference; original MIT notice in licenses/recognition-models-mit.txt.
const MEAN = [123.675, 116.28, 103.53];
const STD = [58.395, 57.12, 57.375];
export const MODEL_LABELS = ['.', 'x', 'K', 'A', 'B', 'N', 'R', 'C', 'P', 'k', 'a', 'b', 'n', 'r', 'c', 'p'];
const LABELS = MODEL_LABELS;

export const modelAvailable = () => Boolean(globalThis.desktopAPI?.modelInfer);
const infer = (kind, input) => globalThis.desktopAPI.modelInfer(kind, input);

export function rectangleCorners(points, flip = false) {
  const [a, b] = points;
  const k = [a, { x: b.x, y: a.y }, { x: a.x, y: b.y }, b].map(p => ({ ...p }));
  return flip ? k.reverse() : k;
}

export function decodeLayout(output) {
  if (!output || output.data?.length !== 90 * 16) throw Error('模型返回的局面尺寸无效');
  const board = Array(90).fill(null);
  const probs = new Float32Array(90 * 16);
  const confidence = [];
  const uncertain = [];
  const missing = [];
  const sideUncertain = [];
  for (let i = 0; i < 90; i++) {
    const base = i * 16;
    let p = Array.from(output.data.slice(base, base + 16));
    if (!p.every(Number.isFinite)) throw Error('模型返回的局面数值无效');
    const sum = p.reduce((a, b) => a + b, 0);
    if (p.some(v => v < 0) || Math.abs(sum - 1) > 0.01) {
      const max = Math.max(...p);
      p = p.map(v => Math.exp(v - max));
      const s = p.reduce((a, b) => a + b, 0);
      p = p.map(v => v / s);
    }
    for (let j = 0; j < 16; j++) probs[base + j] = p[j];
    const ranked = p.map((v, j) => ({ v, j })).sort((a, b) => b.v - a.v);
    const first = ranked[0];
    const label = LABELS[first.j];
    confidence[i] = first.v * 100;
    if (label === 'x') {
      missing.push(i);
      uncertain.push(i);
    } else if (label !== '.') {
      board[i] = label;
    }
    if (first.v < 0.8 || first.v - ranked[1].v < 0.3) {
      if (!uncertain.includes(i)) uncertain.push(i);
    }
    if (board[i]) {
      const opp = LABELS.indexOf(label === label.toUpperCase() ? label.toLowerCase() : label.toUpperCase());
      if (first.v - p[opp] < 0.3) sideUncertain.push(i);
    }
  }
  return { board, probs, confidence, uncertain, missing, sideUncertain, method: 'pretrained', canLearn: false };
}

export function plausibleBoard(result) {
  const b = result.board;
  const limits = { K: 1, A: 2, B: 2, N: 2, R: 2, C: 2, P: 5, k: 1, a: 2, b: 2, n: 2, r: 2, c: 2, p: 5 };
  const counts = {};
  for (const p of b) {
    if (p) counts[p] = (counts[p] || 0) + 1;
  }
  if (
    counts.K !== 1 ||
    counts.k !== 1 ||
    Object.entries(counts).some(([p, n]) => n > limits[p]) ||
    result.missing.length > 3
  ) {
    return false;
  }
  for (const p of ['K', 'k']) {
    const i = b.indexOf(p);
    const x = i % 9;
    const y = Math.floor(i / 9);
    if (x < 3 || x > 5 || (p === 'K' ? y < 7 : y > 2)) return false;
  }
  return b.reduce((sum, p, i) => sum + (p ? result.confidence[i] : 0), 0) / b.filter(Boolean).length >= 75;
}

export function projectiveMap(from, to) {
  const m = [];
  for (let i = 0; i < 4; i++) {
    const { x: u, y: v } = from[i];
    const { x, y } = to[i];
    m.push([u, v, 1, 0, 0, 0, -x * u, -x * v, x], [0, 0, 0, u, v, 1, -y * u, -y * v, y]);
  }
  for (let c = 0; c < 8; c++) {
    let pivot = c;
    for (let r = c + 1; r < 8; r++) {
      if (Math.abs(m[r][c]) > Math.abs(m[pivot][c])) pivot = r;
    }
    if (Math.abs(m[pivot][c]) < 1e-10) throw Error('棋盘角点重合，请重新标记');
    [m[c], m[pivot]] = [m[pivot], m[c]];
    const d = m[c][c];
    for (let j = c; j < 9; j++) m[c][j] /= d;
    for (let r = 0; r < 8; r++) {
      if (r !== c) {
        const f = m[r][c];
        for (let j = c; j < 9; j++) m[r][j] -= f * m[c][j];
      }
    }
  }
  const a = m.map(r => r[8]);
  return (u, v) => {
    const w = a[6] * u + a[7] * v + 1;
    return { x: (a[0] * u + a[1] * v + a[2]) / w, y: (a[3] * u + a[4] * v + a[5]) / w };
  };
}

function sourcePixels(source, region = null) {
  const fullW = source.naturalWidth || source.width;
  const fullH = source.naturalHeight || source.height;
  let sx = 0;
  let sy = 0;
  let sw = fullW;
  let sh = fullH;
  if (region) {
    sx = Math.max(0, Math.floor(region.x));
    sy = Math.max(0, Math.floor(region.y));
    const right = Math.min(fullW, Math.ceil(region.right));
    const bottom = Math.min(fullH, Math.ceil(region.bottom));
    sw = Math.max(1, right - sx);
    sh = Math.max(1, bottom - sy);
  }
  if (source.getContext) {
    return {
      image: source.getContext('2d', { willReadFrequently: true }).getImageData(sx, sy, sw, sh),
      offsetX: sx,
      offsetY: sy,
    };
  }
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
  return { image: ctx.getImageData(0, 0, sw, sh), offsetX: sx, offsetY: sy };
}

function layoutCropRegion(corners) {
  const target = [{ x: 17.5, y: 17.5 }, { x: 262.5, y: 17.5 }, { x: 17.5, y: 297.5 }, { x: 262.5, y: 297.5 }];
  const map = projectiveMap(target, corners);
  const outer = [map(0, 0), map(280, 0), map(0, 315), map(280, 315)];
  const xs = outer.map(p => p.x);
  const ys = outer.map(p => p.y);
  return {
    x: Math.min(...xs) - 4,
    y: Math.min(...ys) - 4,
    right: Math.max(...xs) + 4,
    bottom: Math.max(...ys) + 4,
  };
}

export function layoutTensor(image, corners) {
  const W = 280;
  const H = 315;
  const n = W * H;
  const out = new Float32Array(n * 3);
  const target = [{ x: 17.5, y: 17.5 }, { x: 262.5, y: 17.5 }, { x: 17.5, y: 297.5 }, { x: 262.5, y: 297.5 }];
  const map = projectiveMap(target, corners);
  const { data, width, height } = image;
  // Match the upstream 450x500 warp, centre crop to 400x450, then resize.
  // Direct inverse mapping avoids a second full-size screenshot buffer.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = map(x + 0.5, y + 0.5);
      const px = p.x - 0.5;
      const py = p.y - 0.5;
      const ix = Math.floor(px);
      const iy = Math.floor(py);
      const fx = px - ix;
      const fy = py - iy;
      for (let c = 0; c < 3; c++) {
        let value = 0;
        for (let j = 0; j < 2; j++) {
          for (let k = 0; k < 2; k++) {
            const xx = ix + k;
            const yy = iy + j;
            if (xx >= 0 && xx < width && yy >= 0 && yy < height) {
              value += data[(yy * width + xx) * 4 + c] * (k ? fx : 1 - fx) * (j ? fy : 1 - fy);
            }
          }
        }
        out[c * n + y * W + x] = (value - MEAN[c]) / STD[c];
      }
    }
  }
  return out;
}

export function poseTensor(image) {
  const { data, width, height } = image;
  const side = Math.max(width, height) * 1.25;
  const input = new Float32Array(3 * 256 * 256);
  const left = width / 2 - side / 2;
  const top = height / 2 - side / 2;
  // OpenCV warpAffine samples the source directly with bilinear interpolation.
  // Canvas downscaling adds area filtering, which changes the small-grid signal.
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const px = left + (x / 256) * side;
      const py = top + (y / 256) * side;
      const ix = Math.floor(px);
      const iy = Math.floor(py);
      const fx = Math.round((px - ix) * 32) / 32;
      const fy = Math.round((py - iy) * 32) / 32;
      for (let c = 0; c < 3; c++) {
        let v = 0;
        for (let j = 0; j < 2; j++) {
          for (let k = 0; k < 2; k++) {
            const xx = ix + k;
            const yy = iy + j;
            if (xx >= 0 && xx < width && yy >= 0 && yy < height) {
              v += data[(yy * width + xx) * 4 + c] * (k ? fx : 1 - fx) * (j ? fy : 1 - fy);
            }
          }
        }
        input[c * 65536 + y * 256 + x] = (Math.round(v) - MEAN[c]) / STD[c];
      }
    }
  }
  return input;
}

async function poseCorners(source) {
  const { image: pixels } = sourcePixels(source);
  const { width, height } = pixels;
  const side = Math.max(width, height) * 1.25;
  const input = poseTensor(pixels);
  const outputs = await infer('pose', input);
  if (outputs.length !== 2 || outputs.some(o => o.data.length !== 4 * 512)) {
    throw Error('棋盘定位模型输出无效');
  }
  const argmax = (a, start) => {
    let j = 0;
    for (let i = 1; i < 512; i++) {
      if (a[start + i] > a[start + j]) j = i;
    }
    return j;
  };
  return Array.from({ length: 4 }, (_, i) => ({
    x: width / 2 - side / 2 + (argmax(outputs[0].data, i * 512) / 512) * side,
    y: height / 2 - side / 2 + (argmax(outputs[1].data, i * 512) / 512) * side,
  }));
}

export async function recognizeModelBoard(
  source,
  points,
  { flip = false, corners = null, onProgress = () => {}, isCancelled = () => false } = {}
) {
  onProgress('专用模型正在本机识别整个棋盘…');
  if (isCancelled()) throw Error('识别已取消');
  const k = corners ? (flip ? [...corners].reverse() : corners) : rectangleCorners(points, flip);
  // Crop strictly to the warped board bounding box to avoid copying a full 4K frame.
  const region = layoutCropRegion(k);
  const { image, offsetX, offsetY } = sourcePixels(source, region);
  const shifted = k.map(p => ({ x: p.x - offsetX, y: p.y - offsetY }));
  const input = layoutTensor(image, shifted);
  const outputs = await infer('layout', input);
  if (isCancelled()) throw Error('识别已取消');
  return { ...decodeLayout(outputs[0]), corners: k };
}

export async function detectModelBoards(source) {
  const k = await poseCorners(source);
  const width = source.naturalWidth || source.width;
  const height = source.naturalHeight || source.height;
  if (k.some(p => !Number.isFinite(p.x + p.y) || p.x < 0 || p.y < 0 || p.x > width || p.y > height)) return [];
  const flip = k[0].y + k[1].y > k[2].y + k[3].y;
  const visual = flip ? [...k].reverse() : k;
  const [tl, tr, bl, br] = visual;
  const x = (tl.x + bl.x) / 2;
  const right = (tr.x + br.x) / 2;
  const y = (tl.y + tr.y) / 2;
  const bottom = (bl.y + br.y) / 2;
  const dx = (right - x) / 8;
  const dy = (bottom - y) / 9;
  if (dx < 12 || dy < 12 || dx / dy < 0.65 || dx / dy > 1.5 || tl.x >= tr.x || bl.x >= br.x || tl.y >= bl.y || tr.y >= br.y) {
    return [];
  }
  const result = await recognizeModelBoard(source, [tl, br], { flip, corners: visual });
  if (!plausibleBoard(result)) return [];
  return [
    {
      x,
      y,
      right,
      bottom,
      score: result.confidence.reduce((a, b) => a + b, 0) / 9000,
      corners: visual,
      flip,
      model: true,
    },
  ];
}
