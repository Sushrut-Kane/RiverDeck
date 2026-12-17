/*
 * ai.js — honest, hard-to-read opponents.
 *
 * HONESTY: every AI decides using ONLY its own two hole cards, the shared
 * board, the public betting, public stack sizes, and hands that were actually
 * SHOWN at showdown. It never sees your cards or the deck and never gets a
 * nudge to win or lose.
 *
 * HOW A DECISION IS MADE
 *   1. Ranges.  Every opponent's 1,326 possible holdings are weighted by how
 *      likely their actions this hand would be with each holding, using their
 *      tracked tendencies (VPIP, PFR, 3-bet, fold-to-bet, aggression, bluffs
 *      shown at showdown...). The AI also models ITS OWN range the way the
 *      table sees it, so it knows where its hand sits within that range.
 *   2. Equity.  A Monte Carlo rollout deals opponents hands FROM those weighted
 *      ranges (not uniformly) and runs until the estimate is tight or the time
 *      budget is spent, using a fast bitmask hand evaluator.
 *   3. Expected value.  Fold / check / call / bet / raise are each scored in
 *      chips: fold equity from a minimum-defence model, equity when called,
 *      realised equity by position, implied and reverse-implied odds, stack-to-
 *      pot ratio, side-pot caps, and an ICM survival term in tournaments.
 *   4. Balance.  A range-based strategy decides how often to bet value, how
 *      many bluffs go with it (bet/(pot+2·bet) on the river, more on earlier
 *      streets), when to trap strong hands, and how wide to defend
 *      (minimum-defence frequency). Bet SIZES are drawn from the same
 *      distribution for value and bluffs, so neither betting nor sizing gives
 *      the hand away.
 *   5. Mix.  The final action is sampled from a blend of the balanced strategy
 *      and the best-EV (exploitative) choice; the blend depends on personality,
 *      difficulty and how much the AI has learned about the table.
 */

// ============================================================================
// Personalities & difficulty
// ============================================================================

const AI_ARCHETYPES = [
  { label: 'Tight-aggressive', looseness: 0.9, aggression: 1.1, bluff: 1.0, callDown: 0.95, exploit: 0.65, trap: 0.16, icm: 0.45, tilt: 0.1, sizeBias: 0 },
  { label: 'Loose-aggressive', looseness: 1.22, aggression: 1.28, bluff: 1.35, callDown: 1.0, exploit: 0.55, trap: 0.12, icm: 0.3, tilt: 0.3, sizeBias: 0.1 },
  { label: 'Calling station', looseness: 1.3, aggression: 0.72, bluff: 0.45, callDown: 1.35, exploit: 0.25, trap: 0.1, icm: 0.2, tilt: 0.2, sizeBias: -0.2 },
  { label: 'Maniac', looseness: 1.4, aggression: 1.5, bluff: 1.8, callDown: 1.08, exploit: 0.3, trap: 0.06, icm: 0.12, tilt: 0.5, sizeBias: 0.25 },
  { label: 'Tricky regular', looseness: 1.02, aggression: 1.05, bluff: 1.15, callDown: 1.0, exploit: 0.72, trap: 0.3, icm: 0.5, tilt: 0.12, sizeBias: 0 }
];

// Difficulty changes how WELL the AI thinks (rollout budget, how much it
// learns from the table, how closely it follows the balanced frequencies) —
// never what it can see.
const AI_LEVELS = {
  easy: { exploit: 0.3, ms: 8, maxIt: 700, minIt: 200, noise: 0.07, balance: 0.55, reads: 0.3 },
  normal: { exploit: 0.85, ms: 24, maxIt: 3000, minIt: 400, noise: 0.015, balance: 1, reads: 1 },
  hard: { exploit: 1, ms: 50, maxIt: 8000, minIt: 800, noise: 0, balance: 1, reads: 1 }
};

function makePersonality(seat) {
  const index = Number.isInteger(seat) ? Math.max(0, seat - 1) : 0;
  return { ...AI_ARCHETYPES[index % AI_ARCHETYPES.length] };
}

function aiLevelOf(game) {
  return AI_LEVELS[game && game.aiLevel] || AI_LEVELS.normal;
}

// ============================================================================
// Small helpers
// ============================================================================

function aiNow() {
  return (typeof performance !== 'undefined' && performance && performance.now) ? performance.now() : Date.now();
}
function aiSig(x) { return 1 / (1 + Math.exp(-x)); }
function aiClamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
function aiBump01(center, width, x) { const z = (x - center) / width; return Math.exp(-z * z); }
function aiCardId(c) { return (c.rank - 2) * 4 + c.suit; }
function aiIds(cards) {
  const out = new Array(cards ? cards.length : 0);
  for (let i = 0; i < out.length; i++) out[i] = aiCardId(cards[i]);
  return out;
}
function aiPopcount(x) { let n = 0; while (x) { x &= x - 1; n++; } return n; }

// ============================================================================
// Two-card combinations (indexed 0..1325)
// ============================================================================

const AI_COMBOS = 1326;
const AI_COMBO_A = new Uint8Array(AI_COMBOS);
const AI_COMBO_B = new Uint8Array(AI_COMBOS);
const AI_COMBO_OF = new Int16Array(52 * 52).fill(-1);
(function aiBuildCombos() {
  let i = 0;
  for (let a = 0; a < 51; a++) {
    for (let b = a + 1; b < 52; b++) {
      AI_COMBO_A[i] = a; AI_COMBO_B[i] = b;
      AI_COMBO_OF[a * 52 + b] = i; AI_COMBO_OF[b * 52 + a] = i;
      i++;
    }
  }
})();
function aiComboIndex(a, b) { return AI_COMBO_OF[a * 52 + b]; }

// ============================================================================
// Fast hand evaluator (bitmasks, no allocation). Returns one integer whose
// order matches evaluator.js exactly: category<<20 | five 4-bit tiebreakers.
// ============================================================================

const AI_RC = new Uint8Array(13);
const AI_SC = new Uint8Array(4);
const AI_SM = new Uint16Array(4);

function aiStraightHigh(mask) {
  for (let hi = 12; hi >= 4; hi--) {
    const m = 0x1F << (hi - 4);
    if ((mask & m) === m) return hi + 2;
  }
  if ((mask & 0x100F) === 0x100F) return 5; // wheel A-2-3-4-5
  return 0;
}

function aiTopBits(mask, count, skip1, skip2) {
  let out = 0, got = 0;
  for (let r = 12; r >= 0 && got < count; r--) {
    if (r === skip1 || r === skip2) continue;
    if (mask & (1 << r)) { out = (out << 4) | (r + 2); got++; }
  }
  while (got < count) { out <<= 4; got++; }
  return out;
}

function aiFastEval(cards, n) {
  AI_RC.fill(0); AI_SC.fill(0); AI_SM.fill(0);
  let rankMask = 0;
  for (let i = 0; i < n; i++) {
    const c = cards[i];
    const r = c >> 2, s = c & 3;
    AI_RC[r]++; AI_SC[s]++; AI_SM[s] |= 1 << r; rankMask |= 1 << r;
  }
  let flushSuit = -1;
  for (let s = 0; s < 4; s++) if (AI_SC[s] >= 5) flushSuit = s;
  if (flushSuit >= 0) {
    const sf = aiStraightHigh(AI_SM[flushSuit]);
    if (sf) return (9 << 20) | (sf << 16);
  }
  let quad = -1, trip1 = -1, trip2 = -1, pair1 = -1, pair2 = -1;
  for (let r = 12; r >= 0; r--) {
    const k = AI_RC[r];
    if (k === 4) quad = r;
    else if (k === 3) { if (trip1 < 0) trip1 = r; else if (trip2 < 0) trip2 = r; }
    else if (k === 2) { if (pair1 < 0) pair1 = r; else if (pair2 < 0) pair2 = r; }
  }
  if (quad >= 0) return (8 << 20) | ((quad + 2) << 16) | (aiTopBits(rankMask, 1, quad, -1) << 12);
  if (trip1 >= 0 && (trip2 >= 0 || pair1 >= 0)) {
    const p = Math.max(trip2, pair1);
    return (7 << 20) | ((trip1 + 2) << 16) | ((p + 2) << 12);
  }
  if (flushSuit >= 0) return (6 << 20) | aiTopBits(AI_SM[flushSuit], 5, -1, -1);
  const st = aiStraightHigh(rankMask);
  if (st) return (5 << 20) | (st << 16);
  if (trip1 >= 0) return (4 << 20) | ((trip1 + 2) << 16) | (aiTopBits(rankMask, 2, trip1, -1) << 8);
  if (pair2 >= 0) {
    return (3 << 20) | ((pair1 + 2) << 16) | ((pair2 + 2) << 12) | (aiTopBits(rankMask, 1, pair1, pair2) << 8);
  }
  if (pair1 >= 0) return (2 << 20) | ((pair1 + 2) << 16) | (aiTopBits(rankMask, 3, pair1, -1) << 4);
  return (1 << 20) | aiTopBits(rankMask, 5, -1, -1);
}

// Card-object convenience wrapper (5-7 cards). Higher number = better hand.
function evaluateFast(cards) {
  return aiFastEval(aiIds(cards), cards.length);
}

// ============================================================================
// Preflop strength: real equities for all 169 starting hands (heads-up vs a
// random hand, and 4-way vs three random hands), generated offline with 60k
// rollouts each. Hands are ranked on a blend of both so suited connectors and
// pairs (which play well multiway) aren't buried under weak offsuit aces.
// Order: for hi = A..2, lo = hi..2 → pair, or suited then offsuit.
// ============================================================================

