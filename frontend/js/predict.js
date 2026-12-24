// The Predict page: the defect detection results of the worker (backend/predict/worker.py). Nothing is polled: the
// first load fetches the list, then the server says "predict_changed" (SSE, group "predict") and the list is fetched
// again. The boxes are drawn here over the pictures of the set from the fractions in the result.

const PAGE = 60;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ORDER = ['top', 'back', 'left', 'front', 'front2', 'right'];   // front2: 2026-12-24

let flt = 'all';
let corrected = null;   // null until the server says what it starts with
let rows = [];
let totals = null;
let okClasses = [];
let selected = null;
let current = null;   // the result shown on the right
let currentCtx = null;   // and what helps to judge it (data.context)
const picked = new Set();   // the sets ticked in the list (to save them as a zip or delete their results)
let loading = false;
let again = false;
let lastStatus = null;   // the worker's status of the last load (its speed, for the period estimate)

const imageUrl = (id, role, kind) => `/api/samples/${encodeURIComponent(id)}/${kind}?view=${encodeURIComponent(role)}`;
// the picture as the defect model saw it (the shoe cut out, the background grey): only when the result has an outline of the shoe for it
const hasCut = (view) => !!(view && view.seg && view.seg.found);
const pictureUrl = (id, role, kind, view) => (($('showCut') && $('showCut').checked && hasCut(view))
  ? `/api/predict/${encodeURIComponent(id)}/cutout?view=${encodeURIComponent(role)}&kind=${kind}` : imageUrl(id, role, kind));

async function getJson(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(url + ' ' + r.status);
  return r.json();
}

function query(offset) {
  const q = new URLSearchParams({ filter: flt, limit: String(PAGE), offset: String(offset) });
  if (corrected !== null) q.set('corrected', corrected ? '1' : '0');
  if ($('dateSel').value) q.set('date', $('dateSel').value);
  if ($('clsSel').value) q.set('cls', $('clsSel').value);
  if ($('camSel').value) q.set('view', $('camSel').value);
  return '/api/predict?' + q;
}

function badge(r) {
  if (r.error || r.defect == null) return '<span class="badge error">ERROR</span>';
  return r.defect ? '<span class="badge defect">DEFECT</span>' : '<span class="badge ok">OK</span>';
}

// the raw verdict of the model next to a corrected one that differs
function rawNote(r) {
  if (!corrected || r.error || r.raw_defect == null || !!r.raw_defect === !!r.defect) return '';
  return `<span class="rawnote" title="The model alone said DEFECT (${r.raw_count} detections); after the corrections nothing counts">raw: ${r.raw_defect ? 'DEFECT' : 'OK'}</span>`;
}

