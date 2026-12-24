// The Monitor page (the main screen, "/"): the verdict of the latest shoe, big, for the people at the line; today's
// counts and the recent shoes. Read only. GET /api/predict/summary on start, when the server says a set was saved or
// predicted (SSE "samples_changed" / "predict_changed") and every POLL_MS (the worker's state has no event).
// The verdict is the one of the Predict page as the server starts it (ON_PREDICT_CORRECT: with or without the corrections).

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const VIEWS = ['front', 'front2', 'left', 'right', 'back', 'top'];   // the order of the pictures on the page
const RECENT = 20;
const POLL_MS = 10000;
const GAP_CLASS = 'Bonding_gap';

let summary = null;
let shown = null;          // the set on the card
let latest = null;         // the newest set of the last summary
let pinned = null;         // a set picked in the recent list: it stays until the verdict of a new shoe comes
let detail = null;         // {id, result, context} of the card
let loading = false;
let again = false;

const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const hms = (t) => (t || '').slice(11, 19);
const imageUrl = (id, role, kind) => `/api/samples/${encodeURIComponent(id)}/${kind}?view=${encodeURIComponent(role)}`;

function state(row) {
  if (!row) return 'none';
  if (row.error || row.defect == null) return 'error';
  return row.defect ? 'defect' : 'ok';
}
const WORD = { ok: 'OK', defect: 'DEFECT SUSPECTED', error: 'NOT INSPECTED', none: 'Waiting for the first shoe' };
const BADGE = { ok: 'OK', defect: 'DEFECT', error: 'ERROR' };

// "ON1WH-B-B#10TREQBBAQK1W1B29962R" -> product ON1WH, right shoe
function shoeParts(id) {
  if (!id) return { prod: 'No QR value', side: '', tail: '' };
  const side = { L: 'Left shoe', R: 'Right shoe' }[id.slice(-1)] || '';
  return { prod: id.split('-')[0], side, tail: id.length > 12 ? '…' + id.slice(-10) : id };
}

async function getJson(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  return r.json();
}

async function load() {
  if (loading) { again = true; return; }
  loading = true;
  try {
    summary = await getJson(`/api/predict/summary?date=${today()}&limit=${RECENT}`);
    const first = latest === null;
    const newest = summary.recent[0] || null;
    const changed = newest && newest.id !== latest;
    latest = newest ? newest.id : '';
    if (changed && !first) pinned = null;   // a new shoe was inspected: show it instead of the picked one
    renderSide();
    renderStatus();
    const want = pinned || latest;
    if (want && want !== shown) await showSet(want, changed && !first && !pinned && state(newest) === 'defect');
    else if (!want) renderEmpty();
  } catch (e) {
    $('banner').textContent = `The app does not answer: ${e.message}`;
    $('banner').hidden = false;
  } finally {
    loading = false;
    if (again) { again = false; load(); }
  }
}

function renderSide() {
  const d = summary.day;
  $('dayTitle').textContent = summary.date === today() ? `Today · ${summary.date}` : summary.date;
  $('nInspected').textContent = d.inspected.toLocaleString('en-US');
  $('nDefect').textContent = d.defect.toLocaleString('en-US');
  $('nRate').textContent = d.inspected ? `${(100 * d.defect / d.inspected).toFixed(1)}%` : '-';
  $('nError').textContent = d.error.toLocaleString('en-US');
  $('recent').innerHTML = summary.recent.map((r) => {
    const s = state(r);
    return `<li data-id="${esc(r.id)}" class="${r.id === shown ? 'sel' : ''}"><span class="t">${esc(hms(r.time))}</span>` +
      `<span class="s" title="${esc(r.shoe_id || '')}">${esc(shoeParts(r.shoe_id).tail || '-')}</span>` +
      `<span class="badge ${s}">${BADGE[s]}</span></li>`;
  }).join('') || '<li class="t">No shoe predicted yet.</li>';
}

function renderStatus() {
  const st = summary.status || {};
  const cams = summary.cams || [];
  const on = cams.filter((c) => c.online).length;
  $('camChip').textContent = `Cameras ${on}/${cams.length}`;
  $('camChip').className = 'chip ' + (cams.length && on === cams.length ? 'ok' : 'ng');
  const warn = [];
  if (!st.alive) {
    $('predChip').textContent = 'Predict stopped';
    $('predChip').className = 'chip ng';
    warn.push('The prediction service is not running: new shoes get no verdict.');
  } else if (!summary.live) {
    $('predChip').textContent = 'Predict new shoes: OFF';
    $('predChip').className = 'chip warn';
    warn.push('New shoes are not predicted (Predict page → "Predict new sets" is off).');
  } else {
    $('predChip').textContent = 'Predict ON';
    $('predChip').className = 'chip ok';
  }
  const off = cams.filter((c) => !c.online).map((c) => c.role);
  if (off.length) warn.push(`Camera offline: ${off.join(', ')}.`);
  $('banner').textContent = warn.join(' ');
  $('banner').hidden = !warn.length;
  const n = st.pending || 0;
  $('next').innerHTML = st.alive && summary.live && n ? `<b>Inspecting the next shoe…</b> ${n} waiting` : '';
}