const AI_PF_EQ1 = [854,670,652,662,644,653,637,652,626,626,607,620,598,607,589,601,577,600,576,589,569,581,557,574,548,821,639,616,627,607,622,596,600,577,583,557,573,550,564,536,559,537,551,524,542,515,528,506,799,602,583,595,570,577,555,561,534,541,516,542,510,528,500,514,494,508,484,503,476,773,578,554,556,532,542,513,521,499,504,479,500,472,493,461,479,457,476,443,752,544,516,521,498,506,477,492,460,473,440,463,436,456,426,449,416,717,509,486,490,461,472,447,456,426,439,409,432,400,424,391,691,480,448,461,432,446,413,427,394,409,373,402,368,665,455,425,433,403,419,386,400,368,380,346,634,432,399,412,380,398,360,377,339,602,415,380,396,361,379,340,575,386,350,368,331,540,362,322,501];
const AI_PF_EQ3 = [637,415,387,401,366,388,353,371,340,346,312,335,300,325,289,311,275,320,283,311,273,305,263,292,253,582,379,352,369,334,353,328,330,295,310,270,296,263,292,253,283,244,275,237,266,227,262,220,535,359,325,346,312,319,285,299,262,275,240,270,235,263,223,254,212,246,209,243,205,491,338,304,309,280,293,257,270,234,255,213,246,209,241,198,236,193,225,186,454,306,277,287,253,271,230,249,213,235,191,227,186,222,178,217,171,414,285,248,267,232,244,213,229,192,215,171,210,166,202,165,375,267,229,247,210,231,193,214,174,195,159,192,152,343,248,212,235,197,215,177,198,160,186,145,316,236,203,219,186,204,164,186,146,291,226,190,213,172,195,154,263,206,165,188,150,244,183,138,220];

// AI_PF_TOP[combo] = fraction of all starting hands that rank above it
// (0 = aces, ~1 = the worst offsuit trash).
const AI_PF_TOP = new Float32Array(AI_COMBOS);
(function aiBuildPreflop() {
  const classes = [];
  let idx = 0;
  for (let hi = 14; hi >= 2; hi--) {
    for (let lo = hi; lo >= 2; lo--) {
      const kinds = hi === lo ? [0] : [1, 2]; // 0 pair, 1 suited, 2 offsuit
      for (const kind of kinds) {
        const eq1 = AI_PF_EQ1[idx] / 1000, eq3 = AI_PF_EQ3[idx] / 1000;
        idx++;
        classes.push({ key: hi * 100 + lo * 3 + kind, count: kind === 0 ? 6 : kind === 1 ? 4 : 12,
          score: 0.55 * eq1 / 0.5 + 0.45 * eq3 / 0.25 });
      }
    }
  }
  classes.sort((a, b) => b.score - a.score);
  const topByKey = {};
  let cum = 0;
  for (const c of classes) { topByKey[c.key] = (cum + c.count / 2) / AI_COMBOS; cum += c.count; }
  for (let i = 0; i < AI_COMBOS; i++) {
    const a = AI_COMBO_A[i], b = AI_COMBO_B[i];
    const ra = (a >> 2) + 2, rb = (b >> 2) + 2;
    const hi = Math.max(ra, rb), lo = Math.min(ra, rb);
    const kind = ra === rb ? 0 : (a & 3) === (b & 3) ? 1 : 2;
    AI_PF_TOP[i] = topByKey[hi * 100 + lo * 3 + kind];
  }
})();

function preflopTop(hole) {
  return AI_PF_TOP[aiComboIndex(aiCardId(hole[0]), aiCardId(hole[1]))];
}

// ============================================================================
// Draws & board texture
// ============================================================================

const AI_POP5 = new Uint8Array(32);
for (let i = 0; i < 32; i++) AI_POP5[i] = aiPopcount(i);

// 13-bit rank mask (bit 0 = deuce) -> 14-bit mask where bit 0 is the low ace.
function aiMask14(m13) { return (m13 << 1) | ((m13 >> 12) & 1); }

// Ranks that would complete a straight (bitmask, low ace folded into bit 13),
// or -1 if a straight is already made.
function aiStraightOuts(mask14) {
  let outs = 0;
  for (let lo = 0; lo <= 9; lo++) {
    const win = (mask14 >> lo) & 0x1F;
    const cnt = AI_POP5[win];
    if (cnt === 5) return -1;
    if (cnt === 4) outs |= ((~win) & 0x1F) << lo;
  }
  if (outs & 1) outs = (outs | (1 << 13)) & ~1;
  return outs;
}

// Drawing potential of a holding on the flop/turn: 0 none, 0.4 one-way
// straight draw, 0.8 open-ender / double gutter, 0.85 flush draw, 1 combo.
// The hole cards must actually contribute — a draw that lives entirely on the
// board belongs to everyone and is worth nothing extra.
function aiDrawIds(h1, h2, board) {
  const n = board.length;
  if (n < 3 || n > 4) return 0;
  const sc = [0, 0, 0, 0];
  let bm = 0;
  for (let i = 0; i < n; i++) { sc[board[i] & 3]++; bm |= 1 << (board[i] >> 2); }
  const s1 = h1 & 3, s2 = h2 & 3;
  const c1 = sc[s1] + 1 + (s2 === s1 ? 1 : 0);
  const c2 = sc[s2] + 1 + (s1 === s2 ? 1 : 0);
  const flush = c1 === 4 || c2 === 4;
  const am = bm | (1 << (h1 >> 2)) | (1 << (h2 >> 2));
  const allOuts = aiStraightOuts(aiMask14(am));
  let straight = 0;
  if (allOuts > 0) {
    const boardOuts = aiStraightOuts(aiMask14(bm));
    const mine = allOuts & ~(boardOuts > 0 ? boardOuts : 0);
    const c = aiPopcount(mine);
    straight = c >= 2 ? 0.8 : c === 1 ? 0.4 : 0;
  }
  if (flush && straight >= 0.8) return 1;
  return Math.max(flush ? 0.85 : 0, straight);
}

function drawStrength(hole, community) {
  return aiDrawIds(aiCardId(hole[0]), aiCardId(hole[1]), aiIds(community));
}

// Wet = many draws possible. Used for bet sizing and c-bet frequency.
function aiTexture(board) {
  const n = board.length;
  if (!n) return { wet: 0, paired: false, flushy: false };
  const sc = [0, 0, 0, 0];
  const rc = new Uint8Array(13);
  let mask = 0;
  for (const c of board) { sc[c & 3]++; rc[c >> 2]++; mask |= 1 << (c >> 2); }
  const maxSuit = Math.max(...sc);
  const paired = rc.some(k => k >= 2);
  const m14 = aiMask14(mask);
  let conn = 0;
  for (let lo = 0; lo <= 9; lo++) conn = Math.max(conn, AI_POP5[(m14 >> lo) & 0x1F]);
  let wet = 0;
  if (maxSuit === 2) wet += 0.25;
  if (maxSuit >= 3) wet += 0.45;
  wet += conn >= 4 ? 0.5 : conn === 3 ? 0.35 : conn === 2 ? 0.12 : 0;
  if (paired) wet -= 0.1;
  return { wet: aiClamp(wet, 0, 1), paired, flushy: maxSuit >= 3 };
}

// The newest board card looks dangerous: a high overcard, a third flush card,
// a card that pairs the board, or one that puts four to a straight out there.
function scaryBoardCard(community) {
  if (community.length < 4) return false;
  const flop = community.slice(0, 3);
  const newest = community[community.length - 1];
  const maxFlop = Math.max(...flop.map(c => c.rank));
  if (newest.rank > maxFlop && newest.rank >= 12) return true;
  const suits = [0, 0, 0, 0];
  for (const c of community) suits[c.suit]++;
  if (suits[newest.suit] >= 3) return true;
  if (community.slice(0, -1).some(c => c.rank === newest.rank)) return true;
  let mask = 0;
  for (const c of community) mask |= 1 << (c.rank - 2);
  const m14 = aiMask14(mask);
  for (let lo = 0; lo <= 9; lo++) if (AI_POP5[(m14 >> lo) & 0x1F] >= 4) return true;
  return false;
}

// ============================================================================
// Board strength tables: for one board, the strength of every possible
// holding as a percentile (0..1) against all other holdings, plus a bonus for
// live draws on the flop/turn. A pair that's only on the board scores low
// because everyone shares it. Cached per board.
// ============================================================================

const AI_BOARD_CACHE = new Map();

function aiBoardTable(board) {
  const key = board.slice().sort((a, b) => a - b).join(',');
  const hit = AI_BOARD_CACHE.get(key);
  if (hit) return hit;

  const n = board.length;
  const s = new Float32Array(AI_COMBOS).fill(-1);
  const d = new Float32Array(AI_COMBOS);
  const dead = new Uint8Array(52);
  for (const c of board) dead[c] = 1;
  const valid = [];
  for (let i = 0; i < AI_COMBOS; i++) if (!dead[AI_COMBO_A[i]] && !dead[AI_COMBO_B[i]]) valid.push(i);

  if (n === 0) {
    for (const i of valid) s[i] = 1 - AI_PF_TOP[i];
  } else {
    const buf = new Array(n + 2);
    for (let j = 0; j < n; j++) buf[j + 2] = board[j];
    const scores = new Float64Array(AI_COMBOS);
    for (const i of valid) { buf[0] = AI_COMBO_A[i]; buf[1] = AI_COMBO_B[i]; scores[i] = aiFastEval(buf, n + 2); }
    valid.sort((x, y) => scores[x] - scores[y]);
    const m = valid.length;
    for (let j = 0; j < m;) {
      let k = j;
      while (k + 1 < m && scores[valid[k + 1]] === scores[valid[j]]) k++;
      const pct = m > 1 ? ((j + k) / 2) / (m - 1) : 0.5;
      for (let z = j; z <= k; z++) s[valid[z]] = pct;
      j = k + 1;
    }
    if (n < 5) {
      const f = n === 3 ? 0.3 : 0.17;
      for (const i of valid) {
        const dr = aiDrawIds(AI_COMBO_A[i], AI_COMBO_B[i], board);
        d[i] = dr;
        if (dr) s[i] = s[i] + (1 - s[i]) * dr * f;
      }
    }
  }
  const order = Uint16Array.from(valid).sort((x, y) => s[x] - s[y]);
  let base = 0;
  for (const i of valid) base += s[i];
  base = valid.length ? base / valid.length : 0.5;

  const table = { s, d, order, base, tex: aiTexture(board) };
  if (AI_BOARD_CACHE.size > 48) AI_BOARD_CACHE.delete(AI_BOARD_CACHE.keys().next().value);
  AI_BOARD_CACHE.set(key, table);
  return table;
}

// Rank every combo within a weighted range: out[c] = share of the range that
// is weaker than c (0 = bottom of the range, 1 = top).
function aiRelativeQ(w, table, out) {
  let total = 0;
  const order = table.order;
  for (let j = 0; j < order.length; j++) total += w[order[j]];
  let cum = 0;
  for (let j = 0; j < order.length; j++) {
    const i = order[j];
    out[i] = total > 0 ? (cum + w[i] / 2) / total : 0.5;
    cum += w[i];
  }
  return out;
}

