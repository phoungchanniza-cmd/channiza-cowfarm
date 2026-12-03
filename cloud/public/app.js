/* =========================================================================
   Smart Cow Farm dashboard (plain JavaScript, no build step)
   ---------------------------------------------------------
   Data flow:  REST API for the current state  +  WebSocket for "something
   changed" events  ->  throttled re-fetch  ->  redraw map / panels / charts.
   All times shown are measured_at in farm-local time (UTC+7), except where
   received_at is explicitly labelled.
   ========================================================================= */
'use strict';

const state = {
  me: null, config: null, tzMs: 7 * 3600e3,
  clock: { sim0: Date.now(), real0: Date.now(), speed: 60 },
  cows: [], shelters: [], alerts: [], gateway: null,
  selectedCow: null, selectedShelter: 1, seenAlerts: new Set(), firstAlertLoad: true,
  soundOn: false,
};

// ---------------------------------------------------------------- helpers
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toMs = (v) => (typeof v === 'number' ? v : Date.parse(v));
/** hh:mm in farm-local time */
const fmtTime = (v) => (v == null ? '–' : new Date(toMs(v) + state.tzMs).toISOString().slice(11, 16));
/** "03 Dec 08:05:00" in farm-local time */
const fmtDateTime = (v, sec = true) => {
  if (v == null) return '–';
  const d = new Date(toMs(v) + state.tzMs);
  const mon = d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return `${String(d.getUTCDate()).padStart(2, '0')} ${mon} ${d.toISOString().slice(11, sec ? 19 : 16)}`;
};
const simNow = () => state.clock.sim0 + (Date.now() - state.clock.real0) * state.clock.speed;
const ageText = (min) => (min == null ? '–' : min < 1 ? '< 1 min' : min < 90 ? `${Math.round(min)} min` : `${(min / 60).toFixed(1)} h`);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const can = (...roles) => state.me && roles.includes(state.me.role);

async function api(path, opts = {}) {
  const r = await fetch('/api' + path, { headers: { 'content-type': 'application/json' }, ...opts });
  if (r.status === 401) { location.href = '/login.html'; throw new Error('not logged in'); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || r.statusText);
  return body;
}

function toast(html, color) {
  const t = document.createElement('div');
  t.className = 'toast';
  if (color) t.style.borderLeftColor = color;
  t.innerHTML = html;
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), 7000);
}

// ---------------------------------------------------------------- sound + browser notification
let audioCtx;
function beep() {
  if (!state.soundOn) return;
  audioCtx = audioCtx || new AudioContext();
  // Two short tones: easy to recognise as "critical".
  [0, 0.25].forEach((t, i) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = i ? 660 : 880;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime + t);
    g.gain.exponentialRampToValueAtTime(0.25, audioCtx.currentTime + t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + t + 0.2);
    o.connect(g).connect(audioCtx.destination);
    o.start(audioCtx.currentTime + t);
    o.stop(audioCtx.currentTime + t + 0.22);
  });
}
function notifyCritical(a) {
  beep();
  toast(`<b>⛔ ${esc(a.type.toUpperCase())}</b><br>${esc(a.message)}`, css('--critical'));
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification('Smart Cow Farm — critical alert', { body: a.message, tag: a.alert_id || a.id });
  }
}

