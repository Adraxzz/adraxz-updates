'use strict';
/* Adraxz mini player. It holds no Spotify login of its own: the main Adraxz page sends
   it the player state (setState) and it sends button presses back (host().widget_cmd). */
const $ = (s) => document.querySelector(s);
const host = () => window.pywebview && window.pywebview.api;
const fmt = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

let st = null;       // latest state from the main page
let at = 0;          // when it arrived (progress moves on from there while playing)
let dragging = null; // 'seek' while the bar is held

const send = (name, arg = null) => { try { host()?.widget_cmd(name, arg); } catch { /* not ready */ } };

function pos() {
  if (!st?.duration) return 0;
  return Math.min(st.duration, st.progress + (st.playing ? performance.now() - at : 0));
}
function setBar(fill, knob, f) {
  const pct = Math.min(1, Math.max(0, f)) * 100 + '%';
  fill.style.width = pct; knob.style.left = pct;
}

// called by Adraxz (through Python) whenever the player changes
window.setState = (s) => {
  st = s; at = performance.now();
  const w = $('#w');
  w.classList.toggle('empty', !s.has);
  w.classList.toggle('paused', !s.playing);
  if (!s.has) { $('#title').textContent = 'Nothing playing'; $('#artist').textContent = 'Play something in Adraxz'; return; }
  $('#title').textContent = s.title; $('#title').title = s.title;
  $('#artist').textContent = s.artist;
  if ($('#art').dataset.src !== s.img) { $('#art').dataset.src = s.img; $('#art').src = s.img; }
  w.style.setProperty('--glow', s.glow ? `url("${s.glow}")` : 'none');
  $('#dur').textContent = fmt(s.duration);
  $('#like').classList.toggle('on', !!s.liked);
  $('#shuffle').classList.toggle('on', !!s.shuffle);
  $('#shuffle').classList.toggle('smart', !!(s.shuffle && s.smart));
  $('#shuffle').title = s.shuffle && s.smart ? 'Smart Shuffle' : 'Shuffle';
  $('#repeat').classList.toggle('on', s.repeat && s.repeat !== 'off');
  $('#repeat').classList.toggle('track', s.repeat === 'track');
  tick();
};

function tick() {
  if (!st?.has || dragging === 'seek') return;
  const p = pos();
  $('#pos').textContent = fmt(p);
  setBar($('#seekFill'), $('#seekKnob'), st.duration ? p / st.duration : 0);
}
setInterval(tick, 250);

function makeBar(el, fill, knob, name, onDone, onMove) {
  const frac = (e) => { const r = el.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
  el.addEventListener('pointerdown', (e) => { dragging = name; el.classList.add('drag'); el.setPointerCapture(e.pointerId); setBar(fill, knob, frac(e)); onMove?.(frac(e)); });
  el.addEventListener('pointermove', (e) => { if (dragging === name) { setBar(fill, knob, frac(e)); onMove?.(frac(e)); } });
  el.addEventListener('pointerup', (e) => { if (dragging !== name) return; dragging = null; el.classList.remove('drag'); onDone(frac(e)); });
  el.addEventListener('pointercancel', () => { dragging = null; el.classList.remove('drag'); });
}
makeBar($('#seek'), $('#seekFill'), $('#seekKnob'), 'seek',
  (f) => { if (st) { st.progress = Math.round(f * st.duration); at = performance.now(); } send('seek', f); },
  (f) => { if (st) $('#pos').textContent = fmt(f * st.duration); });

$('#play').onclick = () => {
  if (st?.has) { st.progress = pos(); at = performance.now(); st.playing = !st.playing; $('#w').classList.toggle('paused', !st.playing); }
  send('toggle');
};
$('#next').onclick = () => send('next');
$('#prev').onclick = () => send('prev');
$('#shuffle').onclick = () => send('shuffle');  // off, shuffle, Smart Shuffle
$('#repeat').onclick = () => send('repeat');
$('#like').onclick = () => { $('#like').classList.toggle('on'); send('like'); };
$('#open').onclick = () => send('open');
$('#close').onclick = () => send('hide');

// ask Adraxz for the current state once the bridge is up
window.addEventListener('pywebviewready', () => send('ready'));
if (host()) send('ready');
