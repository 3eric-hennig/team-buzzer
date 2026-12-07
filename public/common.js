/* Gemeinsame Hilfsfunktionen für Team- und Host-Seite */
'use strict';

const Buzzer = {
  /** Echtzeit-Verbindung zum Server öffnen (verbindet sich automatisch neu). */
  connect(role, team, onMessage, onStatus) {
    const qs = new URLSearchParams({ role });
    if (team) qs.set('team', team);
    const es = new EventSource('/events?' + qs.toString());
    es.onopen = () => onStatus && onStatus(true);
    es.onmessage = e => {
      onStatus && onStatus(true);
      try { onMessage(JSON.parse(e.data), performance.now()); } catch (err) { console.error(err); }
    };
    es.onerror = () => onStatus && onStatus(false);
    return es;
  },

  async api(path, body = {}) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  },

  /** Verbleibende Zeit, lokal hochgerechnet seit dem letzten Server-Update. */
  liveRemaining(state, receivedAt) {
    if (!state) return 0;
    if (!state.running) return state.remainingMs;
    return Math.max(0, state.remainingMs - (performance.now() - receivedAt));
  },

  /** Punkte, die man jetzt bei richtiger Antwort bekäme (gleiche Formel wie der Server). */
  pointsAt(state, remainingMs) {
    const elapsed = state.timeLimitMs - remainingMs;
    const ratio = Math.min(1, Math.max(0, elapsed / state.timeLimitMs));
    return Math.round(state.maxPoints * (1 - ratio / 2));
  },

  /** Rangliste (gleiche Punktzahl = gleicher Rang). */
  ranking(state, scores = state.scores) {
    const list = state.teams.map(t => ({ ...t, score: scores[t.id] || 0 }));
    list.sort((a, b) => b.score - a.score);
    for (const t of list) t.rank = 1 + list.filter(o => o.score > t.score).length;
    return list;
  },

  team(state, id) {
    return state.teams.find(t => t.id === id);
  },

  fmtSec(ms) {
    return (ms / 1000).toFixed(2).replace('.', ',') + ' s';
  },

  fmtNum(n) {
    return Number(n).toLocaleString('de-CH');
  },

  toast(text, ms = 2200) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.style.opacity = '1';
    clearTimeout(el._t);
    el._t = setTimeout(() => (el.style.opacity = '0'), ms);
  },

  esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },
};

/* Kleine Soundeffekte über WebAudio (keine Audiodateien nötig) */
const Sound = (() => {
  let ctx = null;
  let enabled = true;
  function ac() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  function tone(freq, dur, type = 'sine', when = 0, vol = 0.2) {
    if (!enabled) return;
    try {
      const c = ac();
      if (!c) return;
      const t0 = c.currentTime + when;
      const o = c.createOscillator();
      const g = c.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(vol, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g).connect(c.destination);
      o.start(t0);
      o.stop(t0 + dur + 0.05);
    } catch (e) { /* Audio nicht verfügbar – egal */ }
  }
  // Browser erlauben Audio erst nach einer Interaktion
  window.addEventListener('pointerdown', () => ac(), { once: true });
  window.addEventListener('keydown', () => ac(), { once: true });

  return {
    setEnabled(v) { enabled = v; },
    get enabled() { return enabled; },
    start()   { tone(523, 0.12, 'sine', 0, 0.25); tone(784, 0.2, 'sine', 0.12, 0.25); },
    buzz()    { tone(180, 0.45, 'square', 0, 0.12); tone(240, 0.45, 'square', 0, 0.08); },
    correct() { tone(660, 0.14, 'sine', 0, 0.25); tone(880, 0.14, 'sine', 0.14, 0.25); tone(1320, 0.3, 'sine', 0.28, 0.2); },
    wrong()   { tone(160, 0.6, 'sawtooth', 0, 0.15); tone(120, 0.6, 'sawtooth', 0.05, 0.1); },
    timeout() { tone(440, 0.2, 'triangle', 0, 0.25); tone(330, 0.2, 'triangle', 0.2, 0.25); tone(220, 0.45, 'triangle', 0.4, 0.25); },
    tick()    { tone(1000, 0.05, 'square', 0, 0.06); },
    fanfare() { [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.25, 'triangle', i * 0.15, 0.22)); },
  };
})();
