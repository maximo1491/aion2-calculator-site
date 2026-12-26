import {
  PROFESSIONS, DEFAULT_SETTINGS, iconUrl, raceOf, worldMarketFor,
  buildContext, evaluate, craftTree, arbitrage, findListing, basisPrice, overridePrice, slowOnServer,
  estimateVolume, historyItemId, rowVolume, flipVolume, keepRate,
  makeScenario, buyPrice, evaluateSupply, supplyDemand, trainingPlan, trainingOptions,
  gatherPlan, gatherPlaces, GATHER_CAP, GATHER_SAMPLE, GATHER_SKILL,
} from './engine.js?v=0d4532c511';

const REGIONS = { nae: 'NA East', naw: 'NA West', eu: 'Europe', la: 'Latin America', as: 'Asia' };
const FACTIONS = { 1: 'Elyos', 2: 'Asmodian' };
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const state = {
  servers: [], recipes: null, items: null, npc: null,
  server: null, world: null,
  ctx: null, rows: [], scen: null, flips: [],
  settings: loadSettings(),
  ovr: loadOverrides(),
  prof: 'all',
  tab: 'craft',
  sort: { craft: { key: 'profit', dir: -1 }, flip: { key: 'profit', dir: -1 }, supply: { key: 'kinahPerAp', dir: 1 }, gather: { key: 'perGather', dir: -1 } },
  supplyRaw: null, supplyRace: null, supplyRows: [], supplyDemand: new Map(), supplyAt: null,
  mine: loadMine(), supOpen: new Set(),
  train: loadTrain(), mastery: null,
  gather: loadGather(), gatherData: null, gatherOpen: new Set(),
  open: new Set(),
  fetchedAt: null,
};

// ---------- helpers ----------
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('a2cc-settings')) ?? {};
    // v2: world market fee corrected from 10% to 20%.
    if ((s.version ?? 1) < 2) delete s.worldFee;
    return { ...DEFAULT_SETTINGS, ...s, version: 2, mastery: { ...DEFAULT_SETTINGS.mastery, ...(s.mastery ?? {}) } };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}
const saveSettings = () => {
  const { overrides, ...rest } = state.settings; // overrides are stored per market below
  localStorage.setItem('a2cc-settings', JSON.stringify(rest));
};

// Supply requests you've ticked as currently offered to you (ids).
const MINE_KEY = 'a2cc-supply-mine';
function loadMine() {
  try {
    return new Set(JSON.parse(localStorage.getItem(MINE_KEY)) ?? []);
  } catch {
    return new Set();
  }
}
const saveMine = () => { try { localStorage.setItem(MINE_KEY, JSON.stringify([...state.mine])); } catch {} };

// Training tab choices, plus XP per craft you've entered: { [recipeId]: xp }.
const TRAIN_KEY = 'a2cc-training';
function loadTrain() {
  const base = { prof: 'cooking', from: 1, to: 50, sell: true, sellDays: 7, bulk: true, measuredOnly: false, xp: {} };
  try {
    return { ...base, ...JSON.parse(localStorage.getItem(TRAIN_KEY)) };
  } catch {
    return base;
  }
}
const saveTrain = () => { try { localStorage.setItem(TRAIN_KEY, JSON.stringify(state.train)); } catch {} };

// Gathering tab: pace, skill levels per material family and your own results.
const GATHER_KEY = 'a2cc-gathering';
function loadGather() {
  const base = { perDay: GATHER_CAP, perHour: 200, pace: {}, skills: {}, counts: [0, 0, 0, 0], only: '' };
  try {
    return { ...base, ...JSON.parse(localStorage.getItem(GATHER_KEY)) };
  } catch {
    return base;
  }
}
const saveGather = () => { try { localStorage.setItem(GATHER_KEY, JSON.stringify(state.gather)); } catch {} };

