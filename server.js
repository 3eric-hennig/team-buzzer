'use strict';
/**
 * Team-Buzzer – Server
 * --------------------
 * Ohne externe Abhängigkeiten (nur Node.js Standardbibliothek).
 *  - Echtzeit-Updates an alle Geräte über Server-Sent Events (/events)
 *  - Aktionen (Buzzern, Host-Steuerung) über POST /api/...
 *  - Die Zeitmessung passiert ausschliesslich auf dem Server -> fair für alle Geräte.
 *
 * Start:  node server.js      (Port ändern: PORT=8080 node server.js)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------------------------------------------------------------------------
// Teams
// ---------------------------------------------------------------------------
const TEAMS = [
  { id: 'yellow', name: 'Gelb', color: '#facc15', ink: '#1f1a00' },
  { id: 'green',  name: 'Grün', color: '#22c55e', ink: '#03210f' },
  { id: 'blue',   name: 'Blau', color: '#3b82f6', ink: '#ffffff' },
  { id: 'red',    name: 'Rot',  color: '#ef4444', ink: '#ffffff' },
];
const TEAM_IDS = TEAMS.map(t => t.id);
const teamName = id => (TEAMS.find(t => t.id === id) || {}).name || id;
const zeroScores = () => Object.fromEntries(TEAM_IDS.map(id => [id, 0]));

// ---------------------------------------------------------------------------
// Spielzustand
// ---------------------------------------------------------------------------
// Phasen:
//   lobby      – Teams verbinden sich, noch keine Runde gestartet
//   open       – Buzzer sind offen, die Uhr läuft
//   answering  – ein Team hat gebuzzert, Uhr pausiert, Host entscheidet richtig/falsch
//   result     – Runde vorbei, Punkteübersicht
//   final      – Spiel beendet, Endstand/Siegerpodest
const game = {
  phase: 'lobby',
  round: 0,
  timeLimitMs: 20000,   // Zeit pro Runde
  maxPoints: 1000,      // Punkte bei sofortiger richtiger Antwort
  scores: zeroScores(),
  prevScores: zeroScores(), // Stand vor der aktuellen Runde (für Animation)
  roundPoints: {},          // in dieser Runde gewonnene Punkte
  elapsedMs: 0,             // aktive Rundenzeit (ohne Pausen) bis runningSince
  runningSince: null,       // Zeitstempel, seit dem die Uhr wieder läuft
  locked: [],               // Teams, die in dieser Runde schon gebuzzert haben
  answering: null,          // { team, timeMs, points }
  attempts: [],             // Verlauf: { team, timeMs, correct: true|false|null }
  winner: null,             // { team, points, timeMs }
  endReason: null,          // 'correct' | 'timeout' | 'allWrong' | 'host'
};
let roundTimer = null;

// --- Uhr -------------------------------------------------------------------
function elapsed() {
  return game.elapsedMs + (game.runningSince ? Date.now() - game.runningSince : 0);
}
function remaining() {
  return Math.max(0, game.timeLimitMs - elapsed());
}
function scheduleTimeout() {
  clearTimeout(roundTimer);
  roundTimer = setTimeout(onTimeout, remaining() + 5);
}
function pauseClock() {
  if (game.runningSince) {
    game.elapsedMs = elapsed();
    game.runningSince = null;
  }
  clearTimeout(roundTimer);
  roundTimer = null;
}
function resumeClock() {
  game.runningSince = Date.now();
  scheduleTimeout();
}
function onTimeout() {
  if (game.phase !== 'open') return;
  if (remaining() <= 0) endRound('timeout');
  else scheduleTimeout();
}

/**
 * Punkte nach Kahoot-Prinzip:
 *   sofort gebuzzert       -> maxPoints
 *   ganz am Ende gebuzzert -> maxPoints / 2
 * dazwischen linear. (Zeit = aktive Rundenzeit, Pausen während Antworten zählen nicht.)
 */
function calcPoints(timeMs) {
  const ratio = Math.min(1, Math.max(0, timeMs / game.timeLimitMs));
  return Math.round(game.maxPoints * (1 - ratio / 2));
}

// --- Aktionen --------------------------------------------------------------
function startRound() {
  pauseClock();
  game.round += 1;
  game.phase = 'open';
  game.prevScores = { ...game.scores };
  game.roundPoints = {};
  game.elapsedMs = 0;
  game.locked = [];
  game.answering = null;
  game.attempts = [];
  game.winner = null;
  game.endReason = null;
  resumeClock();
  broadcast('roundStart');
}

