/* Grocery List app. Plain JavaScript, no build step.
   All data is stored on this device (localStorage). Use History > Backup to move it.

   Data model (version 2)
   - An ITEM is the thing you use up (Eggs), measured in one unit (dozen).
   - Each item has PRODUCTS: the exact thing you bought at a store, with its barcode and
     how many units one pack holds (Sam's case = 15 dozen, Walmart flat = 2.5 dozen).
   - Usage is learned per item across all stores, so buying eggs anywhere resets the eggs clock,
     and how much you bought decides when you'll run out. */
'use strict';

const STORE_KEY = 'grocery.v2';
const OLD_STORE_KEY = 'grocery.v1'; // left untouched as a safety copy after upgrading
const STORES = {
  walmart: { name: 'Walmart', short: 'Walmart' },
  sams: { name: "Sam's Club", short: "Sam's" },
  aldi: { name: 'Aldi (Instacart)', short: 'Aldi' },
};
const STORE_IDS = Object.keys(STORES);
const UNITS = ['pack', 'dozen', 'count', 'lb', 'oz', 'gal', 'roll'];
const DEFAULT_SHOP_EVERY = 9; // days between shopping trips, until the person sets their own
// The rules' dials. The trip replay (History > How well is it doing?) was used to set them.
const TUNE = {
  gapPct: 0.15,       // if set: due once the gap reaches this percentile of the item's own past gaps (0-1)
  restockShare: 0.85, // otherwise: due once this share of the usual gap has passed by your next trip (you restock before running out)
  useStock: true,
  missStretch: 0.5,   // each trip where it was due but you didn't buy it pushes it back by this share of the gap
  missToMaybe: 3,
  maxSpread: 99,      // regular items whose gaps vary more than this (longer ÷ shorter) go under Might need     // after this many such trips it moves from Recommended to Might need     // also due when the stock maths says it runs out before your next trip
  stapleRestocks: 6,  // restocked this often in the last year: a staple, worth a reminder even when paused
  lapseFactor: 2,     // not bought for this many usual gaps: you're not running out, stop suggesting it
  lapseMinExtra: 21,  // ...and at least this many days past the usual gap
  steadySpread: 3,    // regular when the longer gaps are at most this many times the shorter ones
  oftenTimes: 6,      // restocked this many times: regular, even if the gaps vary
};
const MIN_COVER_DAYS = 7;    // never recommend less than a week's worth
// Recommended looks ahead to the next trip; Coming up covers the trip after (a missed trip, up to about 20 days).
const shopEvery = () => Math.max(3, Math.min(30, Number(state.settings?.shopEvery) || DEFAULT_SHOP_EVERY));
const dueWindow = () => shopEvery();
const soonWindow = () => Math.max(20, 2 * shopEvery());
const RESTOCK_DAYS = 4;      // purchases this close together count as one restock
const SKIP_STRETCH = 0.15;   // each "Not this time" since the last purchase slows the item down by this much

let state = null;
let screen = 'shop';
let ui = { itemSearch: '', itemStore: 'all', itemSort: 'often' };
let scanStream = null;
let scanTimer = null;

// ---------- helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// asOf: when replaying a past trip, the app pretends it's that day and forgets everything bought from then on.
let asOf = null;
const todayStr = () => asOf || new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
const dayNum = s => Math.floor(new Date(s + 'T12:00:00').getTime() / 86400000);
const daysBetween = (a, b) => dayNum(b) - dayNum(a);
const money = n => (n == null || isNaN(n)) ? '' : '$' + Number(n).toFixed(2);
const uid = () => Math.random().toString(36).slice(2, 10);
const normUpc = s => (s || '').replace(/\D/g, '').replace(/^0+/, '');
const fmtDate = s => s ? new Date(s + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
const storeTag = id => `<span class="store-tag store-${id}">${esc(STORES[id]?.short || id)}</span>`;
const round1 = n => Math.round(n * 10) / 10;
const fmtQty = (n, unit) => {
  const v = round1(n);
  if (unit === 'pack') return `${v} pack${v === 1 ? '' : 's'}`;
  if (unit === 'dozen') return `${v} dozen`;
  return `${v} ${unit}${v === 1 || unit === 'oz' || unit === 'lb' ? '' : 's'}`;
};

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

function save() { _hist = null; localStorage.setItem(STORE_KEY, JSON.stringify(state)); }

function emptyState() {
  return {
    version: 2,
    items: [],        // {id, name, unit, products:[...], rate, intervalDays}
    history: [],      // {id, date, itemId, productId, store, packs, units, price, source}
    pastOrders: [],   // order totals imported from store history
    draft: null,      // {created, lines: {productId: packs}, skipped: {itemId: true}}
    trips: [],        // {id, created, lines:[{productId, packs, received}], status}
    notSame: [],      // pairs of item ids the person said are different things
  };
}

// ---------- upgrade from version 1 (one item per store product) ----------
// Works out the unit and pack size from the product name where it can.
function guessPack(name) {
  const n = name.toLowerCase();
  const num = re => { const m = n.match(re); return m ? Number(m[1]) : null; };
  if (/\beggs?\b/.test(n)) {
    const dz = num(/(\d+(?:\.\d+)?)\s*(?:dozen|dz)\b/);
    if (dz) return { unit: 'dozen', packQty: dz };
    const ct = num(/(\d+)\s*(?:ct|count|pk|pack)\b/);
    if (ct) return { unit: 'dozen', packQty: round1(ct / 12) };
    return { unit: 'dozen', packQty: 1 };
  }
  return { unit: 'pack', packQty: 1 };
}

function productFromV1(old) {
  const g = guessPack(old.name || '');
  return {
    item: { id: old.id, name: old.name, unit: g.unit, products: [], rate: null, intervalDays: null },
    product: {
      id: 'p' + uid(), store: old.store, name: old.name, upc: old.upc || null, link: old.link || null,
      packQty: g.packQty, packName: (/\b(case|flat|carton|box|bag|tray)\b/i.exec(old.name || '') || [])[1]?.toLowerCase() || null, price: old.price ?? null, timesBought: old.timesBought || 0,
      lastBought: old.lastBought || null, lastPacks: old.usualQty || 1, usualPacks: old.usualQty || 1,
      intervalDays: old.intervalDays || null,
    },
  };
}

function migrateV1(old) {
  const s = emptyState();
  const pidByOld = {};
  for (const o of old.items || []) {
    const { item, product } = productFromV1(o);
    item.products.push(product);
    s.items.push(item);
    pidByOld[o.id] = product.id;
  }
  const prod = (oldId) => { const it = s.items.find(i => i.id === oldId); return it && it.products[0]; };
  for (const h of old.history || []) {
    const p = prod(h.itemId);
    s.history.push({ id: h.id, date: h.date, itemId: h.itemId, productId: p?.id || null, store: h.store, packs: h.qty, units: h.qty * (p?.packQty || 1), price: h.price, source: h.source });
  }
  s.pastOrders = old.pastOrders || [];
  if (old.draft) {
    s.draft = { created: old.draft.created, lines: {}, skipped: {} };
    for (const [oid, q] of Object.entries(old.draft.lines || {})) if (pidByOld[oid]) s.draft.lines[pidByOld[oid]] = q;
  }
  for (const t of old.trips || []) {
    s.trips.push({ ...t, lines: t.lines.filter(l => pidByOld[l.itemId]).map(l => ({ productId: pidByOld[l.itemId], packs: l.qty, received: l.received })) });
  }
  return s;
}

async function load() {
  const raw = localStorage.getItem(STORE_KEY);
  if (raw) {
    state = JSON.parse(raw);
    if (!state.packsGuessed) { guessPackSizes(); save(); }
    return;
  }
  const old = localStorage.getItem(OLD_STORE_KEY);
  state = old ? migrateV1(JSON.parse(old)) : emptyState();
  if (old) save();
}

// Accepts an items file from the order-history import, or a backup (old or new).
function importData(data) {
  if (!Array.isArray(data.items)) throw new Error('bad file');
  if (data.version === 2) return data;
  return migrateV1({ items: data.items, history: data.history || [], pastOrders: data.pastOrders || [], draft: data.draft, trips: data.trips || [] });
}

// Multi-packs: "6 pk", "(2 pack)" in a product name (the store's full name when known). Within an item counted in packs,
// a product whose count differs from the item's usual one holds that many times as much
// (a 6-pack of coconut milk is 6 cans when the item's other products are single cans).
function packCount(name) {
  const n = String(name).toLowerCase();
  const m = n.match(/\((\d+)\s*-?\s*pack\)/) || n.match(/\b(\d+)\s*-?\s*(?:pk|pack)\b(?! of)/);
  return m ? Number(m[1]) : 1;
}

function guessPackSizes() {
  const changed = [];
  for (const it of state.items) {
    if (it.unit !== 'pack' || it.products.length < 2) continue;
    const counts = it.products.map(p => packCount(p.storeName || p.name));
    const tally = {};
    for (const c of counts) tally[c] = (tally[c] || 0) + 1;
    const usual = Number(Object.entries(tally).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]);
    it.products.forEach((p, k) => {
      const ratio = counts[k] / usual;
      if (p.packQty !== 1 || p.packAuto || ratio < 2 || ratio > 12) return;
      p.packQty = Math.round(ratio * 100) / 100; p.packAuto = true;
      for (const h of state.history) if (h.productId === p.id) h.units = h.packs * p.packQty;
      changed.push(`${it.name}: ${p.name} = ${p.packQty}`);
    });
  }
  state.packsGuessed = 1;
  _hist = null;
  return changed;
}