// Your own prices: { [marketServerId]: { [itemId]: price } }, so an edit on
// Fafnir's market doesn't leak into another server's.
const OVR_KEY = 'a2cc-overrides';
function loadOverrides() {
  try {
    return JSON.parse(localStorage.getItem(OVR_KEY)) ?? {};
  } catch {
    return {};
  }
}
const marketSid = (m) => (m === 'server' ? state.server?.serverId : state.world?.serverId);
function applyOverrides() {
  state.settings.overrides = {
    server: state.ovr[marketSid('server')] ?? {},
    world: state.ovr[marketSid('world')] ?? {},
  };
}
function setOverride(market, id, price) {
  const sid = marketSid(market);
  if (sid == null) return;
  const m = (state.ovr[sid] ??= {});
  if (price > 0) m[id] = Math.round(price);
  else delete m[id];
  if (!Object.keys(m).length) delete state.ovr[sid];
  try { localStorage.setItem(OVR_KEY, JSON.stringify(state.ovr)); } catch { /* private mode */ }
  recompute();
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => (n == null || !Number.isFinite(n) ? '—' : Math.round(n).toLocaleString('en-US'));
const signed = (n) => (n == null || !Number.isFinite(n) ? '—' : (n > 0 ? '+' : '') + fmt(n));
const pct = (n, d = 0) => (n == null || !Number.isFinite(n) ? '—' : (n > 0 ? '+' : '') + (n * 100).toFixed(d) + '%');
const cls = (n) => (n == null || !Number.isFinite(n) ? 'dim' : n > 0 ? 'pos' : n < 0 ? 'neg' : 'dim');
const ago = (iso) => {
  if (!iso) return '';
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const badge = (src) => {
  const label = { server: 'Server', world: 'World', npc: 'NPC', craft: 'Craft', morph: 'Morph', keep: 'Keep (bound)' }[src] ?? src;
  return `<span class="badge b-${src}">${label}</span>`;
};
const itemCell = (icon, name, grade, meta = '') => `
  <div class="item">
    ${icon ? `<img loading="lazy" src="${esc(iconUrl(icon))}" class="g${grade ?? 11}" alt="" onerror="this.style.visibility='hidden'">` : '<span class="noicon"></span>'}
    <div><div class="nm g${grade ?? 11}">${esc(name)}</div>${meta ? `<div class="meta">${meta}</div>` : ''}</div>
  </div>`;

// Hosted (static) mode: data files published beside the page by the hourly
// GitHub Action. Local mode: the caching proxy in server.js.
const STATIC = { on: false, meta: null };
async function detectStatic(bust = false) {
  try {
    const r = await fetch('data/meta.json' + (bust ? '?t=' + Date.now() : ''), { cache: 'no-cache' });
    if (r.ok) Object.assign(STATIC, { on: true, meta: await r.json() });
  } catch { /* local mode */ }
}
function staticFile(path) {
  const [kind, id] = path.split('/');
  return kind === 'listings' || kind === 'volume' ? `data/${kind}-${id}.json` : `data/${kind}.json`;
}

async function api(path, fresh = false) {
  if (STATIC.on) {
    const v = encodeURIComponent(STATIC.meta.generatedAt); // new files every run
    const res = await fetch(staticFile(path) + '?v=' + v);
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return { data: await res.json(), fetchedAt: STATIC.meta.pricesAt, upstreamErr: null };
  }
  const res = await fetch('/api/' + path + (fresh ? '?fresh=1' : ''));
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  const fetchedAt = res.headers.get('X-Fetched-At');
  const upstreamErr = res.headers.get('X-Upstream-Error');
  return { data: await res.json(), fetchedAt, upstreamErr };
}

function setStatus(msg, err = false) {
  const el = $('#status');
  el.textContent = msg;
  el.classList.toggle('err', err);
}

// ---------- server pickers ----------
function fillRegions() {
  const regions = [...new Set(state.servers.filter((s) => !s.world).map((s) => s.region))];
  $('#region').innerHTML = regions.map((r) => `<option value="${r}">${REGIONS[r] ?? r.toUpperCase()}</option>`).join('');
}
function fillServers() {
  const region = $('#region').value;
  const race = Number($('#faction').value);
  const list = state.servers.filter((s) => !s.world && s.region === region && s.race === race);
  $('#server').innerHTML = list.map((s) => `<option value="${s.serverId}">${esc(s.name)}</option>`).join('');
}
function selectServer(id) {
  const s = state.servers.find((x) => x.serverId === Number(id) && !x.world);
  if (!s) return false;
  $('#region').value = s.region;
  $('#faction').value = String(s.race);
  fillServers();
  $('#server').value = String(s.serverId);
  return true;
}

// ---------- data ----------
async function loadStatic() {
  setStatus('Loading recipes and item data…');
  const [servers, recipes, items, npc] = await Promise.all([api('servers'), api('recipes'), api('items'), api('npc')]);
  state.servers = servers.data;
  state.recipes = recipes.data;
  state.items = items.data;
  state.npc = npc.data;
  // Gathering nodes: a fixed file that ships with the page.
  try {
    const r = await fetch('gathering.json' + (STATIC.on ? '?v=' + encodeURIComponent(STATIC.meta.generatedAt) : ''), { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    state.gatherData = await r.json();
  } catch (e) { state.gatherError = e.message; }
  // XP needed per mastery level; only the Training tab uses it.
  api('mastery').then(({ data }) => {
    state.mastery = data.filter((x) => x.track === 'crafting').map((x) => ({ level: x.level, exp: x.exp }));
  }).catch((e) => { state.masteryError = e.message; }).finally(() => renderTrain());
}

async function loadMarkets(fresh = false) {
  const server = state.servers.find((s) => s.serverId === Number($('#server').value));
  const world = worldMarketFor(state.servers, server);
  state.server = server;
  state.world = world;
  $('#worldChip').textContent = world
    ? `World market: ${REGIONS[world.region] ?? world.region} · ${FACTIONS[world.race]}`
    : 'No world market found';
  writeUrl();
  setStatus(`Loading ${server.name} and world market prices…`);
  $('#refresh').disabled = true;
  try {
    const [sl, wl] = await Promise.all([
      api('listings/' + server.serverId, fresh),
      world ? api('listings/' + world.serverId, fresh) : Promise.resolve({ data: [] }),
    ]);
    state.ctx = buildContext({
      recipes: state.recipes, items: state.items, npc: state.npc,
      serverListings: sl.data, worldListings: wl.data,
    });
    state.fetchedAt = sl.fetchedAt;
    const newest = [...sl.data, ...wl.data].reduce((m, l) => (l.updatedAt > m ? l.updatedAt : m), '');
    const warn = sl.upstreamErr || wl.upstreamErr ? ' · questlog unreachable, showing cached prices' : '';
    state.baseStatus = `${server.name}: ${sl.data.length} items listed · World market: ${wl.data.length} items listed · prices fetched ${ago(sl.fetchedAt)}${STATIC.on ? ' (updates hourly)' : ''}, newest listing data ${ago(newest)}${warn}`;
    setStatus(state.baseStatus, !!warn);
    recompute();
    loadVolumes();
    loadSupply();
  } catch (e) {
    setStatus('Could not load market data: ' + e.message, true);
  } finally {
    $('#refresh').disabled = false;
  }
}

// Sales volume: fetch hourly listing history for the products we'd sell and
// the profitable flips, in batches, re-rendering as estimates arrive.
let volumeToken = 0;
let renderQueued = false;
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    reprice(); // which market to sell on depends on sales there
    renderCraft();
    renderFlips();
    renderTrain();
    renderGather();
  });
}
async function loadVolumes() {
  const token = ++volumeToken;
  const ctx = state.ctx;
  state.volumeDone = false;
  if (STATIC.on) {
    // Estimates are precomputed per market by the hourly job.
    for (const [m, sid] of [['server', state.server.serverId], ['world', state.world?.serverId]]) {
      if (sid == null) continue;
      try {
        const { data } = await api('volume/' + sid);
        if (token !== volumeToken) return;
        for (const [id, v] of Object.entries(data)) ctx.volume[m].set(id, v);
      } catch { /* no estimates yet */ }
    }
    state.volumeDone = true;
    queueRender();
    const vm = STATIC.meta.volume;
    setStatus(`${state.baseStatus} · sales volume from 7 days of hourly listings${vm?.pending ? ` (still filling in: ${vm.have} of ${vm.wanted} estimated)` : ''}`);
    return;
  }
  const want = { server: new Set(), world: new Set() };
  for (const r of state.rows) {
    if (r.bound || !r.best.complete) continue;
    for (const m of ['server', 'world']) {
      for (const p of [r.product, r.combo]) {
        const id = p && historyItemId(ctx, m, p.id);
        if (id != null) want[m].add(String(id));
      }
    }
  }
  for (const f of state.flips) if (f.profit > 0) for (const m of ['server', 'world']) want[m].add(String(f.id));
  for (const mat of state.gatherData?.materials ?? []) {
    for (const t of mat.tiers) {
      for (const m of ['server', 'world']) {
        const id = historyItemId(ctx, m, t.id);
        if (id != null) want[m].add(String(id));
      }
    }
  }
  const jobs = [];
  for (const m of ['server', 'world']) {
    const sid = m === 'server' ? state.server.serverId : state.world?.serverId;
    if (sid == null) continue;
    const ids = [...want[m]].filter((id) => !ctx.volume[m].has(id));
    for (let i = 0; i < ids.length; i += 40) jobs.push({ m, sid, ids: ids.slice(i, i + 40) });
  }
  const total = jobs.reduce((n, j) => n + j.ids.length, 0);
  let done = 0;
  for (const job of jobs) {
    if (token !== volumeToken) return; // server changed
    setStatus(`${state.baseStatus} · estimating sales volume ${done}/${total}…`);
    try {
      const { data } = await api(`volume/${job.sid}?items=${job.ids.join(',')}`);
      if (token !== volumeToken) return;
      for (const [id, points] of Object.entries(data)) ctx.volume[job.m].set(id, estimateVolume(points));
    } catch {
      /* keep going; missing estimates show as "…" */
    }
    done += job.ids.length;
    queueRender();
  }
  if (token === volumeToken) {
    state.volumeDone = true;
    queueRender();
    setStatus(`${state.baseStatus} · sales volume estimated from 7 days of hourly listings`);
  }
}

// Abyss Supply Requests for the current faction (cached a few days locally,
// refreshed daily on the hosted site). Loaded after prices so it never
// holds up the crafting table.
async function loadSupply() {
  const race = raceOf(state.server);
  if (state.supplyRace === race && state.supplyRaw) return;
  state.supplyRace = race;
  state.supplyRaw = null;
  state.supplyError = null;
  renderSupply();
  try {
    const { data, fetchedAt } = await api('supply/' + race);
    if (state.supplyRace !== race) return;
    state.supplyRaw = data;
    state.supplyAt = STATIC.on ? STATIC.meta.supplyAt : fetchedAt;
    state.supplyDemand = supplyDemand(data);
  } catch (e) {
    state.supplyError = e.message;
  }
  recomputeSupply();
  renderSupply();
  renderCraft();
}
function recomputeSupply() {
  if (!state.ctx || !state.supplyRaw) { state.supplyRows = []; return; }
  const rows = evaluateSupply(state.ctx, state.settings, state.scen, state.supplyRaw);
  const own = makeScenario(state.ctx, state.settings, { buyMarkets: ['server'], sellMarkets: ['server'] });
  const ownRows = evaluateSupply(state.ctx, state.settings, own, state.supplyRaw);
  rows.forEach((r, i) => { r.serverCost = ownRows[i].cost; r.serverBest = ownRows[i].best; });
  state.supplyRows = rows;
}

function reprice() {
  const { rows, best } = evaluate(state.ctx, state.settings, raceOf(state.server));
  state.rows = rows;
  state.scen = best;
  state.flips = arbitrage(state.ctx, state.settings);
}

function recompute() {
  if (!state.ctx) return;
  applyOverrides();
  renderOverrides();
  reprice();
  recomputeSupply();
  renderChips();
  renderCraft();
  renderFlips();
  renderSupply();
  renderTrain();
  renderGather();
}

// ---------- crafting table ----------
const craftSortVal = {
  name: (r) => r.name,
  profession: (r) => PROFESSIONS[r.profession],
  price: (r) => r.best.sale?.gross ?? r.best.sale?.net ?? null,
  cost: (r) => (r.best.complete ? r.best.cost : null),
  revenue: (r) => (r.best.complete ? r.best.revenue : null),
  profit: (r) => (r.best.complete ? r.best.profit : null),
  margin: (r) => (r.best.complete ? r.best.margin : null),
  serverProfit: (r) => (r.server.complete ? r.server.profit : null),
  gain: (r) => r.gain,
  soldPerDay: (r) => vol(r)?.soldPerDay ?? null,
  profitPerDay: (r) => vol(r)?.profitPerDay ?? null,
};
const vol = (r) => rowVolume(state.ctx, state.settings, r);

function craftFiltered() {
  const q = $('#search').value.trim().toLowerCase();
  const onlyCraftable = $('#onlyCraftable').checked;
  const hideIncomplete = $('#hideIncomplete').checked;
  const hideUnknown = $('#hideUnknownSr').checked;
  const onlyGain = $('#onlyWorldGain').checked;
  const hideBound = $('#hideBound').checked;
  const minSold = Number($('#minSold').value) || 0;
  const kind = $('#kindFilter').value;
  return state.rows.filter((r) => {
    if (kind === 'craft' && r.kind === 'morph') return false;
    if (kind === 'morph' && r.kind !== 'morph') return false;
    if (hideBound && r.bound) return false;
    if (minSold > 0) {
      const v = vol(r);
      if (!v?.loaded || !(v.soldPerDay >= minSold)) return false;
    }
    if (state.prof !== 'all' && r.profession !== state.prof) return false;
    if (onlyCraftable && !r.craftable) return false;
    if (hideIncomplete && !r.best.complete) return false;
    if (onlyGain && !(r.gain > 0.5)) return false;
    if (hideUnknown && !r.srKnown) return false;
    if (q && !r.name.toLowerCase().includes(q) && !r.inputs.some((i) => i.name.toLowerCase().includes(q))) return false;
    return true;
  });
}

function sortRows(rows, getters, { key, dir }) {
  const get = getters[key];
  return rows.sort((a, b) => {
    const va = get(a), vb = get(b);
    if (va == null && vb == null) return 0;
    if (va == null) return 1; // missing values always last
    if (vb == null) return -1;
    return (typeof va === 'string' ? va.localeCompare(vb) : va - vb) * dir;
  });
}

function routeCell(r) {
  if (!r.best.complete) return '<span class="dim">—</span>';
  const counts = {};
  for (const inp of r.inputs) {
    const src = state.scen.unitCost(inp.id).source;
    counts[src] = (counts[src] ?? 0) + 1;
  }
  const buy = Object.entries(counts).map(([s, n]) => badge(s).replace('</span>', ` ×${n}</span>`)).join('');
  return `<span class="dim">Buy</span> ${buy} <span class="dim">→ Sell</span> ${badge(r.best.sellMarket)}${isOtherCombo(r) && r.comboP > 0 && r.best.comboSale ? `<span class="dim">combo</span> ${badge(r.best.comboSellMarket)}` : ''}`;
}

function recipeMeta(r) {
  const bits = [];
  if (r.combo) {
    const pc = Math.round(r.comboPRaw * 100) + '%';
    const what = String(r.combo.id) === String(r.product.id) || r.combo.name === r.product.name
      ? `${pc} combo for ×${r.combo.quantity}` : `${pc} combo → ${esc(r.combo.name)}`;
    bits.push(what + (state.settings.noCombos ? ' (not counted)' : ''));
  }
  if (r.product.quantity > 1) bits.unshift(`makes ×${r.product.quantity}`);
  if (r.masteryGrade) bits.push(`${r.masteryGrade[0].toUpperCase() + r.masteryGrade.slice(1)} Lv ${r.level}`);
  if (r.kind === 'morph') bits.push(`<span class="morph" title="Morphing turns ${esc(r.inputs.map((i) => `${i.quantity} ${i.name}`).join(' + '))} into ${r.product.quantity} ${esc(r.product.name)}. It can't fail.">Morph from ${esc(r.inputs.map((i) => `${i.quantity > 1 ? i.quantity + '× ' : ''}${i.name}`).join(' + '))} · Lv ${r.level} · can't fail</span>`);
  else if (r.kind === 'transfer') bits.push('<span title="Transfer crafting upgrades an item you own. It can\'t fail, and the result is bound to you.">Transfer · can\'t fail</span>');
  else bits.push(r.srKnown ? `${(r.sr * 100).toFixed(1)}% success` : '<span class="warn" title="questlog has no success-rate data for this recipe; 100% assumed">success rate unknown</span>');
  if (r.bound) bits.push('<span class="warn" title="The result can\'t be traded. Its value is what buying the tradable version would cost.">bound result</span>');
  if (!r.craftable) bits.push('<span class="warn">above your mastery</span>');
  const d = state.supplyDemand.get(r.product.name);
  if (d) bits.push(`<span class="sup" title="${esc(`${d.type} supply request "${d.request}" pays ${fmt(d.apPerItem)} Abyss Points per item delivered (see the Supply requests tab)`)}">supply request: ${fmt(d.apPerItem)} AP each</span>`);
  return bits.join(' · ');
}

function renderChips() {
  const kind = $('#kindFilter').value;
  const base = state.rows.filter((r) => (!$('#onlyCraftable').checked || r.craftable) && (!$('#hideIncomplete').checked || r.best.complete) && (!$('#hideBound').checked || !r.bound)
    && (kind === 'all' || (kind === 'morph') === (r.kind === 'morph')));
  const counts = { all: base.length };
  for (const r of base) counts[r.profession] = (counts[r.profession] ?? 0) + 1;
  const keys = ['all', ...Object.keys(PROFESSIONS)];
  $('#profChips').innerHTML = keys
    .map((k) => `<button class="chip ${state.prof === k ? 'on' : ''}" data-prof="${k}">${k === 'all' ? 'All' : PROFESSIONS[k]}<span class="n">${counts[k] ?? 0}</span></button>`)
    .join('');
}

const isOtherCombo = (r) => r.combo && String(r.combo.id) !== String(r.product.id) && r.combo.name !== r.product.name;
const saleAt = (x) => fmt(x.gross ?? x.net);

/** Real sale price of the result, with the combo item's price and odds under it. */
function priceCell(r) {
  const b = r.best;
  if (!b.sale) return '—';
  const hit = b.outcomes.find((o) => o.kind === 'combo');
  const sub = isOtherCombo(r) && b.comboSale
    ? `<div class="meta">combo ${saleAt(b.comboSale)} · ${hit ? `${(hit.chance * 100).toFixed(0)}%` : 'not counted'}</div>` : '';
  return saleAt(b.sale) + (r.product.quantity > 1 ? ' <span class="dim">each</span>' : '') + sub;
}

/** Average profit, with the result of an attempt that gets no combo under it. */
function profitCell(r) {
  const b = r.best;
  if (!b.complete) return '<b>—</b>';
  const normal = b.outcomes[0];
  return `<b>${signed(b.profit)}</b>${b.outcomes.some((o) => o.kind === 'combo')
    ? `<div class="meta">no combo: <span class="${cls(normal.profit)}">${signed(normal.profit)}</span></div>` : ''}`;
}

/** Every way one attempt can end, and how they average out. */
function outcomesHtml(r) {
  const b = r.best;
  if (!b.complete || b.outcomes.length < 2) return '';
  const pc1 = (x) => (x * 100).toFixed(1) + '%';
  const name = { normal: (o) => esc(o.item.name) + (o.item.quantity > 1 ? ` ×${o.item.quantity}` : ''), lost: () => (r.comboP > 0 ? 'Nothing (craft or combo fails)' : 'Nothing (craft fails)') };
  name.combo = (o) => `Combo: ${name.normal(o)}`;
  const hit = b.outcomes.find((o) => o.kind === 'combo');
  const n0 = b.outcomes[0];
  const dryLoss = hit ? 10 * (b.cost - (n0.chance * n0.value) / (1 - hit.chance)) : 0;
  const dry = hit ? (1 - hit.chance) ** 10 : 0;
  return `<h4>What one attempt gives you</h4>
    <table class="mini outcomes">
      <tr><th class="left">Result</th><th>Chance</th><th>You get</th><th>Profit</th></tr>
      ${b.outcomes.map((o) => `<tr><td class="left">${name[o.kind](o)}</td><td>${pc1(o.chance)}</td><td>${fmt(o.value)}</td><td class="${cls(o.profit)}">${signed(o.profit)}</td></tr>`).join('')}
      <tr><td class="left"><b>Average</b></td><td></td><td><b>${fmt(b.revenue)}</b></td><td class="${cls(b.profit)}"><b>${signed(b.profit)}</b></td></tr>
    </table>
    <div class="note">"You get" is after tax and listing fee.${hit && b.profit > 0 && b.outcomes[0].profit < 0
      ? ` <span class="warn">The profit here comes only from combos: about 1 attempt in ${(1 / hit.chance).toFixed(1)} pays off and the rest lose money. ${dry >= 0.005 ? `There's a ${(dry * 100).toFixed(0)}% chance of no combo at all in 10 attempts, which would lose about ${fmt(dryLoss)}.` : ''}</span>` : ''}</div>`;
}

function renderCraft() {
  const rows = sortRows(craftFiltered(), craftSortVal, state.sort.craft);
  markSorted('#craftTable', state.sort.craft);
  const tb = $('#craftTable tbody');
  tb.innerHTML = rows.map((r) => {
    const b = r.best, s = r.server;
    const open = state.open.has(r.id);
    return `
      <tr class="row ${open ? 'open' : ''}" data-id="${esc(r.id)}">
        <td class="left">${itemCell(r.icon, r.name, r.grade, recipeMeta(r))}</td>
        <td class="left">${PROFESSIONS[r.profession]}</td>
        <td>${priceCell(r)}</td>
        <td>${b.complete ? fmt(b.cost) : '—'}</td>
        <td>${b.complete ? fmt(b.revenue) : '—'}</td>
        <td class="${b.complete ? cls(b.profit) : 'dim'}">${profitCell(r)}</td>
        <td class="${b.complete ? cls(b.margin) : 'dim'}">${b.complete ? pct(b.margin) : '—'}</td>
        ${volCells(r)}
        <td class="${s.complete ? cls(s.profit) : 'dim'}" title="${s.complete ? '' : esc('Missing on your server: ' + s.missing.join(', '))}">${s.complete ? signed(s.profit) : 'n/a'}</td>
        <td class="${cls(r.gain)}">${r.gain > 0.5 ? signed(r.gain) : '<span class="dim">—</span>'}</td>
        <td class="left">${routeCell(r)}</td>
      </tr>
      ${open ? `<tr class="detail"><td colspan="12">${detailHtml(r)}</td></tr>` : ''}`;
  }).join('');

  const shown = rows.filter((r) => r.best.complete);
  const profitable = shown.filter((r) => r.best.profit > 0).length;
  const helped = shown.filter((r) => r.gain > 0.5).length;
  const unlocked = shown.filter((r) => !r.server.complete).length;
  const nOvr = Object.keys(state.settings.overrides?.server ?? {}).length + Object.keys(state.settings.overrides?.world ?? {}).length;
  $('#craftSummary').innerHTML = (state.settings.noCombos ? '<b>No-combo mode:</b> profit if a combo never triggers. ' : '') + (nOvr ? `<span class="warn">Using ${nOvr} price${nOvr > 1 ? 's' : ''} you set (see Settings).</span> ` : '') + `Showing <b>${rows.length}</b> recipes · <b>${profitable}</b> profitable · the world market improves <b>${helped}</b> of them, and <b>${unlocked}</b> can only be priced with it (not on ${esc(state.server.name)} alone). Click a row for the ingredient breakdown.`;
}

const pend = () => (state.volumeDone ? '—' : '…'); // no estimate vs still loading
const fmtVol = (n) => (n == null ? '—' : n >= 10 ? fmt(n) : n >= 1 ? n.toFixed(1) : n > 0 ? n.toFixed(2) : '0');
function volCells(r) {
  const v = vol(r);
  if (!v) return '<td class="dim">—</td><td class="dim">—</td>';
  if (!v.loaded) return `<td class="dim">${pend()}</td><td class="dim">${pend()}</td>`;
  const tip = volSplit(v).join('\n');
  const where = (x) => (v.pending ? 'other market loading…' : x.market === 'both'
    ? x.parts.map((p) => `${p.market === 'server' ? esc(state.server.name) : 'World'} ${fmtVol(p.soldPerDay)}`).join(' · ')
    : x.market === 'server' ? `${esc(state.server.name)} only` : x.market === 'keep' ? 'bound' : 'World only');
  const label = (x) => (v.items.length < 2 ? '' : x.role === 'combo' ? 'combo item: ' : 'ordinary one: ');
  const other = v.items.find((x) => x !== v.key);
  return `<td title="${esc(tip)}">${fmtVol(v.soldPerDay)}<div class="meta">${label(v.key)}${where(v.key)}</div>${other ? `<div class="meta">${label(other)}${other.market === 'both' ? '' : fmtVol(other.soldPerDay) + ' '}${where(other)}</div>` : ''}</td>
    <td class="${cls(v.profitPerDay)}" title="${esc(tip)}">${signed(v.profitPerDay)}</td>`;
}

/** Why your server is left out for an item. */
const slowText = (sold) => `${state.server.name} sells ${sold > 0 ? `only ${fmtVol(sold)}` : 'none'} a day (your minimum is ${state.settings.minServerSales}), so this is priced for the world market only.`;
const mName = (m) => (m === 'server' ? state.server.name : 'World market');
/** One line per item and market: what sells there a day and what you'd sell. */
function volSplit(v) {
  const share = Math.round(state.settings.salesShare * 100);
  const lines = [];
  for (const x of v.items) {
    for (const p of x.parts) {
      if (p.market === 'keep') continue;
      lines.push(`${x.item.name} on ${mName(p.market)}: ${fmtVol(p.soldPerDay)} sold/day${p.yourUnits > 1e-9 ? `, you'd sell about ${fmtVol(p.yourUnits)}` : p.soldPerDay ? ', not worth selling there' : ''}.`);
    }
    if (x.slowHere != null) lines.push(slowText(x.slowHere));
    if (x.unsold > 0.05) lines.push(`About ${fmtVol(x.unsold)} a day would be left unsold (not counted).`);
  }
  if (v.pending) lines.push('(other market still loading)');
  lines.push(v.limitedBy
    ? `About ${fmtVol(v.craftsPerDay)} crafts/day, limited by ${share}% of the ${v.limitedBy.item.name} sales.`
    : 'No sales seen, so nothing is counted.');
  return lines;
}

const fmtQty = (n) => (Number.isInteger(n) ? String(n) : n >= 100 ? fmt(n) : n.toFixed(2));
const marketPrice = (m, id, basis) => basisPrice(findListing(state.ctx, m, id), state.settings[basis]);

/** An editable price: blank = market price (shown as placeholder), a number = yours. */
function priceInput(market, id, marketValue, chosen, basis = 'buy') {
  const own = overridePrice(state.settings, market, id);
  const label = market === 'server' ? state.server.name : 'World market';
  const tip = own != null
    ? `Your price on ${label}. Market: ${marketValue == null ? 'not listed' : fmt(marketValue)}. Clear the box to use the market price.`
    : `${label} ${basis === 'buy' ? 'buy' : 'sale'} price. Type your own to override it.`;
  return `<td class="pxc ${chosen ? 'chosen' : ''}">
    <input class="px${own != null ? ' ovr' : ''}" type="number" min="0" step="1" inputmode="numeric"
      data-m="${market}" data-id="${esc(id)}" value="${own ?? ''}" placeholder="${marketValue == null ? '—' : fmt(marketValue)}" title="${esc(tip)}">${own != null
      ? `<button class="rst" data-m="${market}" data-id="${esc(id)}" title="Back to the market price">↺</button>` : ''}
  </td>`;
}

function howText(n) {
  if (!n.how) return n.upgradeBase ? 'the item being upgraded' : '';
  const h = n.how;
  if (h.viaCombo) return `only comes from a combo when crafting ${esc(h.viaCombo.item.name)} (below)`;
  const verb = h.kind === 'craft' ? 'Craft' : 'Morph';
  const rate = h.srKnown ? `${(h.sr * 100).toFixed(1)}%` : '100%?';
  return `${verb} ${fmtQty(h.attempts)}× (${PROFESSIONS[h.profession] ?? h.profession} Lv ${h.level}, ${rate}, ${fmtQty(h.perAttempt)} per attempt), ingredients below`;
}

/** The ordinary craft you repeat until a combo gives the item you need. */
function comboCraftRow(n, depth) {
  const h = n.how;
  const { item, p, pc } = h.viaCombo;
  const pct1 = (x) => (x * 100).toFixed(1) + '%';
  const spare = h.spare ? `<br>Leaves about ${fmtQty(h.spare.units)} ordinary ${esc(h.spare.name)}${h.spare.value ? `, worth ${fmt(h.spare.value)} if sold (not counted)` : ''}` : '';
  return `<tr class="sub combo">
    <td class="left"><div style="padding-left:${depth * 20}px"><span class="twig">└</span>${itemCell(item.icon, item.name, item.grade,
      `Craft ${fmtQty(h.attempts)} times to get ${fmtQty(n.quantity)} ${esc(n.name)}. Each craft: ${pct1(h.sr)} success × ${Math.round(p * 100)}% combo × ${pct1(pc)} combo success = ${pct1(h.perAttempt)} (${PROFESSIONS[h.profession] ?? h.profession} Lv ${h.level}). Ingredients below are for all ${fmtQty(h.attempts)}.${spare}`)}</div></td>
    <td>${fmtQty(h.attempts)} <span class="dim">crafts</span></td>
    <td colspan="4"></td><td>${badge('craft')}</td><td></td>
  </tr>`;
}

function marketLine(label, listing, market, chosen, item) {
  const v = listing ? state.ctx.volume[market].get(String(listing.itemId)) : null;
  const mv = marketPrice(market, item.id, 'sellBasis');
  return `<tr>
    <td class="left">${label}${chosen ? ' ✓' : ''}</td>
    ${listing ? `<td>${fmt(listing.minPrice)}</td><td>${fmt(listing.median7d)}</td><td>${listing.listings ?? '—'}</td>
      <td>${v ? fmtVol(v.soldPerDay) : `<span class="dim">${pend()}</span>`}</td>`
      : '<td colspan="4" class="dim left">not listed</td>'}
    ${priceInput(market, item.id, mv, chosen, 'sell')}
  </tr>`;
}

function detailHtml(r) {
  const st = state.settings;
  const tree = craftTree(state.ctx, st, state.scen, r.recipe);
  const indent = []; // extra indent under each depth, for the combo craft rows
  const ingRows = tree.map((n) => {
    const extra = n.depth ? indent[n.depth - 1] : 0;
    indent[n.depth] = extra + (n.how?.viaCombo ? 1 : 0);
    const depth = n.depth + extra;
    const src = n.chosen.source;
    const made = src === 'craft' || src === 'morph';
    const sub = n.depth > 0;
    return `<tr class="${sub ? 'sub' : ''}">
      <td class="left"><div style="padding-left:${depth * 20}px">${sub ? '<span class="twig">└</span>' : ''}${itemCell(n.icon, n.name, n.grade, howText(n))}</div></td>
      <td>${fmtQty(n.quantity)}</td>
      ${priceInput('server', n.id, marketPrice('server', n.id, 'buyBasis'), src === 'server')}
      ${priceInput('world', n.id, marketPrice('world', n.id, 'buyBasis'), src === 'world')}
      <td class="${src === 'npc' ? 'chosen' : ''}">${n.npc == null ? '<span class="dim">—</span>' : fmt(n.npc)}</td>
      <td class="${made ? 'chosen' : ''}">${made ? fmt(n.chosen.cost) : '<span class="dim">—</span>'}</td>
      <td>${src ? badge(src) : '<span class="neg">no price</span>'}</td>
      <td class="${sub ? 'dim' : ''}" title="${sub ? 'Already counted in the line it is made for' : ''}">${sub ? fmt(n.total) : `<b>${fmt(n.total)}</b>`}</td>
    </tr>${n.how?.viaCombo ? comboCraftRow(n, depth + 1) : ''}`;
  }).join('');
  const spare = tree.reduce((x, n) => x + (n.how?.spare?.value ?? 0), 0);

  const outputs = [{ label: 'Product', item: r.product }];
  if (r.combo) outputs.push({ label: `Combo (${Math.round(r.comboPRaw * 100)}% chance, then ${(r.comboSr * 100).toFixed(1)}% success${st.noCombos ? ', not counted' : ''})`, item: r.combo });
  const outHtml = outputs.map(({ label, item }) => {
    const sl = findListing(state.ctx, 'server', item.id);
    const wl = findListing(state.ctx, 'world', item.id);
    const sale = state.scen.unitSale(item.id);
    const slow = st.sellWorld ? slowOnServer(state.ctx, st, item.id) : null;
    return `<h4>${label}: ${esc(item.name)} ×${item.quantity}</h4>
      <table class="mini">
        <tr><th class="left">Market</th><th>Lowest</th><th>7d median</th><th>Listings</th><th>Sold/day</th><th>Sale price</th></tr>
        ${marketLine(esc(state.server.name), sl, 'server', sale?.market === 'server', item)}
        ${marketLine('World', wl, 'world', sale?.market === 'world', item)}
      </table>
      <div class="note">${!sale ? '<span class="neg">No price on either market. Type one above.</span>'
        : sale.market === 'keep' ? `Bound: can't be sold. Valued at <b>${fmt(sale.net)}</b>, the cheapest tradable copy on the ${sale.from} market (what crafting saves you).`
        : `Sell on ${badge(sale.market)} at ${fmt(sale.gross)}${sale.empty ? ` <span class="warn" title="You'd be the only seller on ${esc(state.server.name)}: same price as the world market for the buyer, less tax for you, but only ${esc(state.server.name)}'s buyers see it">(nobody's selling here: list at the world price)</span>` : ''}${sale.capped ? ` <span class="warn" title="Buyers on ${esc(state.server.name)} can buy it on the world market for less, so you can't sell above the world price here (turn this off in Settings)">(listed at ${fmt(sale.listed)} here, capped at the world price)</span>` : ''} → <b>${fmt(sale.net)}</b> after ${((1 - keepRate(st, sale.market)) * 100).toFixed(1)}% tax + listing fee`}${slow != null ? `<br><span class="warn">${esc(slowText(slow))}</span>` : ''}</div>`;
  }).join('');

  const serverLine = r.server.complete
    ? `Server-only: cost ${fmt(r.server.cost)}, average return ${fmt(r.server.revenue)}, average profit <span class="${cls(r.server.profit)}">${signed(r.server.profit)}</span>.`
    : `Server-only: can't be priced (${esc(r.server.missing.join(', '))}).`;

  return `<div class="detail detail-grid">
    <div>
      <h4>Crafting route for one attempt · cheapest source highlighted · type in a price box to use your own</h4>
      <div class="scroll"><table class="mini tree">
        <tr><th class="left">Ingredient</th><th>Qty</th><th>${esc(state.server.name)}</th><th>World</th><th>NPC</th><th>Craft/Morph</th><th>Using</th><th>Total</th></tr>
        ${ingRows}
        <tr><td class="left" colspan="7"><b>Average cost per attempt</b></td><td><b>${fmt(r.best.cost)}</b></td></tr>
      </table></div>
      <div class="note">Average return per attempt = ${r.srKnown ? (r.sr * 100).toFixed(1) + '% success' : '100% success (assumed)'} × ${r.combo && !st.noCombos
        ? `(${Math.round((1 - r.comboP) * 100)}% × normal output + ${Math.round(r.comboP * 100)}% × ${(r.comboSr * 100).toFixed(1)}% combo success × combo output)` : 'normal output'} = <b>${fmt(r.best.revenue)}</b>${st.noCombos ? ' (no-combo mode: combos, including on crafted ingredients, are not counted. A combo that triggers is a second craft, and failing it loses the item)' : ''}.
        ${r.combo && r.best.complete && !st.noCombos ? `On average, combos add <b class="${cls(r.best.comboBonus)}">${signed(r.best.comboBonus)}</b> per attempt.` : ''}
        ${serverLine}</div>
      ${spare > 0 ? `<div class="note"><b>Not counted above:</b> making these ingredients also leaves spare items (${tree.filter((n) => n.how?.spare).map((n) => `${fmtQty(n.how.spare.units)} ${esc(n.how.spare.name)}`).join(', ')}). If they all sold you'd get about <b class="pos">${signed(spare)}</b> more per attempt after fees, making it <span class="${cls(r.best.profit + spare)}">${signed(r.best.profit + spare)}</span>.</div>` : ''}
      ${perDayNote(r)}
    </div>
    <div>${outcomesHtml(r)}${outHtml}</div>
  </div>`;
}

function perDayNote(r) {
  const v = vol(r);
  if (!v?.loaded) return '';
  return `<div class="note"><b>Per day</b>: ${volSplit(v).map(esc).join(' ')} Total <b class="${cls(v.profitPerDay)}">${signed(v.profitPerDay)}</b>/day.</div>`;
}

// ---------- your prices (Settings) ----------
function renderOverrides() {
  const el = $('#ovrList');
  if (!el || !state.server) return;
  const rows = [];
  for (const m of ['server', 'world']) {
    for (const [id, price] of Object.entries(state.ovr[marketSid(m)] ?? {})) {
      rows.push({ m, id, price, name: state.ctx?.names.get(id) ?? id, mv: state.ctx ? marketPrice(m, id, 'buyBasis') : null });
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  el.innerHTML = rows.length
    ? `<table class="mini"><tr><th class="left">Item</th><th class="left">Market</th><th>Yours</th><th>Market</th><th></th></tr>${rows.map((o) => `
        <tr><td class="left">${esc(o.name)}</td><td class="left">${o.m === 'server' ? esc(state.server.name) : 'World'}</td>
        <td><b>${fmt(o.price)}</b></td><td class="dim">${fmt(o.mv)}</td>
        <td><button class="rst" data-m="${o.m}" data-id="${esc(o.id)}" title="Back to the market price">↺</button></td></tr>`).join('')}</table>
      <button class="btn ghost" id="ovrClear">Reset all ${rows.length} for ${esc(state.server.name)} + World</button>`
    : `<p class="dim">None yet. Open a recipe and type a price into any ${esc(state.server.name)} or World box.</p>`;
  $('#ovrCount').textContent = rows.length ? ` (${rows.length})` : '';
}

// ---------- market flips ----------
const flipSortVal = {
  name: (f) => f.name,
  serverMin: (f) => f.server.minPrice,
  serverMed: (f) => f.server.median7d,
  worldMin: (f) => f.world.minPrice,
  worldMed: (f) => f.world.median7d,
  profit: (f) => f.profit,
  margin: (f) => f.margin,
  destListings: (f) => f.destListings,
  soldPerDay: (f) => flipVolume(state.ctx, state.settings, f).soldPerDay ?? null,
  profitPerDay: (f) => flipVolume(state.ctx, state.settings, f).profitPerDay ?? null,
};

/** Sold/day and profit/day for a flip: where you'd sell, then where you'd buy. */
function flipVolCells(f) {
  const v = flipVolume(state.ctx, state.settings, f);
  if (!v.loaded) return `<td class="dim">${pend()}</td><td class="dim">${pend()}</td>`;
  const short = (m) => (m === 'server' ? esc(state.server.name) : 'World');
  const src = v.sourceLoaded ? fmtVol(v.sourceSold) : pend();
  const share = Math.round(state.settings.salesShare * 100);
  const tip = [
    `Sell on ${mName(f.dest)}: ${fmtVol(v.soldPerDay)} sold/day, your ${share}% is about ${fmtVol(v.soldPerDay == null ? null : v.soldPerDay * state.settings.salesShare)}.`,
    `Buy on ${mName(v.source)}: ${f[v.source].listings ?? 0} listed now, ${src} sold/day.`,
    ...(v.yourUnits > 0 ? [`About ${fmtVol(v.yourUnits)} flips/day, limited by ${v.limitedBy === 'buying' ? 'how many you can buy' : 'your share of sales'}.`] : ['No sales seen, so nothing is counted.']),
    ...(f.slowHere != null ? [slowText(f.slowHere)] : []),
  ].join('\n');
  return `<td title="${esc(tip)}">${fmtVol(v.soldPerDay)}<div class="meta">${short(f.dest)} ${fmtVol(v.soldPerDay)} · ${short(v.source)} ${src}</div></td>
      <td class="${cls(v.profitPerDay)}" title="${esc(tip)}">${signed(v.profitPerDay)}${v.yourUnits > 0 ? `<div class="meta">${v.limitedBy === 'buying' ? 'only ' : ''}${fmtVol(v.yourUnits)} a day</div>` : ''}</td>`;
}

function renderFlips() {
  const q = $('#flipSearch').value.trim().toLowerCase();
  const dir = $('#flipDir').value;
  const minL = Number($('#flipMinListings').value) || 0;
  const minSold = Number($('#flipMinSold').value) || 0;
  const onlyProfit = $('#flipProfitable').checked;
  const rows = sortRows(state.flips.filter((f) =>
    (!q || f.name.toLowerCase().includes(q)) &&
    (dir === 'all' || f.dir === dir) &&
    (f.destListings ?? 0) >= minL &&
    (minSold <= 0 || flipVolume(state.ctx, state.settings, f).soldPerDay >= minSold) &&
    (!onlyProfit || f.profit > 0)), flipSortVal, state.sort.flip);
  markSorted('#flipTable', state.sort.flip);
  const sname = esc(state.server.name);
  $('#flipTable tbody').innerHTML = rows.map((f) => `
    <tr>
      <td class="left">${itemCell(f.icon, f.name, f.grade)}</td>
      <td>${fmt(f.server.minPrice)} <span class="dim">(${f.server.listings ?? 0})</span></td>
      <td>${fmt(f.server.median7d)}</td>
      <td>${fmt(f.world.minPrice)} <span class="dim">(${f.world.listings ?? 0})</span></td>
      <td>${fmt(f.world.median7d)}</td>
      <td class="left">${f.dir === 'toServer' ? `${badge('world')} → ${badge('server')}` : `${badge('server')} → ${badge('world')}`}</td>
      <td class="${cls(f.profit)}"><b>${signed(f.profit)}</b></td>
      <td class="${cls(f.margin)}">${pct(f.margin)}</td>
      <td>${f.destListings ?? 0}</td>
      ${flipVolCells(f)}
    </tr>`).join('') || `<tr><td colspan="11" class="dim left">No flips match between ${sname} and the world market.</td></tr>`;
}

// ---------- supply requests ----------
const supSortVal = {
  mine: (r) => (state.mine.has(r.id) ? 0 : 1),
  name: (r) => r.name,
  type: (r) => r.tab,
  ap: (r) => r.ap || null,
  cost: (r) => r.cost,
  serverCost: (r) => r.serverCost,
  kinahPerAp: (r) => r.kinahPerAp,
};
function supplyFiltered() {
  const q = $('#supSearch').value.trim().toLowerCase();
  const type = $('#supType').value;
  const onlyMine = $('#supMine').checked;
  const hideIncomplete = $('#supHideIncomplete').checked;
  return state.supplyRows.filter((r) =>
    (type === 'all' || r.tab === type) &&
    (!onlyMine || state.mine.has(r.id)) &&
    (!hideIncomplete || r.complete) &&
    (!q || r.name.toLowerCase().includes(q) || r.items.some((i) => i.name.toLowerCase().includes(q))));
}
function rewardsText(r) {
  const bits = [];
  if (r.ap) bits.push(`<b>${fmt(r.ap)}</b> AP`);
  if (r.stones) bits.push(`${fmt(r.stones)} Enhance Stones`);
  for (const o of r.other) bits.push(`${esc(o.name)} ×${fmt(o.count)}`);
  return bits.join('<br>') || '—';
}
function supplyDetail(r) {
  const sname = esc(state.server.name);
  const rows = r.options.map((o) => {
    const ls = findListing(state.ctx, 'server', o.id);
    const lw = findListing(state.ctx, 'world', o.id);
    const ps = buyPrice(state.ctx, 'server', o.id, state.settings);
    const pw = buyPrice(state.ctx, 'world', o.id, state.settings);
    const how = o.source === 'craft' || o.source === 'morph'
      ? ` <span class="dim">(${o.source === 'craft' ? `${esc(PROFESSIONS[o.via?.mainCategory] ?? o.via?.mainCategory ?? '')}` : 'morph'})</span>` : '';
    return `<tr class="${o === r.best ? 'chosen' : ''}">
      <td class="left">${itemCell(o.icon, o.name, o.grade)}</td>
      <td>${fmt(ps)} <span class="dim">(${ls?.listings ?? 0})</span></td>
      <td>${fmt(pw)} <span class="dim">(${lw?.listings ?? 0})</span></td>
      <td>${Number.isFinite(o.cost) ? fmt(o.cost) : '—'}</td>
      <td class="left">${o.source ? badge(o.source) + how : '<span class="dim">can\'t price</span>'}</td>
      <td>${Number.isFinite(o.cost) ? fmt(o.cost * r.count) : '—'}</td>
    </tr>`;
  }).join('');
  const thin = r.best && ['server', 'world'].includes(r.best.source) && (findListing(state.ctx, r.best.source, r.best.id)?.listings ?? 0) < r.count;
  return `<div class="detail-grid one">
    <div>
      <h4>Any of these count (${r.count} needed)</h4>
      <table class="mini"><thead><tr><th class="left">Item</th><th>${sname} (listings)</th><th>World (listings)</th><th>Cheapest each</th><th class="left">How</th><th>× ${r.count}</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="note">${thin ? '<span class="warn">Fewer listings than you need at this price: the rest may cost more, or mix items. </span>' : ''}Crafting costs include failed attempts; a combo result (e.g. a Splendent version) isn't counted, so crafting can be slightly better than shown. Prices you set in the Crafting tab apply here too.</div>
    </div>
  </div>`;
}
function renderSupply() {
  const el = $('#supTable tbody');
  if (!el) return;
  markSorted('#supTable', state.sort.supply);
  if (state.supplyError) {
    el.innerHTML = `<tr><td colspan="7" class="left err">Could not load supply requests: ${esc(state.supplyError)}</td></tr>`;
    $('#supSummary').textContent = '';
    return;
  }
  if (!state.supplyRaw) {
    el.innerHTML = `<tr><td colspan="7" class="left dim">Loading supply requests…${STATIC.on ? '' : ' The first time takes a few seconds, then it\'s cached for 3 days.'}</td></tr>`;
    $('#supSummary').textContent = '';
    return;
  }
  const rows = sortRows(supplyFiltered(), supSortVal, state.sort.supply);
  const mine = state.supplyRows.filter((r) => state.mine.has(r.id));
  const mineAp = mine.reduce((n, r) => n + r.ap, 0);
  const minePriced = mine.filter((r) => r.complete);
  const mineCost = minePriced.reduce((n, r) => n + r.net, 0);
  $('#supSummary').innerHTML = `Showing ${rows.length} of ${state.supplyRows.length} requests${state.supplyAt ? ` · request list from ${ago(state.supplyAt)}` : ''}.` +
    (mine.length ? ` Your ${mine.length} ticked: <b>${fmt(mineAp)} AP</b> for <b>${fmt(mineCost)}</b> Kinah${minePriced.length < mine.length ? ` (${mine.length - minePriced.length} can't be priced)` : ''}${mineAp ? `, ${(mineCost / mineAp).toFixed(1)} Kinah per AP` : ''}.` : ' Tick the requests the game is offering you to total them up.');
  el.innerHTML = rows.map((r) => {
    const open = state.supOpen.has(r.id);
    const ticked = state.mine.has(r.id);
    return `<tr class="row${open ? ' open' : ''}${ticked ? ' ticked' : ''}" data-id="${r.id}">
      <td><input type="checkbox" class="mine" data-id="${r.id}" ${ticked ? 'checked' : ''} title="I have this request"></td>
      <td class="left">${itemCell(r.best?.icon ?? r.items[0]?.icon, r.name, r.best?.grade ?? 11, `${esc(r.type)} · deliver ×${r.count}`)}</td>
      <td class="left">${rewardsText(r)}</td>
      <td class="left">${r.best && r.complete ? `${esc(r.best.name)} ${badge(r.best.source)}<div class="meta">${fmt(r.best.cost)} each${r.options.length > 1 ? ` · ${r.options.length} items accepted` : ''}</div>` : '<span class="dim">no price</span>'}</td>
      <td>${fmt(r.cost)}</td>
      <td>${fmt(r.serverCost)}</td>
      <td><b>${r.kinahPerAp == null ? '—' : r.kinahPerAp.toFixed(r.kinahPerAp < 10 ? 2 : 1)}</b></td>
    </tr>${open ? `<tr class="detail"><td colspan="7">${supplyDetail(r)}</td></tr>` : ''}`;
  }).join('') || '<tr><td colspan="7" class="left dim">No supply requests match.</td></tr>';
}

// ---------- training ----------
const xpInput = (r, xpEach, source) => {
  const own = source === 'yours';
  return `<input class="px xp ${own ? 'ovr' : ''}" type="number" min="1" step="1" data-xp="${esc(r.id)}" value="${own ? xpEach : ''}" placeholder="${xpEach}" title="XP for one normal success. Type what the game gives you to correct it; clear it to go back.">
    <div class="meta">${own ? 'yours' : source}</div>`;
};
const recipeCell = (r, meta) => {
  const p = r.recipeOutputItems.productItem;
  return itemCell(p.icon ?? r.icon, p.name + (p.quantity > 1 ? ` ×${p.quantity}` : ''), p.grade ?? r.grade, meta);
};
const up = (n) => fmt(Math.ceil(n - 1e-6));
const times = (n) => (Math.ceil(n - 1e-6) === 1 ? 'once' : `${up(n)} times`);
const each = (list) => list.map((i) => `${fmtQty(Math.round(i.quantity * 100) / 100)} ${esc(i.name)}`).join(' + ');

/** What to do, in order, for one part of a stage. */
function partActions(s, part) {
  const li = [];
  const buys = [...part.buys.values()];
  li.push(`<li><b class="act">Buy</b> ${buys.map((b) => `<span class="buy">${up(b.quantity)} ${esc(b.name)} ${b.source ? badge(b.source) : '<span class="neg">(no price)</span>'}</span>`).join(' ')}</li>`);
  for (const m of part.makes.values()) {
    const why = Number.isFinite(m.buyInstead) && m.total / m.quantity < m.buyInstead
      ? ` <span class="dim">Works out at ${fmt(m.total / m.quantity)} each; buying it costs ${fmt(m.buyInstead)}.</span>` : '';
    const other = m.profession && m.profession !== s.recipe.mainCategory
      ? ` <span class="warn">Uses ${PROFESSIONS[m.profession]}${m.level > 1 ? ` ${m.level}` : ''}.</span>` : '';
    if (m.kind === 'morph') {
      li.push(`<li><b class="act morph">Morph</b> into ${up(Math.ceil(m.attempts - 1e-6) * m.perCraft)} ${esc(m.name)}, ${times(m.attempts)} <span class="dim">(${each(m.perAttempt)} → ${fmtQty(m.perCraft)} ${esc(m.name)})</span>.${other}${why}</li>`);
    } else if (m.viaCombo) {
      li.push(`<li><b class="act">Craft</b> ${esc(m.viaCombo)} about ${times(m.attempts)} <span class="dim">(each: ${each(m.perAttempt)})</span> until you have ${up(m.quantity)} ${esc(m.name)}, which only come from combos.${other}${why} <span class="dim">The ordinary ones are extra and aren't counted in the total.</span></li>`);
    } else {
      li.push(`<li><b class="act">Craft</b> ${esc(m.name)}${m.perCraft > 1 ? ` (${m.perCraft} per craft)` : ''} ${times(m.attempts)} <span class="dim">(each: ${each(m.perAttempt)})</span>.${other}${why}</li>`);
    }
  }
  const top = s.recipe.recipeOutputItems.productItem;
  li.push(`<li><b class="act main">${s.kind === 'promotion' ? 'Craft the test item' : 'Craft for XP'}</b> ${esc(top.name)}${top.quantity > 1 ? ` (${top.quantity} per craft)` : ''} ${times(part.attempts)} <span class="dim">(each: ${each(state.ctx.inputs.get(s.recipe) ?? s.recipe.recipeInputItems)})</span>.</li>`);
  return li.join('');
}

function stageActions(s, selling) {
  if (!s.recipe || !s.parts.length) return '';
  const html = s.parts.map((p) => `${s.parts.length > 1 ? `<div class="part">Level ${p.from} → ${p.to}</div>` : ''}<ol class="todo">${partActions(s, p)}</ol>`).join('');
  if (s.kind === 'promotion') return html + '<div class="after">Then hand it in to pass level 50.</div>';
  const made = [...s.made.values()].filter((m) => m.units >= 0.5).map((m) => {
    const n = `${fmt(m.units)} ${esc(m.name)}`;
    if (!selling) return n;
    if (m.sold < 0.5) return `${n} <span class="dim">(no sales expected, keep or list them)</span>`;
    return `${n}: sell ${m.sold > m.units - 0.5 ? (m.units < 1.5 ? 'it' : 'them all') : `about ${fmt(m.sold)}`} on ${[...m.markets].map(badge).join(' ')}`;
  });
  return html + (made.length ? `<div class="after">You end up with about ${made.join('; ')}.</div>` : '');
}
const cost = (net) => (net >= 0 ? `<b>${fmt(net)}</b>` : `<b class="pos">+${fmt(-net)} profit</b>`);

function renderTrain() {
  const body = $('#trainTable tbody');
  if (!body || state.tab !== 'train') return;
  const t = state.train;
  $('#trainFaction').textContent = state.server ? state.server.name : '';
  const msg = (m) => {
    body.innerHTML = `<tr><td colspan="7" class="left dim">${m}</td></tr>`;
    for (const id of ['#trainSummary', '#trainShop', '#trainOptions', '#trainProfs']) $(id).innerHTML = '';
  };
  if (state.masteryError) return msg(`Could not load the XP table: ${esc(state.masteryError)}`);
  if (!state.mastery || !state.ctx) return msg('Loading…');
  const race = raceOf(state.server);
  const settings = { ...state.settings, buyBasis: t.bulk ? 'higher' : state.settings.buyBasis };
  const plan = (prof, sell) => trainingPlan(state.ctx, settings, race, prof, { from: t.from, to: t.to, levels: state.mastery, sell, sellDays: t.sellDays, measuredOnly: t.measuredOnly, ownXp: t.xp });

  const plans = Object.fromEntries(Object.keys(PROFESSIONS).map((k) => [k, plan(k, t.sell)]));
  $('#trainProfs').innerHTML = Object.entries(PROFESSIONS).map(([k, label]) => `<button class="chip ${t.prof === k ? 'on' : ''}" data-prof="${k}">${label}<span class="n">${plans[k].stuck != null ? 'n/a' : plans[k].net >= 0 ? fmt(plans[k].net) : '+' + fmt(-plans[k].net)}</span></button>`).join('');
  const p = plans[t.prof];
  if (t.to <= t.from) return msg('Pick a target level above your current one.');

  const noSell = t.sell ? plan(t.prof, false) : null;
  const guess = p.steps.some((s) => s.guess);
  $('#trainSummary').innerHTML = `${PROFESSIONS[t.prof]} ${t.from} → ${t.to}: ${t.sell
    ? `${p.net >= 0 ? `costs about <b>${fmt(p.net)}</b> Kinah` : `<b class="pos">earns about ${fmt(-p.net)}</b> Kinah`} after selling what you make. You spend <b>${fmt(p.cost)}</b> on ingredients along the way and get ${fmt(p.sold)} back. Cheapest without selling anything: <b>${fmt(noSell.net)}</b>.`
    : `costs about <b>${fmt(p.net)}</b> Kinah.`} About <b>${fmt(Math.ceil(p.crafts))}</b> crafts, including ingredients you craft yourself.
    ${t.sell && !state.volumeDone ? ' <span class="warn">Sales estimates are still loading, so this will change.</span>' : ''}
    ${guess ? ' <span class="warn">Some of the XP values used are estimates.</span>' : ''}
    ${p.steps.some((s, i) => i && s.from < p.steps[i - 1].to) ? ' Where levels overlap, switch recipe part-way through that level.' : ''}
    ${p.stuck != null ? `<br><span class="neg">Nothing can be priced at level ${p.stuck}${t.measuredOnly ? ' with measured XP only' : ''}, so the plan stops there.</span>` : ''}`;

  body.innerHTML = p.steps.map((s) => {
    const meta = s.kind === 'promotion'
      ? `<span class="warn">Promotion test: craft and hand in to pass level 50${s.priced ? '' : ' (no price)'}</span>`
      : `Lv ${s.recipe.masteryLevel} recipe · craft one at a time${s.recipe.recipeOutputItems.productItem.quantity >= 10 ? ' (batch recipe)' : ''}`;
    return `<tr>
      <td><b>${s.from} → ${s.to}</b></td>
      <td class="left">${s.recipe ? recipeCell(s.recipe, meta) : meta}${stageActions(s, t.sell)}</td>
      <td>${fmt(Math.ceil(s.attempts - 1e-6))}</td>
      <td>${s.kind === 'craft' ? xpInput(s.recipe, s.xpEach, s.xpSource) : '—'}</td>
      <td>${fmt(s.cost)}</td>
      <td>${s.sold ? fmt(s.sold) : '<span class="dim">—</span>'}</td>
      <td>${cost(s.cost - s.sold)}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="7" class="left dim">Nothing to show.</td></tr>';

  $('#trainShop').innerHTML = `<table class="mini"><tr><th class="left">Ingredient</th><th>Amount</th><th class="left">Buy from</th><th class="left">What it's for</th><th>About</th></tr>${p.shopping.map((x) => `
    <tr><td class="left">${itemCell(x.icon, x.name, x.grade)}</td><td>${fmt(Math.ceil(x.quantity - 1e-6))}</td><td class="left">${x.source ? badge(x.source) : '—'}</td><td class="left uses">${[...x.uses.values()].map((u) => `${u.kind === 'morph' ? 'Morph into' : 'Craft'} ${esc(u.name)}`).join(', ')}</td><td>${fmt(x.total)}</td></tr>`).join('')}</table>`;

  const at = Math.min(t.from, 99);
  $('#trainOptTitle').textContent = `Every recipe you could train on at level ${at}`;
  $('#trainOptions').innerHTML = `<table class="mini"><tr><th class="left">Recipe</th><th>XP per craft</th><th title="Including failed crafts, combos, and same-profession ingredients you craft yourself">Average XP</th><th>Cost per craft</th><th>Kinah per XP</th><th title="If everything you make sells">Kinah per XP if it all sells</th></tr>${trainingOptions(state.ctx, settings, race, t.prof, at, t.xp).map((o) => `
    <tr><td class="left">${recipeCell(o.recipe, `Lv ${o.recipe.masteryLevel}`)}</td><td>${xpInput(o.recipe, o.xpEach, o.xpSource)}</td><td>${o.xp.toFixed(1)}</td><td>${fmt(o.cost)}</td><td><b>${fmt(o.costPerXp)}</b></td><td class="${o.netPerXp < 0 ? 'pos' : ''}">${o.netPerXp < 0 ? '+' + fmt(-o.netPerXp) : fmt(o.netPerXp)}</td></tr>`).join('')}</table>`;
}

function initTrainUi() {
  const t = state.train;
  for (const el of $$('[data-train]')) {
    const k = el.dataset.train;
    if (el.type === 'checkbox') el.checked = t[k]; else el.value = t[k];
    el.addEventListener('change', () => {
      if (el.type === 'checkbox') t[k] = el.checked;
      else {
        const n = Math.round(Number(el.value));
        t[k] = Math.max(Number(el.min), Math.min(Number(el.max), n || Number(el.min)));
        el.value = t[k];
      }
      saveTrain();
      renderTrain();
    });
  }
  $('#trainProfs').addEventListener('click', (e) => {
    const c = e.target.closest('[data-prof]');
    if (!c) return;
    t.prof = c.dataset.prof;
    saveTrain();
    renderTrain();
  });
  $('#tab-train').addEventListener('change', (e) => {
    const el = e.target.closest('[data-xp]');
    if (!el) return;
    if (Number(el.value) > 0) t.xp[el.dataset.xp] = Number(el.value); else delete t.xp[el.dataset.xp];
    saveTrain();
    renderTrain();
  });
}

// ---------- gathering ----------
const FAMILIES = { odyle: 'Odyle', ore: 'Ore', gem: 'Gems', log: 'Logs', herb: 'Herbs', cooking: 'Cooking ingredients' };
const gatherSortVal = {
  name: (r) => r.name,
  price: (r) => r.tiers[0].asIs?.gross ?? null,
  perGather: (r) => r.perGather,
  steady: (r) => r.steady,
  perHour: (r) => r.perHour,
  perDay: (r) => r.perDay,
  sold: (r) => listingsSold(r.tiers[0]),
  nodes: (r) => r.nodes,
};
const listingsSold = (t) => (t.sold.server == null && t.sold.world == null ? null : (t.sold.server ?? 0) + (t.sold.world ?? 0));
const chancePct = (p) => (p * 100).toFixed(p < 0.1 ? 1 : 0) + '%';
const few = (n) => (n >= 10 ? fmt(n) : n >= 1 ? n.toFixed(1).replace(/\.0$/, '') : n.toFixed(2));

function gatherAction(t) {
  if (!t.use) return '<span class="neg">No price on either market</span>';
  const sell = `<b class="act main">Sell</b> on ${badge(t.use.sale.market)}`;
  if (!t.use.steps.length) return sell;
  const path = t.use.steps.map((s) => `<b class="act morph">Morph</b> into ${s.to.quantity > 1 ? s.to.quantity + ' ' : ''}${esc(s.to.name)} <span class="dim">(${PROFESSIONS[s.profession]} ${s.level})</span>`).join(', then ');
  const asIs = t.asIs ? `<div class="dim">You'd keep ${fmt(t.asIs.net)} selling it as it is.</div>` : '';
  return `${path}, then ${sell}${asIs}`;
}

function gatherDetail(r, places) {
  const n = Math.min(GATHER_CAP, state.gather.perDay);
  const rowsHtml = r.tiers.map((t, i) => `<tr>
    <td class="left">${itemCell(t.icon, (t.count > 1 ? `${t.count}× ` : '') + t.name, t.grade)}</td>
    <td>${chancePct(t.chance)}</td>
    <td>${few(t.perDay)}</td>
    <td class="left uses">${gatherAction(t)}</td>
    <td>${t.use ? fmt(t.use.net) : '—'}</td>
    <td>${fmt(t.value)}<div class="meta">${r.perGather > 0 ? Math.round((t.value / r.perGather) * 100) : 0}%</div></td>
    <td>${fmtVol(listingsSold(t))}</td>
    ${i && t.id === r.tiers[0].id ? '<td></td><td></td>' : ['server', 'world'].map((m) => priceInput(m, t.id, basisPrice(findListing(state.ctx, m, t.id), state.settings.sellBasis), false, 'sale')).join('')}
  </tr>`).join('');
  const near = gatherPlaces(places, state.gatherData, raceOf(state.server), r.name).slice(0, 6);
  const pace = state.gather.pace[r.name];
  const bonus = r.bonus.map((b) => {
    const s = state.scen.unitSale(b.id);
    return `${esc(b.name)}${s && s.market !== 'keep' ? ` (sells for about ${fmt(s.gross)})` : ''}`;
  }).join(' and ');
  return `<div class="detail-grid one"><div>
      <h4>What you get from ${fmt(n)} gathers, and what to do with it</h4>
      <table class="mini"><tr><th class="left">Result</th><th>Chance</th><th title="Average number of units">You get</th><th class="left">What to do</th><th title="After tax, per gathered unit">You keep, each</th><th title="What this result adds to the average gather">Adds per gather</th><th title="Listings sold a day, both markets. One listing can be a whole stack.">Listings sold/day</th><th>Server price</th><th>World price</th></tr>${rowsHtml}</table>
      <div class="note">${r.tiers.length === 2 ? `<span class="warn">Nobody has recorded the chance of ${r.family === 'cooking' ? 'getting 3' : 'a Fresh one'}, so this uses the chance of a Fine or better ore.</span> ` : ''}Can also drop ${bonus}. The chance isn't known, so it isn't counted.${r.gauge > 360 ? ` Each gather takes longer than Odyle (gauge ${r.gauge} against 360), so your pace may be lower.` : ''}</div>
    </div><div class="where">
      <h4>Where most of it grows</h4>
      <table class="mini"><tr><th class="left">Teleport point</th><th>Nodes</th></tr>${near.map((p) => `<tr><td class="left">${esc(p.name)} <span class="dim">${esc(p.zone)}</span></td><td>${p.count}</td></tr>`).join('')}</table>
      <div class="note"><label class="inline" title="Successful gathers an hour for this material. Blank uses the pace at the top.">Your pace here <input type="number" data-pace="${esc(r.name)}" min="1" max="2000" step="10" value="${pace ?? ''}" placeholder="${state.gather.perHour}" /> an hour</label></div>
    </div></div>`;
}

function renderGather() {
  const body = $('#gatherTable tbody');
  if (!body || state.tab !== 'gather') return;
  const msg = (m) => { body.innerHTML = `<tr><td colspan="8" class="left dim">${m}</td></tr>`; $('#gatherSummary').innerHTML = ''; };
  if (state.gatherError) return msg(`Could not load the gathering data: ${esc(state.gatherError)}`);
  if (!state.gatherData || !state.ctx) return msg('Loading…');
  const g = state.gather;
  const race = raceOf(state.server);
  const counts = GATHER_SAMPLE.map((n, i) => n + (g.counts[i] || 0));
  const rows = gatherPlan(state.ctx, state.settings, state.scen, state.gatherData, race, { ...g, counts });
  const n = Math.min(GATHER_CAP, g.perDay);
  $('#gatherFaction').textContent = state.server.name;
  $('#gatherRadius').textContent = state.gatherData.radius;
  $('#gatherBuilt').textContent = state.gatherData.builtAt;
  markSorted('#gatherTable', state.sort.gather);

  const top = [...rows].sort((a, b) => b.perGather - a.perGather)[0];
  const fastest = [...rows].sort((a, b) => b.perHour - a.perHour)[0];
  const calm = [...rows].sort((a, b) => b.steady - a.steady)[0];
  const rare = top.tiers.length > 2 ? top.tiers.slice(2) : [];
  $('#gatherSummary').innerHTML = `Best to farm: <b>${esc(top.name)}</b>, about <b>${fmt(top.perGather)}</b> Kinah a gather after tax. ${fmt(n)} gathers average <b>${fmt(top.perDay)}</b> and take about ${few(top.hours)} hours.
    ${rare.length ? `<span class="warn">${Math.round((1 - top.steady / top.perGather) * 100)}% of that comes from a few rare finds (about ${rare.map((t) => `${few(t.perDay)} ${esc(t.name)}`).join(' and ')})</span>; without them it's ${fmt(top.steady * n)}.` : ''}
    ${calm.name !== top.name ? `Best without rare finds: <b>${esc(calm.name)}</b>, ${fmt(calm.steady)} a gather${calm.tiers.length === 2 ? ` (if the ${chancePct(calm.tiers[1].chance)} chance of ${calm.family === 'cooking' ? 'getting 3' : 'a Fresh one'} is right)` : ''}.` : ''}
    ${fastest.name !== top.name ? `Best per hour at the paces you've set: <b>${esc(fastest.name)}</b>.` : ''}
    ${g.counts.some(Boolean) ? `Odds use your ${fmt(g.counts.reduce((a, b) => a + (b || 0), 0))} results plus the posted session.` : ''}`;

  body.innerHTML = sortRows([...rows], gatherSortVal, state.sort.gather).map((r) => {
    const open = state.gatherOpen.has(r.name);
    const sold = listingsSold(r.tiers[0]);
    const first = r.tiers[0];
    return `<tr class="row${open ? ' open' : ''}" data-name="${esc(r.name)}">
      <td class="left">${itemCell(r.icon, r.name, 11, `${FAMILIES[r.family]}${r.missing.length ? ` · <span class="warn">no price for ${esc([...new Set(r.missing)].join(', '))}</span>` : ''}`)}</td>
      <td>${first.asIs ? saleAt(first.asIs) : '—'}</td>
      <td><b>${fmt(r.perGather)}</b></td>
      <td>${fmt(r.steady)}</td>
      <td>${fmt(r.perHour)}${g.pace[r.name] ? `<div class="meta">${fmt(r.pace)} an hour</div>` : ''}</td>
      <td>${fmt(r.perDay)}</td>
      <td>${sold == null ? '…' : sold < 10 ? `<span class="warn" title="Few people buy this, so a big pile may sell slowly or push the price down">${fmtVol(sold)}</span>` : fmtVol(sold)}</td>
      <td title="${esc(Object.entries(r.zones).map(([z, c]) => `${z}: ${c}`).join(' · '))}">${fmt(r.nodes)}</td>
    </tr>${open ? `<tr class="detail"><td colspan="8">${gatherDetail(r, rows)}</td></tr>` : ''}`;
  }).join('');

  const only = rows.some((r) => r.name === g.only) ? g.only : '';
  $('#gatherOnly').innerHTML = `<option value="">everything</option>` + rows.map((r) => `<option ${r.name === only ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
  $('#gatherPlaces').innerHTML = `<table class="mini"><tr><th class="left">Teleport point</th><th class="left">Zone</th><th>Nodes</th><th title="One gather from every node counted">One pass</th><th title="Average over the nodes here">Avg. per gather</th><th class="left">What's there (most valuable first)</th></tr>${gatherPlaces(rows, state.gatherData, race, only || null).slice(0, 12).map((p) => `
    <tr><td class="left"><b>${esc(p.name)}</b></td><td class="left">${esc(p.zone)}</td><td>${p.count}</td><td>${fmt(p.value)}</td><td>${fmt(p.perGather)}</td><td class="left uses">${p.nodes.map((x) => `${x.count} ${esc(x.name)}`).join(', ')}</td></tr>`).join('')}</table>`;

  const lv = (fam, key, v) => `<select data-skill="${fam}.${key}">${[0, 1, 2, 3].map((l) => `<option value="${l}" ${l === v ? 'selected' : ''}>${l ? `Level ${l} (${GATHER_SKILL[l] * 100}%)` : 'None'}</option>`).join('')}</select>`;
  const bestOf = Object.keys(FAMILIES).map((f) => [f, rows.filter((r) => r.family === f).sort((a, b) => b.perGather - a.perGather)[0]]).filter(([, r]) => r);
  $('#gatherSkills').innerHTML = `<table class="mini"><tr><th class="left">Material type</th><th class="left" title="Chance to get double">Plentiful Harvest</th><th class="left" title="Chance to roll the grade again; it never goes down">Appraiser</th><th title="Average extra Kinah per gather from level 3, compared with none">Harvest 3 adds</th><th title="Average extra Kinah per gather from level 3, compared with none. Assumes it rolls again with the same odds and keeps the better result.">Appraiser 3 adds</th></tr>${bestOf.map(([f, r]) => `
    <tr><td class="left"><b>${FAMILIES[f]}</b> <span class="dim">best: ${esc(r.name)}</span></td><td class="left">${lv(f, 'harvest', r.skill.harvest)}</td><td class="left">${lv(f, 'appraiser', r.skill.appraiser)}</td><td>${signed(r.harvestGain)}</td><td>${signed(r.appraiserGain)}</td></tr>`).join('')}</table>
    <p class="hint">Maxing all three specialty skills of one type costs 7 points and you get 14 by level 100, enough for two types. The third skill, Seeker, shows nodes on your minimap.</p>`;

  $('#gatherCounts').innerHTML = ['Ordinary', 'Fine', 'Pure', 'Radiant'].map((l, i) => `<label class="inline">${l} <input type="number" min="0" step="1" data-count="${i}" value="${g.counts[i] || ''}" placeholder="0" /> <span class="dim">posted: ${GATHER_SAMPLE[i]}</span></label>`).join('');
}

function initGatherUi() {
  const g = state.gather;
  const done = () => { saveGather(); renderGather(); };
  for (const el of $$('[data-gather]')) {
    const k = el.dataset.gather;
    el.value = g[k];
    el.addEventListener('change', () => {
      g[k] = Math.max(Number(el.min), Math.min(Number(el.max), Math.round(Number(el.value)) || Number(el.min)));
      el.value = g[k];
      done();
    });
  }
  $('#gatherOnly').addEventListener('change', (e) => { g.only = e.target.value; done(); });
  $('#tab-gather').addEventListener('change', (e) => {
    const d = e.target.dataset;
    if (d.count != null) g.counts[d.count] = Math.max(0, Math.round(Number(e.target.value)) || 0);
    else if (d.skill) {
      const [fam, key] = d.skill.split('.');
      g.skills[fam] = { harvest: 0, appraiser: 0, ...g.skills[fam], [key]: Number(e.target.value) };
    } else if (d.pace) {
      if (Number(e.target.value) > 0) g.pace[d.pace] = Number(e.target.value); else delete g.pace[d.pace];
    } else return;
    done();
  });
}

// ---------- sorting UI ----------
function markSorted(table, { key, dir }) {
  $$(`${table} th[data-sort]`).forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === key);
    th.classList.toggle('asc', th.dataset.sort === key && dir === 1);
  });
}
function bindSort(table, which, render) {
  $(`${table} thead`).addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const s = state.sort[which];
    if (s.key === th.dataset.sort) s.dir *= -1;
    else { s.key = th.dataset.sort; s.dir = ['name', 'profession'].includes(s.key) ? 1 : -1; }
    writeUrl();
    render();
  });
}