function buzz(team) {
  if (!TEAM_IDS.includes(team)) return { ok: false, reason: 'Unbekanntes Team' };
  if (game.phase === 'answering') {
    return game.answering.team === team
      ? { ok: false, reason: 'Ihr seid schon dran!' }
      : { ok: false, reason: `Zu spät – Team ${teamName(game.answering.team)} war schneller` };
  }
  if (game.phase !== 'open') return { ok: false, reason: 'Der Buzzer ist gerade nicht aktiv' };
  if (game.locked.includes(team)) return { ok: false, reason: 'Ihr habt in dieser Runde schon gebuzzert' };

  const t = elapsed();
  if (t >= game.timeLimitMs) {
    endRound('timeout');
    return { ok: false, reason: 'Die Zeit ist abgelaufen' };
  }

  pauseClock();
  game.elapsedMs = t; // exakter Buzzer-Zeitpunkt
  game.locked.push(team);
  game.answering = { team, timeMs: t, points: calcPoints(t) };
  game.attempts.push({ team, timeMs: t, correct: null });
  game.phase = 'answering';
  broadcast('buzz', { team });
  return { ok: true, timeMs: t };
}

function judge(correct) {
  if (game.phase !== 'answering' || !game.answering) return { ok: false, error: 'Niemand antwortet gerade' };
  const { team, timeMs, points } = game.answering;
  const attempt = game.attempts[game.attempts.length - 1];
  if (attempt) attempt.correct = correct;
  game.answering = null;

  if (correct) {
    game.scores[team] += points;
    game.roundPoints[team] = points;
    game.winner = { team, points, timeMs };
    endRound('correct');
    return { ok: true };
  }

  // Falsch: Team bleibt für diese Runde gesperrt, die anderen dürfen weiter buzzern.
  const left = TEAM_IDS.filter(id => !game.locked.includes(id) && connectedCount(id) > 0);
  if (left.length === 0) { endRound('allWrong', { wrongTeam: team }); return { ok: true }; }
  if (remaining() <= 0) { endRound('timeout', { wrongTeam: team }); return { ok: true }; }

  game.phase = 'open';
  resumeClock();
  broadcast('wrong', { team });
  return { ok: true };
}

function endRound(reason, extra = {}) {
  pauseClock();
  if (game.answering) {
    const attempt = game.attempts[game.attempts.length - 1];
    if (attempt && attempt.correct === null) attempt.correct = false;
  }
  game.answering = null;
  game.phase = 'result';
  game.endReason = reason;
  broadcast('roundEnd', { reason, ...extra });
}

function finishGame() {
  pauseClock();
  game.answering = null;
  game.phase = 'final';
  broadcast('final');
}

function resetGame() {
  pauseClock();
  Object.assign(game, {
    phase: 'lobby',
    round: 0,
    scores: zeroScores(),
    prevScores: zeroScores(),
    roundPoints: {},
    elapsedMs: 0,
    runningSince: null,
    locked: [],
    answering: null,
    attempts: [],
    winner: null,
    endReason: null,
  });
  broadcast('reset');
}

function adjust(team, delta) {
  if (!TEAM_IDS.includes(team) || !Number.isFinite(delta)) return { ok: false, error: 'Ungültige Korrektur' };
  game.scores[team] += Math.round(delta);
  broadcast('adjust', { team, delta });
  return { ok: true };
}