// ============================================================================
// Opponent modelling: decayed, prior-smoothed public statistics.
// Recent hands count more (decay), so the AI notices when someone changes gear.
// ============================================================================

const AI_STAT_PRIORS = {
  vpip: [0.27, 10], pfr: [0.17, 10], limp: [0.12, 8], threeBet: [0.07, 12],
  cbet: [0.6, 6], foldToCbet: [0.45, 8], foldVsBet: [0.45, 10], aggPost: [0.32, 10],
  bluffShown: [0.28, 5], wtsd: [0.3, 8]
};
const AI_STAT_DECAY = 0.985;

function aiStats(player) {
  if (!player.tendencies) player.tendencies = {};
  if (!player.tendencies.stats) player.tendencies.stats = {};
  return player.tendencies.stats;
}

function aiBump(player, name, x) {
  const st = aiStats(player);
  const e = st[name] || (st[name] = { k: 0, n: 0 });
  e.k = e.k * AI_STAT_DECAY + x;
  e.n = e.n * AI_STAT_DECAY + 1;
}

function aiStat(player, name, reads) {
  const [mean, m] = AI_STAT_PRIORS[name];
  const e = aiStats(player)[name];
  if (!e) return mean;
  const raw = (e.k + mean * m) / (e.n + m);
  return mean + (raw - mean) * reads;
}

function aiStatConf(player, name, reads) {
  const e = aiStats(player)[name];
  if (!e) return 0;
  return (e.n / (e.n + AI_STAT_PRIORS[name][1])) * reads;
}

function aiProfile(player, reads) {
  return {
    vpip: aiStat(player, 'vpip', reads),
    pfr: aiStat(player, 'pfr', reads),
    threeBet: aiStat(player, 'threeBet', reads),
    foldVsBet: aiStat(player, 'foldVsBet', reads),
    foldToCbet: aiStat(player, 'foldToCbet', reads),
    aggPost: aiStat(player, 'aggPost', reads),
    bluff: aiStat(player, 'bluffShown', reads),
    pfrConf: aiStatConf(player, 'pfr', reads),
    tbConf: aiStatConf(player, 'threeBet', reads),
    conf: aiStatConf(player, 'foldVsBet', reads)
  };
}

function aiIsAggressive(e) { return e.action === 'bet' || e.action === 'raise'; }

function aiPreflopAggressor(acts) {
  let id = null;
  for (const e of acts) if (e.street === 'Pre-Flop' && aiIsAggressive(e)) id = e.playerId;
  return id;
}

// Called by the game right after every action is recorded (all players,
// including you — it's public information).
function observeAction(player, entry, game) {
  if (!player || !entry) return;
  const acts = (game && game.handActions) || [];
  let at = acts.lastIndexOf(entry);
  if (at < 0) at = acts.length;
  const prior = acts.slice(0, at);
  const aggressive = aiIsAggressive(entry);

  if (entry.street === 'Pre-Flop') {
    const pre = prior.filter(e => e.street === 'Pre-Flop');
    const mine = pre.filter(e => e.playerId === player.id);
    const raises = pre.filter(aiIsAggressive);
    if (mine.length === 0) {
      aiBump(player, 'vpip', entry.action === 'call' || aggressive ? 1 : 0);
      aiBump(player, 'pfr', aggressive ? 1 : 0);
      if (raises.length === 0 && entry.action !== 'check') aiBump(player, 'limp', entry.action === 'call' ? 1 : 0);
    }
    if (raises.length === 1 && raises[0].playerId !== player.id) {
      const raiseAt = pre.indexOf(raises[0]);
      const actedSince = pre.slice(raiseAt + 1).some(e => e.playerId === player.id);
      if (!actedSince) aiBump(player, 'threeBet', entry.action === 'raise' ? 1 : 0);
    }
    return;
  }

  if (entry.action !== 'fold') aiBump(player, 'aggPost', aggressive ? 1 : 0);
  const street = prior.filter(e => e.street === entry.street);
  const pfa = aiPreflopAggressor(prior);
  if (entry.toCall > 0) {
    aiBump(player, 'foldVsBet', entry.action === 'fold' ? 1 : 0);
    if (entry.street === 'Flop' && pfa !== null && pfa !== player.id) {
      const firstBet = street.find(aiIsAggressive);
      if (firstBet && firstBet.playerId === pfa) {
        const betAt = street.indexOf(firstBet);
        if (!street.slice(betAt + 1).some(e => e.playerId === player.id)) {
          aiBump(player, 'foldToCbet', entry.action === 'fold' ? 1 : 0);
        }
      }
    }
  } else if (entry.street === 'Flop' && pfa === player.id &&
      !street.some(aiIsAggressive) && !street.some(e => e.playerId === player.id)) {
    aiBump(player, 'cbet', aggressive ? 1 : 0);
  }
}

// Called once when a hand ends. Only hands that were actually SHOWN are used
// to learn who bluffs — mucked cards stay secret, exactly as at a real table.
function observeHandEnd(game, showdown) {
  const acts = game.handActions || [];
  const board = game.community || [];
  const finalTable = board.length === 5 ? aiBoardTable(aiIds(board)) : null;
  for (const p of game.players || []) {
    if (!p.hole || p.hole.length !== 2) continue;
    const foldedPre = acts.some(e => e.playerId === p.id && e.street === 'Pre-Flop' && e.action === 'fold');
    if (board.length >= 3 && !foldedPre) aiBump(p, 'wtsd', showdown && !p.folded ? 1 : 0);
    if (showdown && finalTable && !p.folded && p.shown) {
      const lateAggression = acts.some(e => e.playerId === p.id &&
        (e.street === 'Turn' || e.street === 'River') && aiIsAggressive(e));
      if (lateAggression) {
        const s = finalTable.s[aiComboIndex(aiCardId(p.hole[0]), aiCardId(p.hole[1]))];
        aiBump(p, 'bluffShown', s < 0.45 ? 1 : 0);
      }
    }
  }
}

// ============================================================================
// Range construction: action likelihoods
// ============================================================================

// Preflop: t = the holding's top-fraction (0 = aces). Widths come from the
// player's observed VPIP / PFR / 3-bet frequencies.
function aiPreflopLike(t, action, raisesBefore, prof, isBB) {
  if (action === 'check') return 1 - 0.85 * aiSig((prof.pfr * 0.7 - t) / 0.02);
  if (action === 'call') {
    if (raisesBefore === 0) {
      const V = aiClamp(prof.vpip, 0.06, 0.95);
      return aiSig((V - t) / 0.05) * (1 - 0.75 * aiSig((prof.pfr * 0.5 - t) / 0.015));
    }
    const V = raisesBefore === 1 ? aiClamp((prof.vpip - prof.pfr * 0.4) * (isBB ? 1.9 : 1.1), 0.05, 0.75)
      : raisesBefore === 2 ? aiClamp(prof.threeBet * 1.6 + 0.02, 0.025, 0.2)
      : aiClamp(prof.threeBet * 0.6, 0.015, 0.08);
    const premium = raisesBefore === 1 ? aiClamp(prof.threeBet * 0.55, 0.01, 0.12) : 0.012;
    return aiSig((V - t) / 0.035) * (1 - 0.6 * aiSig((premium - t) / 0.008));
  }
  if (raisesBefore === 0) {
    const W = aiClamp(prof.pfr * 1.35, 0.05, 0.85);
    return aiSig((W - t) / 0.03);
  }
  if (raisesBefore === 1) {
    const tv = aiClamp(prof.threeBet * 0.55, 0.012, 0.25);
    const c = aiClamp(prof.threeBet * 3.5, 0.12, 0.55);
    return aiSig((tv - t) / 0.01) + 0.35 * aiBump01(c, 0.08, t);
  }
  const tv = aiClamp(prof.threeBet * 0.3 * Math.pow(0.7, raisesBefore - 2), 0.008, 0.1);
  return aiSig((tv - t) / 0.007) + 0.1 * aiBump01(0.16, 0.06, t);
}

// Postflop: q = the holding's rank WITHIN the player's range so far, d = its
// draw value. Bets are modelled as value + a bluff share from their observed
// showdown bluffs; checks keep some traps; calls are the middle-to-top of the
// range plus draws.
function aiPostflopLike(q, d, action, depth, size, prof, river) {
  if (action === 'check') {
    const Vb = aiClamp(prof.aggPost * 1.25, 0.1, 0.6);
    const trap = aiClamp(0.12 + 0.25 * (1 - prof.aggPost), 0.1, 0.4);
    return 1 - (1 - trap) * aiSig((q - (1 - Vb)) / 0.05);
  }
  if (action === 'call') {
    const D = aiClamp(1 - prof.foldVsBet, 0.15, 0.92) * aiClamp(1.15 - 0.25 * Math.min(size, 1.5), 0.6, 1.1);
    const cont = aiSig((q - (1 - D)) / 0.06);
    const raisePart = aiSig((q - (1 - D * 0.22)) / 0.03);
    return Math.max(cont * (1 - 0.5 * raisePart), river ? 0 : 0.8 * d);
  }
  const depthMul = depth <= 0 ? 1 : depth === 1 ? 0.45 : 0.25;
  const Vf = aiClamp(prof.aggPost * 1.25, 0.1, 0.6) * depthMul * aiClamp(1.15 - 0.2 * Math.min(size, 1.5), 0.75, 1.1);
  let beta = aiClamp(prof.bluff, 0.05, 0.55) * (depth <= 0 ? 1 : depth === 1 ? 0.6 : 0.35);
  if (!river) beta = Math.min(0.6, beta * 1.25);
  const value = aiSig((q - (1 - Vf)) / 0.04);
  const airTop = Math.max(0.1, 1 - Vf - 0.1);
  const bluffMass = Vf * beta / (1 - beta);
  const dens = Math.min(1, (bluffMass / airTop) * (0.5 + 1.5 * d));
  return value + (1 - value) * (q < airTop ? dens : dens * 0.3);
}

