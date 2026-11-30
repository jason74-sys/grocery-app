/* Grocery List app. Plain JavaScript, no build step.
   All data is stored on this device (localStorage). Use History > Backup to move it. */
'use strict';

const STORE_KEY = 'grocery.v1';
const STORES = {
  walmart: { name: 'Walmart', short: 'Walmart', search: q => `https://www.walmart.com/search?q=${encodeURIComponent(q)}` },
  sams: { name: "Sam's Club", short: "Sam's", search: q => `https://www.samsclub.com/s/${encodeURIComponent(q)}` },
  aldi: { name: 'Aldi (Instacart)', short: 'Aldi', search: q => `https://www.instacart.com/store/aldi/s?k=${encodeURIComponent(q)}` },
};
const STORE_IDS = Object.keys(STORES);
const DUE_WINDOW_DAYS = 2; // items due within this many days are suggested

let state = null;
let screen = 'shop';
let ui = { itemSearch: '', itemStore: 'all', itemSort: 'often', scanMode: 'auto' };
let scanStream = null;
let scanTimer = null;

// ---------- helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const todayStr = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
const dayNum = s => Math.floor(new Date(s + 'T12:00:00').getTime() / 86400000);
const daysBetween = (a, b) => dayNum(b) - dayNum(a);
const money = n => (n == null || isNaN(n)) ? '' : '$' + Number(n).toFixed(2);
const uid = () => Math.random().toString(36).slice(2, 10);
const normUpc = s => (s || '').replace(/\D/g, '').replace(/^0+/, '');
const fmtDate = s => s ? new Date(s + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
const storeTag = id => `<span class="store-tag store-${id}">${esc(STORES[id]?.short || id)}</span>`;

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

function save() { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }

function emptyState() {
  return {
    version: 1,
    items: [],
    history: [],     // {id, date, itemId, store, qty, price, source}
    pastOrders: [],  // order totals imported from store history
    draft: null,     // {created, lines: {itemId: qty}}
    trips: [],       // {id, created, lines:[{itemId, qty, received}], status}
  };
}

async function load() {
  const raw = localStorage.getItem(STORE_KEY);
  state = raw ? JSON.parse(raw) : emptyState();
}

// Accepts either an items file (from the order-history import) or a full backup.
function importData(data) {
  if (!Array.isArray(data.items)) throw new Error('bad file');
  if (data.history && data.trips) return data; // full backup
  const s = emptyState();
  s.items = data.items;
  s.pastOrders = data.pastOrders || [];
  return s;
}

const itemById = id => state.items.find(i => i.id === id);

function dueInfo(item, today = todayStr()) {
  if (!item.intervalDays || !item.lastBought) return { due: false, rank: 999, label: 'Bought now and then' };
  const since = daysBetween(item.lastBought, today);
  const left = item.intervalDays - since;
  let label;
  if (left <= 0) label = `<span class="due">Due now</span> · usually every ${item.intervalDays} days`;
  else if (left <= DUE_WINDOW_DAYS) label = `<span class="due">Due in ${left} day${left === 1 ? '' : 's'}</span>`;
  else label = `Due in ${left} days`;
  return { due: left <= DUE_WINDOW_DAYS, rank: left, label };
}

function recordPurchase(item, qty, price, date, source) {
  state.history.push({ id: uid(), date, itemId: item.id, store: item.store, qty, price: price ?? item.price ?? null, source });
  if (item.lastBought && date > item.lastBought) {
    const gap = daysBetween(item.lastBought, date);
    if (gap >= 1) item.intervalDays = item.intervalDays ? Math.round(item.intervalDays * 0.7 + gap * 0.3) : gap;
  }
  if (!item.lastBought || date >= item.lastBought) item.lastBought = date;
  item.timesBought = (item.timesBought || 0) + 1;
  if (price != null) item.price = price;
}

function openTrip() { return state.trips.find(t => t.status === 'ordered'); }

// ---------- matching (for pasted lists) ----------
const STOP = new Set(['the', 'and', 'of', 'oz', 'lb', 'lbs', 'ct', 'fl', 'pk', 'with', 'fresh', 'each', 'bag', 'great', 'value', 'members', 'mark', 'simply', 'nature', 'happy', 'farms']);
const tokens = s => (s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w)));
function bestMatches(text, n = 3) {
  const q = tokens(text);
  if (!q.length) return [];
  return state.items.map(it => {
    const t = new Set(tokens(it.name));
    let hit = 0;
    for (const w of q) if (t.has(w) || [...t].some(x => x.startsWith(w) || w.startsWith(x))) hit++;
    const score = hit / q.length + (it.timesBought || 0) * 0.01;
    return { it, score };
  }).filter(x => x.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, n).map(x => x.it);
}