// Adds store order history to what's on the phone, without replacing anything.
// File: { kind: 'grocery-order-history', items: [{name, unit, products: [{store, name, packQty, price}]}],
//         purchases: [{store, product, date, packs, price}] }
// Products are matched by store and name; new ones join the item of the same name, or a new item.
// A purchase is skipped when the phone already has that item from that store on that day.
function mergeOrderHistory(data) {
  const key = (store, name) => store + '|' + String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
  const index = new Map();
  for (const it of state.items) for (const p of it.products) index.set(key(p.store, p.name), { item: it, product: p });
  let newItems = 0, newProducts = 0, added = 0;
  for (const fi of data.items || []) {
    let item = state.items.find(i => i.name.toLowerCase() === fi.name.toLowerCase());
    for (const fp of fi.products || []) {
      const known = index.get(key(fp.store, fp.name));
      if (known) { if (fp.storeName && !known.product.storeName) known.product.storeName = fp.storeName; continue; }
      if (!item) {
        item = { id: 'i' + uid(), name: fi.name, unit: UNITS.includes(fi.unit) ? fi.unit : 'pack', products: [], rate: null, intervalDays: null };
        state.items.push(item); newItems++;
      }
      const p = { id: 'p' + uid(), store: fp.store, name: fp.name, upc: fp.upc || null, link: null, packQty: Number(fp.packQty) || 1, packName: null,
        price: fp.price ?? null, timesBought: 0, lastBought: null, lastPacks: 1, usualPacks: 1, intervalDays: null, storeName: fp.storeName || null };
      item.products.push(p); index.set(key(p.store, p.name), { item, product: p }); newProducts++;
    }
  }
  const already = new Set(state.history.map(h => `${h.itemId}|${h.store}|${h.date}`));
  const byDay = new Map(); // one entry per product per day
  for (const x of data.purchases || []) {
    const f = index.get(key(x.store, x.product));
    if (!f || !/^\d{4}-\d\d-\d\d$/.test(x.date || '')) continue;
    const k = f.product.id + '|' + x.date;
    const g = byDay.get(k) || { ...f, date: x.date, packs: 0, cost: 0, priced: false };
    const packs = Math.max(1, Number(x.packs) || 1);
    g.packs += packs;
    if (x.price != null) { g.cost += x.price * packs; g.priced = true; }
    byDay.set(k, g);
  }
  for (const g of [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    const { item, product, date, packs } = g;
    if (already.has(`${item.id}|${product.store}|${date}`)) continue;
    const price = g.priced ? Math.round(g.cost / packs * 100) / 100 : null;
    state.history.push({ id: uid(), date, itemId: item.id, productId: product.id, store: product.store, packs, units: packs * product.packQty, price, source: 'order-history' });
    if (!product.lastBought || date > product.lastBought) { product.lastBought = date; product.lastPacks = packs; if (price != null) product.price = price; }
    else if (date === product.lastBought) product.lastPacks = (product.lastPacks || 0) + packs;
    added++;
  }
  // times bought: the larger of what the older import counted and the dated purchases now on file
  const counts = new Map();
  for (const h of state.history) if (h.productId) counts.set(h.productId, (counts.get(h.productId) || new Set()).add(h.date));
  for (const it of state.items) for (const p of it.products) p.timesBought = Math.max(p.timesBought || 0, counts.get(p.id)?.size || 0);
  _hist = null;
  guessPackSizes();
  return { added, newItems, newProducts };
}

// ---------- lookups ----------
const itemById = id => state.items.find(i => i.id === id);
function findProduct(pid) {
  for (const it of state.items) { const p = it.products.find(x => x.id === pid); if (p) return { item: it, product: p }; }
  return null;
}
const productByUpc = code => {
  const n = normUpc(code);
  for (const it of state.items) { const p = it.products.find(x => x.upc && normUpc(x.upc) === n); if (p) return { item: it, product: p }; }
  return null;
};
const productsNewestFirst = item => item.products.slice().sort((a, b) => (b.lastBought || '').localeCompare(a.lastBought || ''));
const timesBought = item => item.products.reduce((s, p) => s + (p.timesBought || 0), 0);
const itemOnList = item => state.draft && item.products.some(p => state.draft.lines[p.id]);

// ---------- usage maths ----------
// Last purchase of this item at any store: date and how many units it brought home.
function lastPurchase(item) {
  const ps = purchases(item);
  if (!ps.length) return { date: null, units: 0, product: null };
  const date = ps[ps.length - 1].date;
  const units = ps.filter(x => x.date === date).reduce((s, x) => s + x.units, 0);
  return { date, units, product: item.products.find(p => p.id === ps[ps.length - 1].productId) || null };
}

// Purchases of this item, oldest first: logged ones plus the last purchase per product from the import.
let _hist = null, _pc = new Map(), _pcKey;
function purchases(item) {
  if (!_hist) {
    _hist = new Map(); _pc = new Map();
    for (const h of state.history) { if (!_hist.has(h.itemId)) _hist.set(h.itemId, []); _hist.get(h.itemId).push(h); }
  }
  if (_pcKey !== asOf) { _pc = new Map(); _pcKey = asOf; }
  if (_pc.has(item.id)) return _pc.get(item.id);
  const res = purchasesUncached(item);
  _pc.set(item.id, res);
  return res;
}
function purchasesUncached(item) {
  const out = (_hist.get(item.id) || []).map(h => ({ date: h.date, units: h.units ?? h.packs, productId: h.productId }));
  for (const p of item.products) {
    if (p.lastBought && !(_hist.get(item.id) || []).some(h => h.productId === p.id && h.date === p.lastBought)) {
      out.push({ date: p.lastBought, units: (p.lastPacks || 1) * p.packQty, productId: p.id });
    }
  }
  return (asOf ? out.filter(x => x.date < asOf) : out).sort((a, b) => a.date.localeCompare(b.date));
}

// ---------- how well is it doing: replay past trips ----------
// A trip is everything bought within a few days of its first purchase (two stores in one week are one trip).
function pastTrips() {
  const dates = [...new Set(state.history.map(h => h.date))].sort();
  const trips = [];
  for (const d of dates) {
    const t = trips[trips.length - 1];
    if (t && daysBetween(t.start, d) <= RESTOCK_DAYS) t.end = d; else trips.push({ start: d, end: d });
  }
  return trips;
}

// For each trip: what the app would have shown the morning of the trip, knowing only what was bought before it,
// against what was actually bought on that trip. Scored on items that were regular at the time.
function replayTrips({ months = 6, today = todayStr() } = {}) {
  const saved = asOf;
  asOf = null;
  const bought = new Map(); // itemId -> dates
  for (const it of state.items) bought.set(it.id, new Set(purchases(it).map(x => x.date)));
  const trips = pastTrips().filter(t => daysBetween(t.start, today) <= months * 30.5 && t.start < today);
  const out = [];
  try {
    for (const t of trips) {
      asOf = t.start;
      const got = id => [...bought.get(id)].some(d => d >= t.start && d <= t.end);
      let regular = 0, caught = 0, caughtMaybe = 0, rec = 0, extras = 0, maybe = 0;
      for (const it of state.items) {
        const info = tierInfo(it), tier = info.tier;
        if (tier !== 'regular' && tier !== 'occasional') continue;
        const r = dueInfo(it, t.start);
        const place = placeOf(info, r);
        const inRec = place === 'rec', inMaybe = place === 'maybe';
        const b = got(it.id);
        if (inRec) { rec++; if (!b) extras++; }
        if (inMaybe) maybe++;
        if (tier === 'regular' && b) { regular++; if (inRec) caught++; if (inRec || inMaybe) caughtMaybe++; }
      }
      out.push({ date: t.start, regular, caught, caughtMaybe, rec, extras, maybe });
    }
  } finally { asOf = saved; }
  const sum = k => out.reduce((s, x) => s + x[k], 0);
  return {
    trips: out,
    caught: sum('regular') ? sum('caught') / sum('regular') : null,
    caughtMaybe: sum('regular') ? sum('caughtMaybe') / sum('regular') : null,
    extrasPerTrip: out.length ? sum('extras') / out.length : null,
    regularPerTrip: out.length ? sum('regular') / out.length : null,
    recPerTrip: out.length ? sum('rec') / out.length : null,
    maybePerTrip: out.length ? sum('maybe') / out.length : null,
  };
}

// Each product's buying rhythm from the import, added up (they used to be tracked separately).
function seedRate(item) {
  if (item.rate) return item.rate; // set by hand, or when items were combined
  let r = 0;
  for (const p of item.products) if (p.intervalDays) r += (p.usualPacks || 1) * p.packQty / p.intervalDays;
  return r || null;
}
function seedGap(item) {
  if (item.intervalDays) return item.intervalDays;
  let inv = 0;
  for (const p of item.products) if (p.intervalDays) inv += 1 / p.intervalDays;
  return inv ? 1 / inv : null;
}

// Habits change, so pace comes from the last six months when there's enough of it.
const RECENT_DAYS = 183;
function recentPurchases(item, today = todayStr()) {
  const ps = purchases(item);
  const rp = ps.filter(x => daysBetween(x.date, today) <= RECENT_DAYS);
  return new Set(rp.map(x => x.date)).size >= 3 ? rp : ps;
}

// Products with fewer than two dated purchases (a store whose order history isn't loaded yet):
// for those only the older import's buying rhythm is known, so it's added on top of what the dates show.
function undatedProducts(item) {
  if (item.rate || item.intervalDays) return [];
  const n = new Map();
  for (const x of purchases(item)) n.set(x.productId, (n.get(x.productId) || 0) + 1);
  return item.products.filter(p => p.intervalDays && (n.get(p.id) || 0) < 2);
}

// Use per day. Real purchases take over from the import's estimate as months of history build up:
// everything bought before the latest purchase was used up over the time it covers.
function usageRate(item) {
  const und = undatedProducts(item);
  const skip = new Set(und.map(p => p.id));
  const extra = und.reduce((s, p) => s + (p.usualPacks || 1) * p.packQty / p.intervalDays, 0);
  const seed = item.rate || item.products.filter(p => !skip.has(p.id) && p.intervalDays)
    .reduce((s, p) => s + (p.usualPacks || 1) * p.packQty / p.intervalDays, 0) || null;
  const ps = recentPurchases(item).filter(x => !skip.has(x.productId));
  let own = seed;
  const span = ps.length >= 2 ? daysBetween(ps[0].date, ps[ps.length - 1].date) : 0;
  if (span >= 14) {
    const last = ps[ps.length - 1].date;
    const seen = ps.filter(x => x.date < last).reduce((s, x) => s + x.units, 0) / span;
    const w = seed ? Math.min(1, span / 90) : 1;
    own = (seed || 0) * (1 - w) + seen * w;
  }
  return (own || 0) + extra || null;
}

function usualGap(item) {
  const und = undatedProducts(item);
  const skip = new Set(und.map(p => p.id));
  const extra = und.reduce((s, p) => s + 1 / p.intervalDays, 0); // purchases per day
  const seed = item.intervalDays || (() => {
    const inv = item.products.filter(p => !skip.has(p.id) && p.intervalDays).reduce((s, p) => s + 1 / p.intervalDays, 0);
    return inv ? 1 / inv : null;
  })();
  const dates = [...new Set(recentPurchases(item).filter(x => !skip.has(x.productId)).map(x => x.date))];
  let own = seed;
  const span = dates.length >= 2 ? daysBetween(dates[0], dates[dates.length - 1]) : 0;
  if (span >= 14) {
    const seen = span / (dates.length - 1);
    const w = seed ? Math.min(1, span / 90) : 1;
    own = (seed || 0) * (1 - w) + seen * w;
  }
  const perDay = (own ? 1 / own : 0) + extra;
  return perDay ? Math.round(1 / perDay) : null;
}

// About how much is left: each purchase adds to the stock, use takes it down day by day.
// Only recent purchases count: anything bought more than two usual gaps before the last one is used up.
function onHand(item, today = todayStr(), rate = usageRate(item)) {
  let ps = purchases(item);
  if (!rate || !ps.length) return null;
  const lastDate = ps[ps.length - 1].date, gap = usualGap(item) || 30;
  ps = ps.filter(x => daysBetween(x.date, lastDate) <= 2 * gap);
  let stock = 0, at = ps[0].date;
  for (const x of ps) { stock = Math.max(0, stock - rate * daysBetween(at, x.date)) + x.units; at = x.date; }
  return Math.max(0, stock - rate * Math.max(0, daysBetween(at, today)));
}

// How much to buy: what you use over a normal gap between purchases (at least a week).
function needUnits(item) {
  const rate = usageRate(item);
  const gap = usualGap(item);
  if (rate && gap) return rate * Math.max(gap, MIN_COVER_DAYS);
  const last = lastPurchase(item);
  return last.units || (item.products[0]?.packQty || 1);
}

const packsFor = (product, units) => Math.max(1, Math.round(units / product.packQty));

// ---------- regular, occasional or one-off ----------
// Regular: bought 3+ times with fairly steady gaps. Only these are recommended.
// Occasional: bought twice, or with gaps all over the place. Shown under "Might need".
// One-off: bought once. Never suggested; it turns Regular by itself on its 3rd steady purchase.
// The person can pin an item to Always or Never suggest (item.suggest).
const buyDates = item => [...new Set(purchases(item).map(x => x.date))];

// Purchases a few days apart (two stores in one week) count as one restock.
function restockDates(item) {
  const out = [];
  for (const d of buyDates(item)) if (!out.length || daysBetween(out[out.length - 1], d) > RESTOCK_DAYS) out.push(d);
  return out;
}

function tierInfo(item) {
  const dates = restockDates(item);
  // with real dates, count restocks; with only the older import's counts, trust those
  const n = buyDates(item).length >= 3 || asOf ? dates.length : Math.max(dates.length, timesBought(item));
  const gaps = dates.slice(1).map((d, k) => daysBetween(dates[k], d)).sort((a, b) => a - b);
  let tier, spread = null;
  if (gaps.length >= 3) {
    const lo = gaps[Math.floor((gaps.length - 1) / 4)], hi = gaps[Math.ceil((gaps.length - 1) * 3 / 4)];
    spread = hi / Math.max(1, lo);
  }
  if (n <= 1) tier = 'oneoff';
  else if (n === 2) tier = 'occasional';
  else if (gaps.length < 2) tier = seedGap(item) ? 'regular' : 'occasional'; // older import: counts but no dates
  else if (n >= TUNE.oftenTimes) tier = 'regular'; // bought this often, it's a staple even if the gaps wander
  else {
    const lo = gaps[Math.floor((gaps.length - 1) / 4)], hi = gaps[Math.ceil((gaps.length - 1) * 3 / 4)];
    tier = hi <= TUNE.steadySpread * lo ? 'regular' : 'occasional';
  }
  if (item.suggest === 'always') tier = 'regular';
  if (item.suggest === 'never') tier = 'never';
  return { tier, times: n, spread, always: item.suggest === 'always' };
}

// Not bought for well over the usual gap: whatever the maths says, you aren't running out.
function isLapsed(item, today = todayStr()) {
  if (item.suggest === 'always') return false;
  const last = lastPurchase(item).date;
  const gap = usualGap(item);
  if (!last || !gap) return false;
  return daysBetween(last, today) > Math.max(TUNE.lapseFactor * gap, gap + TUNE.lapseMinExtra);
}

// "Not this time" since the last purchase: assume it lasts a bit longer than the maths says.
function skipFactor(item) {
  const s = item.skips, last = lastPurchase(item).date;
  if (asOf || !s || !s.n || (last && s.since < last)) return 1;
  return 1 + SKIP_STRETCH * s.n;
}

function noteSkip(item, today = todayStr()) {
  const last = lastPurchase(item).date;
  const cur = item.skips && (!last || item.skips.since >= last) ? item.skips.n : 0;
  item.skips = { n: cur + 1, since: today };
}

// A staple you've paused: bought often in the last year, but not lately. Shown under Might need, not hidden.
function isStaple(item, today = todayStr()) {
  const recent = restockDates(item).filter(d => daysBetween(d, today) <= 365);
  return recent.length >= TUNE.stapleRestocks;
}

const TIER_WORDS = { regular: 'Regular', occasional: 'Occasional', oneoff: 'One-off', never: 'Never suggested' };

// How long after a purchase you usually buy it again: from the item's own recent gaps when there are enough.
function restockPoint(item) {
  const gap = usualGap(item);
  if (TUNE.gapPct != null) {
    const ds = restockDates(item).filter(d => daysBetween(d, todayStr()) <= RECENT_DAYS * 2);
    const gaps = ds.slice(1).map((d, k) => daysBetween(ds[k], d)).sort((a, b) => a - b);
    if (gaps.length >= 3) return gaps[Math.min(gaps.length - 1, Math.floor(TUNE.gapPct * gaps.length))];
  }
  return gap ? TUNE.restockShare * gap : null;
}

// Shopping trips logged so far (before asOf when replaying).
let _trips = null, _tripsKey;
function tripStarts() {
  if (!_trips || _tripsKey !== _hist) { _trips = pastTrips().map(t => t.start); _tripsKey = _hist; }
  return asOf ? _trips.filter(d => d < asOf) : _trips;
}

// Trips you made after an item came due without buying it: it lasts longer than its rhythm says.
function missedTrips(item, lastDate, point, today) {
  if (!point || item.suggest === 'always') return 0;
  let n = 0, due = point;
  for (const d of tripStarts()) {
    if (d <= lastDate || d >= today) continue;
    if (daysBetween(lastDate, d) >= due) { n++; due += TUNE.missStretch * point; }
  }
  return n;
}

// Where an item shows on Shopping Day: Recommended, Might need, or neither.
function placeOf(info, r) {
  const tier = info.tier;
  const steadyEnough = info.spread == null || info.spread <= TUNE.maxSpread || info.always;
  if (tier === 'regular' && r.due && !(r.missed >= TUNE.missToMaybe) && steadyEnough) return 'rec';
  if ((tier === 'regular' || tier === 'occasional') && r.due) return 'maybe';
  if (r.lapsed && r.staple) return 'maybe';
  return null;
}

function dueInfo(item, today = todayStr()) {
  const last = lastPurchase(item);
  const rate = usageRate(item);
  if (!last.date || !rate) return { due: false, left: 999, label: 'Bought now and then' };
  if (isLapsed(item, today)) {
    const staple = isStaple(item, today);
    return { due: false, left: 999, lapsed: true, staple, label: `Not bought since ${fmtDate(last.date)}${staple ? ' · you used to get this often' : ''}` };
  }
  const slow = rate / skipFactor(item);
  const stockLeft = Math.round(onHand(item, today, slow) / slow);
  // your own rhythm: you restock once about restockShare of the usual gap has gone by
  const point = restockPoint(item);
  if (!_hist) purchases(item);
  const missed = missedTrips(item, last.date, point, today);
  const restockLeft = point ? Math.round(point * (1 + TUNE.missStretch * missed) * skipFactor(item) - daysBetween(last.date, today)) : 999;
  const left = Math.max(0, TUNE.useStock ? Math.min(stockLeft, restockLeft) : restockLeft);
  let label;
  if (stockLeft <= 0) label = `<span class="due">Probably out</span> · last bought ${fmtDate(last.date)}`;
  else if (left <= 0) label = `<span class="due">Time to restock</span> · last bought ${fmtDate(last.date)}`;
  else if (left <= dueWindow()) label = `<span class="due">${left === stockLeft ? 'Runs out' : 'Restock'} in about ${left} day${left === 1 ? '' : 's'}</span>`;
  else label = `${left === stockLeft ? 'Runs out' : 'Restock'} in about ${left} days`;
  if (missed >= TUNE.missToMaybe) label += ` · skipped ${missed} trips`;
  return { due: left <= dueWindow(), left, label, missed };
}

function recordPurchase(item, product, packs, price, date, source) {
  const units = packs * product.packQty;
  state.history.push({ id: uid(), date, itemId: item.id, productId: product.id, store: product.store, packs, units, price: price ?? product.price ?? null, source });
  _hist = null;
  if (product.lastBought === date) product.lastPacks = (product.lastPacks || 0) + packs;
  else if (!product.lastBought || date > product.lastBought) { product.lastBought = date; product.lastPacks = packs; }
  product.timesBought = (product.timesBought || 0) + 1;
  if (price != null) product.price = price;
}

function openTrip() { return state.trips.find(t => t.status === 'ordered'); }

function ensureDraft() {
  state.draft = state.draft || { created: new Date().toISOString(), lines: {}, skipped: {} };
  state.draft.skipped = state.draft.skipped || {};
  return state.draft;
}

// ---------- matching ----------
const STOP = new Set(['the', 'and', 'of', 'oz', 'lb', 'lbs', 'ct', 'fl', 'pk', 'with', 'fresh', 'each', 'bag', 'great', 'value', 'members', 'mark', 'simply', 'nature', 'happy', 'farms', 'count', 'pack', 'dozen', 'dz', 'large', 'family', 'size', 'grade', 'gal', 'gallon', 'roll', 'rolls', 'reduced', 'whole']);
const tokens = s => (s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w)).map(w => w.replace(/(?<=..)s$/, '')));
function bestMatches(text, n = 3) {
  const q = tokens(text);
  if (!q.length) return [];
  return state.items.map(it => {
    const t = new Set(tokens(it.name));
    let hit = 0;
    for (const w of q) if (t.has(w) || [...t].some(x => x.startsWith(w) || w.startsWith(x))) hit++;
    return { it, score: hit / q.length + timesBought(it) * 0.01 };
  }).filter(x => x.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, n).map(x => x.it);
}