// Weights for all 1,326 holdings of `player`, given their public actions this
// hand. `excludeIds` are cards the observer knows they can't hold.
function aiRangeWeights(player, game, excludeIds, reads) {
  const w = new Float64Array(AI_COMBOS).fill(1);
  const dead = new Uint8Array(52);
  for (const c of excludeIds) dead[c] = 1;
  for (let i = 0; i < AI_COMBOS; i++) if (dead[AI_COMBO_A[i]] || dead[AI_COMBO_B[i]]) w[i] = 0;

  const prof = aiProfile(player, reads);
  const acts = game.handActions || [];
  const bbSeat = game.players && game.players[game.bbIndex];
  const isBB = !!bbSeat && bbSeat.id === player.id;
  const q = new Float32Array(AI_COMBOS);
  const streetAgg = {};
  let preRaises = 0;

  for (const e of acts) {
    if (e.playerId === player.id && e.action !== 'fold') {
      if (e.street === 'Pre-Flop') {
        for (let i = 0; i < AI_COMBOS; i++) {
          if (w[i] > 0) w[i] *= Math.max(0.01, aiPreflopLike(AI_PF_TOP[i], e.action, preRaises, prof, isBB));
        }
      } else {
        const boardIds = aiIds(e.board || []);
        const table = aiBoardTable(boardIds);
        aiRelativeQ(w, table, q);
        let depth = streetAgg[e.street] || 0;
        if (e.action === 'raise' && depth === 0) depth = 1;
        const river = boardIds.length >= 5;
        const size = Math.max(0, e.size || 0);
        for (let i = 0; i < AI_COMBOS; i++) {
          if (w[i] > 0) w[i] *= Math.max(0.02, aiPostflopLike(q[i], table.d[i], e.action, depth, size, prof, river));
        }
      }
      let total = 0;
      for (let i = 0; i < AI_COMBOS; i++) total += w[i];
      if (total > 0 && total < 1e-6) for (let i = 0; i < AI_COMBOS; i++) w[i] /= total;
    }
    if (aiIsAggressive(e)) {
      if (e.street === 'Pre-Flop') preRaises++;
      streetAgg[e.street] = (streetAgg[e.street] || 0) + 1;
    }
  }
  return w;
}

function aiSummarise(w, table) {
  const cum = new Float64Array(AI_COMBOS);
  let total = 0, mean = 0, alive = 0;
  for (let i = 0; i < AI_COMBOS; i++) {
    total += w[i];
    cum[i] = total;
    if (w[i] > 0) { mean += w[i] * table.s[i]; alive++; }
  }
  if (total <= 0) {
    // Degenerate (shouldn't happen): fall back to every live holding.
    total = 0;
    for (let i = 0; i < AI_COMBOS; i++) {
      w[i] = table.s[i] >= 0 ? 1 : 0;
      total += w[i];
      cum[i] = total;
      mean += w[i] * Math.max(0, table.s[i]);
    }
  }
  const q = aiRelativeQ(w, table, new Float32Array(AI_COMBOS));
  // width ≈ share of all possible holdings still in the range.
  return { w, cum, total, mean: total ? mean / total : 0, q, width: alive ? Math.min(1, total / alive) : 1 };
}

function aiRangeLabel(player, game, width) {
  const acts = (game.handActions || []).filter(e => e.playerId === player.id && e.action !== 'check' && e.action !== 'fold');
  if (acts.length === 0) return 'unread';
  if (acts.some(e => e.isReraise && e.size >= 0.9)) return 'polarized / very strong';
  return width > 0.35 ? 'wide' : width > 0.18 ? 'medium' : width > 0.07 ? 'strong' : 'very strong';
}

// Public helper (also used by the tests): an opponent's weighted range given
// the cards the observer knows.
function buildOpponentRange(opponent, game, knownCards) {
  const level = aiLevelOf(game);
  const boardIds = aiIds(game.community || []);
  const table = aiBoardTable(boardIds);
  const w = aiRangeWeights(opponent, game, aiIds(knownCards || []).concat(boardIds), level.reads);
  const sum = aiSummarise(w, table);
  return { weights: w, total: sum.total, meanStrength: sum.mean, label: aiRangeLabel(opponent, game, sum.width) };
}

// ============================================================================
// Monte Carlo equity: opponents' hands are DRAWN from their weighted ranges.
// Runs until the standard error is ~1% or the time budget is spent.
// ============================================================================

const AI_MARK = new Uint32Array(52);
let aiStamp = 0;

function aiSample(cum, total) {
  const r = Math.random() * total;
  let lo = 0, hi = AI_COMBOS - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] > r) hi = mid; else lo = mid + 1;
  }
  return lo;
}

function aiMonteCarlo(heroA, heroB, board, opps, level, msScale) {
  const k = opps.length;
  if (k === 0) return { equity: 1, n: 0, res: null, picks: null, k };
  const maxIt = level.maxIt;
  const res = new Float32Array(maxIt);
  const picks = new Uint16Array(maxIt * k);
  const nb = board.length;
  const hb = new Array(7), ob = new Array(7), full = new Array(5);
  for (let j = 0; j < nb; j++) full[j] = board[j];
  const start = aiNow();
  const budget = level.ms * (msScale || 1);
  let n = 0, sum = 0, fails = 0;

  while (n < maxIt) {
    aiStamp++;
    if (aiStamp >= 0xFFFFFFF0) { AI_MARK.fill(0); aiStamp = 1; }
    const st = aiStamp;
    AI_MARK[heroA] = st; AI_MARK[heroB] = st;
    for (let j = 0; j < nb; j++) AI_MARK[board[j]] = st;

    let ok = true;
    for (let o = 0; o < k; o++) {
      const op = opps[o];
      let c = -1;
      for (let tries = 0; tries < 12; tries++) {
        const x = aiSample(op.cum, op.total);
        if (AI_MARK[AI_COMBO_A[x]] !== st && AI_MARK[AI_COMBO_B[x]] !== st) { c = x; break; }
      }
      if (c < 0) { ok = false; break; }
      AI_MARK[AI_COMBO_A[c]] = st; AI_MARK[AI_COMBO_B[c]] = st;
      picks[n * k + o] = c;
    }
    if (!ok) { if (++fails > maxIt) break; continue; }

    for (let j = nb; j < 5; j++) {
      let c;
      do { c = (Math.random() * 52) | 0; } while (AI_MARK[c] === st);
      AI_MARK[c] = st;
      full[j] = c;
    }
    hb[0] = heroA; hb[1] = heroB;
    for (let j = 0; j < 5; j++) { hb[j + 2] = full[j]; ob[j + 2] = full[j]; }
    const mine = aiFastEval(hb, 7);
    let best = true, ties = 1;
    for (let o = 0; o < k; o++) {
      const c = picks[n * k + o];
      ob[0] = AI_COMBO_A[c]; ob[1] = AI_COMBO_B[c];
      const v = aiFastEval(ob, 7);
      if (v > mine) { best = false; break; }
      if (v === mine) ties++;
    }
    const share = best ? 1 / ties : 0;
    res[n] = share;
    sum += share;
    n++;
    if ((n & 63) === 0 && n >= level.minIt) {
      const p = sum / n;
      const se = Math.sqrt(Math.max(p * (1 - p), 0.01) / n);
      if (se < 0.01 || aiNow() - start > budget) break;
    }
  }
  return { equity: n ? sum / n : 0.5, n, res, picks, k };
}

// Equity in the runs where at least one opponent continues, each opponent
// continuing with probability cont[o][combo].
function aiEquityWhenCalled(mc, conts) {
  if (!mc.res || !mc.n) return mc.equity;
  const k = mc.k;
  let num = 0, den = 0;
  for (let it = 0; it < mc.n; it++) {
    let none = 1;
    for (let o = 0; o < k; o++) {
      const c = conts[o];
      none *= 1 - (c ? c[mc.picks[it * k + o]] : 1);
    }
    const W = 1 - none;
    num += W * mc.res[it];
    den += W;
  }
  return den > 1e-9 ? num / den : mc.equity;
}

// ============================================================================
// Hand analysis (cached per decision point)
// ============================================================================

const AI_ANALYSIS_CACHE = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

function aiAnalyse(player, game, level) {
  const acts = game.handActions || (game.handActions = []);
  const key = `${player.id}|${acts.length}|${(game.community || []).length}|${game.aiLevel || ''}`;
  let bucket = AI_ANALYSIS_CACHE && AI_ANALYSIS_CACHE.get(acts);
  if (bucket && bucket.has(key)) return bucket.get(key);

  const heroIds = aiIds(player.hole);
  const boardIds = aiIds(game.community || []);
  const known = heroIds.concat(boardIds);
  const table = aiBoardTable(boardIds);
  const heroCombo = aiComboIndex(heroIds[0], heroIds[1]);

  const opps = game.players.filter(q => q !== player && !q.folded && !q.out).map(o => {
    const w = aiRangeWeights(o, game, known, level.reads);
    const sum = aiSummarise(w, table);
    return { player: o, prof: aiProfile(o, level.reads), ...sum, label: aiRangeLabel(o, game, sum.width) };
  });

  const selfSum = aiSummarise(aiRangeWeights(player, game, boardIds, level.reads), table);
  const mc = aiMonteCarlo(heroIds[0], heroIds[1], boardIds, opps, level, boardIds.length ? 1 : 0.6);
  let equity = mc.equity;
  if (level.noise) equity = aiClamp(equity + (Math.random() * 2 - 1) * level.noise, 0, 1);

  const oppMean = opps.length ? Math.max(...opps.map(o => o.mean)) : table.base;
  const result = {
    equity, mc, opps, table, heroCombo,
    selfQ: selfSum.q[heroCombo],
    sAbs: table.s[heroCombo],
    adv: selfSum.mean - oppMean,
    draw: boardIds.length >= 3 && boardIds.length <= 4 ? aiDrawIds(heroIds[0], heroIds[1], boardIds) : 0
  };
  if (AI_ANALYSIS_CACHE) {
    if (!bucket) { bucket = new Map(); AI_ANALYSIS_CACHE.set(acts, bucket); }
    bucket.set(key, result);
  }
  return result;
}

function handStrength(player, game) {
  return aiAnalyse(player, game, aiLevelOf(game)).equity;
}

// ============================================================================
// Position
// ============================================================================

function positionEdge(player, game) {
  const order = game.seatOrder || game.players.map(p => p.id);
  const playerPos = order.indexOf(player.id);
  const lastToAct = game.stage === 'Pre-Flop' ? game.bbIndex : game.dealerIndex;
  const lastPos = order.indexOf(lastToAct);
  if (playerPos < 0 || lastPos < 0) return 0;
  const distance = (lastPos - playerPos + order.length) % order.length;
  if (distance === 0) return 0.07;
  if (distance === 1) return 0.035;
  return -0.045 * (1 - distance / order.length);
}