// ---------- rendering ----------
function setScreen(s) {
  if (screen === 'scan' && s !== 'scan') stopCamera();
  screen = s;
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.screen === s));
  render();
  window.scrollTo(0, 0);
}

function render() {
  const titles = { shop: 'Shopping Day', items: 'My Items', scan: 'Scan', history: 'History' };
  $('#screen-title').textContent = titles[screen];
  const app = $('#app');
  if (screen === 'shop') app.innerHTML = renderShop();
  if (screen === 'items') app.innerHTML = renderItems();
  if (screen === 'scan') app.innerHTML = renderScan();
  if (screen === 'history') app.innerHTML = renderHistory();
}

function renderWelcome() {
  return `<div class="card"><h2>Welcome</h2>
    <p>Load your items file to start with everything you've bought before. You only do this once on each phone.</p>
    <label class="btn block" style="cursor:pointer">Load items file<input type="file" class="import-file" accept="application/json,.json" hidden></label>
    <p class="muted small">No file? Tap My Items to add items by hand, or Scan to add them by barcode.</p></div>`;
}

function renderShop() {
  if (!state.items.length) return renderWelcome();
  let html = '';
  const trip = openTrip();
  if (trip) {
    const left = trip.lines.filter(l => !l.received).length;
    html += `<div class="card">
      <h2>Order in progress</h2>
      <p class="muted">Placed ${fmtDate(trip.created.slice(0, 10))}. ${left} of ${trip.lines.length} items not scanned in yet.</p>
      <div class="row wrap">
        <button class="btn" data-act="go-scan">Scan items in</button>
        <button class="btn secondary" data-act="show-trip" data-id="${trip.id}">Show list</button>
        <button class="btn secondary" data-act="receive-all" data-id="${trip.id}">Mark all received</button>
      </div></div>`;
  }

  const d = state.draft;
  if (!d || !Object.keys(d.lines).length) {
    const dueCount = state.items.filter(i => dueInfo(i).due).length;
    html += `<div class="card">
      <h2>Start this week's list</h2>
      <p class="muted">${dueCount} items look due, based on how often you buy them.</p>
      <div class="row wrap">
        <button class="btn" data-act="suggest">Build suggested list</button>
        <button class="btn secondary" data-act="paste">Paste from Samsung Notes</button>
        <button class="btn secondary" data-act="blank">Start empty</button>
      </div></div>`;
    return html;
  }

  const lines = Object.entries(d.lines).map(([id, qty]) => ({ item: itemById(id), qty })).filter(l => l.item);
  const total = lines.reduce((s, l) => s + (l.item.price || 0) * l.qty, 0);
  html += `<div class="card">
    <div class="row between"><h2>This week's list</h2><span class="muted">${lines.length} items · about ${money(total)}</span></div>
    <input type="search" id="add-search" placeholder="Add an item…" autocomplete="off">
    <ul class="list" id="add-results"></ul>
    <div class="row wrap" style="margin-top:8px">
      <button class="link" data-act="paste">Paste a list</button>
      <button class="link" data-act="suggest">Add all due items</button>
      <button class="link" data-act="clear-draft">Clear list</button>
    </div>
  </div>`;

  for (const sid of STORE_IDS) {
    const ls = lines.filter(l => l.item.store === sid).sort((a, b) => a.item.name.localeCompare(b.item.name));
    if (!ls.length) continue;
    const sub = ls.reduce((s, l) => s + (l.item.price || 0) * l.qty, 0);
    html += `<div class="card"><div class="row between"><h2>${storeTag(sid)} ${esc(STORES[sid].name)}</h2><span class="muted">${ls.length} · ${money(sub)}</span></div><ul class="list">`;
    for (const { item, qty } of ls) {
      html += `<li>
        <div class="grow"><div class="name">${esc(item.name)}</div><div class="meta">${money(item.price)} · ${dueInfo(item).label}</div></div>
        <input type="number" class="qty" min="0" value="${qty}" data-act="qty" data-id="${item.id}" aria-label="Quantity">
        <button class="link" data-act="remove-line" data-id="${item.id}" aria-label="Remove">✕</button>
      </li>`;
    }
    html += `</ul></div>`;
  }

  const soon = state.items.filter(i => !d.lines[i.id] && i.intervalDays).map(i => ({ i, r: dueInfo(i) }))
    .filter(x => x.r.rank <= 7).sort((a, b) => a.r.rank - b.r.rank).slice(0, 15);
  if (soon.length) {
    html += `<div class="card"><h2>Coming due soon</h2><ul class="list">`;
    for (const { i, r } of soon) {
      html += `<li><div class="grow"><div class="name">${storeTag(i.store)} ${esc(i.name)}</div><div class="meta">${r.label}</div></div>
        <button class="link" data-act="add-line" data-id="${i.id}">Add</button></li>`;
    }
    html += `</ul></div>`;
  }

  html += `<div class="card"><button class="btn block" data-act="ready">Ready: list is final</button>
    <p class="muted small">This saves the list and gives you text to hand to Claude to load the carts. You still check out yourself.</p></div>`;
  return html;
}