// Save: the pictures with the boxes drawn + result.json per set go into exports/predict_<time>/ on the computer that
// runs the app, and a zip of it can be downloaded here (download: true - Save selected - starts the download at once).
async function saveSets(body, button, download) {
  const msg = $('saveMsg');
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Saving…';
  msg.hidden = false;
  msg.className = 'hint';
  msg.textContent = 'Saving the pictures and result.json (about a second per set)…';
  try {
    const r = await fetch('/api/predict/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, corrected: !!corrected, originals: $('saveOrig').checked }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || r.status);
    const skipped = Object.keys(data.skipped || {}).length;
    msg.className = 'hint savedok';
    msg.innerHTML = `Saved ${data.saved} set${data.saved === 1 ? '' : 's'} (${data.corrected ? 'with corrections' : 'raw'}) to <span class="mono">${esc(data.dir)}</span> · ` +
      `<a href="/exports/${encodeURIComponent(data.zip)}">Download zip</a>` +
      (skipped ? ` · ${skipped} skipped` : '') + (data.capped ? ` · ${data.capped} more were left out (the most that goes into one save)` : '');
    if (download) {
      const a = document.createElement('a');
      a.href = `/exports/${encodeURIComponent(data.zip)}`;
      a.download = data.zip;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  } catch (e) {
    msg.className = 'hint saveerr';
    msg.textContent = 'Could not save: ' + e.message;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function renderWorker(status) {
  const chip = $('workerChip');
  const kinds = $('defectChip');   // the defects the running worker finds (older workers do not say: hidden)
  const defects = status && status.alive && Array.isArray(status.defects) ? status.defects : [];
  kinds.hidden = !defects.length;
  kinds.textContent = 'detects: ' + defects.join(' · ');
  kinds.title = "Defects the worker finds: the model's classes, the bonding gap and the overlap when they are on";
  if (!status || !status.alive) {
    chip.className = 'chip warn';
    chip.textContent = 'worker: not running';
    chip.title = 'Start it with ./bin/install_launchd.sh predict-install (docs/predict.md)';
    return;
  }
  chip.className = 'chip ok';
  chip.textContent = `worker: ${status.device} · ${status.avg_ms == null ? '-' : status.avg_ms} ms/set · ` +
    (status.live === false ? 'new sets off' : `${status.pending} waiting`);
  chip.title = `model ${status.model}, ${status.imgsz}px, ${status.processed} predicted, ${status.failed} failed`;
}

// Predict a period: the app only writes the request (captures/.predict/.job.json); the worker predicts those sets when no
// new set is waiting and reports its progress in its status ("job"). One period at a time.
const minutes = (ms) => (ms < 60000 ? 'under a minute' : `about ${Math.round(ms / 60000)} min`);

function renderJob(job, status) {
  const msg = $('jobMsg');
  const p = status && status.job;
  $('jobStart').disabled = !!job;
  if (job) {
    const mine = p && p.id === job.id && p.state === 'running';
    let text;
    if (mine) {
      const left = Math.max(0, p.total - p.done - p.skipped);
      text = `Predicting ${esc(job.from)} ~ ${esc(job.to)}${job.redo ? ' (again)' : ''}: <b>${p.done + p.skipped} / ${p.total}</b>` +
        (p.failed ? ` · ${p.failed} failed` : '') + (status.avg_ms && left ? ` · ${minutes(left * status.avg_ms)} left` : '') +
        (status.pending ? ' · new sets first' : '');
    } else {
      text = `${esc(job.from)} ~ ${esc(job.to)}${job.redo ? ' (again)' : ''}: ` +
        (status && status.alive ? 'waiting for the worker…' : 'waiting: the worker is not running');
    }
    msg.hidden = false;
    msg.className = 'hint jobmsg jobmsg-run';
    msg.innerHTML = `${text}<button type="button" id="jobCancel" class="secondary" data-id="${esc(job.id)}" title="Stop: the results made so far stay">Cancel</button>`;
    return;
  }
  if (p && p.state === 'running' && status.alive) {   // cancelled here, the worker has not seen it yet
    msg.hidden = false;
    msg.className = 'hint jobmsg';
    msg.textContent = `Stopping ${p.from} ~ ${p.to}… (${p.done + p.skipped} of ${p.total} done)`;
    return;
  }
  if (p && p.state !== 'running') {
    msg.hidden = false;
    msg.className = 'hint jobmsg' + (p.state === 'done' ? ' savedok' : '');
    msg.textContent = `Last period ${p.from} ~ ${p.to}${p.redo ? ' (again)' : ''}: ` + (p.state === 'done'
      ? `done, ${p.done} predicted` + (p.failed ? `, ${p.failed} failed` : '') + (p.skipped ? `, ${p.skipped} left out (set not readable)` : '')
      : `cancelled after ${p.done} of ${p.total}`);
    return;
  }
  msg.hidden = true;
}

async function startJob() {
  const from = $('jobFrom').value, to = $('jobTo').value, redo = $('jobRedo').checked;
  const msg = $('jobMsg');
  const fail = (text) => { msg.hidden = false; msg.className = 'hint jobmsg saveerr'; msg.textContent = text; };
  if (!from || !to) return fail('Pick the first and the last day.');
  if (from > to) return fail('The first day is after the last day.');
  try {
    const c = await getJson(`/api/predict/job?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    if (!c.sets) return fail(`No set with a QR value was captured from ${from} to ${to}.`);
    const n = redo ? c.sets : c.sets - c.with_result;
    if (!n) return fail(`All ${c.sets} sets of ${from} ~ ${to} have a result already. Tick "again" to predict them again.`);
    const avg = lastStatus && lastStatus.avg_ms;
    if (!window.confirm(`Predict ${n} set${n === 1 ? '' : 's'} captured ${from} ~ ${to}?` +
      (c.with_result ? (redo ? `\n${c.with_result} of them have a result: it is replaced.` : `\n${c.with_result} sets with a result are left as they are.`) : '') +
      (avg ? `\nTakes ${minutes(n * avg)} (${avg} ms per set); new sets of the line come first.` : '\nNew sets of the line come first.'))) return;
    const r = await fetch('/api/predict/job', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to, redo }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.status);
    await load(false);
  } catch (e) {
    fail('Could not start: ' + e.message);
  }
}

// Predict new sets: the switch (captures/.predict/.live.json) the worker reads every round. Off by default.
async function setLive() {
  const box = $('liveOn');
  box.disabled = true;
  try {
    const r = await fetch('/api/predict/live', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: box.checked }) });
    if (!r.ok) throw new Error(r.status);
  } catch (e) {
    box.checked = !box.checked;   // as it was
  }
  box.disabled = false;
  await load(false);
}

// Cam plate (bonding gap ruler): the calibration in use, how well the plate is found in the latest results, and a
// calibration made by hand (the worker estimates K from the pictures of the days picked; Apply makes it the one in use).
const pct = (v) => (v == null ? '-' : `${v}%`);

async function loadCalib() {
  let d;
  try {
    d = await getJson('/api/predict/calib');
  } catch (e) {
    $('calibInfo').textContent = 'Could not load: ' + e.message;
    return;
  }
  const site = d.in_use[0] === 'site';
  const used = site ? d.active : d.default;
  const health = ['left', 'right'].map((v) => {
    const h = d.health[v] || {};
    const bad = h.sets && h.found / h.sets < 0.8;
    const k = used && used[v] ? ` · K <span class="calib-k">${used[v].k}</span>` : '';
    return `<div><b>${v}</b>${k} · plate found <span class="${bad ? 'calib-warn' : ''}">${h.found || 0} / ${h.sets || 0}</span>` +
      `${h.score == null ? '' : ` (match ${h.score.toFixed(2)})`}</div>`;
  }).join('');
  $('calibInfo').innerHTML = `In use: <b>${site ? `site calibration of ${esc((d.active.made_at || '').replace('T', ' '))}${d.active.estimated ? ' (estimated K)' : ''}` : 'default (repo)'}</b>` +
    `<div>Latest ${d.health_sets} results:</div>${health}` +
    '<div>Fewer found or a lower match than before: a camera moved, calibrate again.</div>';
  $('calibDefault').hidden = !site;
  $('calibStart').disabled = !!d.request;
  const msg = $('calibMsg');
  const p = d.progress;
  let html = '';
  if (d.request) {
    const mine = p && p.id === d.request.id && p.state === 'running';
    html = mine
      ? `Calibrating ${esc(d.request.from)} ~ ${esc(d.request.to)}: ${p.phase === 'old' ? 'finding the plate' : 'checking the new template'} ${p.done} / ${p.total} pictures`
      : (lastStatus && lastStatus.alive ? 'Waiting for the worker (after the new sets and a period)…' : 'Waiting: the worker is not running');
    html += ' <button type="button" class="secondary" id="calibCancel">Cancel</button>';
  } else if (p && p.state === 'failed') {
    html = `<span class="calib-warn">Calibration ${esc(p.from)} ~ ${esc(p.to)} failed: ${esc(p.error || Object.values(p.errors || {}).join(' · '))}</span>`;
  }
  const c = d.candidate;
  if (c) {
    const t = Date.now();
    const rows = ['left', 'right'].map((v) => {
      const x = c[v] || {};
      if (x.kept) return `<div><b>${v}</b>: kept as it is (${esc(x.kept)})</div>`;
      const ch = x.check || {};
      const dk = x.from_k ? 100 * (x.k / x.from_k - 1) : null;
      return `<div><b>${v}</b>: K <span class="calib-k">${x.from_k} → ${x.k}</span> (${dk == null ? '-' : `${dk > 0 ? '+' : ''}${dk.toFixed(1)}%`}) · ` +
        `plate found ${ch.found_new} / ${ch.pictures} (before ${ch.found_old}) · scale vs before ${pct(ch.vs_old_pct_median)}` +
        ` (p90 ${pct(ch.vs_old_pct_p90)})${ch.qr_pictures ? ` · vs QR on the shoe ${pct(ch.vs_qr_pct_median)} (${ch.qr_pictures})` : ''}</div>` +
        `<div class="calib-tpl"><figure><img alt="" src="/api/predict/calib/template?which=in_use&view=${v}&t=${t}"><figcaption>in use</figcaption></figure>` +
        `<figure><img alt="" src="/api/predict/calib/template?which=candidate&view=${v}&t=${t}"><figcaption>new (${esc(x.ref || '')})</figcaption></figure></div>`;
    }).join('');
    html += `<div><b>New calibration</b> from ${esc(c.from)} ~ ${esc(c.to)} (estimated K: the scale goes on where it was; not applied yet)</div>${rows}` +
      '<div class="calib-actions"><button type="button" id="calibApply">Apply</button><button type="button" class="secondary" id="calibDiscard">Discard</button></div>';
  }
  msg.innerHTML = html;
  msg.hidden = !html;
}

async function calibPost(path, body, button) {
  if (button) button.disabled = true;
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    if (!r.ok) throw new Error((await r.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || r.status);
    return await r.json();
  } catch (e) {
    window.alert('Failed: ' + e.message);
    return null;
  } finally {
    if (button) button.disabled = false;
    await loadCalib();
  }
}

async function startCalib() {
  const from = $('calibFrom').value, to = $('calibTo').value;
  if (!from || !to || from > to) { window.alert('Pick the first and the last day (first <= last).'); return; }
  if (!window.confirm(`Calibrate the cam plate with the pictures of ${from} ~ ${to}?\n\nUse days AFTER the camera was moved. ` +
    'The worker uses up to 30 sets of them when the line is idle (about 2 min). Nothing changes until you press Apply.')) return;
  await calibPost('/api/predict/calib', { from, to }, $('calibStart'));
}

async function cancelJob(id, button) {
  if (!window.confirm('Stop predicting this period? The results made so far stay.')) return;
  button.disabled = true;
  try {
    const r = await fetch('/api/predict/job/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    if (!r.ok) throw new Error(r.status);
  } catch (e) {
    button.disabled = false;
  }
  await load(false);
}

function fillSelect(sel, items, all) {
  const cur = sel.value;
  sel.innerHTML = `<option value="">${all}</option>` +
    items.map(([v, n]) => `<option value="${esc(v)}">${esc(v)} (${n})</option>`).join('');
  sel.value = items.some(([v]) => v === cur) ? cur : '';
}

function renderFilters() {
  $('nAll').textContent = totals.all;
  $('nDefect').textContent = totals.defect;
  $('nOk').textContent = totals.ok;
  $('nError').textContent = totals.error;
  fillSelect($('dateSel'), Object.entries(totals.dates), 'All dates');
  // the class counts follow the date and the verdict filter; a picked class with none there stays listed with (0)
  const clsList = Object.entries(totals.classes);
  const curCls = $('clsSel').value;
  if (curCls && !(curCls in totals.classes)) clsList.push([curCls, 0]);
  fillSelect($('clsSel'), clsList, 'All classes');
  // the cameras (boxes of the picked class, or of all, on each), in the order of the rig; a picked one stays listed
  const views = totals.views || {};
  const curCam = $('camSel').value;
  const camList = Object.keys(views).concat(curCam && !(curCam in views) ? [curCam] : [])
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map((v) => [v, views[v] || 0]);
  fillSelect($('camSel'), camList, 'All cameras');
  const list = Object.entries(totals.classes);
  const date = $('dateSel').value, cam = $('camSel').value;
  $('statTitle').textContent = `Detections by class (${date || 'all dates'}${cam ? ', ' + cam + ' camera' : ''}${flt === 'all' ? '' : ', ' + flt})`;
  $('statCard').hidden = !list.length;
  $('classRows').innerHTML = list.map(([c, n]) =>
    `<tr><td>${esc(c)}${okClasses.includes(c) ? ' <span class="chip ok">fine</span>' : ''}</td><td class="num">${n}</td></tr>`).join('');
  $('statHint').textContent = 'A detection of a class marked "fine" does not make a set a defect.';
}

function renderRows() {
  const box = $('rows');
  if (!rows.length) {
    box.innerHTML = `<div class="empty">${totals && totals.all ? 'Nothing matches the filter' : 'No results yet. Is the worker running?'}</div>`;
  } else {
    box.innerHTML = rows.map((r) => `
      <div class="pred-row${r.id === selected ? ' sel' : ''}" data-id="${esc(r.id)}">
        <input type="checkbox" class="pick" aria-label="Select this set"${picked.has(r.id) ? ' checked' : ''}>
        <img loading="lazy" alt="" src="${imageUrl(r.id, ($('camSel').value && (r.view_classes || {})[$('camSel').value] ? $('camSel').value : r.defect_views[0]) || 'top', 'thumb')}" onerror="this.style.visibility='hidden'">
        <div class="txt"><div class="t" title="${esc(r.shoe_id || '')}">${esc(r.shoe_id || r.time.replace('T', ' ').slice(0, 19))}</div>
          <div class="s">${esc(r.time.replace('T', ' ').slice(0, 19))}${r.count ? ' · ' + esc(Object.keys(r.classes).join(', ')) : ''}</div></div>
        <div class="rb">${badge(r)}${rawNote(r)}</div>
      </div>`).join('');
  }
  $('moreBtn').hidden = !totals || rows.length >= totals.matching;
  renderPicked();
}

function renderPicked() {
  for (const id of [...picked]) if (!rows.some((r) => r.id === id)) picked.delete(id);   // a set that is not in the list is not selected
  $('delSel').textContent = picked.size ? `Delete selected (${picked.size})` : 'Delete selected';
  $('delSel').disabled = !picked.size;
  $('saveSel').textContent = picked.size ? `Save selected (${picked.size})` : 'Save selected';
  $('saveSel').disabled = !picked.size;
  $('delAll').disabled = !totals || !totals.all;
  // Delete shown: only with a filter (without one it is "Delete all results")
  const n = totals ? totals.matching : 0;
  $('delShown').textContent = filterText() && n ? `Delete shown (${n})` : 'Delete shown';
  $('delShown').disabled = !filterText() || !n;
  $('pickAll').checked = rows.length > 0 && picked.size === rows.length;
}

// the filters of the list in words ('' = none): verdict, date, class, camera
function filterText() {
  const f = [];
  if (flt !== 'all') f.push(flt === 'ok' ? 'OK' : flt[0].toUpperCase() + flt.slice(1));
  if ($('dateSel').value) f.push($('dateSel').value);
  if ($('clsSel').value) f.push('class ' + $('clsSel').value);
  if ($('camSel').value) f.push($('camSel').value + ' camera');
  return f.join(' · ');
}

// Delete: only the RESULTS go (captures/.predict/), the sets and their pictures stay. The worker predicts a set again when
// it is still recent (ON_PREDICT_MAX_AGE_HOURS, 24 h at first), so deleting also works as "predict again".
async function deleteResults(body, question, button) {
  if (!window.confirm(question)) return;
  const msg = $('saveMsg');
  button.disabled = true;
  try {
    const r = await fetch('/api/predict/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || r.status);
    picked.clear();
    if (body.all || body.match || (body.ids || []).includes(selected)) {
      selected = null;
      $('detail').innerHTML = '<div class="empty">Pick a set on the left.</div>';
    }
    msg.hidden = false;
    msg.className = 'hint savedok';
    msg.textContent = `Deleted ${data.deleted} result${data.deleted === 1 ? '' : 's'}. Recent sets are predicted again by the worker.`;
    await load(false);
  } catch (e) {
    msg.hidden = false;
    msg.className = 'hint saveerr';
    msg.textContent = 'Could not delete: ' + e.message;
  } finally {
    renderPicked();
  }
}

async function load(append) {
  if (loading) { again = true; return; }
  loading = true;
  try {
    const data = await getJson(query(append ? rows.length : 0));
    totals = data.totals;
    okClasses = totals.ok_classes || [];
    if (corrected === null) corrected = !!totals.corrected;
    if ($('corr')) $('corr').checked = corrected;
    $('saveAll').textContent = totals.matching ? `Save shown (${totals.matching})` : 'Save shown';
    $('saveAll').disabled = !totals.matching;
    if ($('corrInfo')) $('corrInfo').textContent = corrected ? `${totals.raw_defect} → ${totals.defect} defect sets` : '';
    rows = append ? rows.concat(data.rows) : data.rows;
    lastStatus = data.status;
    renderWorker(data.status);
    renderJob(data.job, data.status);
    $('liveOn').checked = !!data.live;
    if ($('calibBox').open) loadCalib();
    renderFilters();
    renderRows();
    if (!selected && !append && rows.length) showSet(rows[0].id);   // the newest set is shown at first
  } catch (e) {
    $('rows').innerHTML = `<div class="empty">Could not load: ${esc(e.message)}</div>`;
  } finally {
    loading = false;
    if (again) { again = false; load(false); }
  }
}

// ctx: the context of the same detections (where they lie, whether they count), see storage/predictions.py.
// With the corrections on, a detection that does not count is drawn dashed and dim with the reason.
function boxes(dets, ctx) {
  return dets.map((d, i) => {
    const [x0, y0, x1, y1] = d.box;
    const c = (ctx && ctx[i]) || {};
    const left = corrected && c.counted === false;
    const fine = okClasses.includes(d.class);
    const why = left && c.reasons && c.reasons.length ? ' · ' + c.reasons.join(', ') : '';
    return `<div class="det${fine ? ' fine' : ''}${left ? ' off' : ''}" style="left:${x0 * 100}%;top:${y0 * 100}%;width:${(x1 - x0) * 100}%;height:${(y1 - y0) * 100}%">` +
      `<i>${esc(d.class)} ${d.conf.toFixed(2)}${esc(why)}</i></div>`;
  }).join('');
}

// The bonding gap of one side camera (result.gap.views[camera], backend/predict/bonding_gap.py) drawn over its picture:
// only the parts over the limit (g.over), each with its end of the spray (red) and midsole ledge (green) and filled red
// when the camera is a BONDING GAP, orange when it is not (over the limit along less than over_min_mm: suspect), and
// the largest gap (yellow) - it lies in one of them. A camera with no part over the limit draws nothing (the whole
// lines: QC viewer). Fractions of the picture, like the boxes: the same on the thumb, the cut out and the lightbox.
function gapSvg(g) {
  if (!g || !g.upper || !g.midsole || !(g.over || []).length) return '';
  const pts = (a) => a.map(([x, y]) => `${x},${y}`).join(' ');
  const cls = g.defect ? 'gap-over' : 'gap-over suspect';
  const over = g.over.map((run) => `<polygon class="${cls}" points="${pts(run.map(([x, yr]) => [x, yr])
    .concat(run.slice().reverse().map(([x, , yg]) => [x, yg])))}"/>` +
    `<polyline class="gap-upper" points="${pts(run.map(([x, yr]) => [x, yr]))}"/>` +
    `<polyline class="gap-mid" points="${pts(run.map(([x, , yg]) => [x, yg]))}"/>`).join('');
  const m = g.max_line;
  return `<svg class="gap-lines" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">${over}` +
    (m ? `<line class="gap-max" x1="${m[0][0]}" y1="${m[0][1]}" x2="${m[1][0]}" y2="${m[1][1]}"/>` : '') + '</svg>';
}

const mm = (v) => (v == null ? '-' : `${Number(v).toFixed(1)} mm`);
// the gap of one camera in a few words, for the caption of its picture
function gapNote(g) {
  if (!g) return '';
  if (g.max_mm == null) return ` · gap ${esc(g.status || '-')}`;
  return ` · <span class="${g.defect ? 'gap-bad' : ''}">gap ${Number(g.max_mm).toFixed(1)} mm${g.over_mm ? `, over ${Math.round(g.over_mm)} mm` : ''}</span>`;
}

const GAP_STATUS = { ok: 'ok', unsure: 'warn', fail: 'warn', none: '' };
function gapCard(gap) {
  if (!gap) return '';
  if (gap.error) return `<div class="card"><h3>Bonding gap</h3><div class="hint">The measurement failed: ${esc(gap.error)}</div></div>`;
  const rows = Object.entries(gap.views || {}).sort((a, b) => rank(a[0]) - rank(b[0])).map(([cam, g]) =>
    `<tr><td>${esc(cam)}</td><td>${g.defect ? '<span class="chip ng">BONDING GAP</span>' : (g.max_mm != null ? '<span class="chip ok">ok</span>' : '-')}</td>` +
    `<td><span class="chip ${GAP_STATUS[g.status] || ''}">${esc(g.status || '-')}</span></td>` +
    `<td class="num">${mm(g.max_mm)}</td><td class="num">${mm(g.median_mm)}</td><td class="num">${g.over_mm == null ? '-' : `${Math.round(g.over_mm)} mm`}</td>` +
    `<td class="num">${g.span_mm == null ? '-' : `${Math.round(g.span_mm)} mm`}</td>` +
    `<td>${esc(g.scale === 'qr' ? 'QR' : (g.scale === 'plate' ? 'cam plate' : '-'))}</td>` +
    `<td>${esc([g.method === 'algo (no band)' ? 'lines by the algorithm (no band found)' : '', g.why, g.check].filter(Boolean).join(' · '))}</td></tr>`).join('');
  return `<div class="card"><h3>Bonding gap</h3><table class="qr-table"><thead><tr><th>Camera</th><th>Verdict</th>` +
    '<th title="ok; unsure = few columns found an edge or the edges are not parallel; fail / none = not measured (why)">Measured</th>' +
    '<th class="num" title="The largest gap (a running median over 4 mm of length)">Max</th><th class="num">Median</th>' +
    `<th class="num" title="Length of the shoe where the gap is over ${gap.limit_mm} mm">Over ${gap.limit_mm} mm</th>` +
    '<th class="num" title="Length of the side traced">Traced</th><th title="The ruler: the QR label on the shoe (13 mm) or the cam plate on the last">Scale</th><th>Note</th></tr></thead>' +
    `<tbody>${rows}</tbody></table><div class="hint">The white band between the end of the spray (red line) and the midsole ledge (green line), measured as in the QC viewer. ` +
    (gap.method === 'model' ? `The two lines found by the band model (${esc(gap.gap_model || 'bonding_gap_seg')}, ON_PREDICT_GAP_METHOD); a camera where it found no band by the algorithm (Note). ` : '') +
    `A camera is a BONDING GAP when the gap is over ${gap.limit_mm} mm along at least ${gap.over_min_mm} mm of the shoe (red parts in the picture; ON_PREDICT_GAP_LIMIT_MM, ON_PREDICT_GAP_OVER_MM), ` +
    `orange parts: over ${gap.limit_mm} mm but along less than that (suspect). Only these parts are drawn, with the largest gap (yellow); the whole lines are in the QC viewer. ` +
    `the set when either camera is. The toe and the heel turn away from the camera: values there are less exact. ` +
    `${gap.calib ? `Cam plate calibration: ${esc(gap.calib[0])} ${esc((gap.calib[1] || '').replace('T', ' '))}. ` : ''}${gap.ms} ms.</div></div>`;
}

// The overlap (result.overlap, backend/predict/overlap.py) on its camera: the zone the Overlap model judged, dashed red,
// only when it is a defect; the note of the caption gives p on that camera either way.
const overlapOf = (res, role) => (res.overlap && res.overlap.view === role ? res.overlap : null);
function overlapBox(o) {
  if (!o || !o.defect || !o.zone) return '';
  const [x0, y0, x1, y1] = o.zone;
  return `<div class="det ovl" style="left:${x0 * 100}%;top:${y0 * 100}%;width:${(x1 - x0) * 100}%;height:${(y1 - y0) * 100}%">` +
    `<i>Overlap ${Number(o.p).toFixed(2)}</i></div>`;
}
function overlapNote(o) {
  if (!o) return '';
  if (o.error) return ' · overlap error';
  if (o.p == null) return ` · overlap ${esc(o.status || '-')}`;
  return ` · <span class="${o.defect ? 'gap-bad' : ''}">overlap ${Number(o.p).toFixed(2)}</span>`;
}
function overlapCard(o) {
  if (!o) return '';
  const verdict = o.error ? `The judgement failed: ${esc(o.error)}` : (o.p == null ? `Not judged: ${esc(o.status || '-')}`
    : `${o.defect ? '<span class="chip ng">OVERLAP</span>' : '<span class="chip ok">ok</span>'} p(overlap) ${Number(o.p).toFixed(2)}` +
      `${o.cut ? ' · <span class="chip warn" title="The zone is wider or taller than the window the model sees: part of it was left out">zone cut</span>' : ''}`);
  return `<div class="card"><h3>Overlap</h3><div>${verdict}</div><div class="hint">The Overlap model (${esc(o.model || 'overlap_cls')}) ` +
    `looks at the vamp of the ${esc(o.view || 'top')} picture (toe to tongue, dashed box) and says only ok or overlap: no place, no size, no type. ` +
    `The set is an OVERLAP when p ≥ ${o.thr} (ON_PREDICT_OVERLAP_THR).${o.ms != null ? ` ${o.ms} ms.` : ''}</div></div>`;
}

const REASON_TEXT = { fine: 'fine class', recurring: 'recurring', 'off shoe': 'off shoe' };
const statusChip = (c) => {
  if (c.counted == null) return '-';
  if (c.counted) return '<span class="chip ng">counts</span>';
  return `<span class="chip warn" title="Left out of the verdict">${c.reasons.map((r) => REASON_TEXT[r] || r).join(' + ')}</span>`;
};

const SHOE_TEXT = { on: 'on shoe', off: 'off shoe', unknown: 'unknown' };

const mapChip = (m) => (m ? `<span class="chip ${m.map50 >= 0.5 ? 'ok' : (m.map50 < 0.2 ? 'warn' : '')}" title="Validation mAP50 of the model for this class (${m.instances} objects in the validation pictures)">${m.map50.toFixed(2)}</span>` : '-');

const rank = (role) => (ORDER.indexOf(role) < 0 ? 9 : ORDER.indexOf(role));

async function showSet(id) {
  selected = id;
  renderRows();
  let data;
  try {
    data = await getJson('/api/predict/' + encodeURIComponent(id));
  } catch (e) {
    $('detail').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    return;
  }
  const res = data.result;
  const ctx = data.context || { views: {}, classes: {} };
  current = res;
  currentCtx = ctx;
  const roles = (data.views.length ? data.views : Object.keys(res.views || {})).slice().sort((a, b) => rank(a) - rank(b));
  const all = [];
  const cells = roles.map((role) => {
    const v = (res.views || {})[role];
    const err = (res.errors || {})[role];
    const dets = v ? v.detections : [];
    const vc = (ctx.views || {})[role] || {};
    dets.forEach((d, i) => all.push({ role, class: d.class, conf: d.conf, c: (vc.detections || [])[i] || {}, sharp: vc.sharpness }));
    const sharp = vc.sharpness == null ? '' : ` · sharp ${Math.round(vc.sharpness)}`;
    const cut = v && v.seg ? (v.seg.found ? ' · bg removed' : ' · no shoe outlined') : '';
    const g = ((res.gap || {}).views || {})[role];
    const o = overlapOf(res, role);
    const skip = (res.skipped_views || []).includes(role);   // ON_PREDICT_VIEWS: the defect model does not judge this camera
    const info = v ? `${dets.length} found${sharp}${cut}${gapNote(g)}${overlapNote(o)} · ${Math.round(v.ms)} ms`
      : (err ? esc(err) : skip ? `defect model not used here${gapNote(g)}${overlapNote(o)}` : 'not predicted');
    return `<div class="pred-cell"><div class="cap"><b>${esc(role)}</b><span>${info}</span></div>
      <div class="pred-box" data-role="${esc(role)}"><img loading="lazy" alt="" src="${pictureUrl(id, role, 'thumb', v)}">${gapSvg(g)}${overlapBox(o)}${boxes(dets, vc.detections)}</div></div>`;
  }).join('');
  const table = all.length
    ? '<div class="card"><h3>Detections</h3><table class="qr-table"><thead><tr><th>Camera</th><th>Class</th><th class="num">Score</th>' +
      '<th title="Does the box lie on the shoe? (the shoe region found when the set was saved)">On shoe</th>' +
      '<th title="Recurring = the same camera has this class at the same place in many other sets: not a defect of this shoe. Counts = it decides the verdict.">Verdict</th>' +
      '<th class="num" title="In how many detections of other sets the same camera has this class at the same place">Recurs</th>' +
      '<th class="num" title="Validation mAP50 of the model for this class: how well it found this class in its own test pictures">Class mAP50</th>' +
      '<th class="num" title="Sharpness of the picture of this camera (higher = sharper; compare pictures of the same camera)">Sharp</th></tr></thead><tbody>' +
      all.sort((a, b) => b.conf - a.conf).map((d) => `<tr><td>${esc(d.role)}</td><td>${esc(d.class)}${okClasses.includes(d.class) ? ' <span class="chip ok">fine</span>' : ''}</td><td class="num">${d.conf.toFixed(2)}</td>` +
        `<td><span class="chip ${d.c.on_shoe === 'off' ? 'warn' : (d.c.on_shoe === 'on' ? 'ok' : '')}"${d.c.inside != null ? ` title="${Math.round(d.c.inside * 100)}% of the box is inside the ${d.c.by === 'zone' ? 'learned shoe zone of this camera' : 'shoe region of this picture'}"` : ''}>${SHOE_TEXT[d.c.on_shoe] || 'unknown'}${d.c.by === 'zone' && d.c.on_shoe !== 'unknown' ? ' (zone)' : ''}</span></td>` +
        `<td>${statusChip(d.c)}</td><td class="num">${d.c.recurring == null ? '-' : d.c.recurring}</td>` +
        `<td class="num">${mapChip((ctx.classes || {})[d.class])}</td><td class="num">${d.sharp == null ? '-' : Math.round(d.sharp)}</td></tr>`).join('') +
      '</tbody></table><div class="hint">With the corrections on, a box that does not count (recurring, off the shoe or a fine class) is drawn dashed and dim, and only the others decide DEFECT / OK; "raw" is what the model alone would say. A recurring box can also be a real defect that every shoe has: look at those once. "unknown": no shoe region was stored for that picture (sets saved with ON_PICK_MODE=classic) or it covers most of the picture and is not trusted. Class mAP50 is a property of the model, not of this detection: a low value means the model finds that class badly even in its own tests.</div></div>'
    : '<div class="hint">The model detected nothing in any picture.</div>';
  $('detail').dataset.id = id;
  $('detail').innerHTML = `<div class="pred-head"><h2>${esc(res.shoe_id || 'no QR value')} ${badge(verdictRow(ctx, res))}</h2>
    <div class="meta">${esc((res.timestamp || '').replace('T', ' ').slice(0, 19))} · predicted ${esc((res.predicted_at || '').replace('T', ' '))} ·
      ${esc(res.model)} on ${esc(res.device)}, ${res.imgsz}px, score ≥ ${res.conf} · ${res.ms} ms ·
      <a class="linkbtn" style="padding:2px 10px" href="/browse?sample=${encodeURIComponent(id)}">Open in browse</a>
      · <button type="button" id="saveOne" class="secondary" style="padding:2px 10px" title="Save this set: the pictures with the boxes and a result.json">Save this set</button>
      · <button type="button" id="delOne" class="secondary" style="padding:2px 10px" title="Delete the result of this set (the set and its pictures stay)">Delete result</button></div>
    ${res.error ? `<div class="card">Failed: ${esc(res.error)}</div>` : ''}</div>
    <div class="pred-grid">${cells}</div>${gapCard(res.gap)}${overlapCard(res.overlap)}${table}`;
}

// the verdict of a set as the page shows it: corrected or raw (from the context of the detail)
function verdictRow(ctx, res) {
  const v = ctx.verdict || {};
  return { error: res.error, defect: corrected && 'corrected' in v ? v.corrected : res.defect };
}

function openLightbox(id, role) {
  const v = current && current.views ? current.views[role] : null;
  $('lbImg').src = pictureUrl(id, role, 'image', v);
  $('lbBox').querySelectorAll('.det, .gap-lines').forEach((n) => n.remove());
  const vc = currentCtx && currentCtx.views ? currentCtx.views[role] : null;
  $('lbBox').insertAdjacentHTML('beforeend', gapSvg(((current.gap || {}).views || {})[role]) + overlapBox(overlapOf(current, role)) +
    boxes(v ? v.detections : [], vc ? vc.detections : null));
  $('lbCaption').textContent = `${role.toUpperCase()} · ${id}`;
  $('lbOpen').href = pictureUrl(id, role, 'image', v);
  $('lb').hidden = false;
}

function connect() {
  const es = new EventSource('/events?topics=predict');
  es.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.key === 'predict_changed' || m.key === 'resync') load(false);
  };
}

$('flt').onclick = (e) => {
  const b = e.target.closest('button[data-f]');
  if (!b) return;
  flt = b.dataset.f;
  document.querySelectorAll('#flt button').forEach((x) => x.classList.toggle('active', x === b));
  load(false);
};
if ($('corr')) $('corr').onchange = () => { corrected = $('corr').checked; load(false); if (selected) showSet(selected); };
$('showCut').onchange = () => { if (selected) showSet(selected); };
$('saveAll').onclick = () => {
  const n = totals ? totals.matching : 0;
  if (n > 50 && !window.confirm(`Save ${n} sets? Every set takes about a second and some disk space.`)) return;
  saveSets({ filter: flt, cls: $('clsSel').value || null, date: $('dateSel').value || null, view: $('camSel').value || null }, $('saveAll'));
};
$('saveSel').onclick = () => {
  const ids = rows.filter((r) => picked.has(r.id)).map((r) => r.id);   // in the order of the list
  if (!ids.length) return;
  if (ids.length > 50 && !window.confirm(`Save ${ids.length} sets as a zip? Every set takes about a second and some disk space.`)) return;
  saveSets({ ids }, $('saveSel'), true);
};
$('detail').addEventListener('click', (e) => {
  const b = e.target.closest('#saveOne');
  if (b && selected) saveSets({ ids: [selected] }, b);
  const d = e.target.closest('#delOne');
  if (d && selected) deleteResults({ ids: [selected] }, 'Delete the result of this set? The set and its pictures stay.', d);
});
$('jobStart').onclick = startJob;
$('calibStart').onclick = startCalib;
$('calibDefault').onclick = () => {
  if (window.confirm('Stop using the site calibration and measure with the default one of the repo again? (The site one is kept in history.)')) {
    calibPost('/api/predict/calib/default', {}, $('calibDefault'));
  }
};
$('calibBox').addEventListener('toggle', () => { if ($('calibBox').open) loadCalib(); });
$('calibMsg').addEventListener('click', (ev) => {
  const t = ev.target;
  if (t.id === 'calibCancel') calibPost('/api/predict/calib/cancel', {}, t);
  if (t.id === 'calibApply' && window.confirm('Measure the bonding gap with the new calibration from now on? (Results made before keep their scale: predict a period again to remeasure them.)')) {
    calibPost('/api/predict/calib/apply', {}, t);
  }
  if (t.id === 'calibDiscard' && window.confirm('Throw the new calibration away?')) calibPost('/api/predict/calib/discard', {}, t);
});
$('liveOn').onchange = setLive;
$('jobMsg').addEventListener('click', (e) => {
  const b = e.target.closest('#jobCancel');
  if (b) cancelJob(b.dataset.id, b);
});
{
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  $('jobFrom').value = today;
  $('jobTo').value = today;
  $('calibFrom').value = today;
  $('calibTo').value = today;
}
$('dateSel').onchange = () => load(false);
$('clsSel').onchange = () => load(false);
$('camSel').onchange = () => load(false);
$('moreBtn').onclick = () => load(true);
$('rows').onclick = (e) => {
  const row = e.target.closest('.pred-row');
  if (!row) return;
  if (e.target.classList.contains('pick')) {   // the tick box: select (to save or delete), do not open the set
    if (e.target.checked) picked.add(row.dataset.id); else picked.delete(row.dataset.id);   // to save or delete
    renderPicked();
    return;
  }
  showSet(row.dataset.id);
};
$('pickAll').onchange = () => {
  rows.forEach((r) => { if ($('pickAll').checked) picked.add(r.id); else picked.delete(r.id); });
  renderRows();
};
$('delSel').onclick = () => deleteResults({ ids: [...picked] },
  `Delete the results of ${picked.size} set${picked.size === 1 ? '' : 's'}? The sets and their pictures stay. The worker predicts sets that are not older than its age limit again.`, $('delSel'));
$('delShown').onclick = () => {
  if (!totals || !totals.matching || !filterText()) return;
  const match = { filter: flt, cls: $('clsSel').value || null, date: $('dateSel').value || null, view: $('camSel').value || null };
  if (corrected !== null) match.corrected = corrected;
  deleteResults({ match, expect: totals.matching },
    `Delete the results of the ${totals.matching} set${totals.matching === 1 ? '' : 's'} of this list (${filterText()}${corrected ? ', corrected verdicts' : ''})? `
    + 'All of them, also the ones not loaded yet. The sets and their pictures stay. The worker predicts sets that are not older than its age limit again.',
    $('delShown'));
};
$('delAll').onclick = () => deleteResults({ all: true },
  `Delete the results of ALL ${totals ? totals.all : ''} sets? The sets and their pictures stay. The worker predicts the recent ones again (ON_PREDICT_MAX_AGE_HOURS, 24 hours at first); older sets stay without a result until you predict their period again (Predict a period).`, $('delAll'));
$('detail').onclick = (e) => {
  const box = e.target.closest('.pred-box[data-role]');
  if (box) openLightbox($('detail').dataset.id, box.dataset.role);
};
$('lbClose').onclick = () => { $('lb').hidden = true; };
$('lb').onclick = (e) => { if (e.target === $('lb')) $('lb').hidden = true; };
ImageZoom(document.querySelector('#lb .pred-lbwrap'), $('lbBox'),
  { onBackground: () => { $('lb').hidden = true; }, resetOnLoad: $('lbImg') });   // wheel zoom, drag (boxes follow)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('lb').hidden = true; });

load(false);
connect();