// Items at different stores whose names share most of their words: probably the same thing.
function possibleDuplicates(limit = 6) {
  const out = [];
  const seen = new Set(state.notSame || []);
  const toks = state.items.map(i => ({ i, t: new Set(tokens(i.name)), stores: new Set(i.products.map(p => p.store)) }));
  for (let a = 0; a < toks.length; a++) {
    for (let b = a + 1; b < toks.length; b++) {
      const A = toks[a], B = toks[b];
      if ([...A.stores].some(s => B.stores.has(s))) continue;
      if (!A.t.size || !B.t.size) continue;
      const shared = [...A.t].filter(w => B.t.has(w)).length;
      const score = shared / Math.min(A.t.size, B.t.size);
      if (score < 0.6 || shared < 1) continue;
      const key = [A.i.id, B.i.id].sort().join('|');
      if (seen.has(key)) continue;
      out.push({ a: A.i, b: B.i, key, score: score + Math.min(timesBought(A.i), timesBought(B.i)) * 0.01 });
    }
  }
  return out.sort((x, y) => y.score - x.score).slice(0, limit);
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

// "15 dozen case", "2.5 dozen flat", "1 gal": how one pack is described in the picker.
function packLabel(item, p) {
  const kind = (p.packName || '').trim();
  if (item.unit === 'pack') return kind || 'pack';
  return `${fmtQty(p.packQty, item.unit)}${kind ? ' ' + kind : ''}`;
}

function recCard(item, info) {
  const need = needUnits(item);
  const last = lastPurchase(item).product;
  return `<li class="rec">
    <button class="rec-main" data-act="pick-item" data-id="${item.id}">
      <span class="name"><b>${esc(item.name)}</b></span>
      <span class="meta">Need about <b>${esc(fmtQty(need, item.unit))}</b> · ${info.label}</span>
      <span class="meta">${item.products.length} option${item.products.length === 1 ? '' : 's'}${last ? ' · last from ' + esc(STORES[last.store].short) : ''}</span>
    </button>
    <button class="link small" data-act="skip-item" data-id="${item.id}">Not this time</button>
  </li>`;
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
  const skipped = d?.skipped || {};
  const today = todayStr();
  const scored = state.items.filter(i => !itemOnList(i) && !skipped[i.id])
    .map(i => { const info = tierInfo(i); return { i, info, t: info.tier }; })
    .filter(x => x.t === 'regular' || x.t === 'occasional')
    .map(x => ({ ...x, r: dueInfo(x.i, today) }));
  const byLeft = (a, b) => a.r.left - b.r.left;
  const due = scored.filter(x => placeOf(x.info, x.r) === 'rec').sort(byLeft);
  const maybe = [...scored.filter(x => placeOf(x.info, x.r) === 'maybe' && x.r.due).sort(byLeft),
    ...scored.filter(x => placeOf(x.info, x.r) === 'maybe' && !x.r.due).sort((a, b) => a.i.name.localeCompare(b.i.name))];
  const soon = scored.filter(x => x.t === 'regular' && !x.r.due && x.r.left <= soonWindow()).sort(byLeft);

  // Shopping list, by store
  const lines = Object.entries(d?.lines || {}).map(([pid, packs]) => ({ ...findProduct(pid), packs })).filter(l => l.product);
  const total = lines.reduce((s, l) => s + (l.product.price || 0) * l.packs, 0);
  html += `<div class="card">
    <div class="row between"><h2>Shopping list</h2><span class="muted">${lines.length} items${total ? ' · about ' + money(total) : ''}</span></div>
    <input type="search" id="add-search" placeholder="Add something else…" autocomplete="off">
    <ul class="list" id="add-results"></ul>
    ${lines.length ? '' : '<p class="muted small">Tap an item under Recommended to add it here.</p>'}
    <div class="row wrap" style="margin-top:6px">
      <button class="link" data-act="paste">Paste a list</button>
      ${d ? '<button class="link" data-act="clear-draft">Start over</button>' : ''}
    </div>`;
  for (const sid of STORE_IDS) {
    const ls = lines.filter(l => l.product.store === sid).sort((a, b) => a.item.name.localeCompare(b.item.name));
    if (!ls.length) continue;
    const sub = ls.reduce((s, l) => s + (l.product.price || 0) * l.packs, 0);
    html += `<h3 class="row between"><span>${storeTag(sid)} ${esc(STORES[sid].name)}</span><span class="muted">${ls.length} · ${money(sub)}</span></h3><ul class="list">`;
    for (const { item, product, packs } of ls) {
      html += `<li>
        <div class="grow"><div class="name">${esc(item.name)}</div>
          <div class="meta">${esc(packLabel(item, product))} · ${esc(product.name)}${item.unit !== 'pack' ? ' · total ' + esc(fmtQty(packs * product.packQty, item.unit)) : ''}${product.price != null ? ' · ' + money(product.price) + ' each' : ''}</div></div>
        <input type="number" class="qty" min="0" value="${packs}" data-act="qty" data-pid="${product.id}" aria-label="How many">
        <button class="link" data-act="remove-line" data-pid="${product.id}" aria-label="Remove">✕</button>
      </li>`;
    }
    html += `</ul>`;
  }
  if (lines.length) html += `<button class="btn block" data-act="ready" style="margin-top:10px">Ready: list is final</button>
    <p class="muted small">Saves the list and gives you text to hand to Claude to load the carts. You still check out yourself.</p>`;
  html += `</div>`;

  html += `<div class="card"><h2>Recommended (${due.length})</h2>
    <label class="row small muted" style="gap:6px;margin:-4px 0 6px">I shop about every
      <input type="number" class="qty" id="shop-every" min="3" max="30" value="${shopEvery()}" aria-label="Days between shopping trips"> days</label>`;
  if (!due.length) html += `<p class="muted">Nothing looks like it's running out before your next trip.</p>`;
  else html += `<p class="muted small">Based on how fast you use each item, whatever store it came from. Tap an item to choose the pack and how many.</p><ul class="list">${due.map(x => recCard(x.i, x.r)).join('')}</ul>`;
  html += `</div>`;

  if (maybe.length) {
    html += `<details class="card"><summary><b>Might need (${maybe.length})</b></summary>
      <p class="muted small">Things you buy now and then, and staples you haven't bought in a while.</p>
      <ul class="list">${maybe.map(x => recCard(x.i, x.r)).join('')}</ul></details>`;
  }
  if (soon.length) {
    html += `<details class="card"><summary><b>Coming up after your next trip (${soon.length})</b></summary><ul class="list">${soon.slice(0, 40).map(x => recCard(x.i, x.r)).join('')}</ul></details>`;
  }
  const skippedItems = Object.keys(skipped).map(itemById).filter(Boolean);
  if (skippedItems.length) html += `<p class="muted small" style="text-align:center">${skippedItems.length} skipped this time · <button class="link small" data-act="unskip">Show again</button></p>`;
  return html;
}

function renderItems() {
  let list = state.items.slice();
  if (ui.itemStore !== 'all') list = list.filter(i => i.products.some(p => p.store === ui.itemStore));
  if (ui.itemSearch) {
    const q = ui.itemSearch.toLowerCase();
    list = list.filter(i => i.name.toLowerCase().includes(q) || i.products.some(p => p.name.toLowerCase().includes(q) || (p.upc || '').includes(q)));
  }
  if (ui.itemSort === 'often') list.sort((a, b) => timesBought(b) - timesBought(a) || a.name.localeCompare(b.name));
  if (ui.itemSort === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
  if (ui.itemSort === 'due') list.sort((a, b) => dueInfo(a).left - dueInfo(b).left);

  let html = '';
  const dups = ui.itemSearch ? [] : possibleDuplicates();
  if (dups.length) {
    html += `<div class="card"><h2>Same thing, different store?</h2>
      <p class="muted small">Combining them lets the app see that eggs from Sam's and eggs from Walmart are the same eggs.</p><ul class="list">`;
    for (const d of dups) {
      html += `<li><div class="grow"><div class="name">${storeTag(d.a.products[0].store)} ${esc(d.a.name)}</div><div class="name">${storeTag(d.b.products[0].store)} ${esc(d.b.name)}</div></div>
        <div style="display:flex;flex-direction:column;gap:2px"><button class="link" data-act="combine" data-a="${d.a.id}" data-b="${d.b.id}">Combine</button><button class="link small muted" data-act="not-same" data-key="${d.key}">Different</button></div></li>`;
    }
    html += `</ul></div>`;
  }

  const chip = (v, label) => `<button class="chip ${ui.itemStore === v ? 'on' : ''}" data-act="filter-store" data-v="${v}">${label}</button>`;
  html += `<div class="card">
    <input type="search" id="item-search" placeholder="Search ${state.items.length} items or a barcode" value="${esc(ui.itemSearch)}">
    <div class="chips" style="margin-top:8px">${chip('all', 'All')}${STORE_IDS.map(s => chip(s, STORES[s].short)).join('')}</div>
    <div class="row between">
      <select id="item-sort" style="width:auto">
        <option value="often" ${ui.itemSort === 'often' ? 'selected' : ''}>Most bought</option>
        <option value="due" ${ui.itemSort === 'due' ? 'selected' : ''}>Runs out soonest</option>
        <option value="name" ${ui.itemSort === 'name' ? 'selected' : ''}>A to Z</option>
      </select>
      <button class="btn" data-act="new-item">+ Add item</button>
    </div>
  </div><div class="card"><ul class="list">`;
  for (const i of list.slice(0, 400)) {
    const rate = usageRate(i);
    const stores = [...new Set(i.products.map(p => p.store))];
    html += `<li>
      <div class="grow" data-act="edit-item" data-id="${i.id}" style="cursor:pointer">
        <div class="name">${stores.map(storeTag).join(' ')} ${esc(i.name)}</div>
        <div class="meta">${esc(TIER_WORDS[tierInfo(i).tier])}${i.suggest === 'always' ? ' (always)' : ''} · ${i.products.length > 1 ? i.products.length + ' products · ' : ''}${rate ? 'uses about ' + esc(fmtQty(rate * 7, i.unit)) + ' a week' : 'bought now and then'} · ${dueInfo(i).label}${i.products.some(p => !p.upc) ? ' · no barcode yet' : ''}</div>
      </div>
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
      ? 'Each item you scan is checked off the order and added to History. The barcode tells the app how much you bought.'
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
    const f = findProduct(l.productId);
    if (!f) return '';
    const { item, product } = f;
    return `<li><div class="grow"><div class="name">${storeTag(product.store)} ${esc(item.name)}</div><div class="meta">${l.packs}× ${esc(product.name)} ${product.upc ? '' : '· no barcode on file, tap Received'}</div></div>
      <button class="link" data-act="receive-line" data-pid="${product.id}">Received</button></li>`;
  }).join('')}</ul></div>`;
}

function renderHistory() {
  const today = todayStr();
  const ym = today.slice(0, 7);
  const spend = [];
  const itemized = new Set(state.history.filter(h => h.source === 'order-history').map(h => h.store + '|' + h.date));
  for (const o of state.pastOrders) if (!itemized.has(o.store + '|' + o.date)) spend.push({ date: o.date, store: o.store, amt: o.total });
  for (const h of state.history) if (h.price != null) spend.push({ date: h.date, store: h.store, amt: h.price * h.packs });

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
  html += `<p class="muted small">From your store order history, plus anything logged in the app.</p></div>`;

  const recent = state.history.filter(h => h.source !== 'order-history').sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40);
  html += `<div class="card"><h2>Logged in the app</h2>`;
  if (!recent.length) html += `<p class="muted">Nothing logged yet. Scan items in when a delivery arrives.</p>`;
  else html += `<ul class="list">${recent.map(h => {
    const it = itemById(h.itemId);
    const units = it && it.unit !== 'pack' && h.units ? ' (' + fmtQty(h.units, it.unit) + ')' : '';
    return `<li><div class="grow"><div class="name">${storeTag(h.store)} ${esc(it ? it.name : 'Deleted item')}</div><div class="meta">${fmtDate(h.date)} · ${h.packs}×${esc(units)} ${money(h.price)}</div></div></li>`;
  }).join('')}</ul>`;
  html += `</div>`;

  html += `<div class="card"><h2>Backup</h2>
    <p class="muted">Your data lives on this phone. Save a backup file to move it to another phone or keep it safe.</p>
    <div class="row wrap"><button class="btn secondary" data-act="export">Save backup</button>
    <label class="btn secondary" style="cursor:pointer">Restore backup<input type="file" class="import-file" accept="application/json,.json" hidden></label></div></div>`;
  html += `<div class="card"><h2>How well is it doing?</h2>
    <p class="muted">Replays your trips from the last 6 months: what Shopping Day would have shown the morning of each trip, knowing only what you'd bought before it, against what you actually bought. Only regular items count. New trips are scored as you log them.</p>
    <div id="score-out">${ui.score ? scoreHtml(ui.score) : ''}</div>
    <button class="btn secondary" data-act="score">${ui.score ? 'Check again' : 'Check'}</button></div>`;
  html += `<div class="card"><h2>Order history</h2>
    <p class="muted">Load an order history file from Walmart, Sam's Club or Aldi. It adds purchases you don't have yet and keeps everything else on this phone.</p>
    <label class="btn secondary" style="cursor:pointer">Load order history<input type="file" class="import-file" accept="application/json,.json" hidden></label></div>`;
  return html;
}

const pct = x => x == null ? '–' : Math.round(x * 100) + '%';
function scoreHtml(sc) {
  if (!sc.trips.length) return `<p class="muted">No trips to score yet.</p>`;
  const rows = sc.trips.slice(-8).reverse().map(t => `<li><div class="grow"><div class="name">${fmtDate(t.date)}</div>
    <div class="meta">Caught ${t.caught} of ${t.regular} regular items${t.caughtMaybe > t.caught ? ` (${t.caughtMaybe} with Might need)` : ''} · ${t.extras} of ${t.rec} recommended not bought</div></div></li>`).join('');
  return `<div class="stat-row">
      <div class="stat"><span class="muted">Caught in Recommended</span><b>${pct(sc.caught)}</b></div>
      <div class="stat"><span class="muted">With Might need</span><b>${pct(sc.caughtMaybe)}</b></div>
      <div class="stat"><span class="muted">Extras a trip</span><b>${Math.round(sc.extrasPerTrip)}</b></div>
    </div>
    <p class="muted small">${sc.trips.length} trips. About ${Math.round(sc.regularPerTrip)} regular items bought a trip; Recommended listed about ${Math.round(sc.recPerTrip)}.</p>
    <ul class="list">${rows}</ul>`;
}

// ---------- dialogs ----------
function openDialog(html) {
  const dlg = $('#dlg');
  dlg.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  return dlg;
}
const closeDialog = () => $('#dlg').close();
const unitSelect = (name, cur) => `<select name="${name}">${UNITS.map(u => `<option value="${u}" ${u === cur ? 'selected' : ''}>${u}</option>`).join('')}</select>`;
const storeSelect = (name, cur) => `<select name="${name}">${STORE_IDS.map(s => `<option value="${s}" ${cur === s ? 'selected' : ''}>${STORES[s].name}</option>`).join('')}</select>`;

function productFields(p, idx, unit) {
  return `<fieldset class="prod" data-idx="${idx}">
    <div class="row between"><span>${storeTag(p.store)} <span class="small">${esc(p.name)}</span></span>
      ${idx === 'new' ? '' : `<span class="row" style="gap:12px;white-space:nowrap;flex:none"><button type="button" class="link small" data-act="split-product" data-idx="${idx}" title="Make this product an item of its own">Move out</button><button type="button" class="link small" data-act="drop-product" data-idx="${idx}">Delete</button></span>`}</div>
    <div class="row">
      <label class="field" style="flex:1">Store${storeSelect('store', p.store)}</label>
      <label class="field" style="flex:1">One pack holds (<span class="unit-word">${esc(unit)}</span>)<input type="number" step="0.01" min="0.01" name="packQty" value="${p.packQty}"></label>
    </div>
    <label class="field">Pack type (case, flat, carton…)<input type="text" name="packName" value="${esc(p.packName ?? '')}" placeholder="optional"></label>
    <label class="field">Product name<input type="text" name="pname" value="${esc(p.name)}"></label>
    <div class="row">
      <label class="field" style="flex:1">Price per pack ($)<input type="number" step="0.01" name="price" value="${p.price ?? ''}"></label>
      <label class="field" style="flex:1">Barcode<input type="text" inputmode="numeric" name="upc" value="${esc(p.upc ?? '')}"></label>
    </div>
    <label class="field">Product link (optional)<input type="text" name="link" value="${esc(p.link ?? '')}"></label>
  </fieldset>`;
}

function editItemDialog(item, opts = {}) {
  const isNew = !item;
  const blankProduct = () => ({ id: 'p' + uid(), store: opts.store || 'walmart', name: opts.name || '', upc: opts.upc || null, link: null, packQty: 1, price: null, timesBought: 0, lastBought: null, lastPacks: 1, usualPacks: 1, intervalDays: null });
  item = item || { id: 'i' + uid(), name: opts.name || '', unit: 'pack', products: [blankProduct()], rate: null, intervalDays: null };
  const dropped = new Set();
  const rate = usageRate(item);
  const dlg = openDialog(`<form method="dialog" id="item-form">
    <h2>${isNew ? 'New item' : 'Edit item'}</h2>
    <label class="field">Item (what you use up, any brand)<input type="text" name="name" value="${esc(item.name)}" required></label>
    <div class="row">
      <label class="field" style="flex:1">Measured in${unitSelect('unit', item.unit)}</label>
      <label class="field" style="flex:1">Use per week<input type="number" step="0.1" min="0" name="perWeek" value="${rate ? round1(rate * 7) : ''}" placeholder="learned"></label>
    </div>
    <label class="field">Suggest it<select name="suggest">
      <option value="" ${!item.suggest ? 'selected' : ''}>Automatically (${esc(TIER_WORDS[tierInfo({ ...item, suggest: null }).tier])} now)</option>
      <option value="always" ${item.suggest === 'always' ? 'selected' : ''}>Always, when it's due</option>
      <option value="never" ${item.suggest === 'never' ? 'selected' : ''}>Never</option></select></label>
    <h3>Products</h3>
    <p class="muted small">The exact thing you buy at each store. The pack size is how the app turns a scan into an amount.</p>
    <div id="prod-list">${item.products.map((p, k) => productFields(p, k, item.unit)).join('')}</div>
    ${isNew ? '' : `<div class="row wrap"><button type="button" class="link" data-act="combine-pick" data-id="${item.id}">Combine with another item…</button></div>`}
    ${opts.logPurchase ? `<label class="row small" style="margin:10px 0"><input type="checkbox" name="log" checked> Log as bought today</label>` : ''}
    <div class="row between" style="margin-top:10px">
      ${isNew ? '<span></span>' : `<button type="button" class="btn danger" data-act="delete-item" data-id="${item.id}">Delete</button>`}
      <div class="row"><button type="button" class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn" value="save">Save</button></div>
    </div></form>`);
  const form = $('#item-form', dlg);
  form.querySelector('[name=unit]').addEventListener('change', e => form.querySelectorAll('.unit-word').forEach(s => { s.textContent = e.target.value; }));
  form.addEventListener('click', e => {
    const sp = e.target.closest('[data-act="split-product"]');
    if (sp) {
      e.stopPropagation();
      if (isNew) return;
      if (item.products.length <= 1) return toast('This is the only product in this item');
      const moved = splitProduct(item, item.products[Number(sp.dataset.idx)]);
      save(); render(); editItemDialog(item);
      toast(`Moved "${moved.name}" to its own item`);
      return;
    }
    const b = e.target.closest('[data-act="drop-product"]');
    if (!b) return;
    e.stopPropagation();
    if (item.products.length - dropped.size <= 1) return toast('An item needs at least one product');
    dropped.add(Number(b.dataset.idx)); b.closest('fieldset').remove();
  });
  form.addEventListener('submit', () => {
    const f = new FormData(form);
    item.name = f.get('name').trim();
    item.unit = f.get('unit');
    item.suggest = f.get('suggest') || null;
    for (const fs of form.querySelectorAll('fieldset.prod')) {
      const p = item.products[Number(fs.dataset.idx)];
      const v = n => fs.querySelector(`[name=${n}]`).value.trim();
      p.store = v('store'); p.name = v('pname') || item.name;
      p.packQty = Number(v('packQty')) || 1;
      p.packName = v('packName') || null;
      p.price = v('price') ? Number(v('price')) : null;
      p.upc = v('upc') || null; p.link = v('link') || null;
    }
    item.products = item.products.filter((_, k) => !dropped.has(k));
    for (const h of state.history) if (h.itemId === item.id) { const p = item.products.find(x => x.id === h.productId); if (p) h.units = h.packs * p.packQty; }
    const pw = f.get('perWeek');
    const oldWeek = rate ? round1(rate * 7) : null;
    if (pw !== '' && Number(pw) !== oldWeek) item.rate = Number(pw) / 7 || null;
    if (isNew) state.items.push(item);
    if (f.get('log')) recordPurchase(item, item.products[0], 1, item.products[0].price, todayStr(), 'scan');
    save(); render(); toast(isNew ? 'Item added' : 'Saved');
    if (opts.onSave) opts.onSave(item);
  });
}

// Take one product out of an item and make it an item of its own (undoes part of a combine).
// Its purchases go with it, and the two items won't be suggested for combining again.
function splitProduct(item, product) {
  const own = { id: 'i' + uid(), name: product.name, unit: item.unit, products: [product], rate: null, intervalDays: null };
  if (item.rate) {
    const share = product.intervalDays ? (product.usualPacks || 1) * product.packQty / product.intervalDays : 0;
    item.rate = item.rate - share > 0 ? item.rate - share : null;
  }
  if (item.intervalDays && product.intervalDays) {
    const inv = 1 / item.intervalDays - 1 / product.intervalDays;
    item.intervalDays = inv > 0 ? Math.round(1 / inv) : null;
  }
  item.products = item.products.filter(p => p !== product);
  for (const h of state.history) if (h.productId === product.id) h.itemId = own.id;
  state.items.push(own);
  state.notSame = [...(state.notSame || []), [item.id, own.id].sort().join('|')];
  _hist = null;
  return own;
}

// Merge item b into item a: products move over, usage adds up (they were counted separately).
function combineItems(a, b) {
  if (a.unit === 'pack' && b.unit !== 'pack') a.unit = b.unit;
  const ra = seedRate(a), rb = seedRate(b);
  const ga = seedGap(a), gb = seedGap(b);
  a.products.push(...b.products);
  a.rate = ra || rb ? (ra || 0) + (rb || 0) : null;
  a.intervalDays = ga && gb ? Math.round(1 / (1 / ga + 1 / gb)) : Math.round(ga || gb) || null;
  for (const h of state.history) if (h.itemId === b.id) { h.itemId = a.id; const p = a.products.find(x => x.id === h.productId); if (p) h.units = h.packs * p.packQty; }
  if (state.draft?.skipped?.[b.id]) delete state.draft.skipped[b.id];
  state.items = state.items.filter(i => i !== b);
  _hist = null;
}

function combineDialog(a, b) {
  const all = [...a.products, ...b.products];
  const unit = a.unit !== 'pack' ? a.unit : b.unit;
  openDialog(`<form method="dialog" id="combine-form">
    <h2>Combine into one item</h2>
    <label class="field">Name<input type="text" name="name" value="${esc(a.name.length <= b.name.length ? a.name : b.name)}"></label>
    <label class="field">Measured in${unitSelect('unit', unit)}</label>
    <p class="muted small">How much does one pack of each hold, and what kind of pack is it? For eggs in dozens: an 18-count carton is 1.5, a 30-egg flat is 2.5, a 15-dozen case is 15.</p>
    <ul class="list">${all.map((p, k) => `<li><div class="grow"><div class="name">${storeTag(p.store)} ${esc(p.name)}</div></div>
      <input type="number" class="qty" step="0.01" min="0.01" name="pq${k}" value="${p.packQty}" aria-label="Pack holds">
      <input type="text" class="ptype" name="pt${k}" value="${esc(p.packName ?? '')}" placeholder="case, flat…" aria-label="Pack type"></li>`).join('')}</ul>
    <div class="row between" style="margin-top:10px"><button type="button" class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn" value="ok">Combine</button></div>
  </form>`);
  $('#combine-form').addEventListener('submit', e => {
    const f = new FormData(e.target);
    all.forEach((p, k) => { p.packQty = Number(f.get('pq' + k)) || 1; p.packName = String(f.get('pt' + k) || '').trim() || null; });
    a.unit = b.unit = f.get('unit');
    a.rate = b.rate = null; a.intervalDays = b.intervalDays = null; // rework from the new pack sizes
    combineItems(a, b);
    a.name = f.get('name').trim() || a.name;
    save(); render(); toast('Combined');
  });
}

function combinePickDialog(a) {
  openDialog(`<h2>Combine "${esc(a.name)}" with…</h2>
    <input type="search" id="combine-search" placeholder="Search your items" autocomplete="off">
    <ul class="list" id="combine-results"></ul>
    <div class="row" style="margin-top:10px"><button class="btn secondary" data-act="close-dlg">Cancel</button></div>`);
  const box = $('#combine-results');
  const show = q => {
    const ql = q.toLowerCase();
    const found = (q ? state.items.filter(i => i !== a && i.name.toLowerCase().includes(ql)) : bestMatches(a.name, 8).filter(i => i !== a)).slice(0, 10);
    box.innerHTML = found.map(i => `<li><div class="grow">${[...new Set(i.products.map(p => p.store))].map(storeTag).join(' ')} ${esc(i.name)}</div><button class="link" data-act="combine" data-a="${a.id}" data-b="${i.id}">Pick</button></li>`).join('') || '<li class="muted">No match</li>';
  };
  $('#combine-search').addEventListener('input', e => show(e.target.value.trim()));
  show('');
}

// Tap an item: choose the pack, then how many, then add it to the shopping list.
// Choose one or more products of an item, each with its own quantity (e.g. three kinds of bread).
function pickDialog(item) {
  const need = needUnits(item);
  const prods = productsNewestFirst(item);
  const lines = state.draft?.lines || {};
  const onList = prods.some(p => lines[p.id]);
  const one = prods.length === 1;
  const dlg = openDialog(`<h2>${esc(item.name)}</h2>
    <p class="muted">You need about ${esc(fmtQty(need, item.unit))}. ${one ? 'How many?' : 'Check each one you want and set how many.'}</p>
    <ul class="list pick-list" id="pick-opts">${prods.map(p => {
      const on = one || !!lines[p.id];
      const q = lines[p.id] || (p === prods[0] ? packsFor(p, need) : 1);
      return `<li class="pick-row${on ? ' on' : ''}" data-pid="${p.id}">
        <label class="pick-check"><input type="checkbox" ${on ? 'checked' : ''} aria-label="Get ${esc(p.name)}">
          <span class="grow"><span class="row between"><span>${storeTag(p.store)} <b>${esc(packLabel(item, p))}</b></span><span>${money(p.price)}</span></span>
          <span class="opt-name">${esc(p.name)}</span>
          <span class="opt-meta">${p.lastBought ? 'last bought ' + fmtDate(p.lastBought) : 'not bought yet'}</span></span></label>
        <div class="row pick-qty"><button type="button" class="step" data-step="-1" aria-label="One less">−</button>
          <input type="number" class="qty" min="1" value="${q}" aria-label="How many">
          <button type="button" class="step" data-step="1" aria-label="One more">+</button></div>
      </li>`;
    }).join('')}</ul>
    <p class="muted small" id="pick-total"></p>
    <div class="row between"><button type="button" class="btn secondary" data-act="close-dlg">Cancel</button><button type="button" class="btn" id="pick-add">${onList ? 'Update list' : 'Add to list'}</button></div>`);
  const rows = [...dlg.querySelectorAll('.pick-row')];
  const chosen = () => rows.filter(r => r.querySelector('input[type=checkbox]').checked).map(r => ({ p: prods.find(x => x.id === r.dataset.pid), qty: Math.max(1, Number(r.querySelector('.qty').value) || 1) }));
  const paint = () => {
    rows.forEach(r => r.classList.toggle('on', r.querySelector('input[type=checkbox]').checked));
    const c = chosen();
    const units = c.reduce((s, x) => s + x.qty * x.p.packQty, 0);
    const cost = c.reduce((s, x) => s + (x.p.price || 0) * x.qty, 0);
    $('#pick-total', dlg).textContent = c.length
      ? `${c.length} product${c.length === 1 ? '' : 's'}${item.unit === 'pack' ? '' : ' · ' + fmtQty(units, item.unit)}${cost ? ' · about ' + money(cost) : ''}`
      : (onList ? 'Nothing checked: this item comes off the list.' : 'Nothing checked yet.');
  };
  for (const r of rows) {
    const box = r.querySelector('input[type=checkbox]'), q = r.querySelector('.qty');
    box.addEventListener('change', paint);
    q.addEventListener('input', () => { box.checked = true; paint(); });
    r.querySelectorAll('[data-step]').forEach(b => b.addEventListener('click', () => { q.value = Math.max(1, (Number(q.value) || 1) + Number(b.dataset.step)); box.checked = true; paint(); }));
  }
  $('#pick-add', dlg).addEventListener('click', () => {
    const c = chosen();
    if (!c.length && !onList) return toast('Check at least one product');
    const d = ensureDraft();
    for (const p of prods) delete d.lines[p.id];
    for (const x of c) d.lines[x.p.id] = x.qty;
    save(); closeDialog(); render();
    toast(c.length ? `${item.name}: ${c.length} product${c.length === 1 ? '' : 's'} on the list` : `${item.name} taken off the list`);
  });
  paint();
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
    const opts = m.flatMap((it, k) => productsNewestFirst(it).map((p, j) => `<option value="${p.id}" ${k === 0 && j === 0 ? 'selected' : ''}>${esc(STORES[p.store].short)}: ${esc(p.name)}</option>`)).join('');
    return `<li><div class="grow"><div class="name">${esc(line)}</div>
      <select data-line="${idx}" data-text="${esc(line)}">${opts}<option value="" ${m.length ? '' : 'selected'}>New item…</option><option value="skip">Skip</option></select></div></li>`;
  }).join('');
  openDialog(`<h2>Check the matches</h2>
    <p class="muted">Pick the right product for each line. "New item" adds it.</p>
    <ul class="list" id="paste-rows">${rows}</ul>
    <label class="field">Store for new items${storeSelect('paste-store', 'walmart').replace('name="paste-store"', 'id="paste-store"')}</label>
    <div class="row between"><button class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn" data-act="paste-apply">Add to list</button></div>`);
}