// =================================================================== MAP
let map, cowLayer, trailLayer;
const shelterLabels = {};
function initMap() {
  const c = state.config;
  map = L.map('map', { zoomControl: true });
  // Background: satellite imagery of the real pasture by default (no text labels;
  // needs internet). "Plain background" switches to a flat colour that works offline.
  const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 21, maxNativeZoom: 18, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
  });
  $('map').style.background = '#dfe9d3';
  const fence = L.polygon(c.geofence[0].polygon, { color: css('--ink'), weight: 2, dashArray: '8 6', fillColor: '#b9d89a', fillOpacity: 0.35 })
    .addTo(map).bindTooltip(c.geofence[0].name);
  const btn = L.DomUtil.create('button', 'btn small map-toggle', $('map').parentElement);
  const showBackground = (toSatellite) => {
    toSatellite ? satellite.addTo(map).bringToBack() : map.removeLayer(satellite);
    // White dashed fence is visible on dark imagery; dark dashed on the plain background.
    fence.setStyle(toSatellite ? { color: '#ffffff', weight: 3, fillOpacity: 0.05 } : { color: css('--ink'), weight: 2, fillOpacity: 0.35 });
    btn.textContent = toSatellite ? 'Plain background' : 'Satellite';
  };
  btn.onclick = () => showBackground(!map.hasLayer(satellite));
  showBackground(true); // the farm sits on real pasture, so start with the satellite view
  for (const s of c.shelters) {
    const poly = L.polygon(s.polygon, { color: '#7c5a2a', weight: 1, fillColor: '#d6b98c', fillOpacity: 0.7 }).addTo(map);
    poly.bindTooltip(s.name, { permanent: true, direction: 'top', className: 'shelter-label', offset: [0, -6] });
    shelterLabels[s.id] = poly;
    poly.on('click', () => selectShelter(s.id));
  }
  map.fitBounds(fence.getBounds().pad(0.12));
  trailLayer = L.layerGroup().addTo(map);
  cowLayer = L.layerGroup().addTo(map);
}

function shelterCentroid(id) {
  const p = state.config.shelters.find((s) => s.id === id).polygon;
  return [p.reduce((a, x) => a + x[0], 0) / p.length, p.reduce((a, x) => a + x[1], 0) / p.length];
}

/** Marker look by status: green live, lighter ageing, grey hollow stale, red outside fence / missing. */
function markerStyle(cow) {
  const alarm = cow.outside_fence || cow.status === 'missing';
  const sel = cow.cow_id === state.selectedCow;
  const base = { radius: sel ? 10 : 7, weight: sel ? 3 : 2, color: sel ? css('--ink') : '#ffffff', fillOpacity: 1 };
  if (alarm) return { ...base, fillColor: css('--critical') };
  if (cow.status === 'live') return { ...base, fillColor: css('--good') };
  if (cow.status === 'ageing') return { ...base, fillColor: css('--good-soft') };
  return { ...base, color: sel ? css('--ink') : css('--stale'), fillColor: '#ffffff', fillOpacity: 0.15, weight: sel ? 3 : 2.5 }; // stale: hollow
}

function drawCows() {
  cowLayer.clearLayers();
  const inShelter = { 1: 0, 2: 0, 3: 0 };
  const staleCount = state.cows.filter((c) => c.status === 'stale' || c.status === 'missing').length;
  state.cows.forEach((cow, i) => {
    let pos = null;
    if (cow.source === 'gnss') pos = [cow.lat, cow.lon];
    else if (cow.source === 'ble') {
      if (cow.status === 'live' || cow.status === 'ageing') { inShelter[cow.shelter_id] += 1; return; } // counted on the shelter
      const [la, lo] = shelterCentroid(cow.shelter_id); // stale/missing in a shelter: show next to it
      pos = [la - 0.00018 - (i % 3) * 0.00007, lo + ((i % 5) - 2) * 0.00008];
    }
    if (!pos) return;
    const m = L.circleMarker(pos, markerStyle(cow)).addTo(cowLayer);
    const alarm = cow.outside_fence || cow.status === 'missing';
    const tip = `<b>${esc(cow.cow_id)}</b> · ${esc(cow.status)}${cow.outside_fence ? ' · OUTSIDE FENCE' : ''}<br>measured ${fmtTime(cow.measured_at)} (${ageText(cow.age_min)} ago)`;
    if (cow.status === 'stale' || cow.status === 'missing') {
      // Permanent "last seen" labels, unless so many cows are stale (e.g. during an
      // internet outage) that the labels would cover the map: then on hover only.
      const permanent = cow.outside_fence || staleCount <= 6;
      m.bindTooltip(`${esc(cow.cow_id)} · last seen ${fmtTime(cow.measured_at)}`, { permanent, direction: 'right', className: alarm ? 'alarm-label' : 'stale-label', offset: [8, 0] });
    } else if (alarm) {
      m.bindTooltip(`${esc(cow.cow_id)} outside fence`, { permanent: true, direction: 'right', className: 'alarm-label', offset: [8, 0] });
    } else m.bindTooltip(tip);
    m.on('click', () => openCow(cow.cow_id));
  });
  for (const s of state.config.shelters) {
    shelterLabels[s.id].setTooltipContent(`${esc(s.name.split(' (')[0])} · ${inShelter[s.id]} 🐄`);
  }
}