// ---------- URL state ----------
function writeUrl() {
  const p = new URLSearchParams();
  if (state.server) p.set('server', state.server.serverId);
  p.set('tab', state.tab);
  p.set('sortBy', state.sort.craft.key);
  p.set('sortType', state.sort.craft.dir === 1 ? 'asc' : 'desc');
  history.replaceState(null, '', '?' + p);
}
function readUrl() {
  const p = new URLSearchParams(location.search);
  if (p.get('sortBy') && craftSortVal[p.get('sortBy')]) state.sort.craft.key = p.get('sortBy');
  if (p.get('sortType')) state.sort.craft.dir = p.get('sortType') === 'asc' ? 1 : -1;
  if (['flip', 'supply', 'train', 'gather'].includes(p.get('tab'))) state.tab = p.get('tab');
  return p.get('server') ?? localStorage.getItem('a2cc-server');
}
function showTab(tab) {
  state.tab = tab;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $('#tab-craft').classList.toggle('hidden', tab !== 'craft');
  $('#tab-flip').classList.toggle('hidden', tab !== 'flip');
  $('#tab-supply').classList.toggle('hidden', tab !== 'supply');
  $('#tab-train').classList.toggle('hidden', tab !== 'train');
  $('#tab-gather').classList.toggle('hidden', tab !== 'gather');
  renderTrain();
  renderGather();
  writeUrl();
}