function renderItems() {
  let list = state.items.slice();
  if (ui.itemStore !== 'all') list = list.filter(i => i.store === ui.itemStore);
  if (ui.itemSearch) {
    const q = ui.itemSearch.toLowerCase();
    list = list.filter(i => i.name.toLowerCase().includes(q) || (i.upc || '').includes(q));
  }
  if (ui.itemSort === 'often') list.sort((a, b) => (b.timesBought || 0) - (a.timesBought || 0) || a.name.localeCompare(b.name));
  if (ui.itemSort === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
  if (ui.itemSort === 'due') list.sort((a, b) => dueInfo(a).rank - dueInfo(b).rank);

  const chip = (v, label) => `<button class="chip ${ui.itemStore === v ? 'on' : ''}" data-act="filter-store" data-v="${v}">${label}</button>`;
  let html = `<div class="card">
    <input type="search" id="item-search" placeholder="Search ${state.items.length} items or a barcode" value="${esc(ui.itemSearch)}">
    <div class="chips" style="margin-top:8px">${chip('all', 'All')}${STORE_IDS.map(s => chip(s, STORES[s].short)).join('')}</div>
    <div class="row between">
      <select id="item-sort" style="width:auto">
        <option value="often" ${ui.itemSort === 'often' ? 'selected' : ''}>Most bought</option>
        <option value="due" ${ui.itemSort === 'due' ? 'selected' : ''}>Due soonest</option>
        <option value="name" ${ui.itemSort === 'name' ? 'selected' : ''}>A to Z</option>
      </select>
      <button class="btn" data-act="new-item">+ Add item</button>
    </div>
  </div><div class="card"><ul class="list">`;
  for (const i of list.slice(0, 400)) {
    const inList = state.draft && state.draft.lines[i.id];
    html += `<li>
      <div class="grow" data-act="edit-item" data-id="${i.id}" style="cursor:pointer">
        <div class="name">${storeTag(i.store)} ${esc(i.name)}</div>
        <div class="meta">${money(i.price)} · bought ${i.timesBought || 0}× · ${i.intervalDays ? 'about every ' + i.intervalDays + ' days' : 'now and then'}${i.upc ? '' : ' · no barcode yet'}</div>
      </div>
      <button class="link" data-act="${inList ? 'remove-line' : 'add-line'}" data-id="${i.id}">${inList ? 'On list' : 'Add'}</button>
    </li>`;
  }
  if (!list.length) html += `<li class="muted">No items match.</li>`;
  html += `</ul></div>`;
  return html;
}

function renderScan() {
  const trip = openTrip();
  const canDetect = 'BarcodeDetector' in window;
  return `<div class="card">
    <h2>${trip ? 'Scan your delivery in' : 'Scan an item'}</h2>
    <p class="muted">${trip
      ? 'Each item you scan is checked off the order and added to History.'
      : 'Scan a product to log a purchase, add it to your list, or add a new item.'}</p>
    <video id="scan-video" playsinline muted ${canDetect ? '' : 'hidden'}></video>
    ${canDetect
      ? `<div class="row wrap" style="margin-top:8px"><button class="btn" data-act="start-cam">Start camera</button><button class="btn secondary" data-act="stop-cam">Stop</button></div>`
      : `<p class="muted">This browser can't read barcodes with the camera. Type the number under the barcode instead.</p>`}
    <div class="row" style="margin-top:10px">
      <input type="text" id="manual-upc" inputmode="numeric" placeholder="Or type the barcode number">
      <button class="btn secondary" data-act="manual-upc">Go</button>
    </div>
    <p id="scan-status" class="muted" style="margin-top:8px"></p>
  </div>
  ${trip ? renderTripRemaining(trip) : ''}`;
}

function renderTripRemaining(trip) {
  const left = trip.lines.filter(l => !l.received);
  if (!left.length) return `<div class="card"><p>Everything from this order is scanned in.</p></div>`;
  return `<div class="card"><h2>Not scanned yet (${left.length})</h2><ul class="list">${left.map(l => {
    const it = itemById(l.itemId);
    return it ? `<li><div class="grow"><div class="name">${storeTag(it.store)} ${esc(it.name)}</div><div class="meta">${l.qty}× ${it.upc ? '' : '· no barcode on file, tap Received'}</div></div>
      <button class="link" data-act="receive-line" data-id="${it.id}">Received</button></li>` : '';
  }).join('')}</ul></div>`;
}

function renderHistory() {
  const today = todayStr();
  const ym = today.slice(0, 7);
  // spend comes from imported order totals plus purchases logged in the app
  const spend = [];
  for (const o of state.pastOrders) spend.push({ date: o.date, store: o.store, amt: o.total });
  for (const h of state.history) if (h.price != null) spend.push({ date: h.date, store: h.store, amt: h.price * h.qty });

  const byMonth = {};
  for (const s of spend) {
    const m = s.date.slice(0, 7);
    byMonth[m] = byMonth[m] || { total: 0, walmart: 0, sams: 0, aldi: 0 };
    byMonth[m].total += s.amt; byMonth[m][s.store] = (byMonth[m][s.store] || 0) + s.amt;
  }
  const months = Object.keys(byMonth).sort().slice(-6);
  const max = Math.max(1, ...months.map(m => byMonth[m].total));
  const thisMonth = byMonth[ym]?.total || 0;
  const last30 = spend.filter(s => daysBetween(s.date, today) <= 30).reduce((a, s) => a + s.amt, 0);

  let html = `<div class="card"><div class="stat-row">
    <div class="stat"><span class="muted">This month</span><b>${money(thisMonth)}</b></div>
    <div class="stat"><span class="muted">Last 30 days</span><b>${money(last30)}</b></div>
    <div class="stat"><span class="muted">Items tracked</span><b>${state.items.length}</b></div>
  </div></div>`;

  html += `<div class="card"><h2>Spend by month</h2>`;
  for (const m of months) {
    const v = byMonth[m];
    const label = new Date(m + '-15T12:00:00').toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
    html += `<div style="margin:8px 0"><div class="row between small"><span>${label}</span><b>${money(v.total)}</b></div>
      <div class="bar" style="width:${(v.total / max * 100).toFixed(1)}%"></div>
      <div class="muted small">${STORE_IDS.map(s => `${STORES[s].short} ${money(v[s] || 0)}`).join(' · ')}</div></div>`;
  }
  html += `<p class="muted small">Imported order totals for Sep to Nov 2026, plus anything logged in the app since.</p></div>`;

  const recent = state.history.slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40);
  html += `<div class="card"><h2>Logged in the app</h2>`;
  if (!recent.length) html += `<p class="muted">Nothing logged yet. Scan items in when a delivery arrives.</p>`;
  else html += `<ul class="list">${recent.map(h => {
    const it = itemById(h.itemId);
    return `<li><div class="grow"><div class="name">${storeTag(h.store)} ${esc(it ? it.name : 'Deleted item')}</div><div class="meta">${fmtDate(h.date)} · ${h.qty}× ${money(h.price)}</div></div></li>`;
  }).join('')}</ul>`;
  html += `</div>`;

  html += `<div class="card"><h2>Backup</h2>
    <p class="muted">Your data lives on this phone. Save a backup file to move it to another phone or keep it safe.</p>
    <div class="row wrap"><button class="btn secondary" data-act="export">Save backup</button>
    <label class="btn secondary" style="cursor:pointer">Restore backup<input type="file" class="import-file" accept="application/json,.json" hidden></label></div></div>`;
  return html;
}

// ---------- dialogs ----------
function openDialog(html) {
  const dlg = $('#dlg');
  dlg.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  return dlg;
}
const closeDialog = () => $('#dlg').close();

function editItemDialog(item, opts = {}) {
  const isNew = !item;
  item = item || { id: 'i' + uid(), name: opts.name || '', store: opts.store || 'walmart', upc: opts.upc || null, price: null, lastBought: null, timesBought: 0, intervalDays: null, usualQty: 1, link: null };
  const dlg = openDialog(`<form method="dialog" id="item-form">
    <h2>${isNew ? 'New item' : 'Edit item'}</h2>
    <label class="field">Name<input type="text" name="name" value="${esc(item.name)}" required></label>
    <label class="field">Store<select name="store">${STORE_IDS.map(s => `<option value="${s}" ${item.store === s ? 'selected' : ''}>${STORES[s].name}</option>`).join('')}</select></label>
    <div class="row">
      <label class="field" style="flex:1">Price ($)<input type="number" step="0.01" name="price" value="${item.price ?? ''}"></label>
      <label class="field" style="flex:1">Usual qty<input type="number" min="1" name="usualQty" value="${item.usualQty || 1}"></label>
    </div>
    <div class="row">
      <label class="field" style="flex:1">Buy about every (days)<input type="number" min="1" name="intervalDays" value="${item.intervalDays ?? ''}" placeholder="now and then"></label>
      <label class="field" style="flex:1">Last bought<input type="date" name="lastBought" value="${item.lastBought ?? ''}"></label>
    </div>
    <label class="field">Barcode<input type="text" inputmode="numeric" name="upc" value="${esc(item.upc ?? '')}"></label>
    <label class="field">Product link (optional)<input type="text" name="link" value="${esc(item.link ?? '')}"></label>
    ${opts.logPurchase ? `<label class="row small" style="margin-bottom:10px"><input type="checkbox" name="log" checked> Log as bought today</label>` : ''}
    <div class="row between">
      ${isNew ? '<span></span>' : `<button type="button" class="btn danger" data-act="delete-item" data-id="${item.id}">Delete</button>`}
      <div class="row"><button type="button" class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn" value="save">Save</button></div>
    </div></form>`);
  $('#item-form', dlg).addEventListener('submit', e => {
    const f = new FormData(e.target);
    item.name = f.get('name').trim();
    item.store = f.get('store');
    item.price = f.get('price') ? Number(f.get('price')) : null;
    item.usualQty = Number(f.get('usualQty')) || 1;
    item.intervalDays = f.get('intervalDays') ? Number(f.get('intervalDays')) : null;
    item.lastBought = f.get('lastBought') || null;
    item.upc = f.get('upc').trim() || null;
    item.link = f.get('link').trim() || null;
    if (isNew) state.items.push(item);
    if (f.get('log')) recordPurchase(item, 1, item.price, todayStr(), 'scan');
    save(); render(); toast(isNew ? 'Item added' : 'Saved');
    if (opts.onSave) opts.onSave(item);
  });
}

function pasteDialog() {
  const dlg = openDialog(`<h2>Paste a list</h2>
    <p class="muted">Copy your list in Samsung Notes and paste it here, one item per line.</p>
    <textarea id="paste-text" placeholder="milk&#10;bananas&#10;paper towels"></textarea>
    <div class="row between" style="margin-top:10px"><button class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn" data-act="paste-match">Match items</button></div>`);
  $('#paste-text', dlg).focus();
}

function pasteResultsDialog(text) {
  const lines = text.split(/\n+/).map(s => s.replace(/^[\s\-*•☐☑✓\d.)]+/, '').trim()).filter(Boolean);
  const rows = lines.map((line, idx) => {
    const m = bestMatches(line);
    const opts = m.map((it, k) => `<option value="${it.id}" ${k === 0 ? 'selected' : ''}>${esc(STORES[it.store].short)}: ${esc(it.name)}</option>`).join('');
    return `<li><div class="grow"><div class="name">${esc(line)}</div>
      <select data-line="${idx}" data-text="${esc(line)}">${opts}<option value="" ${m.length ? '' : 'selected'}>New item…</option><option value="skip">Skip</option></select></div></li>`;
  }).join('');
  openDialog(`<h2>Check the matches</h2>
    <p class="muted">Pick the right product for each line. "New item" lets you add it.</p>
    <ul class="list" id="paste-rows">${rows}</ul>
    <label class="field">Store for new items<select id="paste-store">${STORE_IDS.map(s => `<option value="${s}">${STORES[s].name}</option>`).join('')}</select></label>
    <div class="row between"><button class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn" data-act="paste-apply">Add to list</button></div>`);
}