function configure({ timeLimitSec, maxPoints }) {
  if (game.phase === 'open' || game.phase === 'answering') {
    return { ok: false, error: 'Einstellungen können nur zwischen den Runden geändert werden' };
  }
  if (timeLimitSec !== undefined) {
    const s = Number(timeLimitSec);
    if (!(s >= 3 && s <= 600)) return { ok: false, error: 'Zeitlimit muss zwischen 3 und 600 Sekunden liegen' };
    game.timeLimitMs = Math.round(s * 1000);
  }
  if (maxPoints !== undefined) {
    const p = Number(maxPoints);
    if (!(p >= 10 && p <= 100000)) return { ok: false, error: 'Ungültige Maximalpunktzahl' };
    game.maxPoints = Math.round(p);
  }
  broadcast('config');
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Verbindungen (Server-Sent Events)
// ---------------------------------------------------------------------------
const clients = new Set(); // { res, role: 'team'|'host'|'viewer', team }

function connectedCount(team) {
  let n = 0;
  for (const c of clients) if (c.role === 'team' && c.team === team) n++;
  return n;
}
function hostCount() {
  let n = 0;
  for (const c of clients) if (c.role === 'host') n++;
  return n;
}

function snapshot() {
  return {
    phase: game.phase,
    round: game.round,
    timeLimitMs: game.timeLimitMs,
    maxPoints: game.maxPoints,
    remainingMs: remaining(),
    running: game.runningSince !== null,
    currentPoints: calcPoints(elapsed()),
    scores: game.scores,
    prevScores: game.prevScores,
    roundPoints: game.roundPoints,
    locked: game.locked,
    answering: game.answering,
    attempts: game.attempts,
    winner: game.winner,
    endReason: game.endReason,
    teams: TEAMS.map(t => ({ ...t, connected: connectedCount(t.id) })),
    hosts: hostCount(),
  };
}

function broadcast(event, extra = {}) {
  const payload = `data: ${JSON.stringify({ event, ...extra, state: snapshot() })}\n\n`;
  for (const c of clients) c.res.write(payload);
}

function handleEvents(req, res, url) {
  const roleParam = url.searchParams.get('role');
  const role = roleParam === 'team' || roleParam === 'host' ? roleParam : 'viewer';
  const team = url.searchParams.get('team');
  if (role === 'team' && !TEAM_IDS.includes(team)) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Unbekanntes Team');
  }

  req.socket.setNoDelay(true);
  req.socket.setTimeout(0);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 1500\n\n');

  const client = { res, role, team: role === 'team' ? team : null };
  clients.add(client);
  broadcast('presence');

  req.on('close', () => {
    clients.delete(client);
    broadcast('presence');
  });
}

// Keep-alive, damit Verbindungen nicht von Routern/Proxys geschlossen werden
setInterval(() => {
  for (const c of clients) c.res.write(': ping\n\n');
}, 20000);

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 10000) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function lanUrls() {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      const v4 = ni.family === 'IPv4' || ni.family === 4;
      if (v4 && !ni.internal) urls.push(`http://${ni.address}:${PORT}`);
    }
  }
  return urls;
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/info' && req.method === 'GET') {
    return sendJson(res, 200, { urls: lanUrls(), port: PORT });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST erwartet' });

  let body;
  try { body = await readJson(req); } catch { return sendJson(res, 400, { error: 'Ungültige Anfrage' }); }

  let result;
  switch (pathname) {
    case '/api/buzz':         result = buzz(body.team); break;
    case '/api/host/start':   startRound(); result = { ok: true }; break;
    case '/api/host/judge':   result = judge(body.correct === true); break;
    case '/api/host/end':
      if (game.phase === 'open' || game.phase === 'answering') endRound('host');
      result = { ok: true };
      break;
    case '/api/host/finish':  finishGame(); result = { ok: true }; break;
    case '/api/host/reset':   resetGame(); result = { ok: true }; break;
    case '/api/host/adjust':  result = adjust(body.team, Number(body.delta)); break;
    case '/api/host/config':  result = configure(body); break;
    default: return sendJson(res, 404, { error: 'Unbekannter Endpunkt' });
  }
  sendJson(res, 200, result);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/host') pathname = '/host.html';
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end(); }
  const file = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Nicht gefunden');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  if (pathname === '/events') return handleEvents(req, res, url);
  if (pathname.startsWith('/api/')) {
    return handleApi(req, res, pathname).catch(err => {
      console.error(err);
      sendJson(res, 500, { error: 'Serverfehler' });
    });
  }
  serveStatic(req, res, pathname);
});

server.listen(PORT, '0.0.0.0', () => {
  const urls = lanUrls();
  console.log('\n  🔔  Team-Buzzer läuft!\n');
  console.log(`  Host (dieser Computer):  http://localhost:${PORT}/host`);
  if (urls.length) {
    console.log('\n  Teams verbinden sich im selben WLAN mit:');
    for (const u of urls) console.log(`     ${u}`);
    console.log('\n  Host von einem anderen Gerät:');
    for (const u of urls) console.log(`     ${u}/host`);
  }
  console.log('\n  Beenden mit Ctrl+C\n');
});