// Pre-flop, later seats can play looser; early seats need a stronger hand.
// Roughly -0.09 (UTG) .. +0.07 (blinds).
function preflopPositionBias(player, game) {
  if (game.stage !== 'Pre-Flop') return 0;
  const order = game.seatOrder || [];
  const k = order.length;
  if (k < 2) return 0;
  const seq = [];
  for (let i = 0; i < k; i++) seq.push(order[(3 + i) % k]);
  const actPos = seq.indexOf(player.id);
  if (actPos < 0) return 0;
  return (actPos / (k - 1) - 0.55) * 0.16;
}

function aiSeatIds(game) {
  const order = game.seatOrder && game.seatOrder.length ? game.seatOrder : game.players.map((p, i) => i);
  return order.map(idx => (game.players[idx] ? game.players[idx].id : idx));
}

// True when every live opponent acts before us after the flop.
function aiInPosition(player, game, opps) {
  const order = aiSeatIds(game);
  if (order.length < 2) return false;
  const post = order.slice(1).concat(order[0]);
  const me = post.indexOf(player.id);
  if (me < 0) return positionEdge(player, game) > 0.05;
  return opps.every(o => post.indexOf(o.id) < me);
}

// ============================================================================
// Chips: winnable pot (side-pot aware), ICM, rounding
// ============================================================================

// The most this player can win if their total contribution reaches `total`.
function aiWinnable(game, player, total) {
  const ps = game.players;
  let sum = 0, committedSum = 0;
  for (const p of ps) {
    if (typeof p.committed !== 'number') return null;
    committedSum += p.committed;
    sum += p === player ? total : Math.min(p.committed, total);
  }
  if (committedSum < (game.pot || 0) * 0.95) return null;
  return sum;
}

function aiPotFor(game, player, extra) {
  const total = (player.committed || 0) + extra;
  const w = aiWinnable(game, player, total);
  return w === null ? (game.pot || 0) + extra : w;
}

// Malmuth-Harville ICM: each player's share of the prize pool.
function aiIcm(stacks, payouts) {
  const n = stacks.length;
  const eq = new Array(n).fill(0);
  const total0 = stacks.reduce((a, b) => a + Math.max(0, b), 0);
  (function rec(used, total, depth, prob) {
    if (depth >= payouts.length || total <= 0) return;
    for (let i = 0; i < n; i++) {
      if ((used & (1 << i)) || stacks[i] <= 0) continue;
      const p = prob * stacks[i] / total;
      eq[i] += p * payouts[depth];
      rec(used | (1 << i), total - stacks[i], depth + 1, p);
    }
  })(0, total0, 0, 1);
  return eq;
}

// Converts a risky all-in-ish choice into ICM-adjusted chips. `outcomes` are
// [{ p, hero, villain }] chip deltas against the "fold now" baseline (where
// the villain collects `potNow`).
function aiIcmAdjust(ctx, chipEV, outcomes, potNow, risk) {
  const { player, game, pers } = ctx;
  const alive = game.players.filter(p => !p.out);
  if (typeof game.handNumber !== 'number' || alive.length < 3 || !pers.icm) return chipEV;
  if (risk < 0.25 * (player.chips + player.bet)) return chipEV;
  const villain = ctx.villain;
  if (!villain) return chipEV;
  const payouts = [0.5, 0.3, 0.2].slice(0, alive.length - 1);
  const hi = alive.indexOf(player), vi = alive.indexOf(villain);
  if (hi < 0 || vi < 0) return chipEV;
  const base = alive.map(p => p.chips);
  const value = (dh, dv) => {
    const st = base.slice();
    st[hi] += dh; st[vi] += dv;
    return aiIcm(st, payouts)[hi];
  };
  const fold = value(0, potNow);
  const bb = game.bigBlind || 20;
  const perChip = (value(bb, potNow) - fold) / bb;
  if (!(perChip > 0)) return chipEV;
  let dollars = 0;
  for (const o of outcomes) dollars += o.p * value(o.hero, o.villain);
  const icmChips = (dollars - fold) / perChip;
  const lambda = pers.icm * (alive.length <= 3 ? 1 : 0.6);
  return (1 - lambda) * chipEV + lambda * icmChips;
}

function aiRound(x, bb) {
  const unit = bb >= 20 ? 5 : 1;
  return Math.max(unit, Math.round(x / unit) * unit);
}

// ============================================================================
// Mood (tilt) & multi-street plans
// ============================================================================

function aiMood(player, game) {
  const pers = player.personality || AI_ARCHETYPES[0];
  const mind = player.aiMind || (player.aiMind = { hand: null, start: null, tilt: 0 });
  if (typeof game.handNumber === 'number' && mind.hand !== game.handNumber) {
    const stack = player.chips + (player.committed || 0);
    if (mind.start !== null && mind.start > 0) {
      const loss = (mind.start - stack) / mind.start;
      if (loss >= 0.4) mind.tilt = Math.max(1, Math.round(1 + 5 * (pers.tilt || 0)));
      else if (mind.tilt > 0) mind.tilt--;
    }
    mind.hand = game.handNumber;
    mind.start = stack;
  }
  if (!(mind.tilt > 0) || !pers.tilt) return { ...pers, tilted: false };
  const t = 0.15 + 0.5 * pers.tilt;
  return {
    ...pers, tilted: true,
    looseness: pers.looseness * (1 + t),
    bluff: pers.bluff * (1 + 1.5 * t),
    aggression: pers.aggression * (1 + 0.6 * t),
    callDown: pers.callDown * (1 + 0.5 * t),
    exploit: pers.exploit * (1 - t)
  };
}

function aiPlanOf(player, game) {
  const plan = player.aiPlan;
  return plan && plan.ref === game.handActions ? plan : null;
}

// ============================================================================
// Choosing among options
// ============================================================================

function decision(action, details) {
  return { action, ...details };
}

// Sample an option from a blend of the balanced strategy (piB) and the
// best-EV response, with guard rails against clear blunders.
function aiChoose(options, piB, ctx, x) {
  const n = options.length;
  let best = -Infinity;
  for (const o of options) if (o.ev > best) best = o.ev;
  const margin = 0.06 * ctx.pot + 0.5 * ctx.bb; // EV estimates are approximate: treat near-ties as ties
  const near = options.map(o => o.ev >= best - margin ? 1 : 0);
  const nearCount = near.reduce((a, b) => a + b, 0) || 1;
  const probs = new Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    let p = (1 - x) * piB[i] + x * near[i] / nearCount;
    const o = options[i];
    // Big commitments get a tighter blunder guard than small bets.
    const risky = o.action === 'raise' && o.amount - ctx.player.bet >= 0.4 * (ctx.player.chips + ctx.player.bet);
    const slack = risky ? 0.15 * ctx.pot + 2 * ctx.bb : 0.45 * ctx.pot + 2 * ctx.bb;
    if (o.ev < best - slack) p *= risky ? 0.05 : 0.2;
    if (o.action === 'fold' && ctx.cantFold) p = 0;
    probs[i] = p;
    total += p;
  }
  if (total <= 0) {
    const i = options.findIndex(o => o.ev === best);
    return { option: options[i], fromBalance: piB[i] > 0 };
  }
  let r = Math.random() * total;
  for (let i = 0; i < n; i++) {
    r -= probs[i];
    if (r <= 0) return { option: options[i], fromBalance: piB[i] > 0 };
  }
  return { option: options[n - 1], fromBalance: piB[n - 1] > 0 };
}

function aiEvSummary(options) {
  const out = {};
  for (const o of options) out[o.key] = Math.round(o.ev);
  return out;
}

// ============================================================================
// Context
// ============================================================================

function aiContext(player, game) {
  const level = aiLevelOf(game);
  const pers = aiMood(player, game);
  const an = aiAnalyse(player, game, level);
  const bb = game.bigBlind || 20;
  const toCall = Math.max(0, (game.currentBet || 0) - player.bet);
  const heroMax = player.chips + player.bet;
  const liveOpps = an.opps.map(o => o.player);
  const actors = liveOpps.filter(o => !o.allIn && o.chips > 0);
  const maxOppTotal = liveOpps.reduce((m, o) => Math.max(m, o.chips + o.bet), 0);
  const maxOppBehind = actors.reduce((m, o) => Math.max(m, o.chips), 0);
  const effStack = Math.min(heroMax, maxOppTotal || heroMax);
  const effBehind = Math.min(player.chips, Math.max(maxOppBehind, 0));
  const pot = Math.max(1, game.pot || 0);
  // The opponent we're mostly fighting: the last aggressor still in, else the biggest stack.
  let villain = null;
  const acts = game.handActions || [];
  for (let i = acts.length - 1; i >= 0 && !villain; i--) {
    if (aiIsAggressive(acts[i])) villain = liveOpps.find(o => o.id === acts[i].playerId) || null;
  }
  if (!villain) villain = liveOpps.slice().sort((a, b) => (b.chips + b.bet) - (a.chips + a.bet))[0] || null;
  const position = positionEdge(player, game);
  return {
    player, game, level, pers, an, bb, toCall, heroMax, pot, villain,
    liveOpps, actors, effStack, effBehind, position,
    inPos: aiInPosition(player, game, liveOpps),
    canRaise: actors.length > 0 && heroMax > (game.currentBet || 0) && player.chips > toCall,
    cantFold: false,
    ranges: an.opps.map(o => `${o.player.name}: ${o.label}`).join(', ')
  };
}

// Raise target clamped to the legal range; big raises become all-ins.
function aiLegalRaise(ctx, target, jamShare) {
  const { game, heroMax, bb } = ctx;
  const minTotal = (game.currentBet || 0) + (game.minRaise || bb);
  let t = Math.max(target, minTotal);
  if (t >= heroMax * (jamShare || 0.55)) t = heroMax;
  t = Math.min(t, heroMax);
  if (t <= (game.currentBet || 0)) return null;
  return t;
}