function readyDialog(trip) {
  const text = cartText(trip);
  openDialog(`<h2>List ready</h2>
    <p class="muted">Copy this and paste it to Claude, and ask it to load the carts. Claude adds the items but won't check out.</p>
    <pre class="listout" id="trip-text">${esc(text)}</pre>
    <div class="row wrap between">
      <button class="btn secondary" data-act="close-dlg">Close</button>
      <div class="row"><button class="btn secondary" data-act="share-trip">Share</button><button class="btn" data-act="copy-trip">Copy</button></div>
    </div>`);
}

function cartText(trip) {
  let out = `Please load these into my carts (don't check out):\n`;
  for (const sid of STORE_IDS) {
    const ls = trip.lines.map(l => ({ ...findProduct(l.productId), packs: l.packs })).filter(x => x.product && x.product.store === sid);
    if (!ls.length) continue;
    out += `\n${STORES[sid].name} (${ls.length} items)\n`;
    for (const { product, packs } of ls) out += `- ${packs} x ${product.name}${product.link ? ' ' + product.link : ''}${product.upc ? ' [UPC ' + product.upc + ']' : ''}\n`;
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
  const found = productByUpc(code);
  const trip = openTrip();
  const today = todayStr();

  if (found && trip) {
    const line = trip.lines.find(l => l.productId === found.product.id && !l.received);
    if (line) {
      line.received = true;
      recordPurchase(found.item, found.product, line.packs, found.product.price, today, 'delivery');
      finishTripIfDone(trip);
      save(); render();
      toast(`Checked off: ${found.item.name} (${fmtQty(line.packs * found.product.packQty, found.item.unit)})`);
      return;
    }
  }
  if (found) {
    const { item, product } = found;
    openDialog(`<h2>${esc(item.name)}</h2><p class="muted">${storeTag(product.store)} ${esc(product.name)} · ${esc(fmtQty(product.packQty, item.unit))} a pack · ${money(product.price)}</p>
      <label class="field">How many packs<input type="number" id="log-packs" min="1" value="1"></label>
      <div class="row wrap">
        <button class="btn" data-act="log-today" data-pid="${product.id}">Log as bought today</button>
        <button class="btn secondary" data-act="pick" data-pid="${product.id}" data-packs="${packsFor(product, needUnits(item))}">Add to shopping list</button>
        <button class="btn secondary" data-act="close-dlg">Cancel</button>
      </div>`);
    return;
  }
  if (status) status.textContent = `Looking up ${code}…`;
  const name = await lookupProductName(code);
  if (status) status.textContent = '';
  if (trip) {
    // maybe a product on the order that has no barcode yet: let the person link it
    const unlinked = trip.lines.filter(l => !l.received).map(l => findProduct(l.productId)).filter(f => f && !f.product.upc);
    if (unlinked.length) {
      openDialog(`<h2>New barcode</h2><p class="muted">${esc(name || code)}. Is it one of these from the order?</p>
        <ul class="list">${unlinked.map(f => `<li><div class="grow">${storeTag(f.product.store)} ${esc(f.product.name)}</div><button class="link" data-act="link-upc" data-pid="${f.product.id}" data-upc="${esc(code)}">This one</button></li>`).join('')}</ul>
        <div class="row between" style="margin-top:10px"><button class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn secondary" data-act="new-from-code" data-upc="${esc(code)}" data-name="${esc(name)}">Something else</button></div>`);
      return;
    }
  }
  unknownCodeDialog(code, name);
}

// A barcode the app hasn't seen: a new product of an item you already have, or a new item.
function unknownCodeDialog(code, name) {
  const guesses = name ? bestMatches(name, 5) : [];
  openDialog(`<h2>New barcode</h2><p class="muted">${esc(name || code)}</p>
    <p class="small">Is it a different size or store of something you already buy?</p>
    <input type="search" id="attach-search" placeholder="Search your items" autocomplete="off">
    <ul class="list" id="attach-results">${attachRows(guesses, code, name)}</ul>
    <div class="row between" style="margin-top:10px"><button class="btn secondary" data-act="close-dlg">Cancel</button>
      <button class="btn" data-act="new-from-code" data-upc="${esc(code)}" data-name="${esc(name)}">New item</button></div>`);
  $('#attach-search').addEventListener('input', e => {
    const q = e.target.value.trim().toLowerCase();
    $('#attach-results').innerHTML = attachRows(q ? state.items.filter(i => i.name.toLowerCase().includes(q)).slice(0, 8) : guesses, code, name);
  });
}
const attachRows = (items, code, name) => items.map(i => `<li><div class="grow">${[...new Set(i.products.map(p => p.store))].map(storeTag).join(' ')} ${esc(i.name)}</div>
  <button class="link" data-act="attach-code" data-id="${i.id}" data-upc="${esc(code)}" data-name="${esc(name)}">Add here</button></li>`).join('');

function attachProductDialog(item, code, name) {
  const p = { id: 'p' + uid(), store: 'walmart', name: name || item.name, upc: code, link: null, packQty: 1, price: null, timesBought: 0, lastBought: null, lastPacks: 1, usualPacks: 1, intervalDays: null };
  openDialog(`<form method="dialog" id="attach-form"><h2>New product for ${esc(item.name)}</h2>
    ${productFields(p, 'new', item.unit)}
    <label class="row small" style="margin:10px 0"><input type="checkbox" name="log" checked> Log as bought today</label>
    <label class="field">How many packs<input type="number" name="packs" min="1" value="1"></label>
    <div class="row between"><button type="button" class="btn secondary" data-act="close-dlg">Cancel</button><button class="btn" value="ok">Save</button></div></form>`);
  $('#attach-form').addEventListener('submit', e => {
    const fs = e.target.querySelector('fieldset');
    const v = n => fs.querySelector(`[name=${n}]`).value.trim();
    p.store = v('store'); p.name = v('pname') || item.name; p.packQty = Number(v('packQty')) || 1; p.packName = v('packName') || null;
    p.price = v('price') ? Number(v('price')) : null; p.upc = v('upc') || code; p.link = v('link') || null;
    item.products.push(p);
    const f = new FormData(e.target);
    if (f.get('log')) recordPurchase(item, p, Number(f.get('packs')) || 1, p.price, todayStr(), 'scan');
    save(); render(); toast(`Added to ${item.name}`);
  });
}

function finishTripIfDone(trip) {
  if (trip.lines.every(l => l.received)) { trip.status = 'received'; toast('Order fully received'); }
}

function addLine(pid, packs) {
  const d = ensureDraft();
  d.lines[pid] = Math.max(1, Number(packs) || 1);
  save(); if ($('#dlg').open) closeDialog(); render();
  const f = findProduct(pid);
  toast(f ? `Added: ${f.item.name} at ${STORES[f.product.store].short}` : 'Added');
}

// ---------- events ----------
document.addEventListener('click', async e => {
  const nav = e.target.closest('.tabbar button');
  if (nav) return setScreen(nav.dataset.screen);
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act, id = el.dataset.id, pid = el.dataset.pid;
  const today = todayStr();

  switch (act) {
    case 'pick': addLine(pid, el.dataset.packs); break;
    case 'pick-item': pickDialog(itemById(id)); break;
    case 'skip-item': ensureDraft().skipped[id] = true; noteSkip(itemById(id)); save(); render(); break;
    case 'unskip': if (state.draft) state.draft.skipped = {}; save(); render(); break;
    case 'paste': pasteDialog(); break;
    case 'paste-match': { const t = $('#paste-text').value; if (t.trim()) pasteResultsDialog(t); break; }
    case 'paste-apply': {
      const d = ensureDraft();
      const newStore = $('#paste-store').value;
      let n = 0;
      for (const sel of document.querySelectorAll('#paste-rows select')) {
        if (sel.value === 'skip') continue;
        let f = sel.value ? findProduct(sel.value) : null;
        if (!f) {
          const product = { id: 'p' + uid(), store: newStore, name: sel.dataset.text, upc: null, link: null, packQty: 1, price: null, timesBought: 0, lastBought: null, lastPacks: 1, usualPacks: 1, intervalDays: null };
          const item = { id: 'i' + uid(), name: sel.dataset.text, unit: 'pack', products: [product], rate: null, intervalDays: null };
          state.items.push(item); f = { item, product };
        }
        d.lines[f.product.id] = d.lines[f.product.id] || packsFor(f.product, needUnits(f.item)); n++;
      }
      save(); closeDialog(); setScreen('shop'); toast(`${n} items on the list`);
      break;
    }
    case 'clear-draft': if (confirm('Clear the shopping list and skipped items?')) { state.draft = null; save(); render(); } break;
    case 'remove-line': delete state.draft.lines[pid]; save(); render(); break;
    case 'ready': {
      const lines = Object.entries(state.draft.lines).filter(([, q]) => q > 0).map(([productId, packs]) => ({ productId, packs, received: false }));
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
      for (const l of trip.lines) if (!l.received) { const f = findProduct(l.productId); if (f) recordPurchase(f.item, f.product, l.packs, f.product.price, today, 'delivery'); l.received = true; }
      trip.status = 'received'; save(); render(); toast('Order logged to History');
      break;
    }
    case 'receive-line': {
      const trip = openTrip(); const l = trip.lines.find(x => x.productId === pid && !x.received);
      const f = findProduct(pid); l.received = true; recordPurchase(f.item, f.product, l.packs, f.product.price, today, 'delivery');
      finishTripIfDone(trip); save(); render();
      break;
    }
    case 'go-scan': setScreen('scan'); break;
    case 'score': {
      el.textContent = 'Checking…'; el.disabled = true;
      setTimeout(() => { ui.score = replayTrips({ months: 6 }); render(); }, 30);
      break;
    }
    case 'start-cam': startCamera(); break;
    case 'stop-cam': stopCamera(); $('#scan-status').textContent = ''; break;
    case 'manual-upc': { const v = $('#manual-upc').value.trim(); if (v) handleCode(v); break; }
    case 'log-today': {
      const f = findProduct(pid); const packs = Number($('#log-packs')?.value) || 1;
      recordPurchase(f.item, f.product, packs, f.product.price, today, 'scan'); save(); closeDialog(); render();
      toast(`Logged ${fmtQty(packs * f.product.packQty, f.item.unit)} of ${f.item.name}`);
      break;
    }
    case 'link-upc': {
      const f = findProduct(pid); f.product.upc = el.dataset.upc;
      const trip = openTrip(); const l = trip.lines.find(x => x.productId === pid && !x.received);
      l.received = true; recordPurchase(f.item, f.product, l.packs, f.product.price, today, 'delivery'); finishTripIfDone(trip);
      save(); closeDialog(); render(); toast(`Barcode saved for ${f.product.name}`);
      break;
    }
    case 'new-from-code': closeDialog(); editItemDialog(null, { upc: el.dataset.upc, name: el.dataset.name, logPurchase: true }); break;
    case 'attach-code': attachProductDialog(itemById(id), el.dataset.upc, el.dataset.name); break;
    case 'combine': combineDialog(itemById(el.dataset.a), itemById(el.dataset.b)); break;
    case 'combine-pick': combinePickDialog(itemById(id)); break;
    case 'not-same': state.notSame = [...(state.notSame || []), el.dataset.key]; save(); render(); break;
    case 'filter-store': ui.itemStore = el.dataset.v; render(); break;
    case 'new-item': editItemDialog(null); break;
    case 'edit-item': editItemDialog(itemById(id)); break;
    case 'delete-item':
      if (confirm('Delete this item and all its products?')) {
        const it = itemById(id);
        state.items = state.items.filter(i => i.id !== id);
        if (state.draft) for (const p of it.products) delete state.draft.lines[p.id];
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
    found = found.sort((a, b) => timesBought(b) - timesBought(a)).slice(0, 8);
    box.innerHTML = found.map(i => `<li><div class="grow"><div class="name">${[...new Set(i.products.map(p => p.store))].map(storeTag).join(' ')} ${esc(i.name)}</div></div><button class="link" data-act="pick-item" data-id="${i.id}">Choose</button></li>`).join('')
      + `<li><div class="grow muted">Not here? Add "${esc(q)}" as a new item</div><button class="link" data-act="new-named" data-name="${esc(q)}">New</button></li>`;
  }
});

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act="new-named"]');
  if (el) editItemDialog(null, { name: el.dataset.name, onSave: it => { addLine(it.products[0].id, 1); } });
});

document.addEventListener('change', async e => {
  if (e.target.id === 'item-sort') { ui.itemSort = e.target.value; render(); }
  if (e.target.id === 'shop-every') {
    const v = Math.round(Number(e.target.value));
    if (v >= 3 && v <= 30) { state.settings = { ...(state.settings || {}), shopEvery: v }; save(); }
    render();
  }
  if (e.target.dataset.act === 'qty') {
    const q = Math.max(0, Number(e.target.value) || 0);
    if (q === 0) delete state.draft.lines[e.target.dataset.pid]; else state.draft.lines[e.target.dataset.pid] = q;
    save(); render();
  }
  if (e.target.classList.contains('import-file') && e.target.files[0]) {
    try {
      const raw = JSON.parse(await e.target.files[0].text());
      if (raw.kind === 'grocery-order-history') {
        const r = mergeOrderHistory(raw);
        save(); render();
        toast(`Added ${r.added} purchases${r.newItems ? `, ${r.newItems} new items` : ''}${r.newProducts ? `, ${r.newProducts} new products` : ''}`);
        e.target.value = '';
        return;
      }
      const data = importData(raw);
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