// ---------- settings UI ----------
function initSettingsUi() {
  for (const el of $$('[data-setting]')) {
    const key = el.dataset.setting;
    if (el.type === 'checkbox') el.checked = !!state.settings[key];
    else if ('pct' in el.dataset) el.value = +(state.settings[key] * 100).toFixed(2);
    else el.value = state.settings[key];
    el.addEventListener('change', () => {
      if (el.type === 'checkbox') state.settings[key] = el.checked;
      else if ('pct' in el.dataset) state.settings[key] = Math.max(0, Math.min(Number(el.max) || 100, Number(el.value) || 0)) / 100;
      else if (el.type === 'number') el.value = state.settings[key] = Math.max(0, Number(el.value) || 0);
      else state.settings[key] = el.value;
      // A setting can have a second box (e.g. above the crafting table).
      for (const other of $$(`[data-setting="${key}"]`)) if (other !== el && el.type === 'number') other.value = el.value;
      saveSettings();
      recompute();
    });
  }
  $('#mastery').innerHTML = Object.entries(PROFESSIONS)
    .map(([k, label]) => `<label>${label}<input type="number" min="1" max="120" step="1" data-mastery="${k}" value="${state.settings.mastery[k]}"></label>`)
    .join('');
  $('#mastery').addEventListener('change', (e) => {
    const k = e.target.dataset.mastery;
    if (!k) return;
    state.settings.mastery[k] = Math.max(1, Math.min(120, Math.round(Number(e.target.value) || 1)));
    e.target.value = state.settings.mastery[k];
    saveSettings();
    recompute();
  });
}