function readyDialog(trip) {
  const text = cartText(trip);
  openDialog(`<h2>List ready</h2>
    <p class="muted">Copy this and paste it to Claude in your project chat, and ask it to load the carts. Claude adds the items but won't check out.</p>
    <pre class="listout" id="trip-text">${esc(text)}</pre>
    <div class="row wrap between">
      <button class="btn secondary" data-act="close-dlg">Close</button>
      <div class="row"><button class="btn secondary" data-act="share-trip">Share</button><button class="btn" data-act="copy-trip">Copy</button></div>
    </div>`);
}

function cartText(trip) {
  let out = `Please load these into my carts (don't check out):\n`;
  for (const sid of STORE_IDS) {
    const ls = trip.lines.map(l => ({ it: itemById(l.itemId), qty: l.qty })).filter(x => x.it && x.it.store === sid);
    if (!ls.length) continue;
    out += `\n${STORES[sid].name} (${ls.length} items)\n`;
    for (const { it, qty } of ls) out += `- ${qty} x ${it.name}${it.link ? ' ' + it.link : ''}${it.upc ? ' [UPC ' + it.upc + ']' : ''}\n`;
  }
  return out;
}

// ---------- scanning ----------
async function startCamera() {
  const status = $('#scan-status');
  try {
    const detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] });
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    const video = $('#scan-video');
    video.srcObject = scanStream;
    await video.play();
    status.textContent = 'Point the camera at a barcode.';
    let last = '', lastAt = 0;
    scanTimer = setInterval(async () => {
      if (!video.videoWidth) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length) {
          const v = codes[0].rawValue;
          if (v === last && Date.now() - lastAt < 4000) return;
          last = v; lastAt = Date.now();
          if (navigator.vibrate) navigator.vibrate(80);
          handleCode(v);
        }
      } catch (_) { /* frame not ready */ }
    }, 350);
  } catch (e) {
    status.textContent = 'Could not open the camera. Check that camera permission is allowed for this site.';
  }
}

