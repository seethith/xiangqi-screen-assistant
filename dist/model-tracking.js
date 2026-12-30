import { START_FEN, writeFen, readFen, opposite, chineseMove, splitMove, placementErrors } from './domain.js';

const START_PLACEMENT = START_FEN.split(' ')[0];
const MODEL_LABELS = ['.', 'x', 'K', 'A', 'B', 'N', 'R', 'C', 'P', 'k', 'a', 'b', 'n', 'r', 'c', 'p'];
const LABEL_INDEX = Object.fromEntries(MODEL_LABELS.map((l, idx) => [l, idx]));
const equal = (a, b) => a.every((p, i) => p === b[i]);

// Exponential moving average over the 90x16 probability distribution.
// Absorbs 1-frame cursor/glow/animation glitches while converging in 2 frames on real moves.
export function createProbabilitySmoother(alpha = 0.62) {
  let state = null;
  let lastStamp = null;

  function decodeFromProbs(probs) {
    const board = Array(90).fill(null);
    const confidence = [];
    const uncertain = [];
    const missing = [];
    const sideUncertain = [];
    for (let i = 0; i < 90; i++) {
      const base = i * 16;
      let bestIdx = 0;
      let bestVal = -1;
      let secondVal = -1;
      for (let j = 0; j < 16; j++) {
        const v = probs[base + j];
        if (v > bestVal) {
          secondVal = bestVal;
          bestVal = v;
          bestIdx = j;
        } else if (v > secondVal) {
          secondVal = v;
        }
      }
      const label = MODEL_LABELS[bestIdx];
      confidence[i] = bestVal * 100;
      if (label === 'x') {
        missing.push(i);
        uncertain.push(i);
      } else if (label !== '.') {
        board[i] = label;
      }
      if (bestVal < 0.72 || bestVal - secondVal < 0.25) {
        if (!uncertain.includes(i)) uncertain.push(i);
      }
      if (board[i]) {
        const oppLabel = label === label.toUpperCase() ? label.toLowerCase() : label.toUpperCase();
        if (bestVal - probs[base + LABEL_INDEX[oppLabel]] < 0.25) sideUncertain.push(i);
      }
    }
    return { board, probs: new Float32Array(probs), confidence, uncertain, missing, sideUncertain, method: 'pretrained', canLearn: false };
  }

  return {
    reset(seedProbs = null) {
      state = seedProbs && seedProbs.length === 90 * 16 ? new Float32Array(seedProbs) : null;
      lastStamp = null;
    },
    update(result, frameStamp = null) {
      if (!result?.probs || result.probs.length !== 90 * 16) return result;
      if (!state) {
        state = new Float32Array(result.probs);
        lastStamp = frameStamp;
        return decodeFromProbs(state);
      }
      // Do not double-weight the exact same video frame.
      if (frameStamp !== null && frameStamp === lastStamp) {
        return decodeFromProbs(state);
      }
      lastStamp = frameStamp;
      const keep = 1 - alpha;
      for (let i = 0; i < 90 * 16; i++) {
        state[i] = keep * state[i] + alpha * result.probs[i];
      }
      return decodeFromProbs(state);
    },
  };
}

function squareClassProb(probs, squareIndex, piece) {
  if (!probs || probs.length !== 90 * 16) return 1;
  const idx = LABEL_INDEX[piece || '.'];
  return Math.max(1e-6, probs[squareIndex * 16 + idx]);
}

function mapMoveScore(probs, before, move) {
  const pair = splitMove(move);
  if (!pair || !probs || probs.length !== 90 * 16) return 0;
  const [from, to] = pair;
  return Math.log(squareClassProb(probs, from, null)) + Math.log(squareClassProb(probs, to, before[from]));
}

