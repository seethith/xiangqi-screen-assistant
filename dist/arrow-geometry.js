import { splitMove, LABELS, color } from './domain.js';

function homography(from, to) {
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
    if (Math.abs(m[pivot][c]) < 1e-10) return null;
    [m[c], m[pivot]] = [m[pivot], m[c]];
    const d = m[c][c];
    for (let j = c; j < 9; j++) m[c][j] /= d;
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = m[r][c];
      for (let j = c; j < 9; j++) m[r][j] -= f * m[c][j];
    }
  }
  const a = m.map(r => r[8]);
  return (u, v) => {
    const w = a[6] * u + a[7] * v + 1;
    return [(a[0] * u + a[1] * v + a[2]) / w, (a[3] * u + a[4] * v + a[5]) / w];
  };
}

export function createGridMapper(points, corners = null) {
  if (Array.isArray(corners) && corners.length === 4) {
    const unit = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 0, y: 9 }, { x: 8, y: 9 }];
    const map = homography(unit, corners);
    if (map) {
      const top = Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y) / 8;
      const bottom = Math.hypot(corners[3].x - corners[2].x, corners[3].y - corners[2].y) / 8;
      const left = Math.hypot(corners[2].x - corners[0].x, corners[2].y - corners[0].y) / 9;
      const right = Math.hypot(corners[3].x - corners[1].x, corners[3].y - corners[1].y) / 9;
      const dx = (top + bottom) / 2;
      const dy = (left + right) / 2;
      return {
        point: (gx, gy) => map(gx, gy),
        at: (i, flip = false) => {
          const n = flip ? 89 - i : i;
          return map(n % 9, Math.floor(n / 9));
        },
        dx,
        dy,
      };
    }
  }
  const [a, b] = points;
  const dx = (b.x - a.x) / 8;
  const dy = (b.y - a.y) / 9;
  return {
    point: (gx, gy) => [a.x + gx * dx, a.y + gy * dy],
    at: (i, flip = false) => {
      const n = flip ? 89 - i : i;
      return [a.x + (n % 9) * dx, a.y + Math.floor(n / 9) * dy];
    },
    dx,
    dy,
  };
}

export function describeMove(board, move, flip = false) {
  const pair = splitMove(move);
  if (!pair || !board[pair[0]]) return null;
  const [from, to] = pair;
  const piece = board[from];
  const a = flip ? 89 - from : from;
  const b = flip ? 89 - to : to;
  const x = a % 9;
  const y = Math.floor(a / 9);
  const tx = b % 9;
  const ty = Math.floor(b / 9);
  const directions = [];
  if (tx !== x) directions.push(`向${tx > x ? '右' : '左'} ${Math.abs(tx - x)} 格`);
  if (ty !== y) directions.push(`向${ty > y ? '下' : '上'} ${Math.abs(ty - y)} 格`);
  const name = (color(piece) === 'w' ? '红' : '黑') + LABELS[piece];
  const target = board[to];
  return {
    from,
    to,
    name,
    fromText: `第 ${x + 1} 列 · 第 ${y + 1} 行`,
    toText: `第 ${tx + 1} 列 · 第 ${ty + 1} 行`,
    instruction: `把${name}${directions.join('，')}。${target ? `吃掉${color(target) === 'w' ? '红' : '黑'}${LABELS[target]}。` : ''}`,
    coordinateNote: '列从左往右、行从上往下数',
  };
}

export function makeArrow(move, points, width, height, flip = false, sourceId = '', corners = null) {
  const pair = splitMove(move);
  if (!pair) return null;
  const grid = createGridMapper(points, corners);
  return {
    sourceId,
    width,
    height,
    from: grid.at(pair[0], flip),
    to: grid.at(pair[1], flip),
    step: Math.min(grid.dx, grid.dy),
  };
}

export function arrowMetrics(a) {
  return { stroke: Math.max(3, a.step * 0.055), radius: a.step * 0.38, head: a.step * 0.21 };
}

export function masksPixel(x, y, a, padding = 0) {
  const { stroke, radius, head } = arrowMetrics(a);
  const [fx, fy] = a.from;
  const [tx, ty] = a.to;
  const dx = tx - fx;
  const dy = ty - fy;
  const t = Math.max(0, Math.min(1, ((x - fx) * dx + (y - fy) * dy) / Math.max(1, dx * dx + dy * dy)));
  const line = Math.hypot(x - fx - t * dx, y - fy - t * dy);
  const df = Math.hypot(x - fx, y - fy);
  const dt = Math.hypot(x - tx, y - ty);
  return (
    line < stroke / 2 + padding ||
    Math.abs(df - radius) < stroke / 2 + padding ||
    Math.abs(dt - radius) < stroke / 2 + padding ||
    df < a.step * 0.065 + padding ||
    dt < head + padding
  );
}

export function maskArrowFingerprints(current, baseline, points, flip, arrow, corners = null) {
  if (!arrow || !baseline) return current;
  const grid = createGridMapper(points, corners);
  const { dx, dy } = grid;
  const padding = (Math.max(dx, dy) * 0.66) / 20 * 1.2;
  return current.map((tile, index) => {
    const [cx, cy] = grid.at(index, flip);
    const left = cx - dx * 0.33;
    const top = cy - dy * 0.33;
    const out = tile.slice();
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20; x++) {
        if (masksPixel(left + ((x + 0.5) * dx * 0.66) / 20, top + ((y + 0.5) * dy * 0.66) / 20, arrow, padding)) {
          const p = (y * 20 + x) * 3;
          for (let k = 0; k < 3; k++) out[p + k] = baseline[index][p + k];
        }
      }
    }
    return out;
  });
}

export function arrowMarkup(a) {
  const { stroke, radius, head } = arrowMetrics(a);
  const [fx, fy] = a.from;
  const [tx, ty] = a.to;
  const angle = Math.atan2(ty - fy, tx - fx);
  const hx = tx - Math.cos(angle) * head;
  const hy = ty - Math.sin(angle) * head;
  const w = head * 0.58;
  const triangle = `${tx},${ty} ${hx - Math.sin(angle) * w},${hy + Math.cos(angle) * w} ${hx + Math.sin(angle) * w},${hy - Math.cos(angle) * w}`;
  const v = a.viewport || { x: 0, y: 0, width: a.width, height: a.height };
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${a.width}" height="${a.height}" viewBox="${v.x} ${v.y} ${v.width} ${v.height}" preserveAspectRatio="none">` +
    `<g fill="none" stroke="#0d2a1f" stroke-width="${stroke + 3.2}" opacity=".55" stroke-linecap="round">` +
    `<circle cx="${fx}" cy="${fy}" r="${radius}"/>` +
    `<circle cx="${tx}" cy="${ty}" r="${radius}"/>` +
    `<path d="M${fx} ${fy}L${tx} ${ty}"/>` +
    `</g>` +
    `<g fill="none" stroke="#22c58b" stroke-width="${stroke}" stroke-linecap="round" opacity=".95">` +
    `<circle cx="${fx}" cy="${fy}" r="${radius}"/>` +
    `<circle cx="${tx}" cy="${ty}" r="${radius}"/>` +
    `<path d="M${fx} ${fy}L${tx} ${ty}"/>` +
    `</g>` +
    `<circle cx="${fx}" cy="${fy}" r="${a.step * 0.065}" fill="#22c58b" stroke="#0d2a1f" stroke-width="1"/>` +
    `<polygon points="${triangle}" fill="#22c58b" stroke="#0d2a1f" stroke-width="1.2" stroke-linejoin="round"/>` +
    `</svg>`
  );
}