// EV of putting the total bet at `target` (a bet or raise), including fold
// equity from each opponent who can still act.
function aiRaiseEV(ctx, target) {
  const { player, game, an } = ctx;
  const r = target - player.bet;
  const potNow = aiPotFor(game, player, 0);
  const conts = [];
  let pFoldAll = 1;
  let added = 0;
  for (const o of an.opps) {
    const p = o.player;
    if (p.allIn || p.chips <= 0) { conts.push(null); pFoldAll = 0; continue; }
    const callAmt = Math.max(0, Math.min(target - p.bet, p.chips));
    const potBeforeCall = (game.pot || 0) + r;
    const mdf = aiClamp(1 - callAmt / Math.max(1, potBeforeCall), 0.03, 0.98);
    const obs = 1 - o.prof.foldVsBet;
    const c = Math.min(0.75, o.prof.conf);
    const D = aiClamp((1 - c) * mdf + c * obs * Math.sqrt(mdf / 0.6), 0.03, 0.98);
    const cont = new Float32Array(AI_COMBOS);
    const thr = 1 - D;
    for (let i = 0; i < AI_COMBOS; i++) cont[i] = aiSig((o.q[i] - thr) / 0.05);
    conts.push(cont);
    pFoldAll *= 1 - D;
    added += D * callAmt;
  }
  const pCalled = 1 - pFoldAll;
  const eqCalled = aiEquityWhenCalled(an.mc, conts);
  const addedIfCalled = pCalled > 1e-6 ? Math.min(added / pCalled, added * 4) : 0;
  const potCalled = aiPotFor(game, player, r) + addedIfCalled;
  const R = target >= ctx.heroMax ? 1 : aiRealisation(ctx, true);
  const eqR = aiClamp(eqCalled * R, 0, 1);
  let ev = pFoldAll * potNow + pCalled * (eqR * potCalled - r);
  if (ctx.toCall > 0) {
    ev = aiIcmAdjust(ctx, ev, [
      { p: pFoldAll, hero: potNow, villain: 0 },
      { p: pCalled * eqR, hero: potCalled - r, villain: -Math.min(addedIfCalled, ctx.villain ? ctx.villain.chips : 0) },
      { p: pCalled * (1 - eqR), hero: -r, villain: potCalled - Math.min(addedIfCalled, ctx.villain ? ctx.villain.chips : 0) }
    ], potNow, r);
  }
  return { ev, foldEquity: pFoldAll, eqCalled };
}

// How much of its raw equity a hand actually realises before showdown.
function aiRealisation(ctx, aggressor) {
  const { game, an, inPos } = ctx;
  const n = (game.community || []).length;
  if (n >= 5) return 1;
  const spr = ctx.effBehind / ctx.pot;
  if (spr < 1.5) return 1;
  let R = inPos ? 1.05 : 0.9;
  if (aggressor) R += 0.03;
  const s = an.sAbs;
  if (s < 0.4) R -= inPos ? 0.05 : 0.1;
  if (s > 0.85) R += 0.04;
  R -= 0.03 * Math.max(0, an.opps.length - 1);
  return aiClamp(R, 0.6, 1.15);
}

function aiCallEV(ctx) {
  const { player, game, an, toCall } = ctx;
  const callAmt = Math.min(toCall, player.chips);
  const W = aiPotFor(game, player, callAmt);
  const eqR = aiClamp(an.equity * aiRealisation(ctx, false), 0, 1);
  let ev = eqR * W - callAmt;
  const n = (game.community || []).length;
  const behind = Math.max(0, Math.min(player.chips - callAmt, ctx.actors.reduce((m, o) => Math.max(m, o.chips), 0)));
  if (n >= 3 && n <= 4 && behind > 0) {
    if (an.draw >= 0.4 && an.sAbs < 0.75) {
      // Implied odds: when the draw lands we expect to win a bit more.
      const hit = an.draw * (n === 3 ? 0.33 : 0.19);
      const loose = an.opps.reduce((m, o) => m + (1 - o.prof.foldVsBet), 0) / Math.max(1, an.opps.length);
      ev += hit * Math.min(behind, ctx.pot * 1.2) * 0.3 * (0.6 + 0.8 * loose) * (an.table.tex.flushy ? 0.8 : 1);
    } else if (an.sAbs >= 0.5 && an.sAbs <= 0.85 && an.draw < 0.4) {
      // Reverse implied odds: medium made hands lose extra when they're behind.
      ev -= (1 - an.equity) * Math.min(behind, ctx.pot) * 0.12 * (n === 3 ? 1.3 : 1);
    }
  }
  ev = aiIcmAdjust(ctx, ev, [
    { p: eqR, hero: W - callAmt, villain: 0 },
    { p: 1 - eqR, hero: -callAmt, villain: W }
  ], aiPotFor(game, player, 0), callAmt);
  return ev;
}

// ============================================================================
// Pre-flop strategy
// ============================================================================

const AI_OPEN_BY_BEHIND = [0.3, 0.42, 0.45, 0.28, 0.21, 0.16, 0.14];
const AI_PUSH_BY_BEHIND = [0.35, 0.55, 0.4, 0.3, 0.23, 0.18, 0.15];

function aiPreflopSituation(player, game) {
  const pre = (game.handActions || []).filter(e => e.street === 'Pre-Flop');
  const raises = pre.filter(aiIsAggressive);
  const firstRaiseAt = pre.findIndex(aiIsAggressive);
  const limpers = (firstRaiseAt < 0 ? pre : pre.slice(0, firstRaiseAt)).filter(e => e.action === 'call').length;
  const lastRaise = raises[raises.length - 1] || null;
  const callers = lastRaise ? pre.slice(pre.indexOf(lastRaise) + 1).filter(e => e.action === 'call').length : 0;
  const order = aiSeatIds(game);
  const k = order.length;
  const seq = k <= 2 ? order.slice() : order.map((_, i) => order[(3 + i) % k]);
  const behindOf = id => { const at = seq.indexOf(id); return at < 0 ? 2 : k - 1 - at; };
  const sbSeat = game.players[game.sbIndex], bbSeat = game.players[game.bbIndex];
  const raiser = lastRaise ? game.players.find(p => p.id === lastRaise.playerId) || null : null;
  const post = order.length > 1 ? order.slice(1).concat(order[0]) : order;
  return {
    raises: raises.length, limpers, callers, lastRaise, raiser, k,
    heroRaised: raises.some(e => e.playerId === player.id),
    behind: behindOf(player.id),
    raiserBehind: raiser ? behindOf(raiser.id) : 2,
    isSB: !!sbSeat && sbSeat.id === player.id && k > 2,
    isBB: !!bbSeat && bbSeat.id === player.id,
    ipVsRaiser: raiser ? post.indexOf(player.id) > post.indexOf(raiser.id) : false
  };
}

// Suited hands, aces (blockers) and connected cards make the best bluffs.
function aiPfBluffSuit(player) {
  const [a, b] = player.hole;
  let s = a.suit === b.suit ? 1.5 : 0.5;
  if (a.rank === 14 || b.rank === 14) s *= 1.5;
  if (Math.abs(a.rank - b.rank) === 1) s *= 1.2;
  return s;
}

