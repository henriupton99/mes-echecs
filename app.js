import { Chess } from './engine/chess.js';
import { PIECES } from './pieces.js';

const $ = id => document.getElementById(id);
const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const CATS = {
  mate: ['Mat manqué', 'Tu avais un mat forcé.'],
  matted: ['Mat encaissé', 'Ton coup permettait un mat forcé.'],
  hang: ['Matériel donné', 'Ton coup laissait l’adversaire gagner du matériel.'],
  threat: ['Menace non vue', 'L’adversaire menaçait déjà ce coup avant le tien.'],
  tactic: ['Tactique manquée', 'Tu pouvais gagner du matériel.'],
  endgame: ['Finale', 'Ton coup gâchait la finale.'],
  plan: ['Choix de position', 'Ton coup dégradait nettement ta position.'],
};
const MAX_GAMES = 30, SESSION = 5;

/* ---------- état ---------- */
const KEY = 'chess-trainer-v1';
let S = { user: '', fetched: 0, games: {}, pending: [], res: {}, day: null };
try { Object.assign(S, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
let saveFailed = false;
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { saveFailed = true; } }
let sample = [];
const isSample = () => !Object.keys(S.games).length;
const games = () => isSample() ? sample : Object.values(S.games).sort((a, b) => b.when.localeCompare(a.when));
const errors = () => games().flatMap(g => g.errors.map(e => ({ ...e, g })));

/* ---------- moteur ---------- */
const engine = {
  w: null, ready: null, chain: Promise.resolve(), onLine: null,
  start() {
    return this.ready ??= new Promise((ok, ko) => {
      const fail = m => { this.ready = null; this.w?.terminate(); ko(new Error(m)); };
      const timer = setTimeout(() => fail('le moteur ne répond pas'), 60000);
      try { this.w = new Worker('engine/stockfish-18-lite-single.js'); } catch (e) { clearTimeout(timer); return fail(e.message); }
      this.w.onerror = e => { clearTimeout(timer); fail(e.message || 'moteur bloqué'); };
      this.w.onmessage = ({ data }) => {
        const l = String(data);
        if (l === 'uciok') this.w.postMessage('isready');
        else if (l === 'readyok') { clearTimeout(timer); ok(); }
        else this.onLine?.(l);
      };
      this.w.postMessage('uci');
    });
  },
  // Renvoie les lignes [{s: score du camp au trait, pv}]
  go(fen, nodes, ms, multi = 1) {
    const run = () => this.start().then(() => new Promise(ok => {
      const lines = [];
      this.onLine = l => {
        if (l.startsWith('bestmove')) { this.onLine = null; ok(lines.filter(Boolean)); return; }
        const m = l.match(/ multipv (\d+) score (cp|mate) (-?\d+)(?! (?:lower|upper)bound).* pv (.+)$/);
        if (m) lines[m[1] - 1] = { s: m[2] === 'cp' ? +m[3] : mateScore(+m[3]), pv: m[4].split(' ') };
      };
      this.w.postMessage('setoption name MultiPV value ' + multi);
      this.w.postMessage('position fen ' + fen);
      this.w.postMessage(`go nodes ${nodes} movetime ${ms}`);
    }));
    return this.chain = this.chain.catch(() => {}).then(run);
  },
};
const mateScore = n => n > 0 ? 100000 - n : -100000 - n;
const isMate = s => Math.abs(s) > 90000;
const win = s => 100 / (1 + Math.exp(-0.00368208 * Math.max(-1500, Math.min(1500, s))));
async function evalFor(fen, nodes, ms) { // score pour le camp au trait, y compris positions terminées
  const c = new Chess(fen);
  if (c.isCheckmate()) return { s: -100000, pv: [] };
  if (c.isGameOver()) return { s: 0, pv: [] };
  return (await engine.go(fen, nodes, ms))[0] || { s: 0, pv: [] };
}

/* ---------- import ---------- */
function splitGames(text) {
  text = text.trim();
  if (text[0] === '{') {
    const j = JSON.parse(text);
    if (!Array.isArray(j.games)) throw new Error('json');
    return j.games.filter(g => g.pgn && (!g.rules || g.rules === 'chess')).map(g => g.pgn);
  }
  return text.split(/\n(?=\[Event )/).filter(t => t.includes('[White '));
}
const toSec = t => t.split(':').reduce((a, x) => a * 60 + +x, 0);
function parseGame(pgn, user) {
  const h = {};
  for (const m of pgn.matchAll(/^\[(\w+) "(.*)"\]\s*$/gm)) h[m[1]] = m[2];
  if (h.Variant || h.SetUp === '1') return { skip: 'variant' };
  const u = user.toLowerCase();
  const color = h.White?.toLowerCase() === u ? 'w' : h.Black?.toLowerCase() === u ? 'b' : null;
  if (!color) return { skip: 'user' };
  const tc = (h.TimeControl || '').match(/^(\d+)(?:\+(\d+))?$/);
  if (!tc || +tc[1] + 40 * (+tc[2] || 0) < 600) return { skip: 'tempo' };
  const body = pgn.replace(/^\[.*\]\s*$/gm, '');
  const clk = [...body.matchAll(/\[%clk ([\d:.]+)\]/g)].map(m => Math.round(toSec(m[1])));
  const san = body.replace(/\{[^}]*\}/g, ' ').replace(/\d+\.+/g, ' ').replace(/\$\d+/g, ' ')
    .split(/\s+/).filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t));
  if (san.length < 10) return { skip: 'short' };
  const when = `${h.UTCDate || h.Date || ''} ${h.UTCTime || ''}`;
  const won = h.Result === (color === 'w' ? '1-0' : '0-1');
  return {
    id: h.Link || when + h.White + h.Black, when, color, san, clk: clk.length === san.length ? clk : [],
    opp: color === 'w' ? h.Black : h.White, oppElo: color === 'w' ? h.BlackElo : h.WhiteElo,
    result: h.Result === '1/2-1/2' ? 'Nulle' : won ? 'Gagnée' : 'Perdue',
    link: /^https:\/\/www\.chess\.com\//.test(h.Link || '') ? h.Link : '',
  };
}
async function autoImport(quiet) {
  const u = S.user.trim().toLowerCase();
  if (!u) return quiet || say('Indique d’abord ton pseudo chess.com.', true);
  $('auto').disabled = true; quiet || say('Je récupère tes parties…');
  const raw = [], d = new Date();
  try {
    // Un mois à la fois, du plus récent au plus ancien, jusqu'à 30 parties rapides
    for (let i = 0, n = 0; i < 6 && n < MAX_GAMES; i++) {
      const m = new Date(d.getFullYear(), d.getMonth() - i, 1);
      const r = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(u)}/games/${m.getFullYear()}/${String(m.getMonth() + 1).padStart(2, '0')}`);
      if (r.status === 404) { if (i < 1) continue; else break; }
      if (!r.ok) throw new Error('réponse ' + r.status);
      const l = splitGames(await r.text()); raw.push(...l);
      n += l.filter(p => !parseGame(p, u).skip).length;
    }
    S.fetched = Date.now(); save();
    if (raw.length) importRaw(raw, quiet); else quiet || say('Aucune partie récente trouvée pour ce pseudo.', true);
  } catch (e) { quiet || say(`Chess.com n’a pas répondu (${e.message}). Réessaie, ou importe un fichier à la main.`, true); }
  $('auto').disabled = false;
}
function importText(text) {
  let raw;
  try { raw = splitGames(text); } catch { raw = []; }
  importRaw(raw);
}
function importRaw(raw, quiet) {
  if (!raw.length) return say('Je ne trouve aucune partie dans ce contenu. Il faut le fichier .pgn d’un mois, ou son texte complet.', true);
  const parsed = raw.map(p => parseGame(p, S.user));
  const skip = k => parsed.filter(p => p.skip === k).length;
  if (skip('user') === parsed.length) return say(`${raw.length} parties lues, mais aucune jouée par « ${S.user} ». Vérifie le pseudo.`, true);
  const known = new Set([...Object.keys(S.games), ...S.pending.map(g => g.id)]);
  const rapid = parsed.filter(p => !p.skip).sort((a, b) => b.when.localeCompare(a.when)).slice(0, MAX_GAMES), fresh = rapid.filter(g => !known.has(g.id));
  const all = [...S.pending, ...fresh].sort((a, b) => b.when.localeCompare(a.when));
  S.pending = all.slice(0, MAX_GAMES);
  save();
  const other = skip('tempo');
  if (!quiet || fresh.length) say(`${rapid.length} partie${rapid.length > 1 ? 's' : ''} rapide${rapid.length > 1 ? 's' : ''} trouvée${rapid.length > 1 ? 's' : ''}` +
    (other ? `, ${other} d’une autre cadence ignorée${other > 1 ? 's' : ''}` : '') +
    (all.length > MAX_GAMES ? `. Je garde les ${MAX_GAMES} plus récentes.` : '.') +
    (rapid.length && !fresh.length ? ' Elles sont déjà importées.' : ''));
  $('paste').value = '';
  analyseAll();
}
function say(t, bad) { $('msg').textContent = t; $('msg').className = bad ? 'bad' : ''; }

/* ---------- analyse ---------- */
const uci = m => m.from + m.to + (m.promotion || '');
const play = (c, u) => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
function material(c, color) {
  let t = 0;
  for (const row of c.board()) for (const p of row) if (p) t += (p.color === color ? 1 : -1) * VAL[p.type];
  return t;
}
// Bilan matériel au dernier moment calme de la variante
function swing(fen, line, color) {
  const c = new Chess(fen), start = material(c, color);
  let last = 0;
  line = line.slice(0, 8);
  line.forEach((u, i) => {
    let m; try { m = play(c, u); } catch { return; }
    const nxt = line[i + 1];
    const quiet = !nxt || !c.get(nxt.slice(2, 4));
    if (quiet && !(m.captured && !nxt && i === 7)) last = material(c, color) - start;
  });
  return last;
}
function wasThreat(fen, reply) {
  const f = fen.split(' ');
  f[1] = f[1] === 'w' ? 'b' : 'w'; f[3] = '-';
  try { const c = new Chess(f.join(' ')); return !!c.get(reply.slice(2, 4)) && !!play(c, reply); } catch { return false; }
}
function isEndgame(c) {
  let t = 0;
  for (const row of c.board()) for (const p of row) if (p && p.type !== 'p') t += VAL[p.type];
  return t <= 26;
}
async function analyseGame(g, progress) {
  const c = new Chess(), fens = [c.fen()], moves = [];
  for (const s of g.san) { let m; try { m = c.move(s); } catch { break; } moves.push(m); fens.push(c.fen()); }
  const ev = []; // score pour le joueur
  for (let i = 0; i < fens.length; i++) {
    const mine = (i % 2 === 0) === (g.color === 'w');
    const r = await evalFor(fens[i], 60000, 400);
    ev.push(mine ? r.s : -r.s);
    progress(i / fens.length);
  }
  const errs = [];
  for (let i = 0; i < moves.length; i++) {
    if (moves[i].color !== g.color || win(ev[i]) - win(ev[i + 1]) < 14) continue;
    const played = uci(moves[i]);
    const [a, b] = await engine.go(fens[i], 700000, 3000, 2);
    if (!a || !b || a.pv[0] === played || (a.pv[0][4] && a.pv[0][4] !== 'q')) continue;
    const after = await evalFor(fens[i + 1], 500000, 2500);
    const wb = win(a.s), wa = win(-after.s), w2 = win(b.s);
    // Erreur nette, partie encore jouable
    if (wb - wa < 18 || wb < 30 || wa > 80) continue;
    const loss = swing(fens[i], [played, ...after.pv], g.color), gain = swing(fens[i], a.pv, g.color);
    const cat = isMate(a.s) && a.s > 0 ? 'mate'
      : isMate(after.s) && after.s > 0 ? 'matted'
      : loss <= -2 ? (after.pv[0] && wasThreat(fens[i], after.pv[0]) ? 'threat' : 'hang')
      : gain >= 2 ? 'tactic'
      : isEndgame(new Chess(fens[i])) ? 'endgame' : 'plan';
    // Une seule bonne idée : « trouve mieux ». Sinon, si l'adversaire gagnait du matériel : « trouve la punition ».
    const costly = cat === 'hang' || cat === 'threat' || cat === 'matted', clear = wb - w2 >= 8;
    if (!clear && !costly || !clear && (!after.pv[0] || after.pv[0][4])) continue;
    errs.push({
      mode: clear ? 'find' : 'punish',
      id: g.id + '#' + i, n: Math.floor(i / 2) + 1, fen: fens[i], prev: i ? uci(moves[i - 1]) : '', played,
      best: a.pv.slice(0, 6), ref: after.pv.slice(0, 5), wb: Math.round(wb), wa: Math.round(wa), cat,
      clk: g.clk[i] ?? null,
    });
  }
  const { san, clk, ...meta } = g;
  return { ...meta, moves: moves.length, errors: errs };
}
let busy = false;
async function analyseAll() {
  if (busy || !S.pending.length) return;
  busy = true;
  let lock; try { lock = await navigator.wakeLock?.request('screen'); } catch {}
  const total = S.pending.length; let done = 0;
  $('prog').hidden = false; $('resume').hidden = true;
  const bar = (x, t) => { $('bar').style.width = (100 * x).toFixed(1) + '%'; $('ptxt').textContent = t; };
  bar(0, 'Chargement du moteur (7 Mo la première fois)…');
  try {
    await engine.start();
    const t0 = performance.now();
    while (S.pending.length) {
      const g = S.pending[0], n = total;
      const res = await analyseGame(g, x => {
        const f = (done + x) / n, el = (performance.now() - t0) / 1000;
        const left = done || x > .5 ? Math.ceil(el / f * (1 - f) / 60) : 0;
        bar(f, `Partie ${done + 1} sur ${n}` + (left ? `, encore ${left} min environ` : ''));
      });
      S.games[g.id] = res; S.pending = S.pending.filter(p => p.id !== g.id); done++;
      const keep = Object.values(S.games).sort((a, b) => b.when.localeCompare(a.when)).slice(0, 200);
      S.games = Object.fromEntries(keep.map(k => [k.id, k]));
      save(); drawAll(done === 1);
    }
    const per = Math.round((performance.now() - t0) / 1000 / done);
    bar(1, `Terminé : ${done} partie${done > 1 ? 's' : ''}, ${per} s par partie sur cet appareil.`);
    newSession(); if (!cur || view() !== 'exercices') openNext();
  } catch (e) {
    $('ptxt').textContent = `L’analyse s’est arrêtée (${e.message}).`; $('resume').hidden = false;
  }
  busy = false; lock?.release().catch(() => {}); drawAll();
}

/* ---------- échiquier ---------- */
const FR = { K: 'R', Q: 'D', R: 'T', B: 'F', N: 'C' };
const NAMES = { p: 'pion', n: 'cavalier', b: 'fou', r: 'tour', q: 'dame', k: 'roi' };
const fr = s => s.replace(/[KQRBN]/g, x => FR[x]);
const startFen = e => { const c = new Chess(e.fen); if (e.mode === 'punish') play(c, e.played); return c.fen(); };
const goal = e => e.mode === 'punish' ? { u: e.ref[0], w: 100 - e.wa } : { u: e.best[0], w: e.wb };
const startMarks = e => e.mode === 'punish' ? marks(e.played, 'prev') : marks(e.prev, 'prev');
const sanOf = (fen, u) => fr(play(new Chess(fen), u).san);
let cur = null, pos = null, sel = null, locked = false, mark = {}, lineSt = null, first = true;
function drawBoard() {
  if (!cur) return;
  const flip = cur.g.color === 'b', c = pos, dots = sel ? c.moves({ square: sel, verbose: true }) : [];
  const dest = Object.fromEntries(dots.map(m => [m.to, m.captured ? 'cap' : 'dot']));
  let h = '';
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const sq = 'abcdefgh'[flip ? 7 - f : f] + (flip ? r + 1 : 8 - r), p = c.get(sq);
    const cls = [(r + f) % 2 ? 'dk' : 'lt', mark[sq], sel === sq && 'sel', dest[sq]].filter(Boolean).join(' ');
    h += `<button class="${cls}" data-sq="${sq}" aria-label="${sq}${p ? ', ' + NAMES[p.type] + (p.color === 'w' ? ' blanc' : ' noir') : ''}">` +
      (p ? `<svg viewBox="0 0 45 45" aria-hidden="true">${PIECES[p.color + p.type]}</svg>` : '') +
      (f === 0 ? `<i class="rk">${sq[1]}</i>` : '') + (r === 7 ? `<i class="fl">${sq[0]}</i>` : '') + '</button>';
  }
  $('board').innerHTML = h;
}
const marks = (u, k) => u ? { [u.slice(0, 2)]: k, [u.slice(2, 4)]: k } : {};
$('board').addEventListener('click', ev => {
  const sq = ev.target.closest('[data-sq]')?.dataset.sq;
  if (!sq || locked) return;
  if (sel) {
    const m = pos.moves({ square: sel, verbose: true }).find(x => x.to === sq && (!x.promotion || x.promotion === 'q'));
    if (m) { sel = null; return answer(uci(m)); }
  }
  sel = pos.get(sq)?.color === pos.turn() && sq !== sel ? sq : null;
  drawBoard();
});

/* ---------- exercice ---------- */
const today = () => new Date().toLocaleDateString('fr-CA');
function newSession(force) {
  const all = errors(), tag = today() + (isSample() ? '-ex' : '');
  if (!force && S.day?.tag === tag && S.day.ids.some(i => all.some(e => e.id === i))) return;
  const score = e => (S.res[e.id]?.ok ? 200 : S.res[e.id] ? -20 : 0) + games().indexOf(e.g) * 4 - (e.wb - e.wa);
  S.day = { tag, ids: all.sort((a, b) => score(a) - score(b)).slice(0, SESSION).map(e => e.id), done: {} };
  save();
}
function openNext() {
  const e = S.day?.ids.find(i => !(i in S.day.done));
  const err = errors().find(x => x.id === e);
  if (err) return open(err);
  cur = null; drawExercise();
}
function open(err) {
  cur = err; pos = new Chess(startFen(err)); sel = null; locked = false; lineSt = null; first = true;
  mark = startMarks(err);
  drawExercise(); feedback('');
}
function feedback(html, k = '') { $('fb').innerHTML = html; $('fb').className = k; }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
function record(ok) {
  if (!first) return;
  first = false;
  S.res[cur.id] = { ok, at: today() };
  if (S.day?.ids.includes(cur.id)) S.day.done[cur.id] = ok;
  save(); drawDots(); drawStats();
}
async function answer(u) {
  const e = cur, name = sanOf(startFen(e), u), t = goal(e), find = e.mode !== 'punish';
  play(pos, u); mark = marks(u, 'mv'); locked = true; drawBoard();
  if (u === t.u) { record(true); return finish(`<b>${name}, c’est ${find ? 'le bon coup' : 'la punition'}.</b>`, 'good'); }
  const same = find && u === e.played;
  let reply = same ? e.ref[0] : null, ok = false;
  if (!same) {
    feedback('Je vérifie ton coup…');
    try {
      const r = await evalFor(pos.fen(), 400000, 2000);
      if (cur !== e) return;
      ok = t.w - win(-r.s) <= 6; reply = r.pv[0];
    } catch { if (cur !== e) return; }
  }
  if (ok) { record(true); return finish(`<b>${name} marche aussi.</b> Le premier choix du moteur était ${sanOf(startFen(e), t.u)}.`, 'good'); }
  record(false);
  const why = reply ? ` ${find ? 'L’adversaire répond' : 'Tu pouvais répondre'} ${sanOf(pos.fen(), reply)}.` : '';
  if (reply) { play(pos, reply); mark = marks(reply, 'bad'); drawBoard(); }
  feedback(`<b>${name}${same ? ', c’est ton coup de la partie.' : find ? ' ne suffit pas.' : ' n’est pas le plus fort.'}</b>${why}`, 'no');
  $('retry').hidden = false; $('hint').hidden = true;
}
function finish(html, k) {
  const e = cur, reply = e.ref[0], after = new Chess(e.fen); play(after, e.played);
  const c = e.clk != null && e.clk < 60 ? ` Il te restait ${e.clk} s.` : '';
  locked = true; sel = null;
  feedback(`${html}<p>${CATS[e.cat][1]} En partie, tu avais joué ${sanOf(e.fen, e.played)}` +
    (reply && e.mode !== 'punish' ? `, et ${sanOf(after.fen(), reply)} était la punition` : '') +
    (e.mode === 'punish' ? `. Mieux valait ${sanOf(e.fen, e.best[0])}` : '') + `. Tes chances de gain passaient de ${e.wb} à ${e.wa} %.${c}</p>`, k);
  for (const i of ['hint', 'show', 'retry']) $(i).hidden = true;
  $('next').hidden = false; $('lines').hidden = false;
  e.mode === 'punish' ? showLine('played', 2) : showLine('best');
}
function showLine(k, i = 1) {
  const l = k === 'best' ? cur.best : [cur.played, ...cur.ref];
  i = Math.max(0, Math.min(l.length, i));
  lineSt = { k, i }; pos = new Chess(cur.fen);
  const c = new Chess(cur.fen);
  $('moves').innerHTML = l.map((u, j) => {
    const s = fr(play(c, u).san); if (j < i) play(pos, u);
    return `<button data-i="${j + 1}" class="${j + 1 === i ? 'on' : ''}">${s}</button>`;
  }).join('');
  mark = i ? marks(l[i - 1], k === 'best' ? 'mv' : 'bad') : marks(cur.prev, 'prev');
  $('lbest').setAttribute('aria-pressed', k === 'best'); $('lplayed').setAttribute('aria-pressed', k !== 'best');
  $('back').disabled = i === 0; $('fwd').disabled = i === l.length;
  drawBoard();
}
$('hint').onclick = () => { if (!cur || locked) return; first && record(false); sel = null; mark = { [goal(cur).u.slice(0, 2)]: 'mv' }; drawBoard(); feedback('Indice : regarde la pièce surlignée.'); };
$('show').onclick = () => { record(false); finish(`<b>${cur.mode === 'punish' ? 'La punition' : 'Le bon coup'} était ${sanOf(startFen(cur), goal(cur).u)}.</b>`, ''); };
$('retry').onclick = () => { pos = new Chess(startFen(cur)); locked = false; sel = null; mark = startMarks(cur); $('retry').hidden = true; $('hint').hidden = false; feedback(''); drawBoard(); };
$('next').onclick = () => { openNext(); $('ex').scrollIntoView({ block: 'start' }); };
$('again').onclick = () => { newSession(true); openNext(); };
$('lbest').onclick = () => showLine('best'); $('lplayed').onclick = () => showLine('played');
$('back').onclick = () => showLine(lineSt.k, lineSt.i - 1); $('fwd').onclick = () => showLine(lineSt.k, lineSt.i + 1);
$('moves').onclick = e => { const b = e.target.closest('[data-i]'); if (b) showLine(lineSt.k, +b.dataset.i); };

function drawDots() {
  $('dots').innerHTML = (S.day?.ids || []).map(i => `<span class="${S.day.done[i] === true ? 'ok' : S.day.done[i] === false ? 'ko' : ''}${cur?.id === i ? ' now' : ''}"></span>`).join('');
}
const dateFr = w => { const [y, m, d] = w.split(' ')[0].split('.'); return d ? `${+d}/${m}` : ''; };
function drawExercise() {
  drawDots();
  const none = !cur, n = Object.values(S.day?.done || {}), sampleOn = isSample();
  $('play').hidden = none; $('end').hidden = !none;
  $('exnote').hidden = !sampleOn;
  if (none) {
    $('q').textContent = errors().length ? 'Séance terminée' : 'Aucune erreur à travailler';
    $('sub').textContent = errors().length ? `${n.filter(Boolean).length} sur ${n.length} du premier coup.` : 'Importe d’autres parties pour obtenir des exercices.';
    $('again').hidden = !errors().length; return;
  }
  const w = cur.g.color === 'w';
  $('q').textContent = cur.mode === 'punish' ? `Tu as joué ${sanOf(cur.fen, cur.played)}. Que répondent les ${w ? 'noirs' : 'blancs'} ?` : `Trouve mieux avec les ${w ? 'blancs' : 'noirs'}`;
  $('sub').textContent = `Coup ${cur.n} contre ${cur.g.opp}${cur.g.oppElo ? ` (${cur.g.oppElo})` : ''}, le ${dateFr(cur.g.when)}`;
  $('hint').hidden = $('show').hidden = false; $('retry').hidden = $('next').hidden = $('lines').hidden = true;
  drawBoard();
}

/* ---------- bilan et parties ---------- */
function drawStats() {
  const all = errors(), gs = games(), by = {};
  for (const e of all) (by[e.cat] ??= []).push(e);
  const rows = Object.entries(by).sort((a, b) => b[1].length - a[1].length), max = rows[0]?.[1].length || 1;
  $('stitle').textContent = rows.length ? `Ta première faiblesse : ${CATS[rows[0][0]][0].toLowerCase()}` : 'Pas encore d’erreur repérée';
  $('ssub').textContent = `${all.length} erreurs nettes dans ${gs.length} parties rapides` + (isSample() ? ' (exemple)' : '');
  $('bars').innerHTML = rows.map(([k, l]) => {
    const ok = l.filter(e => S.res[e.id]?.ok).length;
    return `<button class="row" data-cat="${k}"><span>${CATS[k][0]}</span><b>${l.length}</b><span class="track"><span style="width:${100 * l.length / max}%"></span></span><small>${ok} résolue${ok > 1 ? 's' : ''}, s’entraîner</small></button>`;
  }).join('');
  const timed = all.filter(e => e.clk != null), low = timed.filter(e => e.clk < 60).length;
  const open = all.filter(e => e.n <= 12).length, late = all.filter(e => isEndgame(new Chess(e.fen))).length;
  $('facts').innerHTML = all.length ? [[open, 'dans les 12 premiers coups'], [late, 'en finale'], [timed.length ? low : '–', 'avec moins d’une minute']]
    .map(([a, b]) => `<div><b>${a}</b>${b}</div>`).join('') : '';
}
$('bars').onclick = ev => {
  const k = ev.target.closest('[data-cat]')?.dataset.cat; if (!k) return;
  const ids = errors().filter(e => e.cat === k).sort((a, b) => !!S.res[a.id]?.ok - !!S.res[b.id]?.ok || (b.wb - b.wa) - (a.wb - a.wa)).slice(0, SESSION).map(e => e.id);
  S.day = { tag: today() + (isSample() ? '-ex' : ''), ids, done: {} }; save();
  location.hash = 'exercices'; openNext();
};
function drawGames() {
  $('glist').innerHTML = isSample() ? '' : games().map(g => `<li><span><b>${esc(g.opp)}</b> ${esc(g.oppElo)}<br><small>${dateFr(g.when)}, ${g.result.toLowerCase()}, ${Math.ceil(g.moves / 2)} coups</small></span><span>${g.errors.length} erreur${g.errors.length > 1 ? 's' : ''}</span>${g.link ? `<a href="${esc(g.link)}">Revoir</a>` : ''}</li>`).join('');
  $('gt').hidden = isSample();
  if (saveFailed) say('Ce navigateur refuse d’enregistrer : tes résultats disparaîtront à la fermeture.', true);
}
function drawLinks() {
  const u = encodeURIComponent(S.user.trim().toLowerCase()), d = new Date();
  $('months').innerHTML = [0, 1, 2].map(i => {
    const m = new Date(d.getFullYear(), d.getMonth() - i, 1);
    return `<a href="https://api.chess.com/pub/player/${u}/games/${m.getFullYear()}/${String(m.getMonth() + 1).padStart(2, '0')}/pgn">${m.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}</a>`;
  }).join('');
}
function drawAll(reset) { drawStats(); drawGames(); if (reset) { newSession(true); openNext(); } $('resume').hidden = busy || !S.pending.length; }

/* ---------- navigation et démarrage ---------- */
const view = () => ['exercices', 'bilan', 'parties'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'exercices';
function route() {
  for (const s of document.querySelectorAll('main>section')) s.hidden = s.dataset.v !== view();
  for (const a of document.querySelectorAll('nav a')) a.toggleAttribute('aria-current', a.hash === '#' + view());
  scrollTo(0, 0);
}
addEventListener('hashchange', route);
$('user').value = S.user;
$('user').oninput = () => { S.user = $('user').value.trim(); save(); drawLinks(); };
$('file').onchange = async e => {
  const t = await Promise.all([...e.target.files].map(f => f.text())); e.target.value = '';
  if (t.length) t.length === 1 ? importText(t[0]) : importText(t.flatMap(x => { try { return splitGames(x); } catch { return []; } }).join('\n\n'));
};
$('go').onclick = () => importText($('paste').value);
$('resume').onclick = analyseAll;
$('auto').onclick = () => autoImport();
navigator.serviceWorker?.register('sw.js').catch(() => {});
navigator.storage?.persist?.().catch(() => {});
window.claude?.hot?.snapshot(() => ({ paste: $('paste').value }));
const boot = async d => {
  if (d?.paste) $('paste').value = d.paste;
  try { sample = await (await fetch('sample.json')).json(); } catch {}
  drawLinks(); route(); newSession(); openNext(); drawAll();
  if (S.pending.length) { $('prog').hidden = false; $('ptxt').textContent = `${S.pending.length} partie(s) encore à analyser.`; }
  if (S.user && Date.now() - S.fetched > 6 * 3600e3) await autoImport(true);
};
window.claude?.hot?.ready ? window.claude.hot.ready(boot) : boot(window.claude?.hot?.data);