function renderEmpty() {
  shown = null;
  $('card').className = 'mon-card';
  $('verdict').innerHTML = `<span class="mon-word">${WORD.none}</span>`;
  $('shoeLine').innerHTML = '';
  $('why').innerHTML = '';
  $('views').innerHTML = '';
}

// the boxes that decide the verdict: with the corrections on only the counted ones, never a fine class
function decisive(dets, ctx) {
  return dets.filter((d, i) => {
    const c = (ctx && ctx[i]) || {};
    if ((c.reasons || []).includes('fine')) return false;
    return summary.corrected ? c.counted !== false : true;
  });
}

function boxes(dets) {
  return dets.map((d) => {
    const [x0, y0, x1, y1] = d.box;
    return `<div class="det" style="left:${x0 * 100}%;top:${y0 * 100}%;width:${(x1 - x0) * 100}%;height:${(y1 - y0) * 100}%">` +
      `<i>${esc(d.class)}</i></div>`;
  }).join('');
}

// the bonding gap of a side camera that is a defect: only the parts over the limit, each with its end of the spray (red)
// and midsole ledge (green), not the whole lines (as on the Predict page)
function gapSvg(g) {
  if (!g || !g.defect || !(g.over || []).length) return '';
  const pts = (a) => a.map(([x, y]) => `${x},${y}`).join(' ');
  return '<svg class="gap-lines" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">' + g.over.map((run) =>
    `<polygon class="gap-over" points="${pts(run.map(([x, yr]) => [x, yr]).concat(run.slice().reverse().map(([x, , yg]) => [x, yg])))}"/>` +
    `<polyline class="gap-upper" points="${pts(run.map(([x, yr]) => [x, yr]))}"/>` +
    `<polyline class="gap-mid" points="${pts(run.map(([x, , yg]) => [x, yg]))}"/>`).join('') + '</svg>';
}

// an overlap (the Overlap model) on its camera: the zone it judged, dashed red, only when it is a defect
const overlapOf = (res, role) => (res.overlap && res.overlap.view === role && res.overlap.defect ? res.overlap : null);
function overlapBox(o) {
  if (!o || !o.zone) return '';
  const [x0, y0, x1, y1] = o.zone;
  return `<div class="det ovl" style="left:${x0 * 100}%;top:${y0 * 100}%;width:${(x1 - x0) * 100}%;height:${(y1 - y0) * 100}%">` +
    '<i>Overlap</i></div>';
}