function aiPreflop(ctx) {
  const { player, game, pers, level, an, bb, toCall } = ctx;
  const t = AI_PF_TOP[an.heroCombo];
  const sit = aiPreflopSituation(player, game);
  const stackBB = ctx.effStack / bb;
  const meta = { equity: an.equity, ranges: ctx.ranges, position: ctx.position };
  const potOdds = toCall > 0 ? toCall / (ctx.pot + toCall) : undefined;

  if (stackBB <= 13 && player.chips > 0) return aiPushFold(ctx, sit, t, meta, potOdds);

  const cur = game.currentBet || 0;
  let pRaise = 0, pCall = 0, raiseTo = 0, raiseWhy = 'raise', callWhy = 'call';

  if (sit.raises === 0) {
    const openW = (sit.k <= 2 ? 0.8 : AI_OPEN_BY_BEHIND[Math.min(sit.behind, 6)]) * pers.looseness * (game.ante ? 1.12 : 1);
    if (toCall === 0) {
      const isoW = 0.13 * pers.looseness * Math.sqrt(pers.aggression);
      const bluff = t > isoW && t < isoW + 0.2 ? 0.12 * pers.bluff * level.balance * aiPfBluffSuit(player) : 0;
      pRaise = aiClamp(aiSig((isoW - t) / 0.015) + bluff, 0, 1);
      raiseTo = cur + bb * (2 + sit.limpers);
      raiseWhy = 'raise over limpers';
    } else if (sit.limpers > 0) {
      const isoW = openW * 0.7;
      pRaise = aiSig((isoW - t) / 0.02);
      const speculative = player.hole[0].suit === player.hole[1].suit || player.hole[0].rank === player.hole[1].rank;
      pCall = (1 - pRaise) * aiSig((openW * 1.25 - t) / 0.03) * (speculative ? 0.7 : 0.35) * aiClamp(1.4 - pers.aggression * 0.5, 0.3, 1);
      raiseTo = bb * (3 + sit.limpers);
      raiseWhy = 'isolation raise';
      callWhy = 'over-limp';
    } else {
      // Passive styles open-limp part of their range instead of raising it.
      const raiseW = openW * aiClamp(pers.aggression, 0.55, 1.1);
      pRaise = aiSig((raiseW - t) / 0.02);
      const limpP = sit.isSB ? aiClamp(0.6 * pers.looseness - 0.3 * pers.aggression + 0.15, 0.05, 0.6)
        : aiClamp(1.2 - pers.aggression, 0, 0.6);
      pCall = (1 - pRaise) * aiSig((openW * (sit.isSB ? 1.6 : 1.2) - t) / 0.03) * limpP;
      raiseTo = sit.k <= 2 ? Math.round(bb * 2.5) : sit.isSB ? bb * 3 : Math.round(bb * (2.2 + 0.4 * pers.aggression));
      raiseWhy = sit.behind <= 2 ? 'steal / open raise' : 'open raise';
      callWhy = sit.isSB ? 'complete the small blind' : 'limp';
    }
  } else if (sit.raises === 1) {
    const rp = sit.raiser ? aiProfile(sit.raiser, level.reads) : null;
    const posW = AI_OPEN_BY_BEHIND[Math.min(sit.raiserBehind, 6)] * (sit.k <= 2 ? 1.8 : 1);
    const pfrAdj = rp ? 1 + (aiClamp(rp.pfr / 0.17, 0.45, 2.6) - 1) * rp.pfrConf : 1;
    const R = aiClamp(posW * pfrAdj, 0.04, 0.85);
    const raiseBB = cur / bb;
    const tv = aiClamp(R * 0.22 * Math.sqrt(pers.aggression), 0.012, 0.12);
    let callW;
    if (sit.isBB) callW = aiClamp(R * 1.45 * Math.pow(2.5 / Math.max(2, raiseBB), 0.8), 0.04, 0.7);
    else if (sit.isSB) callW = R * 0.3;
    else callW = R * (sit.ipVsRaiser ? 0.72 : 0.5);
    callW *= pers.looseness * Math.pow(0.85, sit.callers);
    const inBand = t > callW && t < callW + R * 0.45;
    const bluff = inBand ? 0.3 * pers.bluff * level.balance * aiPfBluffSuit(player) * (sit.callers === 1 ? 1.3 : 1 / (1 + sit.callers)) : 0;
    pRaise = aiClamp(aiSig((tv - t) / 0.008) + bluff, 0, 1);
    pCall = (1 - pRaise) * aiSig((callW - t) / 0.02);
    raiseTo = Math.round(cur * (sit.ipVsRaiser ? 3 : 3.8) + cur * sit.callers);
    raiseWhy = sit.callers ? 'squeeze' : t <= tv * 1.2 ? '3-bet for value' : '3-bet bluff';
    callWhy = sit.isBB ? 'blind defense' : 'flat call';
  } else if (sit.raises === 2) {
    const rp = sit.raiser ? aiProfile(sit.raiser, level.reads) : null;
    const T3 = aiClamp(0.07 * (rp ? 1 + (aiClamp(rp.threeBet / 0.07, 0.4, 3.5) - 1) * rp.tbConf : 1), 0.02, 0.3);
    let v, callW, bluff = 0;
    if (sit.heroRaised) {
      v = T3 * 0.32;
      callW = T3 * (sit.ipVsRaiser ? 1 : 0.78) * pers.looseness;
      if (t > T3 && t < T3 * 1.7 && (player.hole[0].rank === 14 || player.hole[1].rank === 14)) {
        bluff = 0.18 * pers.bluff * level.balance;
      }
    } else {
      v = 0.018;
      callW = Math.min(T3 * 0.55, 0.06) * pers.looseness;
    }
    pRaise = aiClamp(aiSig((v - t) / 0.006) + bluff, 0, 1);
    pCall = (1 - pRaise) * aiSig((callW - t) / 0.012);
    raiseTo = Math.round(cur * 2.3);
    raiseWhy = bluff && t > v * 1.5 ? '4-bet bluff' : '4-bet';
    callWhy = 'call the 3-bet';
  } else {
    const rp = sit.raiser ? aiProfile(sit.raiser, level.reads) : null;
    const T4 = aiClamp(0.04 * (rp ? 1 + (aiClamp(rp.threeBet / 0.07, 0.4, 3) - 1) * rp.tbConf : 1), 0.012, 0.08);
    pRaise = aiSig((T4 * 0.5 - t) / 0.004);
    pCall = (1 - pRaise) * aiSig((T4 - t) / 0.006);
    raiseTo = ctx.heroMax;
    raiseWhy = 'jam over the 4-bet';
    callWhy = 'call the 4-bet';
  }

  const legal = ctx.canRaise ? aiLegalRaise(ctx, raiseTo, 0.4) : null;
  if (!legal) { pCall += pRaise; pRaise = 0; }
  if (toCall === 0) { pRaise = Math.min(1, pRaise); pCall = 0; }

  // EV safety net for expensive calls (with ICM), and never fold a premium.
  const callEv = toCall > 0 ? aiCallEV(ctx) : an.equity * ctx.pot;
  if (toCall > 0 && toCall >= 0.15 * ctx.heroMax) {
    if (callEv < -0.12 * ctx.pot) pCall *= 0.3;
    else if (callEv > 0.3 * ctx.pot && pCall + pRaise < 0.5) pCall += 0.4;
  }
  let pPass = Math.max(0, 1 - pRaise - pCall);
  if (t <= 0.02 && toCall > 0) { if (legal) pRaise += pPass; else pCall += pPass; pPass = 0; }

  const r = Math.random() * (pRaise + pCall + pPass || 1);
  if (r < pRaise && legal) {
    return decision('raise', { amount: legal, reason: legal === ctx.heroMax ? `${raiseWhy} (all-in)` : raiseWhy, potOdds, ...meta });
  }
  if (r < pRaise + pCall && toCall > 0) return decision('call', { potOdds, reason: callWhy, evs: { call: Math.round(callEv) }, ...meta });
  if (toCall === 0) return decision('check', { reason: 'check the option', ...meta });
  return decision('fold', { potOdds, reason: 'outside range', ...meta });
}

// Short stacks (≤ ~13 big blinds): shove-or-fold, Nash-style.
function aiPushFold(ctx, sit, t, meta, potOdds) {
  const { player, game, pers, an, bb, toCall } = ctx;
  const stackBB = Math.max(1, ctx.effStack / bb);
  const allIn = ctx.heroMax;
  const canJam = ctx.canRaise && allIn > (game.currentBet || 0);

  if (sit.raises === 0) {
    const base = sit.k <= 2 ? (sit.isBB ? 0.35 : 0.7) : AI_PUSH_BY_BEHIND[Math.min(sit.behind, 6)];
    const pushW = aiClamp(base * Math.pow(10 / stackBB, 0.65) * Math.sqrt(pers.looseness), 0.03, 1);
    let pPush = aiSig((pushW - t) / 0.015);
    if (t <= 0.03) pPush = 1;
    if (canJam && Math.random() < pPush) return decision('raise', { amount: allIn, potOdds, reason: 'short-stack shove', ...meta });
    if (toCall === 0) return decision('check', { reason: 'short-stack check', ...meta });
    if (!canJam && t <= pushW) return decision('call', { potOdds, reason: 'short-stack call', ...meta });
    return decision('fold', { potOdds, reason: 'short-stack fold', ...meta });
  }

  const options = [{ key: 'fold', action: 'fold', ev: 0 }];
  if (toCall > 0) options.push({ key: 'call', action: 'call', ev: aiCallEV(ctx) });
  if (canJam) {
    const r = aiRaiseEV(ctx, allIn);
    options.push({ key: 'jam', action: 'raise', amount: allIn, ev: r.ev, foldEquity: r.foldEquity });
  }
  // A short stack doesn't flat a raise unless calling puts it (nearly) all in.
  const callIdx = options.findIndex(o => o.key === 'call');
  if (callIdx >= 0 && canJam && toCall < 0.5 * player.chips) options[callIdx].ev -= 0.15 * ctx.pot;
  const best = Math.max(...options.map(o => o.ev));
  const temp = 0.08 * ctx.pot + bb;
  let weights = options.map(o => Math.exp((o.ev - best) / temp));
  if (t <= 0.03) weights = weights.map((w, i) => (options[i].action === 'fold' ? 0 : w));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  let pick = options[options.length - 1];
  for (let i = 0; i < options.length; i++) { r -= weights[i]; if (r <= 0) { pick = options[i]; break; } }
  const evs = aiEvSummary(options);
  if (pick.action === 'raise') return decision('raise', { amount: allIn, potOdds, reason: 'short-stack re-shove', evs, foldEquity: pick.foldEquity, ...meta });
  if (pick.action === 'call') return decision('call', { potOdds, reason: 'short-stack call', evs, ...meta });
  return decision('fold', { potOdds, reason: 'short-stack fold', evs, ...meta });
}

// ============================================================================
// Post-flop strategy
// ============================================================================

const AI_VALUE_FRAC = { Flop: 0.38, Turn: 0.32, River: 0.28 };
const AI_BLUFF_MULT = { Flop: 2.2, Turn: 1.9, River: 1.75 };
const AI_RAISE_FRAC = { Flop: 0.3, Turn: 0.25, River: 0.2 };

function aiStreetName(n) { return n === 3 ? 'Flop' : n === 4 ? 'Turn' : 'River'; }

function aiPrevStreet(street) { return street === 'River' ? 'Turn' : street === 'Turn' ? 'Flop' : 'Pre-Flop'; }

function aiLastAggressorOn(game, street) {
  let id = null;
  for (const e of game.handActions || []) if (e.street === street && aiIsAggressive(e)) id = e.playerId;
  return id;
}

// River bluffs prefer hands that missed a draw and hands that block the nuts.
function aiBluffSuitability(ctx, street) {
  const { player, game, an } = ctx;
  let suit = 0.5 + 1.6 * an.draw;
  const ids = aiIds(player.hole);
  const board = aiIds(game.community);
  if (street === 'River') {
    suit += 1.2 * aiDrawIds(ids[0], ids[1], board.slice(0, 4));
    const sc = [0, 0, 0, 0];
    for (const c of board) sc[c & 3]++;
    for (let s = 0; s < 4; s++) {
      if (sc[s] >= 3 && player.hole.some(c => c.suit === s && c.rank >= 13)) suit += 0.6; // nut-flush blocker
    }
  }
  return suit;
}