function stopCamera() {
  clearInterval(scanTimer); scanTimer = null;
  if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
}

async function lookupProductName(code) {
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=product_name,brands,quantity`);
    const j = await r.json();
    if (j.status === 1 && j.product?.product_name) {
      return [j.product.brands?.split(',')[0], j.product.product_name, j.product.quantity].filter(Boolean).join(' ');
    }
  } catch (_) { /* offline or not found */ }
  return '';
}

async function handleCode(code) {
  const status = $('#scan-status');
  const n = normUpc(code);
  const item = state.items.find(i => i.upc && normUpc(i.upc) === n);
  const trip = openTrip();
  const today = todayStr();

  if (item && trip) {
    const line = trip.lines.find(l => l.itemId === item.id && !l.received);
    if (line) {
      line.received = true;
      recordPurchase(item, line.qty, item.price, today, 'delivery');
      finishTripIfDone(trip);
      save(); render();
      toast(`Checked off: ${item.name}`);
      return;
    }
  }
  if (item) {
    openDialog(`<h2>${esc(item.name)}</h2><p class="muted">${STORES[item.store].name} · ${money(item.price)} · bought ${item.timesBought || 0}×</p>
      <div class="row wrap">
        <button class="btn" data-act="log-today" data-id="${item.id}">Log as bought today</button>
        <button class="btn secondary" data-act="add-line" data-id="${item.id}">Add to this week's list</button>
        <button class="btn secondary" data-act="close-dlg">Cancel</button>
      </div>`);
    return;
  }
  if (status) status.textContent = `Looking up ${code}…`;
  const name = await lookupProductName(code);
  if (status) status.textContent = '';
  if (trip) {
    // maybe an item on the order that has no barcode yet: let the person link it
    const unlinked = trip.lines.filter(l => !l.received).map(l => itemById(l.itemId)).filter(i => i && !i.upc);
    if (unlinked.length) {
      openDialog(`<h2>New barcode</h2><p class="muted">${esc(name || code)}. Is it one of these items from the order?</p>
        <ul class="list">${unlinked.map(i => `<li><div class="grow">${storeTag(i.store)} ${esc(i.name)}</div><button class="link" data-act="link-upc" data-id="${i.id}" data-upc="${esc(code)}">This one</button></li>`).join('')}</ul>
        <div class="row between" style="margin-top:10px"><button class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn secondary" data-act="new-from-code" data-upc="${esc(code)}" data-name="${esc(name)}">It's a new item</button></div>`);
      return;
    }
  }
  editItemDialog(null, { upc: code, name, logPurchase: true });
}