async function showSet(id, flash) {
  let data;
  try {
    data = await getJson('/api/predict/' + encodeURIComponent(id));
  } catch (e) {
    return;   // the result went away (deleted): the next summary shows what is there
  }
  shown = id;
  const res = data.result;
  const ctx = data.context || {};
  const v = ctx.verdict || {};
  const row = { error: res.error, defect: summary.corrected && 'corrected' in v ? v.corrected : res.defect };
  const s = state(row);
  detail = { id, res, ctx };
  const card = $('card');
  card.className = `mon-card ${s}`;
  if (flash) { void card.offsetWidth; card.classList.add('flash'); }
  const p = shoeParts(res.shoe_id);
  $('shoeLine').innerHTML = `<span class="prod">${esc(p.prod)}</span><span class="side">${esc(p.side)}</span>` +
    `<span class="full">${esc(res.shoe_id || id)}</span>`;

  // why: each class with its cameras, the bonding gap with its largest gap
  const per = {};
  const views = res.views || {};
  Object.entries(views).forEach(([role, view]) => {
    decisive(view.detections || [], ((ctx.views || {})[role] || {}).detections).forEach((d) => {
      (per[d.class] = per[d.class] || new Set()).add(role);
    });
  });
  const why = Object.entries(per).map(([cls, roles]) => `${cls} · ${[...roles].join(', ')}`);
  const gaps = Object.entries((res.gap || {}).views || {}).filter(([, g]) => g.defect);
  if (gaps.length) {
    const max = Math.max(...gaps.map(([, g]) => g.max_mm || 0));
    why.push(`Bonding gap · ${gaps.map(([r]) => r).join(', ')} · max ${max.toFixed(1)} mm`);
  }
  if (res.overlap && res.overlap.defect) why.push(`Overlap · ${res.overlap.view || 'top'}`);
  const tags = why.map((w) => `<span class="tag">${esc(w)}</span>`);
  // a defect: the headline names the defect (the red card already says it is one), no tag row under it
  const word = s === 'defect' && why.length ? why.join(' / ') : WORD[s];
  $('verdict').innerHTML = `<span class="mon-word">${esc(word)}</span><span class="mon-time">${esc(hms(res.timestamp))}</span>` +
    (pinned ? '<span class="mon-pin">picked · the next new shoe replaces it</span>' : '');
  if (s === 'error') tags.splice(0, tags.length, `<span class="tag soft">Could not be inspected: ${esc(res.error || 'no verdict')}</span>`);
  if (s === 'ok') tags.push('<span class="tag soft">No defect found</span>');
  $('why').innerHTML = s === 'defect' && why.length ? '' : tags.join('');

  const roles = VIEWS.filter((r) => (data.views || []).includes(r) || views[r])
    .concat((data.views || []).filter((r) => !VIEWS.includes(r)));
  const cells = roles.map((role) => {
    const view = views[role];
    const dets = view && s !== 'error' ? decisive(view.detections || [], ((ctx.views || {})[role] || {}).detections) : [];
    const g = ((res.gap || {}).views || {})[role];
    const o = overlapOf(res, role);
    const bad = s === 'defect' && (dets.length || (g && g.defect) || o);
    const note = s !== 'error' && g && g.defect && g.max_mm != null ? `bonding gap ${Number(g.max_mm).toFixed(1)} mm`
      : (s !== 'error' && o ? 'overlap' : '');
    // a camera with the defect is shown big: the full picture, the thumbnail would be blurred
    const pic = (data.views || []).includes(role)
      ? `<div class="pred-box" data-role="${esc(role)}"><img alt="" src="${imageUrl(id, role, bad ? 'image' : 'thumb')}">` +
        `${s === 'error' ? '' : gapSvg(g) + overlapBox(o)}${boxes(dets)}</div>`
      : '<div class="missing">no picture</div>';
    return { bad, html: `<div class="mon-view${bad ? ' bad' : ''}"><div class="cap">${esc(role)}<span>${esc(note)}</span></div>${pic}</div>` };
  });
  // a defect: the cameras that found it big on the left, the other cameras small in a column on the right
  const big = cells.filter((c) => c.bad);
  const box = $('views');
  if (big.length) {
    box.className = 'mon-views focus';
    box.innerHTML = `<div class="mon-big" style="--n:${Math.min(big.length, 3)}">${big.map((c) => c.html).join('')}</div>` +
      `<div class="mon-small">${cells.filter((c) => !c.bad).map((c) => c.html).join('')}</div>`;
  } else {
    box.className = 'mon-views';
    box.innerHTML = cells.map((c) => c.html).join('');
  }
  fit();
  document.querySelectorAll('#recent li').forEach((li) => li.classList.toggle('sel', li.dataset.id === id));
}

function pick(id) {
  pinned = id === latest ? null : id;
  showSet(id, false);
}

function openLightbox(role) {
  if (!detail) return;
  const view = (detail.res.views || {})[role];
  const dets = view ? decisive(view.detections || [], ((detail.ctx.views || {})[role] || {}).detections) : [];
  $('lbImg').src = imageUrl(detail.id, role, 'image');
  $('lbBox').querySelectorAll('.det, .gap-lines').forEach((n) => n.remove());
  $('lbBox').insertAdjacentHTML('beforeend', gapSvg(((detail.res.gap || {}).views || {})[role]) + overlapBox(overlapOf(detail.res, role)) + boxes(dets));
  $('lbCaption').textContent = `${role.toUpperCase()} · ${detail.res.shoe_id || detail.id}`;
  $('lb').hidden = false;
}

function connect() {
  let timer = null;
  const es = new EventSource('/events?topics=predict,data');
  es.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (['predict_changed', 'samples_changed', 'resync'].includes(m.key)) {
      clearTimeout(timer);
      timer = setTimeout(load, 300);   // a burst of events: one load
    }
  };
}

$('recent').onclick = (e) => { const li = e.target.closest('li[data-id]'); if (li) pick(li.dataset.id); };
$('views').onclick = (e) => { const b = e.target.closest('.pred-box[data-role]'); if (b) openLightbox(b.dataset.role); };
$('lbClose').onclick = () => { $('lb').hidden = true; };
$('lb').onclick = (e) => { if (e.target === $('lb')) $('lb').hidden = true; };
// the big pictures of a defect take all the height left under the card (down to the note at the bottom)
function fit() {
  const box = $('views');
  if (!box.classList.contains('focus') || window.innerWidth <= 900) return;
  const main = box.parentElement;
  const room = main.getBoundingClientRect().bottom - parseFloat(getComputedStyle(main).paddingBottom) - box.getBoundingClientRect().top;
  const page = main.parentElement;
  page.style.setProperty('--big-h', `${Math.max(300, Math.floor(room - 34))}px`);   // less the caption and the border
  page.style.setProperty('--small-h', `${Math.max(80, Math.floor((room - 3 * 10) / 4 - 30))}px`);
}
window.addEventListener('resize', fit);
if (document.fonts) document.fonts.ready.then(fit);   // the card is taller once the web font is in
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('lb').hidden = true; });
$('fullBtn').onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
};
setInterval(() => { $('clock').textContent = new Date().toTimeString().slice(0, 8); }, 1000);
setInterval(load, POLL_MS);
connect();
load();