// Use the existing Fairy-Stockfish rule library to reconcile a model observation.
// Supports one missed reply, tolerates localized cursor/glow occlusion (when tolerateNoise=true),
// detects a fresh standard game, and rejects ambiguity and larger gaps.
export function matchRecognizedMoves(rules, position, result, maxNodes = 6000, options = {}) {
  const before = position.board;
  const target = result.board;
  const missingSet = new Set(result.missing || []);
  const uncertainSet = new Set(result.uncertain || []);
  const tolerateNoise = Boolean(options.tolerateNoise);

  const confidentDiffs = [];
  const noisyDiffs = [];
  for (let i = 0; i < 90; i++) {
    const isMissing = missingSet.has(i);
    const isUncertainDiff = uncertainSet.has(i) && before[i] !== target[i];
    if (isMissing || isUncertainDiff) {
      noisyDiffs.push(i);
    } else if (before[i] !== target[i]) {
      confidentDiffs.push(i);
    }
  }

  // Exact match with zero noise.
  if (!confidentDiffs.length && !noisyDiffs.length && equal(before, target)) {
    return { state: 'unchanged', moves: [] };
  }

  // Localized occlusion/glow tolerance (e.g. mouse cursor hovering over a piece or
  // glowing/rotating selection ring): 87+ squares match confirmed board cleanly.
  if (tolerateNoise && !confidentDiffs.length && noisyDiffs.length > 0 && noisyDiffs.length <= 3) {
    return { state: 'unchanged', moves: [], toleratedNoise: noisyDiffs.length };
  }

  // Strict mode (default for unit tests / unmasked verification) rejects any missing or uncertain diff.
  if (!tolerateNoise && noisyDiffs.length > 0) {
    return { state: 'uncertain', reason: '变化位置的识别置信度不足，等候下一帧' };
  }

  // If too many squares are occluded/noisy even in tolerant mode, wait for a clearer frame.
  if (noisyDiffs.length > 2) {
    return { state: 'uncertain', reason: '棋盘局部被遮挡或特效覆盖，等候画面恢复' };
  }

  const targetFen = writeFen(target).split(' ')[0];
  const beforeFen = writeFen(before).split(' ')[0];

  // Detect a clean reset to the standard opening position (a new game started).
  if (confidentDiffs.length > 4) {
    if (!noisyDiffs.length && targetFen === START_PLACEMENT && beforeFen !== START_PLACEMENT && !uncertainSet.size) {
      return {
        state: 'new-game',
        moves: [],
        startSide: 'w',
        nextSide: 'w',
        correctedTurn: false,
        fromFen: writeFen(before, position.side),
        placement: targetFen,
      };
    }
    return { state: 'uncertain', reason: '局面变化过大，需重新核对' };
  }

  const maskedSet = new Set(noisyDiffs);
  const hasPartialMask = tolerateNoise && maskedSet.size > 0;

  let nodes = 0;
  let overLimit = false;

  const diffCountAfterMove = (base, move) => {
    const pair = splitMove(move);
    if (!pair) return 99;
    const [from, to] = pair;
    // Never accept a move whose own from/to squares are occluded.
    if (hasPartialMask && (maskedSet.has(from) || maskedSet.has(to))) return 99;
    let diff = 0;
    for (let i = 0; i < 90; i++) {
      if (hasPartialMask && maskedSet.has(i)) continue;
      const piece = i === from ? null : i === to ? base[from] : base[i];
      if (piece !== target[i]) diff++;
    }
    return diff;
  };

  function matchesObserved(boardObj) {
    if (!hasPartialMask) return boardObj.fen().split(' ')[0] === targetFen;
    const cand = readFen(boardObj.fen()).board;
    for (let i = 0; i < 90; i++) {
      if (maskedSet.has(i)) continue;
      if (cand[i] !== target[i]) return false;
    }
    return true;
  }

  function search(side, plies) {
    const board = new rules.Board('xiangqi', writeFen(before, side));
    const found = [];
    const legal = () => board.legalMoves().trim().split(/\s+/).filter(Boolean);
    try {
      for (const move of legal()) {
        if (plies === 1) {
          if (diffCountAfterMove(before, move) !== 0) continue;
          board.push(move);
          if (matchesObserved(board)) {
            found.push({
              moves: [move],
              placement: board.fen().split(' ')[0],
              score: mapMoveScore(result.probs, before, move),
            });
          }
          board.pop();
        } else if (!hasPartialMask) {
          // A single reply can change at most 2 squares; skip moves leaving >2 differences.
          const afterDiff = diffCountAfterMove(before, move);
          if (afterDiff === 0 || afterDiff > 2) continue;
          board.push(move);
          for (const reply of legal()) {
            if (++nodes > maxNodes) {
              overLimit = true;
              break;
            }
            board.push(reply);
            if (matchesObserved(board)) {
              found.push({ moves: [move, reply], placement: board.fen().split(' ')[0], score: 0 });
            }
            board.pop();
          }
          board.pop();
        }
        if (overLimit || found.length > 1) break;
      }
      return found;
    } finally {
      board.delete();
    }
  }

  const matched = (entry, startSide) => ({
    state: 'move',
    moves: entry.moves,
    startSide,
    nextSide: entry.moves.length % 2 ? opposite(startSide) : startSide,
    correctedTurn: startSide !== position.side,
    fromFen: writeFen(before, position.side),
    placement: entry.placement,
    toleratedNoise: noisyDiffs.length,
  });

  // A unique observed single move identifies its mover even if the initial turn
  // was entered incorrectly. A static image never supplies that information.
  for (const side of [position.side, opposite(position.side)]) {
    const found = search(side, 1);
    if (found.length === 1) return matched(found[0], side);
    if (found.length > 1) return { state: 'uncertain', reason: '走棋顺序不唯一，请重新核对' };
  }

  if (!hasPartialMask) {
    const found = search(position.side, 2);
    if (found.length === 1 && !overLimit) return matched(found[0], position.side);
    return {
      state: 'uncertain',
      reason: overLimit
        ? '同步搜索达到上限，请重新核对'
        : found.length
          ? '走棋顺序不唯一，请重新核对'
          : '画面无法对应一至两步合法走法',
    };
  }
  return { state: 'uncertain', reason: '变化位置的识别置信度不足，等候下一帧' };
}