function finishTripIfDone(trip) {
  if (trip.lines.every(l => l.received)) { trip.status = 'received'; toast('Order fully received'); }
}

// ---------- events ----------
document.addEventListener('click', async e => {
  const nav = e.target.closest('.tabbar button');
  if (nav) return setScreen(nav.dataset.screen);
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act, id = el.dataset.id;
  const today = todayStr();

  switch (act) {
    case 'suggest': {
      state.draft = state.draft || { created: new Date().toISOString(), lines: {} };
      let added = 0;
      for (const i of state.items) if (dueInfo(i).due && !state.draft.lines[i.id]) { state.draft.lines[i.id] = i.usualQty || 1; added++; }
      save(); render(); toast(`${added} due items added`);
      break;
    }
    case 'blank': state.draft = { created: new Date().toISOString(), lines: {} }; save(); render(); break;
    case 'paste': pasteDialog(); break;
    case 'paste-match': { const t = $('#paste-text').value; if (t.trim()) pasteResultsDialog(t); break; }
    case 'paste-apply': {
      state.draft = state.draft || { created: new Date().toISOString(), lines: {} };
      const newStore = $('#paste-store').value;
      let n = 0;
      for (const sel of document.querySelectorAll('#paste-rows select')) {
        if (sel.value === 'skip') continue;
        let item = sel.value ? itemById(sel.value) : null;
        if (!item) {
          item = { id: 'i' + uid(), name: sel.dataset.text, store: newStore, upc: null, price: null, lastBought: null, timesBought: 0, intervalDays: null, usualQty: 1, link: null };
          state.items.push(item);
        }
        state.draft.lines[item.id] = state.draft.lines[item.id] || item.usualQty || 1; n++;
      }
      save(); closeDialog(); setScreen('shop'); toast(`${n} items on the list`);
      break;
    }
    case 'clear-draft': if (confirm('Clear this week\'s list?')) { state.draft = null; save(); render(); } break;
    case 'add-line':
      state.draft = state.draft || { created: new Date().toISOString(), lines: {} };
      state.draft.lines[id] = itemById(id)?.usualQty || 1;
      save(); if ($('#dlg').open) closeDialog(); render(); toast('Added to list');
      break;
    case 'remove-line': delete state.draft.lines[id]; save(); render(); break;
    case 'ready': {
      const lines = Object.entries(state.draft.lines).filter(([, q]) => q > 0).map(([itemId, qty]) => ({ itemId, qty, received: false }));
      if (!lines.length) return toast('The list is empty');
      const trip = { id: uid(), created: new Date().toISOString(), lines, status: 'ordered' };
      state.trips.push(trip); state.draft = null; save(); render(); readyDialog(trip);
      break;
    }
    case 'show-trip': readyDialog(state.trips.find(t => t.id === id)); break;
    case 'copy-trip': await navigator.clipboard.writeText($('#trip-text').textContent); toast('Copied'); break;
    case 'share-trip':
      if (navigator.share) navigator.share({ text: $('#trip-text').textContent }).catch(() => {});
      else { await navigator.clipboard.writeText($('#trip-text').textContent); toast('Copied'); }
      break;
    case 'receive-all': {
      const trip = state.trips.find(t => t.id === id);
      if (!confirm('Mark every item on this order as received?')) return;
      for (const l of trip.lines) if (!l.received) { const it = itemById(l.itemId); if (it) recordPurchase(it, l.qty, it.price, today, 'delivery'); l.received = true; }
      trip.status = 'received'; save(); render(); toast('Order logged to History');
      break;
    }
    case 'receive-line': {
      const trip = openTrip(); const l = trip.lines.find(x => x.itemId === id && !x.received);
      const it = itemById(id); l.received = true; recordPurchase(it, l.qty, it.price, today, 'delivery');
      finishTripIfDone(trip); save(); render();
      break;
    }
    case 'go-scan': setScreen('scan'); break;
    case 'start-cam': startCamera(); break;
    case 'stop-cam': stopCamera(); $('#scan-status').textContent = ''; break;
    case 'manual-upc': { const v = $('#manual-upc').value.trim(); if (v) handleCode(v); break; }
    case 'log-today': { const it = itemById(id); recordPurchase(it, 1, it.price, today, 'scan'); save(); closeDialog(); render(); toast('Logged'); break; }
    case 'link-upc': {
      const it = itemById(id); it.upc = el.dataset.upc;
      const trip = openTrip(); const l = trip.lines.find(x => x.itemId === id && !x.received);
      l.received = true; recordPurchase(it, l.qty, it.price, today, 'delivery'); finishTripIfDone(trip);
      save(); closeDialog(); render(); toast(`Barcode saved for ${it.name}`);
      break;
    }
    case 'new-from-code': closeDialog(); editItemDialog(null, { upc: el.dataset.upc, name: el.dataset.name, logPurchase: true }); break;
    case 'filter-store': ui.itemStore = el.dataset.v; render(); break;
    case 'new-item': editItemDialog(null); break;
    case 'edit-item': editItemDialog(itemById(id)); break;
    case 'delete-item':
      if (confirm('Delete this item?')) {
        state.items = state.items.filter(i => i.id !== id);
        if (state.draft) delete state.draft.lines[id];
        save(); closeDialog(); render();
      }
      break;
    case 'close-dlg': closeDialog(); break;
    case 'export': {
      const blob = new Blob([JSON.stringify(state)], { type: 'application/json' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `grocery-backup-${today}.json`; a.click();
      break;
    }
  }
});

document.addEventListener('input', e => {
  if (e.target.id === 'item-search') {
    ui.itemSearch = e.target.value;
    const pos = e.target.selectionStart; render();
    const s = $('#item-search'); s.focus(); s.setSelectionRange(pos, pos);
  }
  if (e.target.id === 'add-search') {
    const q = e.target.value.trim();
    const box = $('#add-results');
    if (!q) { box.innerHTML = ''; return; }
    const ql = q.toLowerCase();
    let found = state.items.filter(i => i.name.toLowerCase().includes(ql));
    if (found.length < 3) found = [...new Set([...found, ...bestMatches(q, 5)])];
    found = found.sort((a, b) => (b.timesBought || 0) - (a.timesBought || 0)).slice(0, 8);
    box.innerHTML = found.map(i => `<li><div class="grow"><div class="name">${storeTag(i.store)} ${esc(i.name)}</div><div class="meta">${money(i.price)}</div></div><button class="link" data-act="add-line" data-id="${i.id}">Add</button></li>`).join('')
      + `<li><div class="grow muted">Not here? Add "${esc(q)}" as a new item</div><button class="link" data-act="new-named" data-name="${esc(q)}">New</button></li>`;
  }
});

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act="new-named"]');
  if (el) editItemDialog(null, { name: el.dataset.name, onSave: it => { state.draft.lines[it.id] = 1; save(); render(); } });
});

document.addEventListener('change', async e => {
  if (e.target.id === 'item-sort') { ui.itemSort = e.target.value; render(); }
  if (e.target.dataset.act === 'qty') {
    const q = Math.max(0, Number(e.target.value) || 0);
    if (q === 0) delete state.draft.lines[e.target.dataset.id]; else state.draft.lines[e.target.dataset.id] = q;
    save(); render();
  }
  if (e.target.classList.contains('import-file') && e.target.files[0]) {
    try {
      const data = importData(JSON.parse(await e.target.files[0].text()));
      if (state.items.length && !confirm(`Replace the data on this phone with this file (${data.items.length} items)?`)) return;
      state = data; save(); render(); toast(`Loaded ${data.items.length} items`);
    } catch (_) { toast('That file is not a grocery items file or backup'); }
  }
});

// ---------- start ----------
load().then(() => {
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
});