// ---------- boot ----------
async function main() {
  initSettingsUi();
  initTrainUi();
  initGatherUi();
  bindSort('#craftTable', 'craft', renderCraft);
  bindSort('#flipTable', 'flip', renderFlips);
  bindSort('#supTable', 'supply', renderSupply);
  bindSort('#gatherTable', 'gather', renderGather);
  const wantServer = readUrl();
  showTab(state.tab);

  await detectStatic();
  try {
    await loadStatic();
    if (STATIC.on) {
      const hosted = new Set(STATIC.meta.servers);
      state.servers = state.servers.filter((s) => hosted.has(s.serverId));
      const races = [...new Set(state.servers.map((s) => s.race))];
      $('#faction').innerHTML = races.map((r) => `<option value="${r}">${FACTIONS[r]}</option>`).join('');
    }
  } catch (e) {
    setStatus('Could not load data from questlog: ' + e.message, true);
    return;
  }
  fillRegions();
  if (!selectServer(wantServer)) {
    const first = state.servers.find((s) => s.serverId === 2319 && !s.world) ?? state.servers.find((s) => !s.world);
    selectServer(first.serverId);
  }

  $('#region').addEventListener('change', () => { fillServers(); onServer(); });
  $('#faction').addEventListener('change', () => { fillServers(); onServer(); });
  $('#server').addEventListener('change', onServer);
  $('#refresh').addEventListener('click', async () => {
    if (STATIC.on) await detectStatic(true); // pick up the latest hourly build
    loadMarkets(true);
  });
  $$('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

  $('#profChips').addEventListener('click', (e) => {
    const c = e.target.closest('[data-prof]');
    if (!c) return;
    state.prof = c.dataset.prof;
    renderChips();
    renderCraft();
  });
  for (const id of ['#search', '#minSold']) $(id).addEventListener('input', renderCraft);
  for (const id of ['#onlyCraftable', '#hideIncomplete', '#onlyWorldGain', '#hideUnknownSr', '#hideBound', '#kindFilter']) $(id).addEventListener('change', () => { renderChips(); renderCraft(); });
  for (const id of ['#flipSearch', '#flipMinListings', '#flipMinSold']) $(id).addEventListener('input', renderFlips);
  for (const id of ['#flipDir', '#flipProfitable']) $(id).addEventListener('change', renderFlips);
  $('#supSearch').addEventListener('input', renderSupply);
  for (const id of ['#supType', '#supMine', '#supHideIncomplete']) $(id).addEventListener('change', renderSupply);
  $('#supClear').addEventListener('click', () => { state.mine.clear(); saveMine(); renderSupply(); });
  $('#supTable tbody').addEventListener('change', (e) => {
    const cb = e.target.closest('input.mine');
    if (!cb) return;
    cb.checked ? state.mine.add(cb.dataset.id) : state.mine.delete(cb.dataset.id);
    saveMine();
    renderSupply();
  });
  $('#supTable tbody').addEventListener('click', (e) => {
    if (e.target.closest('input')) return;
    const tr = e.target.closest('tr.row');
    if (!tr) return;
    const id = tr.dataset.id;
    state.supOpen.has(id) ? state.supOpen.delete(id) : state.supOpen.add(id);
    renderSupply();
  });

  const onPrice = (e) => {
    const inp = e.target.closest('input.px');
    if (inp) setOverride(inp.dataset.m, inp.dataset.id, Number(inp.value));
  };
  const onReset = (e) => {
    const b = e.target.closest('button.rst');
    if (b) { setOverride(b.dataset.m, b.dataset.id, 0); return true; }
    if (e.target.id === 'ovrClear') {
      for (const m of ['server', 'world']) delete state.ovr[marketSid(m)];
      try { localStorage.setItem(OVR_KEY, JSON.stringify(state.ovr)); } catch {}
      recompute();
      return true;
    }
    return false;
  };
  $('#craftTable tbody').addEventListener('change', onPrice);
  $('#ovrList').addEventListener('click', onReset);
  $('#craftTable tbody').addEventListener('click', (e) => {
    if (onReset(e) || e.target.closest('input')) return;
    const tr = e.target.closest('tr.row');
    if (!tr) return;
    const id = tr.dataset.id;
    state.open.has(id) ? state.open.delete(id) : state.open.add(id);
    renderCraft();
  });

  $('#gatherTable tbody').addEventListener('change', onPrice);
  $('#gatherTable tbody').addEventListener('click', (e) => {
    if (onReset(e) || e.target.closest('input, label')) return;
    const tr = e.target.closest('tr.row');
    if (!tr) return;
    const id = tr.dataset.name;
    state.gatherOpen.has(id) ? state.gatherOpen.delete(id) : state.gatherOpen.add(id);
    renderGather();
  });

  await onServer();
}

async function onServer() {
  localStorage.setItem('a2cc-server', $('#server').value);
  state.open.clear();
  state.supOpen.clear();
  await loadMarkets();
}

main();