// Prepare the complete new game before committing it to the UI. Correcting a
// stale turn resets incompatible history; normal tracking retains all history.
export function reconcileTrackedPosition(rules, position, match) {
  if (match.state !== 'move' || match.fromFen !== writeFen(position.board, position.side)) {
    throw Error('局面已变化，重新读取后再同步');
  }
  const corrected = match.startSide !== position.side;
  const next = {
    ...position,
    board: position.board.slice(),
    baseFen: corrected
      ? writeFen(position.board, match.startSide)
      : position.baseFen || writeFen(position.board, position.side),
    moves: corrected ? [] : [...(position.moves || [])],
    names: corrected ? [] : [...(position.names || [])],
  };
  const board = new rules.Board('xiangqi', next.baseFen);
  try {
    for (const move of next.moves) {
      if (!board.push(move)) throw Error('走棋记录不一致，请核对局面');
    }
    for (const move of match.moves) {
      const text = chineseMove(readFen(board.fen()).board, move);
      if (!board.push(move)) throw Error('识别到的走法不合法');
      next.moves.push(move);
      next.names.push(text);
    }
    const actual = readFen(board.fen());
    if (actual.side !== match.nextSide || board.fen().split(' ')[0] !== match.placement) {
      throw Error('同步结果与画面不一致');
    }
    return { ...next, ...actual };
  } finally {
    board.delete();
  }
}

export function createObservationGate() {
  let key = '';
  let stamp = null;
  return {
    reset() {
      key = '';
      stamp = null;
    },
    observe(match, frameStamp) {
      if (match.state !== 'move' && match.state !== 'new-game') {
        this.reset();
        return match;
      }
      const next = JSON.stringify([match.state, match.fromFen, match.placement, match.startSide, match.moves]);
      if (key === next && stamp !== frameStamp) {
        this.reset();
        return match;
      }
      key = next;
      stamp = frameStamp;
      return {
        state: 'pending',
        reason: match.state === 'new-game' ? '检测到新开局，正在用下一帧确认' : '已发现走子，正在用下一帧确认行棋方',
      };
    },
  };
}

// Cache predicted our-side replies from opponent-turn multi-PV lines so an expected
// opponent move can display a reply immediately (0ms) while background search refines it.
export function buildPonderCache(rules, opponentPosition, results) {
  const cache = new Map();
  if (!rules || !opponentPosition || !Array.isArray(results)) return cache;
  const fen = writeFen(opponentPosition.board, opponentPosition.side);
  for (const r of results) {
    if (!r.pv || r.pv.length < 2 || r.depth < 8 || r.bound) continue;
    const oppMove = r.pv[0];
    if (cache.has(oppMove)) continue;
    const b = new rules.Board('xiangqi', fen);
    try {
      if (!b.push(oppMove)) continue;
      const afterOpp = readFen(b.fen());
      const replyMove = r.pv[1];
      if (!b.push(replyMove)) continue;
      cache.set(oppMove, {
        fenAfter: writeFen(afterOpp.board, afterOpp.side),
        side: afterOpp.side,
        replyMove,
        pv: r.pv.slice(1),
        // Score in opponent's search is from opponent's POV; negate for our POV.
        score: -r.score,
        scoreType: r.scoreType,
        depth: Math.max(1, r.depth - 1),
      });
    } catch {
      // Skip malformed PV lines cleanly.
    } finally {
      b.delete();
    }
  }
  return cache;
}

// Determine a legally valid side-to-move for a freshly recognized static board.
// If one side's general is already in check, chess rules uniquely prove that side must move next.
// If neither side produces a legal Xiangqi FEN (e.g. both generals simultaneously in check), returns valid=false.
export function inferValidSide(rules, board, preferred = 'w') {
  if (!rules || !Array.isArray(board) || placementErrors(board).length) {
    return { valid: false, side: preferred, inferred: false };
  }
  const isLegalTurn = side => {
    const fen = writeFen(board, side);
    if (rules.validateFen(fen, 'xiangqi') !== 1) return false;
    const other = new rules.Board('xiangqi', writeFen(board, opposite(side)));
    try {
      return !other.isCheck();
    } catch {
      return false;
    } finally {
      other.delete();
    }
  };
  const prefOk = isLegalTurn(preferred);
  const alt = opposite(preferred);
  const altOk = isLegalTurn(alt);
  if (prefOk && !altOk) return { valid: true, side: preferred, inferred: true };
  if (prefOk) return { valid: true, side: preferred, inferred: false };
  if (altOk) return { valid: true, side: alt, inferred: true };
  return { valid: false, side: preferred, inferred: false };
}

// Fingerprint masking and low-contrast skins can hide changes. Always revisit
// the actual piece identities, including while an old arrow is on screen.
export const semanticProbeDue = (now, last) => now - last >= 1500;