// =================================================================== TOP BAR
function drawTopBar() {
  const cows = state.cows;
  const latest = Math.max(0, ...cows.map((c) => (c.measured_at ? toMs(c.measured_at) : 0)), ...state.shelters.map((s) => (s.latest ? toMs(s.latest.measured_at) : 0)));
  $('kpiUpdated').textContent = latest ? fmtTime(latest) : '--:--';
  $('kpiUpdatedSub').textContent = `sim now ${fmtTime(simNow())}`;
  const count = (st) => cows.filter((c) => c.status === st).length;
  const outside = cows.filter((c) => c.outside_fence).length;
  $('kpiCows').textContent = cows.length;
  $('kpiCowsSub').textContent = `${count('live')} live · ${count('ageing')} ageing · ${count('stale')} stale · ${count('missing')} missing${outside ? ` · ${outside} outside` : ''}`;
  const open = state.alerts.filter((a) => !a.acknowledged_at);
  const crit = open.filter((a) => a.severity === 'critical').length;
  $('kpiAlerts').textContent = open.length;
  $('kpiAlertsSub').textContent = crit ? `${crit} critical` : 'none critical';
  $('kpiAlertsBox').classList.toggle('alerting', crit > 0);
  drawGatewayBadge();
}

function drawGatewayBadge() {
  const g = state.gateway;
  if (!g) return;
  const pill = $('kpiGw');
  pill.className = 'pill ' + (g.online ? 'good' : 'offline');
  pill.textContent = g.online ? 'Online' : 'Offline';
  $('kpiGwSub').textContent = g.buffered == null ? 'gateway not reachable' : `${g.buffered} msg buffered`;
  $('gwPill').className = pill.className;
  $('gwPill').textContent = pill.textContent;
}