function aiPostflop(ctx) {
  const { player, game, pers, level, an, bb, toCall, pot } = ctx;
  const street = aiStreetName(game.community.length);
  const river = street === 'River';
  const q = an.selfQ;
  const eq = an.equity;
  const k = Math.max(1, an.opps.length);
  const tex = an.table.tex;
  const plan = aiPlanOf(player, game);
  const meta = { equity: eq, ranges: ctx.ranges, position: ctx.position };
  const cur = game.currentBet || 0;
  const potOdds = toCall > 0 ? toCall / (pot + toCall) : undefined;
  const spr = ctx.effBehind / pot;
  const oppAggro = an.opps.some(o => o.prof.aggPost > 0.42);
  const readConf = an.opps.reduce((m, o) => m + o.prof.conf, 0) / k;
  const x = aiClamp(pers.exploit * level.exploit * (0.55 + 0.45 * readConf), 0.08, 0.9);

  ctx.cantFold = toCall > 0 && (eq >= 0.97 || (river && an.sAbs >= 0.999));

  const options = [];
  const piB = [];
  let category = '';

  if (toCall === 0) {
    const checkEv = aiClamp(eq * aiRealisation(ctx, false), 0, 1) * aiPotFor(game, player, 0);
    options.push({ key: 'check', action: 'check', ev: checkEv });

    if (ctx.canRaise) {
      const dry = tex.wet < 0.35;
      const sizes = street === 'Flop' ? (dry ? [0.33, 0.66] : [0.5, 0.8]) : river ? [0.5, 0.85] : [0.55, 0.85];
      const mult = 1 + 0.12 * (pers.aggression - 1);
      const seen = new Set();
      const addBet = (frac, key) => {
        const amt = aiLegalRaise(ctx, aiRound(pot * frac * mult, bb), 0.7);
        if (!amt || seen.has(amt)) return -1;
        seen.add(amt);
        const r = aiRaiseEV(ctx, amt);
        options.push({ key, action: 'raise', amount: amt, frac, ev: r.ev, foldEquity: r.foldEquity });
        return options.length - 1;
      };
      const iSmall = addBet(sizes[0], `bet ${Math.round(sizes[0] * 100)}%`);
      const iBig = addBet(sizes[1], `bet ${Math.round(sizes[1] * 100)}%`);
      const iOver = street !== 'Flop' ? addBet(1.3, 'overbet') : -1;
      const iJam = spr <= 2.5 ? addBet(spr + 1, 'all-in') : -1;

      // --- Balanced strategy ---
      const lastAgg = aiLastAggressorOn(game, aiPrevStreet(street));
      let V = AI_VALUE_FRAC[street] * (1 + 1.6 * aiClamp(an.adv, -0.25, 0.25)) *
        Math.pow(pers.aggression, 0.6) * (ctx.inPos ? 1.12 : 0.9) / Math.pow(k, 0.55);
      let bluffScale = 1;
      if (!ctx.inPos && lastAgg !== null && lastAgg !== player.id) { V *= 0.6; bluffScale = 0.4; }
      V = aiClamp(V, 0.05, 0.6);
      const strongAbs = eq >= (river ? 0.6 : 0.66) + 0.04 * (k - 1);
      // Top of our own range only counts as value if it also has real equity
      // (a checked-down, capped range has a weak "top").
      const valueLine = strongAbs || (q >= 1 - V && eq >= 0.45 + 0.03 * (k - 1));
      const airTop = Math.max(0.12, 1 - V - (river ? 0.28 : 0.22));

      // Size is picked BEFORE looking at hand class, so value and bluffs use
      // the same sizes. Overbets are reserved for polarised hands (nuts / air).
      const pSmall = aiClamp((dry ? 0.65 : 0.4) - pers.sizeBias, 0.15, 0.85);
      let sel = Math.random() < pSmall ? iSmall : iBig;
      if (sel < 0) sel = iSmall >= 0 ? iSmall : iBig;
      const polar = q >= 1 - V * 0.4 || q < airTop;
      if (iOver >= 0 && polar && Math.random() < 0.22) sel = iOver;
      if (iJam >= 0 && (valueLine || q < airTop) && spr <= 1.2) sel = iJam;
      const b = sel >= 0 ? options[sel].frac || 1 : 0.66;

      let pBet = 0;
      if (valueLine) {
        const trapP = aiClamp(pers.trap * (ctx.inPos ? 0.6 : 1.3) * (river ? 0.4 : 1) * (oppAggro ? 1.4 : 1), 0, 0.6);
        pBet = 1 - trapP;
        category = 'value';
      } else if (q < airTop) {
        const ratio = (b / (1 + b)) * AI_BLUFF_MULT[street] * pers.bluff * level.balance * bluffScale / Math.pow(k, 1.3);
        const suit = Math.max(0.1, aiBluffSuitability(ctx, street) - 0.4 * (q / airTop));
        pBet = aiClamp((V * ratio / airTop) * suit, 0, 0.92);
        if (plan && plan.line === 'bluff') pBet = aiClamp(pBet * (an.adv >= plan.adv ? 1.25 : 0.7), 0, 0.92);
        category = an.draw >= 0.4 ? 'semi-bluff' : 'bluff';
      } else {
        pBet = river ? (q >= 1 - V - 0.1 && ctx.inPos ? 0.3 : 0.05) : (ctx.inPos ? 0.18 : 0.08);
        if (iSmall >= 0) sel = iSmall;
        category = 'thin';
      }
      for (let i = 0; i < options.length; i++) piB.push(i === 0 ? 1 - pBet : i === sel ? pBet : 0);
    } else {
      piB.push(1);
    }
  } else {
    options.push({ key: 'fold', action: 'fold', ev: 0 });
    options.push({ key: 'call', action: 'call', ev: aiCallEV(ctx) });
    let iRaise = -1, iJam = -1;
    if (ctx.canRaise) {
      const target = aiLegalRaise(ctx, aiRound(cur * (ctx.inPos ? 2.7 : 3.1), bb), 0.55);
      if (target) {
        const r = aiRaiseEV(ctx, target);
        options.push({ key: target === ctx.heroMax ? 'all-in' : 'raise', action: 'raise', amount: target, ev: r.ev, foldEquity: r.foldEquity });
        iRaise = options.length - 1;
      }
      if (target !== ctx.heroMax && spr <= 4) {
        const r = aiRaiseEV(ctx, ctx.heroMax);
        options.push({ key: 'all-in', action: 'raise', amount: ctx.heroMax, ev: r.ev, foldEquity: r.foldEquity });
        iJam = options.length - 1;
      }
    }

    // --- Balanced defence (minimum-defence frequency) ---
    const mdf = aiClamp(1 - toCall / Math.max(1, pot), 0.05, 0.95);
    const D = aiClamp(mdf * pers.callDown * Math.pow(0.8, k - 1), 0.08, 0.95);
    const depth = (game.handActions || []).filter(e => e.street === street && aiIsAggressive(e)).length;
    const checkedThisStreet = (game.handActions || []).some(e => e.street === street && e.playerId === player.id && e.action === 'check');
    let RV = AI_RAISE_FRAC[street] * Math.pow(pers.aggression, 0.7) * (depth >= 2 ? 0.5 : 1);
    if (plan && plan.line === 'trap') RV *= 2.2;
    const cont = q >= 1 - D || eq >= potOdds + 0.12;
    const valueRaiseOk = eq >= Math.max(0.5, (potOdds || 0) + 0.2);
    let pF = 0, pC = 0, pR = 0;
    if (cont) {
      if (q >= 1 - D * RV && valueRaiseOk) { pR = 0.75; pC = 0.25; category = checkedThisStreet ? 'check-raise' : 'value raise'; }
      else { pC = 1; category = 'defend'; }
    } else if (q >= 1 - D - 0.18 && !river && an.draw >= 0.4 && depth < 2) {
      pR = aiClamp((street === 'Flop' ? 0.45 : 0.3) * pers.aggression * pers.bluff * level.balance / k, 0, 0.8);
      pC = 1 - pR;
      category = 'semi-bluff raise';
    } else if (river && q >= 1 - D - 0.15 && aiBluffSuitability(ctx, street) > 1 && depth < 2) {
      pR = aiClamp(0.1 * pers.bluff * level.balance / k, 0, 0.3);
      pF = 1 - pR;
      category = 'bluff raise';
    } else if (ctx.inPos && street === 'Flop' && k === 1 && depth < 2) {
      pC = aiClamp(0.1 * pers.bluff, 0, 0.3);
      pF = 1 - pC;
      category = 'float';
    } else {
      pF = 1;
      category = 'fold';
    }
    const raiseIdx = iRaise >= 0 ? iRaise : iJam;
    if (raiseIdx < 0) { pC += pR; pR = 0; }
    for (let i = 0; i < options.length; i++) {
      piB.push(i === 0 ? pF : i === 1 ? pC : i === raiseIdx ? pR : 0);
    }
  }

  const { option, fromBalance } = aiChoose(options, piB, ctx, x);
  const evs = aiEvSummary(options);
  const reason = aiReason(option, category, fromBalance, ctx, toCall);
  player.aiPlan = {
    ref: game.handActions, street,
    line: option.action === 'raise' ? (category === 'value' || category === 'value raise' || category === 'check-raise' ? 'value' : 'bluff')
      : option.action === 'check' && category === 'value' ? 'trap' : 'passive',
    adv: an.adv
  };
  const details = { potOdds, reason, evs, ...meta };
  if (option.action === 'raise') return decision('raise', { amount: option.amount, foldEquity: option.foldEquity, ...details });
  return decision(option.action, details);
}

function aiReason(option, category, fromBalance, ctx, toCall) {
  const tag = fromBalance ? '' : 'exploit: ';
  if (option.action === 'fold') return 'equity below price';
  if (option.action === 'check') {
    if (category === 'trap' || category === 'value') return 'trap (slow-play)';
    if (category === 'thin') return 'showdown-value check';
    return ctx.canRaise ? 'give up / pot control' : 'no one left to bet into';
  }
  if (option.action === 'call') {
    if (category === 'float') return 'float (plan to take it away later)';
    if (category === 'semi-bluff raise') return 'call with a draw';
    return fromBalance ? 'defend (minimum-defence frequency)' : 'equity beats price';
  }
  const map = {
    value: 'value bet', 'semi-bluff': 'semi-bluff', bluff: 'bluff', thin: 'thin value / protection',
    'value raise': 'value raise', 'check-raise': 'check-raise', 'semi-bluff raise': 'semi-bluff raise',
    'bluff raise': 'bluff raise', defend: 'raise for value', float: 'raise', fold: 'bluff raise'
  };
  const base = map[category] || (toCall > 0 ? 'raise' : 'bet');
  return option.amount === ctx.heroMax ? `${tag}${base} (all-in)` : `${tag}${base}`;
}

// ============================================================================
// Entry point
// ============================================================================

// One-line, human-readable explanation for the developer decision log.
function describeAIDecision(player, d) {
  const pct = x => `${Math.round((x || 0) * 100)}%`;
  const label = player.personality ? player.personality.label : 'AI';
  const position = d.position > 0.02 ? 'in position' : d.position < -0.02 ? 'out of position' : 'neutral position';
  const price = d.potOdds === undefined ? '' : `, price ${pct(d.potOdds)}`;
  const fe = d.foldEquity === undefined ? '' : `, fold equity ${pct(d.foldEquity)}`;
  const evs = d.evs ? '; EV ' + Object.keys(d.evs).map(k => `${k} ${d.evs[k] >= 0 ? '+' : ''}${d.evs[k]}`).join(', ') : '';
  const verb = d.action === 'raise' ? `raises to ${d.amount}` : `${d.action}s`;
  return `${player.name} (${label}) ${verb}: ${d.reason}; equity ${pct(d.equity)}${price}${fe}; ${position}` +
    `${evs}; ranges ${d.ranges || 'unread'}.`;
}

/*
 * Decide an action for an AI player.
 * Returns one of:
 *   { action: 'fold' }
 *   { action: 'check' }
 *   { action: 'call' }
 *   { action: 'raise', amount: <total chips this player will have wagered this round> }
 * plus explanation fields (reason, equity, potOdds, position, ranges, evs, foldEquity).
 */
function decideAction(player, game) {
  const ctx = aiContext(player, game);
  if ((game.community || []).length === 0) return aiPreflop(ctx);
  return aiPostflop(ctx);
}
