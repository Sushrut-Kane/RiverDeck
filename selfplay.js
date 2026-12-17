/*
 * selfplay.js — AI-vs-AI benchmark.
 *
 *   node selfplay.js [hands=1500] [level=normal] [--ai=path/to/other-ai.js]
 *
 * Plays full tournaments with six AI seats through the real online engine
 * and reports, per personality:
 *   - bb/100 (big blinds won per 100 hands)
 *   - VPIP / PFR / post-flop aggression (does each style play like its label?)
 * and table-wide PREDICTABILITY numbers:
 *   - how often a river bet is a bluff (weak hand)
 *   - how often a player who bet flop+turn+river actually had the best hand
 *   - how strong the average betting hand is vs the average checking hand
 * An unreadable AI bluffs a healthy share of river bets and does not win
 * almost every time it fires three barrels.
 *
 * --ai loads a different ai.js (e.g. an older version) for comparison.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const engine = require('./engine');
const shared = require('./shared-node');

const args = process.argv.slice(2);
const HANDS = Number(args.find(a => /^\d+$/.test(a))) || 1500;
const LEVEL = args.find(a => /^(easy|normal|hard)$/.test(a)) || 'normal';
const altAi = (args.find(a => a.startsWith('--ai=')) || '').slice(5);

let decide = shared.decideAction;
if (altAi) {
  const ctx = { Math, console, crypto: require('crypto').webcrypto };
  vm.createContext(ctx);
  for (const file of ['evaluator.js', altAi]) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, file), 'utf8'), ctx, { filename: file });
  }
  decide = ctx.decideAction;
  console.log(`Using alternative AI: ${altAi}`);
}

// River hand strength as a percentile vs every other holding (0 weak .. 1 nuts).
function riverPercentile(hole, board) {
  const used = new Set([...hole, ...board].map(c => c.rank * 4 + c.suit));
  const mine = shared.evaluateFast([...hole, ...board]);
  const deck = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) if (!used.has(r * 4 + s)) deck.push({ rank: r, suit: s });
  let below = 0, total = 0;
  for (let i = 0; i < deck.length; i++) {
    for (let j = i + 1; j < deck.length; j++) {
      const v = shared.evaluateFast([deck[i], deck[j], ...board]);
      if (v < mine) below++;
      else if (v === mine) below += 0.5;
      total++;
    }
  }
  return below / total;
}

const byLabel = {};
const statFor = label => byLabel[label] || (byLabel[label] = {
  hands: 0, bb: 0, vpipOpp: 0, vpip: 0, pfr: 0, postAgg: 0, postAct: 0
});
const pred = { riverBets: 0, riverBluffs: 0, betStrength: 0, checkStrength: 0, riverChecks: 0, tripleBarrels: 0, tripleWins: 0 };

function wrapped(player, room) {
  const d = decide(player, room);
  const label = player.personality.label;
  const s = statFor(label);
  const pre = room.stage === 'Pre-Flop';
  if (pre && !(room.handActions || []).some(e => e.playerId === player.id && e.street === 'Pre-Flop')) {
    s.vpipOpp++;
    if (d.action === 'call' || d.action === 'raise') s.vpip++;
    if (d.action === 'raise') s.pfr++;
  }
  if (!pre && d.action !== 'fold') {
    s.postAct++;
    if (d.action === 'raise') s.postAgg++;
  }
  if (room.community.length === 5 && (room.currentBet - player.bet) === 0) {
    const pct = riverPercentile(player.hole, room.community);
    if (d.action === 'raise') {
      pred.riverBets++; pred.betStrength += pct;
      if (pct < 0.4) pred.riverBluffs++;
    } else {
      pred.riverChecks++; pred.checkStrength += pct;
    }
  }
  return d;
}
shared.decideAction = wrapped; // engine.js calls shared.decideAction for AI seats

function manualRoom() {
  const room = engine.createRoom('SIM' + Math.random().toString(36).slice(2, 7), { fillAI: true, tableSize: 6, aiLevel: LEVEL });
  const queue = [];
  room.schedule = fn => { queue.push(fn); return { fn }; };
  room.cancel = h => { const i = queue.indexOf(h && h.fn); if (i >= 0) queue.splice(i, 1); };
  room._queue = queue;
  return room;
}

let played = 0;
const t0 = Date.now();
while (played < HANDS) {
  const room = manualRoom();
  engine.joinRoom(room, 'Bot0');
  engine.startGame(room, { fillAI: true, tableSize: 6 });
  room.players[0].personality = shared.makePersonality(0); // seat 0 is "human" but driven by the AI
  const startChips = () => room.players.map(p => p.chips + p.committed);
  let before = startChips();
  let bb = room.bigBlind;

  let guard = 0;
  while (played < HANDS && guard++ < 100000) {
    if (room.awaiting) {
      const seat = room.awaiting.seat;
      const p = room.players[seat];
      const d = wrapped(p, room);
      engine.submitAction(room, p.token, d.action === 'raise' ? { action: 'raise', amount: d.amount } : { action: d.action });
      continue;
    }
    if (room.phase === 'handover' || room.phase === 'gameover') {
      // Hand finished: book results.
      played++;
      const after = room.players.map(p => p.chips);
      room.players.forEach((p, i) => {
        if (!p.personality) return;
        if (before[i] <= 0) return;
        const s = statFor(p.personality.label);
        s.hands++;
        s.bb += (after[i] - before[i]) / bb;
      });
      if (room.stage === 'Showdown') {
        const acts = room.handActions;
        const best = Math.max(...room.players.filter(p => !p.folded && p.hole.length).map(p => shared.evaluateFast([...p.hole, ...room.community])));
        for (const p of room.players) {
          if (p.folded || !p.hole.length) continue;
          const barrels = ['Flop', 'Turn', 'River'].every(st => acts.some(e => e.playerId === p.id && e.street === st && (e.action === 'bet' || e.action === 'raise')));
          if (barrels) {
            pred.tripleBarrels++;
            if (shared.evaluateFast([...p.hole, ...room.community]) === best) pred.tripleWins++;
          }
        }
      }
      if (room.phase === 'gameover') break;
      engine.requestNextHand(room);
      before = startChips();
      bb = room.bigBlind;
      continue;
    }
    if (room._queue.length === 0) break;
    room._queue.shift()();
  }
}

const secs = (Date.now() - t0) / 1000;
console.log(`\n${played} hands, level ${LEVEL}, ${secs.toFixed(1)}s (${(secs * 1000 / played).toFixed(0)} ms/hand)\n`);
console.log('Personality          hands   bb/100   VPIP   PFR   post-flop aggression');
for (const [label, s] of Object.entries(byLabel)) {
  const pct = (a, b) => (b ? (100 * a / b).toFixed(0) + '%' : '-').padStart(5);
  console.log(
    `${label.padEnd(20)} ${String(s.hands).padStart(5)} ${(s.hands ? 100 * s.bb / s.hands : 0).toFixed(1).padStart(8)} ` +
    `${pct(s.vpip, s.vpipOpp)} ${pct(s.pfr, s.vpipOpp)}  ${pct(s.postAgg, s.postAct)}`
  );
}
const f = (a, b) => (b ? (100 * a / b).toFixed(0) + '%' : 'n/a');
console.log('\nPredictability');
console.log(`  river bets that were bluffs (hand < 40th pct): ${f(pred.riverBluffs, pred.riverBets)} of ${pred.riverBets}`);
console.log(`  avg strength when betting river: ${(pred.riverBets ? pred.betStrength / pred.riverBets : 0).toFixed(2)}, when checking: ${(pred.riverChecks ? pred.checkStrength / pred.riverChecks : 0).toFixed(2)}`);
console.log(`  triple-barrel hands that held the best hand at showdown: ${f(pred.tripleWins, pred.tripleBarrels)} of ${pred.tripleBarrels}`);