// =================================================================== COW DETAIL
let activityChart;
async function openCow(cowId) {
  state.selectedCow = cowId;
  $('cowPanel').hidden = false;
  $('cowPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  trailLayer.clearLayers();
  $('trailInfo').textContent = '';
  // Day picker: the last 7 local days.
  const today = Math.floor((simNow() + state.tzMs) / 86400e3) * 86400e3 - state.tzMs;
  $('trailDay').innerHTML = [...Array(7)].map((_, i) => {
    const d = today - i * 86400e3;
    return `<option value="${d}">${i === 0 ? 'Today' : i === 1 ? 'Yesterday' : fmtDateTime(d, false).slice(0, 6)}</option>`;
  }).join('');
  drawCows();
  await Promise.all([refreshCowDetail(), drawActivity()]);
}

async function refreshCowDetail() {
  const id = state.selectedCow;
  if (!id) return;
  const c = await api(`/cows/${id}`);
  $('cowTitle').textContent = `${c.cow_id} · ${c.name}`;
  const alarm = c.outside_fence ? 'critical' : c.status === 'live' ? 'good' : c.status;
  $('cowStatus').className = `pill ${alarm}`;
  $('cowStatus').textContent = c.outside_fence ? 'Outside fence' : c.status[0].toUpperCase() + c.status.slice(1);
  const where = c.source === 'gnss'
    ? `${c.lat.toFixed(6)}, ${c.lon.toFixed(6)}`
    : c.source === 'ble' ? `Inside ${state.config.shelters.find((s) => s.id === c.shelter_id)?.name || 'shelter ' + c.shelter_id}` : '–';
  const battPct = c.battery_mv ? Math.max(0, Math.min(100, Math.round(((c.battery_mv - 3300) / (4100 - 3300)) * 100))) : null;
  const rows = [
    ['Last position', esc(where)],
    ['Age', `${ageText(c.age_min)} ${c.buffered ? '<span class="tag backfill">back-filled</span>' : ''}`],
    ['Source', c.source === 'gnss' ? `GNSS (HDOP ${c.hdop})` : c.source === 'ble' ? 'Shelter BLE beacon' : '–'],
    ['Battery', c.battery_mv ? `${c.battery_mv} mV (~${battPct} %) ${c.battery_mv < 3300 ? '<span class="pill warning">Low</span>' : ''}` : '–'],
    ['Measured at', `${fmtDateTime(c.measured_at)} <span class="hint">(device time)</span>`],
    ['Gateway rx', `${fmtDateTime(c.gateway_rx_at)}`],
    ['Received at', `${fmtDateTime(c.received_at)} <span class="hint">(cloud time)</span>`],
    ['Collar', `<span class="mono">${esc(c.device_id)}</span> · seq ${c.seq ?? '–'}`],
    ['Last 5 min', c.last_activity ? `walk ${c.last_activity.walk_min} min · lie ${c.last_activity.lie_min} min · motion ${c.last_activity.motion_index}` : '–'],
  ];
  $('cowFacts').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

async function drawActivity() {
  const id = state.selectedCow;
  const data = await api(`/cows/${id}/activity?days=7`);
  const labels = data.days.map((d) => new Date(d.day + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', timeZone: 'UTC' }));
  const ds = [
    { label: 'Walking', data: data.days.map((d) => +(d.walk_min / 60).toFixed(1)), backgroundColor: css('--series-1') },
    { label: 'Lying', data: data.days.map((d) => +(d.lie_min / 60).toFixed(1)), backgroundColor: css('--series-2') },
  ];
  ds.forEach((d) => Object.assign(d, { borderRadius: 4, borderSkipped: 'start', borderColor: css('--surface'), borderWidth: { top: 2 }, maxBarThickness: 28 }));
  if (activityChart) activityChart.destroy();
  activityChart = new Chart($('activityChart'), {
    type: 'bar',
    data: { labels, datasets: ds },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { position: 'top', align: 'end', labels: { boxWidth: 10, color: css('--ink-2') } },
        tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.y} h` } } },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: css('--ink-2') } },
        y: { stacked: true, beginAtZero: true, grid: { color: css('--line') }, ticks: { color: css('--ink-2') }, title: { display: true, text: 'hours', color: css('--ink-2') } },
      },
    },
  });
}

/** Draw the trail of the selected day step by step ("play"). */
let playTimer;
async function playTrail() {
  clearInterval(playTimer);
  trailLayer.clearLayers();
  const from = Number($('trailDay').value);
  const h = await api(`/cows/${state.selectedCow}/history?from=${from}&to=${from + 86400e3 - 1}`);
  const ok = h.positions.filter((p) => p.quality === 'ok');
  const fixes = ok.filter((p) => p.source === 'gnss');
  const rejected = h.positions.length - ok.length;
  const backfilled = ok.filter((p) => p.buffered).length;
  if (!fixes.length) { $('trailInfo').textContent = 'No GPS fixes on this day.'; return; }
  $('trailInfo').innerHTML = `${fixes.length} GPS fixes, ${ok.length - fixes.length} shelter (BLE) reports` +
    (backfilled ? `, <span class="tag backfill">${backfilled} back-filled</span>` : '') + (rejected ? `, ${rejected} rejected by the gateway (hidden)` : '');
  let i = 0;
  let line = null, prev = null;
  const mover = L.circleMarker([fixes[0].lat, fixes[0].lon], { radius: 8, color: '#fff', weight: 2, fillColor: css('--ink'), fillOpacity: 1 })
    .addTo(trailLayer).bindTooltip('', { permanent: true, direction: 'top', offset: [0, -8] });
  const step = Math.max(1, Math.ceil(fixes.length / 300)); // about 300 frames (~6 s)
  playTimer = setInterval(() => {
    for (let k = 0; k < step && i < fixes.length; k++, i++) {
      const p = fixes[i];
      // Break the line if there was a long gap (cow in the shelter, collar silent, ...).
      if (!line || (prev && toMs(p.measured_at) - toMs(prev.measured_at) > 15 * 60000)) {
        line = L.polyline([], { color: css('--series-1'), weight: 2, opacity: 0.85 }).addTo(trailLayer);
      }
      line.addLatLng([p.lat, p.lon]);
      if (p.buffered) L.circleMarker([p.lat, p.lon], { radius: 4, weight: 1, color: '#fff', fillColor: css('--series-2'), fillOpacity: 1 }).addTo(trailLayer).bindTooltip(`back-filled · measured ${fmtTime(p.measured_at)} · received ${fmtTime(p.received_at)}`);
      mover.setLatLng([p.lat, p.lon]).setTooltipContent(fmtTime(p.measured_at));
      prev = p;
    }
    if (i >= fixes.length) { clearInterval(playTimer); mover.bringToFront(); }
  }, 20);
}

// =================================================================== ALERTS
const ICON = { critical: '⛔', warning: '⚠️', info: 'ℹ️' };
async function loadAlerts() {
  const data = await api(`/alerts${$('showAcked').checked ? '?status=all' : ''}`);
  state.alerts = data.alerts;
  // New critical alerts -> sound + browser notification (not on the very first load).
  for (const a of data.alerts) {
    if (!state.seenAlerts.has(a.id)) {
      state.seenAlerts.add(a.id);
      if (!state.firstAlertLoad && a.severity === 'critical' && !a.acknowledged_at && !a.cleared_at) notifyCritical(a);
    }
  }
  state.firstAlertLoad = false;
  drawAlerts();
  drawTopBar();
}

function drawAlerts() {
  const list = $('alertList');
  if (!state.alerts.length) { list.innerHTML = '<li class="empty">No open alerts 🎉</li>'; return; }
  list.innerHTML = state.alerts.map((a) => {
    const subject = a.cow_id
      ? `<button class="linklike" data-cow="${esc(a.cow_id)}">${esc(a.cow_id)}</button>`
      : a.shelter_id ? `<button class="linklike" data-shelter="${a.shelter_id}">Shelter ${a.shelter_id}</button>` : '';
    const tags = [
      a.cleared_at ? `<span class="tag">cleared ${fmtTime(a.cleared_at)}</span>` : '',
      a.buffered ? `<span class="tag backfill">sent late from gateway buffer</span>` : '',
      a.acknowledged_at ? `<span class="tag">ack ${esc(a.acknowledged_by)} ${fmtTime(a.acknowledged_at)}</span>` : '',
    ].join('');
    const ack = !a.acknowledged_at && can('owner', 'worker') ? `<button class="btn small" data-ack="${esc(a.id)}">Acknowledge</button>` : '';
    return `<li class="${a.acknowledged_at ? 'acked' : ''}">
      <span class="ico" title="${esc(a.severity)}">${ICON[a.severity] || '•'}</span>
      <div><div class="meta"><span class="pill ${esc(a.severity)}">${esc(a.severity)}</span> ${esc(a.type)} · ${fmtTime(a.raised_at)} · ${subject}</div>
      <div class="msg">${esc(a.message)} ${tags}</div></div>
      <div>${ack}</div></li>`;
  }).join('');
}

$('alertList').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.dataset.ack) {
    t.disabled = true;
    try { await api(`/alerts/${t.dataset.ack}/ack`, { method: 'POST' }); } catch (err) { toast(esc(err.message)); }
    loadAlerts();
  } else if (t.dataset.cow) openCow(t.dataset.cow);
  else if (t.dataset.shelter) selectShelter(Number(t.dataset.shelter));
});
$('showAcked').addEventListener('change', loadAlerts);

// =================================================================== SHELTERS
function thiLevel(thi) {
  if (thi == null) return ['', '–'];
  if (thi < 68) return ['good', 'comfortable'];
  if (thi <= 72) return ['warning', 'mild stress'];
  if (thi <= 80) return ['serious', 'heat stress'];
  return ['critical', 'severe'];
}

function drawShelters() {
  const owner = can('owner');
  $('shelterCards').innerHTML = state.shelters.map((s) => {
    const x = s.latest || {};
    const [lvl, lvlText] = thiLevel(x.thi);
    const fan = `<span class="pill ${s.fan_on ? 'info' : ''}">Fan ${s.fan_on ? 'ON' : 'OFF'}</span>
      <span class="hint">${s.fan_mode === 'manual' ? `manual until ${fmtTime(s.override_until)}` : 'auto'}</span>`;
    const ctl = owner ? `<span class="row">
        <button class="btn small" data-fan="${s.id}" data-on="1">ON 1 h</button>
        <button class="btn small" data-fan="${s.id}" data-on="0">OFF 1 h</button>
        <button class="btn small" data-fan="${s.id}" data-auto="1" ${s.fan_mode === 'auto' ? 'disabled' : ''}>Auto</button></span>` : '';
    const v = (label, val, unit) => `<div><small>${label}</small><b>${val ?? '–'} <span class="unit">${unit}</span></b></div>`;
    return `<div class="shelter ${s.id === state.selectedShelter ? 'selected' : ''}" data-select="${s.id}">
      <div class="row"><span class="name">${esc(s.name)}</span><span class="hint">${s.cow_count} 🐄 · measured ${fmtTime(x.measured_at)}</span></div>
      <div class="vals">
        ${v('Temp', x.temp_c?.toFixed(1), '°C')}${v('Humidity', x.rh_pct?.toFixed(0), '%')}${v('THI', x.thi, '')}
        ${v('CO₂', x.co2_ppm != null ? Math.round(x.co2_ppm) : null, 'ppm')}${v('NH₃' + (x.nh3_ppm > 25 ? ' ⚠️' : ''), x.nh3_ppm?.toFixed(1), 'ppm')}
      </div>
      <div class="fan"><span class="pill ${lvl}">THI: ${lvlText}</span>${fan}<span class="grow"></span>${ctl}</div></div>`;
  }).join('');
  $('shelterTabs').innerHTML = state.shelters.map((s) =>
    `<button role="tab" class="${s.id === state.selectedShelter ? 'active' : ''}" data-tab="${s.id}">${esc(s.name.split(' (')[0])}</button>`).join('');
  $('shelterHint').textContent = owner ? 'Owner: manual fan override (max 4 h)' : '';
}

$('shelterCards').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-fan]');
  if (!b) {
    const card = e.target.closest('[data-select]');
    if (card) selectShelter(Number(card.dataset.select));
    return;
  }
  const body = b.dataset.auto ? { mode: 'auto' } : { on: b.dataset.on === '1', minutes: 60 };
  try {
    await api(`/shelters/${b.dataset.fan}/fan`, { method: 'POST', body: JSON.stringify(body) });
    toast(`Fan command sent to shelter ${b.dataset.fan}`, css('--series-1'));
  } catch (err) { toast(`Fan override failed: ${esc(err.message)}`); }
  loadShelters();
});
$('shelterTabs').addEventListener('click', (e) => { if (e.target.dataset.tab) selectShelter(Number(e.target.dataset.tab)); });

function selectShelter(id) {
  state.selectedShelter = id;
  drawShelters();
  loadShelterCharts();
}

// --- 24-hour charts: one measure per chart (no dual axes), gaps break the line ---
const charts = {};
/**
 * Turn readings into {x, y} points and insert a null point wherever two
 * readings are more than two intervals apart, so Chart.js does NOT draw a line
 * across the missing period (spanGaps: false).
 */
function withGaps(readings, key, intervalMs) {
  const out = [];
  let prev = null;
  for (const r of readings) {
    const x = toMs(r.measured_at);
    if (prev !== null && x - prev > 2 * intervalMs) out.push({ x: prev + intervalMs, y: null });
    out.push({ x, y: r[key], buffered: r.buffered, received_at: r.received_at });
    prev = x;
  }
  return out;
}

function lineChart(canvasId, points, refLines, from, to, unit) {
  const dsMain = {
    label: unit, data: points, borderColor: css('--series-1'), borderWidth: 2, spanGaps: false, tension: 0.2,
    // Back-filled points are drawn as orange dots so you can see what arrived late.
    pointRadius: (c) => (c.raw?.buffered ? 3 : 0),
    pointBackgroundColor: css('--series-2'), pointBorderWidth: 0, pointHoverRadius: 4,
  };
  const refs = refLines.map((v) => ({
    label: `${v}`, data: [{ x: from, y: v }, { x: to, y: v }], borderColor: css('--axis'), borderDash: [5, 4], borderWidth: 1, pointRadius: 0, pointHoverRadius: 0,
  }));
  const datasets = [dsMain, ...refs];
  if (charts[canvasId]) {
    const ch = charts[canvasId];
    ch.data.datasets = datasets;
    ch.options.scales.x.min = from;
    ch.options.scales.x.max = to;
    ch.update('none');
    return;
  }
  charts[canvasId] = new Chart($(canvasId), {
    type: 'line',
    data: { datasets },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false, parsing: false, normalized: true,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          filter: (item) => item.datasetIndex === 0,
          callbacks: {
            title: (items) => `measured ${fmtTime(items[0].parsed.x)}`,
            label: (ctx) => `${ctx.parsed.y} ${unit}${ctx.raw.buffered ? ' (back-filled, received ' + fmtTime(ctx.raw.received_at) + ')' : ''}`,
          },
        },
      },
      scales: {
        x: { type: 'linear', min: from, max: to, grid: { display: false }, ticks: { color: css('--ink-2'), maxTicksLimit: 7, callback: (v) => fmtTime(v) } },
        y: { grid: { color: css('--line') }, ticks: { color: css('--ink-2'), maxTicksLimit: 4 } },
      },
    },
  });
}

async function loadShelterCharts() {
  const id = state.selectedShelter;
  const to = simNow(), from = to - 24 * 3600e3;
  const h = await api(`/shelters/${id}/history?from=${Math.round(from)}&to=${Math.round(to)}`);
  const ok = h.readings.filter((r) => r.quality === 'ok');
  const iv = h.interval_s * 1000;
  lineChart('chTemp', withGaps(ok, 'temp_c', iv), [], from, to, '°C');
  lineChart('chThi', withGaps(ok, 'thi', iv), [70, 72], from, to, 'THI');
  lineChart('chNh3', withGaps(ok, 'nh3_ppm', iv), [25], from, to, 'ppm');
}

// =================================================================== GATEWAY
async function loadGateway() {
  const g = await api('/gateway');
  state.gateway = { ...state.gateway, ...g };
  const i = g.ingest;
  const b = i.backlog;
  $('gwFacts').innerHTML = [
    ['Cloud link (MQTT)', g.online ? `connected since ${fmtTime(g.since)}` : `<b style="color:var(--critical)">disconnected</b> since ${fmtTime(g.since)}`],
    ['Internet (simulated)', g.internet_up == null ? '–' : g.internet_up ? 'up' : '<b style="color:var(--critical)">DOWN</b>'],
    ['Buffered at gateway', g.buffered ?? '–'],
    ['Messages stored', i.stored],
    ['Back-filled', `${i.buffered_received}${b ? ` (last backlog ${b.count}, ${b.out_of_order === 0 ? 'in time order ✔' : b.out_of_order + ' out of order'})` : ''}`],
    ['Duplicates dropped', i.duplicates_dropped],
    ['Rejected', `${i.rejected_frames} frames · ${i.rejected_values} value checks`],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  const rejects = [
    ...g.rejected_frames.map((r) => ({ t: r.gateway_rx_at, s: r.device_id, why: r.reason })),
    ...g.rejected_values.map((r) => ({ t: r.measured_at, s: r.subject, why: r.reason })),
  ].sort((a, b2) => toMs(b2.t) - toMs(a.t)).slice(0, 10);
  $('rejectList').innerHTML = rejects.length
    ? rejects.map((r) => `<li>${fmtTime(r.t)} ${esc(r.s)} — ${esc(r.why)}</li>`).join('')
    : '<li class="empty">nothing rejected yet</li>';
  const btn = $('internetBtn');
  btn.hidden = !can('owner');
  btn.textContent = g.internet_up === false ? 'Restore internet (UP)' : 'Simulate internet DOWN';
  btn.className = g.internet_up === false ? 'btn primary' : 'btn danger';
  drawGatewayBadge();
}

$('internetBtn').addEventListener('click', async () => {
  const goingDown = state.gateway?.internet_up !== false;
  try { await api('/sim/internet', { method: 'POST', body: JSON.stringify({ up: !goingDown }) }); }
  catch (e) { toast(esc(e.message)); }
  loadGateway();
});

// =================================================================== DATA LOADING
async function loadCows() {
  const d = await api('/cows');
  state.cows = d.cows;
  drawCows();
  drawTopBar();
}
async function loadShelters() {
  const d = await api('/shelters');
  state.shelters = d.shelters;
  drawShelters();
  drawTopBar();
}

// Throttled refresh: many WebSocket events (e.g. a backlog upload) -> one reload.
const dirty = new Set();
let flushTimer = null;
function markDirty(...keys) {
  keys.forEach((k) => dirty.add(k));
  if (!flushTimer) flushTimer = setTimeout(flushDirty, 700);
}
async function flushDirty() {
  flushTimer = null;
  const keys = [...dirty];
  dirty.clear();
  const jobs = { cows: loadCows, shelters: loadShelters, alerts: loadAlerts, gateway: loadGateway, cowDetail: refreshCowDetail, charts: loadShelterCharts };
  await Promise.all(keys.map((k) => jobs[k]?.().catch((e) => console.warn(k, e))));
}

function connectWs() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'hello') { state.clock = { ...state.clock, sim0: m.sim_now, real0: Date.now() }; }
    if (m.type === 'telemetry') {
      if (m.kind === 'collar') { markDirty('cows'); if (m.cow_id === state.selectedCow) markDirty('cowDetail'); }
      if (m.kind === 'shelter') markDirty('shelters');
      if (m.buffered) markDirty('gateway', 'charts');
      if (m.kind === 'reject' || m.kind === 'duplicate') markDirty('gateway');
    }
    if (m.type === 'alert' || m.type === 'alert_clear') markDirty('alerts', 'cows');
    if (m.type === 'gateway') { state.gateway = { ...state.gateway, ...m }; drawGatewayBadge(); markDirty('gateway'); }
  };
  ws.onclose = () => setTimeout(connectWs, 2000);
}

// =================================================================== START
async function main() {
  state.me = await api('/me');
  $('userName').textContent = state.me.display_name;
  $('roleSelect').value = state.me.role;
  state.config = await api('/config');
  state.tzMs = state.config.timezone_offset_hours * 3600e3;
  $('farmName').textContent = state.config.farm_name;
  const clk = await api('/clock');
  state.clock = { sim0: clk.sim_now, real0: Date.now(), speed: clk.speed };
  initMap();
  await Promise.all([loadCows(), loadShelters(), loadAlerts(), loadGateway(), loadShelterCharts()]);
  connectWs();
  // Ages change even without new data: refresh periodically too.
  setInterval(() => markDirty('cows', 'shelters', 'gateway'), 5000);
  setInterval(() => markDirty('alerts', 'charts'), 15000);
  setInterval(drawTopBar, 1000);
}

$('cowClose').addEventListener('click', () => { state.selectedCow = null; $('cowPanel').hidden = true; clearInterval(playTimer); trailLayer.clearLayers(); drawCows(); });
$('playBtn').addEventListener('click', playTrail);
$('clearTrailBtn').addEventListener('click', () => { clearInterval(playTimer); trailLayer.clearLayers(); $('trailInfo').textContent = ''; });
// Demo role switch: log in as another demo account and reload the page, so the
// buttons the new role may (or may not) use are shown. Demo only.
const DEMO_PASSWORDS = { owner: 'owner123', worker: 'worker123', vet: 'vet123' };
$('roleSelect').addEventListener('change', async (e) => {
  const username = e.target.value;
  try {
    await api('/login', { method: 'POST', body: JSON.stringify({ username, password: DEMO_PASSWORDS[username] }) });
    location.reload();
  } catch (err) { toast(`Could not switch role: ${esc(err.message)}`); }
});
$('logoutBtn').addEventListener('click', async () => { await api('/logout', { method: 'POST' }); location.href = '/login.html'; });
$('notifBtn').addEventListener('click', async () => {
  // Browsers only allow sound / notifications after a user click.
  state.soundOn = true;
  audioCtx = audioCtx || new AudioContext();
  if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  $('notifBtn').textContent = '🔔 Alerts on';
  $('notifBtn').disabled = true;
  beep();
});

main().catch((e) => console.error(e));
