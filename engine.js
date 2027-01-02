// Pure calculation engine (no DOM) so it can be unit-tested in Node.
//
// Crafting model:
//  - An attempt consumes all ingredients (a failed craft loses them all).
//  - It succeeds with probability `sr` (from the recipe's success-rate table at
//    your mastery). On success it yields the normal product, or with
//    probability `comboP` the combo product (×2, or the Splendent version).
//  - "Transfer" crafts (no success table, no combo) upgrade an item you own:
//    they can't fail, and the result is bound to you.
//  - Crafting itself costs no Kinah.
// Market model:
//  - Only items in the market's item list can be traded; anything else is
//    bound. Bound results are valued at what the tradable equivalent costs to
//    buy (i.e. what crafting it saves you).
//  - Selling pays the market's sales tax (server 10%, world 20%) plus a ~2%
//    registration fee at listing time.
//  - Volume isn't published, so it's estimated from hourly listing counts:
//    listings that disappear were (mostly) bought.

export const PROFESSIONS = {
  blacksmithing: 'Blacksmithing',
  tailoring: 'Armorsmithing',
  jewelcrafting: 'Handicrafting',
  alchemy: 'Alchemy',
  cooking: 'Cooking',
};

export const DEFAULT_SETTINGS = {
  buyBasis: 'min', // 'min' | 'median'
  sellBasis: 'lower', // 'min' | 'median' | 'lower'
  serverFee: 0.1,
  worldFee: 0.2,
  listingFee: 0.02,
  salesShare: 0.25, // your expected share of an item's daily sales
  buyWorld: true,
  sellWorld: true,
  craftIntermediates: true,
  noCombos: false,
  capAtWorld: true, // your server's buyers can also buy on the world market
  minServerSales: 6, // sell on the world market only if your server sells fewer a day (0: off)
  enhanceStoneValue: 0, // Kinah you'd pay per Enhance Stone (supply request rewards) // true: assume combos never trigger (guaranteed-profit view)
  mastery: { blacksmithing: 100, tailoring: 100, jewelcrafting: 100, alchemy: 100, cooking: 100 },
};

export function iconUrl(icon) {
  if (!icon) return '';
  return 'https://cdn.questlog.gg/aion-2' + icon.split('.')[0].toLowerCase() + '.webp';
}

export function raceOf(server) {
  return server.race === 1 ? 'light' : 'dark';
}

/** The world market shared by a regular server (same region + faction). */
export function worldMarketFor(servers, server) {
  return servers.find((s) => s.world && s.region === server.region && s.race === server.race) ?? null;
}

/**
 * Build lookup tables once per data load.
 * @param {{recipes: object, items: object[], npc: object, serverListings: object[], worldListings: object[]}} data
 */
export function buildContext({ recipes, items, npc, serverListings, worldListings }) {
  const names = new Map(); // id -> name
  const icons = new Map();
  const grades = new Map();
  const idsByName = new Map(); // name -> Set(ids)
  const tradable = new Set((items ?? []).map((i) => String(i.id)));
  const note = (it) => {
    if (!it?.id) return;
    const id = String(it.id);
    if (it.name) {
      names.set(id, it.name);
      if (!idsByName.has(it.name)) idsByName.set(it.name, new Set());
      idsByName.get(it.name).add(id);
    }
    if (it.icon) icons.set(id, it.icon);
    if (it.grade != null) grades.set(id, it.grade);
  };
  for (const it of items ?? []) note(it);

  const recipeList = Object.values(recipes);
  const conversions = new Map(); // itemId -> conversion[]
  const producers = new Map(); // itemId -> recipe[]
  const morphMap = new Map(); // unique morph -> { target, c, races }
  for (const r of recipeList) {
    for (const inp of r.recipeInputItems ?? []) {
      note(inp);
      for (const c of inp.conversions ?? []) {
        c.inputs.forEach(note);
        const list = conversions.get(String(inp.id)) ?? [];
        if (!list.some((x) => x.id === c.id)) list.push(c);
        conversions.set(String(inp.id), list);
        // The same morph appears once per faction under different ids.
        const key = [inp.name, c.productQuantity, ...c.inputs.map((i) => `${i.quantity}×${i.name}`)].join('|');
        const m = morphMap.get(key) ?? { target: inp, c, races: new Set() };
        m.races.add(r.qualificationRace ?? 'any');
        morphMap.set(key, m);
      }
    }
    const out = r.recipeOutputItems ?? {};
    note(out.productItem);
    note(out.comboProductItem);
    if (out.productItem && r.recipeInputItems?.length) {
      for (const p of [out.productItem, out.comboProductItem]) {
        if (!p) continue;
        const list = producers.get(String(p.id)) ?? [];
        if (!list.includes(r)) list.push(r);
        producers.set(String(p.id), list);
      }
    }
  }

  // A combo is a second craft with its own success table, listed as a
  // separate input-less recipe with the same output.
  const comboRecipes = new Map();
  for (const r of recipeList) {
    const o = r.recipeOutputItems?.productItem;
    if (r.learnType === 'combo' && o && r.successRates?.length) comboRecipes.set(`${o.id}x${o.quantity}`, r);
  }
  for (const r of recipeList) {
    const o = r.recipeOutputItems?.comboProductItem;
    const c = o && comboRecipes.get(`${o.id}x${o.quantity}`);
    if (c) comboCraft.set(r, c);
  }

  // Transfer upgrades to "Splendent X" consume the X you own; the data lists
  // only the extra materials, so add X as an input.
  const inputs = new Map();
  for (const r of recipeList) {
    const list = [...(r.recipeInputItems ?? [])];
    const prod = r.recipeOutputItems?.productItem;
    if (!r.masteryGrade && list.length && prod?.name?.startsWith('Splendent ')) {
      const baseName = prod.name.slice('Splendent '.length);
      const ids = [...(idsByName.get(baseName) ?? [])];
      const baseId = ids.find((id) => tradable.has(id)) ?? ids.find((id) => producers.has(id)) ?? ids[0];
      if (baseId) {
        list.unshift({ id: baseId, name: baseName, icon: icons.get(baseId), grade: grades.get(baseId), quantity: 1, conversions: [], upgradeBase: true });
      }
    }
    inputs.set(r, list);
  }

  // Morphs as recipe-shaped rows, so they're priced like any craft: inputs
  // bought (or made) as cheaply as possible, the result sold. They can't fail.
  const morphs = [...morphMap.values()].map(({ target, c, races }) => ({
    id: 'morph-' + c.id,
    name: target.name,
    icon: target.icon,
    grade: target.grade,
    mainCategory: c.profession,
    masteryLevel: c.masteryLevel ?? 0,
    qualificationRace: races.size === 1 && !races.has('any') ? [...races][0] : null,
    successRates: [c.successRate || 1],
    isMorph: true,
    recipeInputItems: c.inputs.map((i) => ({ ...i, conversions: [] })),
    recipeOutputItems: { productItem: { id: String(target.id), name: target.name, icon: target.icon, grade: target.grade, quantity: c.productQuantity || 1 } },
  }));

  const toMap = (list) => new Map((list ?? []).map((l) => [String(l.itemId), l]));
  return {
    recipes: recipeList,
    morphs,
    inputs,
    names,
    icons,
    grades,
    idsByName,
    tradable,
    conversions,
    producers,
    npc: new Map(Object.entries(npc ?? {}).map(([k, v]) => [String(k), v])),
    markets: { server: toMap(serverListings), world: toMap(worldListings) },
    volume: { server: new Map(), world: new Map() }, // itemId -> volume estimate
  };
}

export function inputsOf(ctx, r) {
  return ctx.inputs.get(r) ?? r.recipeInputItems ?? [];
}

export function isTradable(ctx, id) {
  return ctx.tradable.has(String(id));
}

/** "transfer" (can't fail, bound result) | "advancement" | "craft" */
export function craftKind(r) {
  if (r.isMorph) return 'morph';
  if (r.learnType === 'advancement') return 'advancement';
  if (!r.successRates?.length && !r.recipeOutputItems?.comboProductItem) return 'transfer';
  return 'craft';
}

/**
 * Find the market listing for an item. The same gear has one id per faction
 * (e.g. Orichalcum Cloak 210760023 Elyos / 210760024 Asmodian) and recipes
 * may name the other faction's id, so fall back to a tradable item with the
 * same name, preferring the most-listed one. Untradable (bound) ids never
 * match unless `equivalent` is set.
 */
export function findListing(ctx, market, id, { equivalent = false } = {}) {
  id = String(id);
  if (!equivalent && !ctx.tradable.has(id)) return null;
  const map = ctx.markets[market];
  const direct = map.get(id);
  if (direct) return direct;
  const name = ctx.names.get(id);
  if (!name) return null;
  let best = null;
  for (const other of ctx.idsByName.get(name) ?? []) {
    const l = map.get(other);
    if (l && (!best || (l.listings ?? 0) > (best.listings ?? 0))) best = l;
  }
  return best;
}

export function basisPrice(listing, basis) {
  if (!listing) return null;
  const min = listing.minPrice > 0 ? listing.minPrice : null;
  const med = listing.median7d > 0 ? listing.median7d : null;
  if (basis === 'median') return med ?? min;
  if (basis === 'lower') return min != null && med != null ? Math.min(min, med) : (min ?? med);
  if (basis === 'higher') return min != null && med != null ? Math.max(min, med) : (min ?? med);
  return min ?? med;
}

/**
 * A price you set yourself for an item on one market. It replaces the market
 * price for both buying and selling there, and works even if it isn't listed.
 * settings.overrides = { server: { itemId: price }, world: { itemId: price } }
 */
export function overridePrice(settings, market, id) {
  const v = settings.overrides?.[market]?.[String(id)];
  return v > 0 ? v : null;
}

export function buyPrice(ctx, market, id, settings, opts) {
  return overridePrice(settings, market, id) ?? basisPrice(findListing(ctx, market, id, opts), settings.buyBasis);
}

export function sellPrice(ctx, market, id, settings) {
  return overridePrice(settings, market, id) ?? basisPrice(findListing(ctx, market, id), settings.sellBasis);
}

/**
 * What you can actually sell one unit for on `market`. Buyers on your server
 * can also buy on the world market, so with settings.capAtWorld a sale on
 * your server can't be above the world price. World buyers come from every
 * server and can't see yours, so the world price is never capped. When
 * nobody is selling it on your server you can list it there at the world
 * price (same price for the buyer, lower tax for you): `empty`. A sale price
 * you typed in yourself for your server is taken as is.
 */
export function salePrice(ctx, market, id, settings) {
  const p = sellPrice(ctx, market, id, settings);
  if (market !== 'server' || !settings.capAtWorld || overridePrice(settings, 'server', id) != null) return { price: p, capped: false };
  const w = sellPrice(ctx, 'world', id, settings);
  if (p == null) return w != null ? { price: w, capped: false, empty: true } : { price: null, capped: false };
  return w != null && w < p ? { price: w, capped: true, listed: p } : { price: p, capped: false };
}

/**
 * Your server is far smaller than the world market. If it sells fewer than
 * settings.minServerSales of an item a day, returns that number: only sell the
 * item on the world market. Returns null if your server is fine, if sales
 * there haven't loaded yet, or if the world market has no price to sell at.
 * Nothing listed on your server counts as no sales.
 */
export function slowOnServer(ctx, settings, id) {
  const min = settings.minServerSales ?? 0;
  if (!(min > 0) || !isTradable(ctx, id) || sellPrice(ctx, 'world', id, settings) == null) return null;
  const hid = historyItemId(ctx, 'server', id);
  const v = hid == null ? { soldPerDay: 0 } : ctx.volume.server.get(String(hid));
  if (!v) return null;
  const sold = v.soldPerDay ?? 0; // too little history to see a sale
  return sold < min ? sold : null;
}

/** Which of `markets` to sell `id` on (see slowOnServer). */
export function marketsToSell(ctx, settings, id, markets) {
  return markets.includes('world') && slowOnServer(ctx, settings, id) != null ? markets.filter((m) => m !== 'server') : markets;
}

/** Units of `id` one attempt of recipe `r` yields on average (success × combo). */
export function recipeYield(r, id, settings) {
  id = String(id);
  const { sr } = successRate(r, settings.mastery[r.mainCategory] ?? 0);
  const { product, combo, p, pRaw, pc } = comboInfo(r, settings);
  let y = 0;
  if (String(product.id) === id) y += (1 - p) * product.quantity;
  if (combo && String(combo.id) === id) y += p * pc * combo.quantity;
  return y * sr;
}

/** Fraction of the sale price you keep: minus sales tax and registration fee. */
export function keepRate(settings, market) {
  const tax = market === 'world' ? settings.worldFee : settings.serverFee;
  return 1 - tax - (settings.listingFee ?? 0);
}

export function successRate(recipe, level) {
  const s = recipe.successRates;
  if (!s?.length) return { sr: 1, known: craftKind(recipe) === 'transfer' };
  const i = Math.max(0, Math.min(s.length - 1, level - (recipe.masteryLevel ?? 0)));
  return { sr: s[i], known: true };
}

export function canCraft(recipe, settings) {
  return (settings.mastery[recipe.mainCategory] ?? 0) >= (recipe.masteryLevel ?? 0);
}

const comboCraft = new WeakMap(); // recipe -> its combo's recipe (success table)

/**
 * Normal and combo outputs. `pc` is the combo craft's own success chance. `p` is the combo chance used in the maths: 0 in
 * no-combo mode (settings.noCombos), so every result is what you'd get if a
 * combo never triggered. `pRaw` is the recipe's real combo chance.
 */
function comboInfo(recipe, settings) {
  const out = recipe.recipeOutputItems ?? {};
  const pRaw = out.comboProductItem ? (out.comboProbability ?? 0) / 10000 : 0;
  // Triggering a combo starts a second craft that can fail, losing the item.
  const c = comboCraft.get(recipe);
  const pc = c ? successRate(c, settings?.mastery?.[recipe.mainCategory] ?? 0).sr : 1;
  return { product: out.productItem, combo: out.comboProductItem ?? null, p: settings?.noCombos ? 0 : pRaw, pRaw, pc };
}

/**
 * A pricing scenario: which markets you may buy from / sell to.
 * Returns memoised helpers for ingredient cost and product sale value.
 */
export function makeScenario(ctx, settings, { buyMarkets, sellMarkets }) {
  const memo = new Map();
  const visiting = new Set();

  /** Cheapest way to obtain one unit of `id`. */
  function unitCost(id) {
    id = String(id);
    if (memo.has(id)) return memo.get(id);
    const options = [];
    for (const m of buyMarkets) {
      const p = buyPrice(ctx, m, id, settings);
      if (p != null) options.push({ cost: p, source: m });
    }
    if (ctx.npc.has(id)) options.push({ cost: ctx.npc.get(id), source: 'npc' });

    if (settings.craftIntermediates && !visiting.has(id)) {
      visiting.add(id);
      for (const c of ctx.conversions.get(id) ?? []) {
        if ((settings.mastery[c.profession] ?? 0) < (c.masteryLevel ?? 0)) continue;
        let total = 0;
        for (const inp of c.inputs) total += unitCost(inp.id).cost * inp.quantity;
        const yieldQty = (c.productQuantity || 1) * (c.successRate || 1);
        if (Number.isFinite(total)) options.push({ cost: total / yieldQty, source: 'morph', via: c });
      }
      for (const r of ctx.producers.get(id) ?? []) {
        if (!canCraft(r, settings)) continue;
        const yieldQty = recipeYield(r, id, settings);
        if (!yieldQty) continue;
        const cost = recipeCost(r).cost;
        if (Number.isFinite(cost)) options.push({ cost: cost / yieldQty, source: 'craft', via: r });
      }
      visiting.delete(id);
    }

    let best = { cost: Infinity, source: null };
    for (const o of options) if (o.cost < best.cost) best = o;
    // Training: making it in that profession gives XP, so prefer it at a
    // near-equal cost, one at a time rather than in a x10 batch.
    if (settings.trainProf && best.source === 'craft') {
      const size = (o) => o.via.recipeOutputItems.productItem.quantity;
      const own = options.filter((o) => o.source === 'craft' && o.via.mainCategory === settings.trainProf && o.cost <= best.cost * (1 + CLOSE_ENOUGH));
      if (own.length) best = own.reduce((a, b) => (size(b) < size(a) ? b : a));
    }
    // Don't memoise a result that was truncated by a cycle guard further up.
    if (visiting.size === 0 || best.source) memo.set(id, best);
    return best;
  }

  function recipeCost(r) {
    let cost = 0;
    const missing = [];
    for (const inp of inputsOf(ctx, r)) {
      const u = unitCost(inp.id);
      if (!Number.isFinite(u.cost)) missing.push(inp.name);
      cost += u.cost * inp.quantity;
    }
    return { cost, missing };
  }

  /**
   * Best value of one unit: after-fee sale on a market, or for a bound item
   * the price of buying its tradable equivalent ("keep").
   */
  function unitSale(id) {
    if (!isTradable(ctx, id)) {
      let best = null;
      for (const m of buyMarkets) {
        const p = buyPrice(ctx, m, id, settings, { equivalent: true });
        if (p != null && (!best || p < best.gross)) best = { net: p, gross: p, market: 'keep', from: m };
      }
      return best;
    }
    let best = null;
    for (const m of marketsToSell(ctx, settings, id, sellMarkets)) {
      const s = unitSaleOn(id, m);
      if (s && (!best || s.net > best.net)) best = s;
    }
    return best;
  }

  /** Value of one tradable unit sold on market `m` (after fees), or null. */
  function unitSaleOn(id, m) {
    if (!isTradable(ctx, id)) return null;
    const { price, capped, listed, empty } = salePrice(ctx, m, id, settings);
    if (price == null) return null;
    return { net: price * keepRate(settings, m), gross: price, market: m, capped, listed, empty: !!empty };
  }

  return { unitCost, recipeCost, unitSale, unitSaleOn, sellMarkets };
}

function evaluateRecipe(ctx, settings, scen, r) {
  const level = settings.mastery[r.mainCategory] ?? 0;
  const { sr } = successRate(r, level);
  const { product, combo, p, pRaw, pc } = comboInfo(r, settings);
  const { cost, missing } = scen.recipeCost(r);
  const main = scen.unitSale(product.id);
  const bonus = combo ? scen.unitSale(combo.id) : null;
  if (!main) missing.push(product.name + (isTradable(ctx, product.id) ? ' (sale price)' : ' (no tradable equivalent)'));
  const mainValue = main ? main.net * product.quantity : 0;
  const comboValue = combo ? (bonus ? bonus.net * combo.quantity : mainValue) : 0;
  const revenue = sr * ((1 - p) * mainValue + p * pc * comboValue);
  const profit = revenue - cost;
  // What there is to sell: average units per attempt of each item, and what
  // one brings in on each market it can be sold on, best first. A same-item
  // combo (food ×2) is just more of the main item; a different combo item has
  // its own markets and its own buyers.
  const sells = [];
  if (main && main.market !== 'keep') {
    const other = combo && bonus && String(combo.id) !== String(product.id) && combo.name !== product.name;
    const add = (role, item, units) => {
      const markets = role === 'combo' && bonus.market === 'keep' ? [bonus]
        : marketsToSell(ctx, settings, item.id, scen.sellMarkets).map((m) => scen.unitSaleOn(item.id, m)).filter(Boolean);
      sells.push({
        role, item, units,
        on: markets.map((s) => ({ market: s.market, net: s.net })).sort((a, b) => b.net - a.net),
        // Your server sells too few of these a day, so it's left out (else null).
        slowHere: scen.sellMarkets.includes('world') ? slowOnServer(ctx, settings, item.id) : null,
      });
    };
    const extra = combo && !other ? p * pc * (bonus ? combo.quantity : product.quantity) : 0;
    add('main', product, sr * ((1 - p) * product.quantity + extra));
    if (other && p > 0) add('combo', combo, sr * p * pc * combo.quantity);
  }
  // What one attempt can actually turn out as (revenue is the average of these).
  const result = (kind, chance, value, extra = {}) => ({ kind, chance, value, profit: value - cost, ...extra });
  const outcomes = [result('normal', sr * (1 - p), mainValue, { item: product })];
  if (combo && p > 0) outcomes.push(result('combo', sr * p * pc, comboValue, { item: combo }));
  const lost = 1 - outcomes.reduce((n, o) => n + o.chance, 0);
  if (lost > 1e-9) outcomes.push(result('lost', lost, 0));
  return {
    sells,
    cost,
    revenue,
    outcomes,
    sale: main,
    comboSale: bonus,
    // What combos add per attempt compared with never getting one.
    comboBonus: sr * p * (pc * comboValue - mainValue),
    profit,
    margin: cost > 0 ? profit / cost : null,
    sellMarket: main?.market ?? null,
    comboSellMarket: bonus?.market ?? null,
    missing,
    complete: missing.length === 0,
  };
}

/** Evaluate every recipe for a faction under both scenarios. */
export function evaluate(ctx, settings, race) {
  const serverOnly = makeScenario(ctx, settings, { buyMarkets: ['server'], sellMarkets: ['server'] });
  const best = makeScenario(ctx, settings, {
    buyMarkets: settings.buyWorld ? ['server', 'world'] : ['server'],
    sellMarkets: settings.sellWorld ? ['server', 'world'] : ['server'],
  });

  const rows = [];
  for (const r of [...ctx.recipes, ...(settings.showMorphs === false ? [] : ctx.morphs)]) {
    if (r.qualificationRace && r.qualificationRace !== race) continue;
    if (!r.recipeInputItems?.length || !r.recipeOutputItems?.productItem) continue;
    const level = settings.mastery[r.mainCategory] ?? 0;
    const { sr, known } = successRate(r, level);
    const { product, combo, p, pRaw, pc } = comboInfo(r, settings);
    const s = evaluateRecipe(ctx, settings, serverOnly, r);
    const b = evaluateRecipe(ctx, settings, best, r);
    const bound = !isTradable(ctx, product.id);
    rows.push({
      recipe: r,
      id: r.id,
      name: r.name,
      icon: product.icon ?? r.icon,
      grade: product.grade ?? r.grade,
      profession: r.mainCategory,
      level: r.masteryLevel ?? 0,
      masteryGrade: r.masteryGrade ?? null,
      kind: craftKind(r),
      bound,
      inputs: inputsOf(ctx, r),
      sr,
      srKnown: known,
      craftable: canCraft(r, settings),
      product,
      combo,
      comboP: p,
      comboPRaw: pRaw,
      comboSr: pc,
      // Units of the main product a single attempt yields on average.
      unitsPerAttempt: sr * ((1 - p) * product.quantity + (combo && combo.name === product.name ? p * pc * combo.quantity : 0)),
      server: s,
      best: b,
      gain: s.complete && b.complete ? b.profit - s.profit : b.complete ? b.profit : null,
    });
  }
  return { rows, serverOnly, best };
}

/**
 * The whole crafting route for one attempt of `r`, as a flat list in display
 * order. Ingredients that are cheapest to craft or morph are expanded into
 * their own ingredients (depth + 1), with quantities scaled to what this one
 * attempt needs, including the extra attempts that failures cost.
 */
export function craftTree(ctx, settings, scen, r, maxDepth = 6) {
  const out = [];
  const walk = (inputs, mult, depth, path) => {
    for (const inp of inputs) {
      const id = String(inp.id);
      const u = scen.unitCost(id);
      const quantity = inp.quantity * mult;
      const node = {
        id,
        name: inp.name ?? ctx.names.get(id) ?? id,
        icon: inp.icon ?? ctx.icons.get(id),
        grade: inp.grade ?? ctx.grades.get(id),
        quantity,
        depth,
        upgradeBase: !!inp.upgradeBase,
        server: buyPrice(ctx, 'server', id, settings),
        world: buyPrice(ctx, 'world', id, settings),
        npc: ctx.npc.get(id) ?? null,
        overridden: { server: overridePrice(settings, 'server', id) != null, world: overridePrice(settings, 'world', id) != null },
        chosen: u,
        total: u.cost * quantity,
        how: null,
      };
      out.push(node);
      if (depth >= maxDepth || path.has(id)) continue;
      const next = new Set(path).add(id);
      if (u.source === 'craft') {
        const sub = u.via;
        const y = recipeYield(sub, id, settings);
        const { sr, known } = successRate(sub, settings.mastery[sub.mainCategory] ?? 0);
        node.how = { kind: 'craft', recipe: sub, profession: sub.mainCategory, level: sub.masteryLevel ?? 0, sr, srKnown: known, perAttempt: y, attempts: quantity / y };
        // Needing a Splendent item means crafting the ordinary one until a combo
        // gives it; needing the ordinary one leaves spare combo items.
        const { product, combo, p, pc } = comboInfo(sub, settings);
        if (combo && String(combo.id) !== String(product.id)) {
          const lucky = String(combo.id) === id;
          if (lucky) node.how.viaCombo = { item: product, p, pc };
          const other = lucky ? product : combo;
          const units = node.how.attempts * sr * (lucky ? 1 - p : p * pc) * other.quantity;
          const sale = units > 0 ? scen.unitSale(other.id) : null;
          if (units > 0) node.how.spare = { name: other.name, units, value: sale && sale.market !== 'keep' ? sale.net * units : null };
        }
        walk(inputsOf(ctx, sub), quantity / y, depth + 1, next);
      } else if (u.source === 'morph') {
        const c = u.via;
        const y = (c.productQuantity || 1) * (c.successRate || 1);
        node.how = { kind: 'morph', profession: c.profession, level: c.masteryLevel ?? 0, sr: c.successRate || 1, srKnown: true, perAttempt: y, attempts: quantity / y };
        walk(c.inputs, quantity / y, depth + 1, next);
      }
    }
  };
  walk(inputsOf(ctx, r), 1, 0, new Set([String(r.recipeOutputItems?.productItem?.id)]));
  return out;
}

/** Per-ingredient breakdown (top level only). */
export function ingredientBreakdown(ctx, settings, scen, r) {
  return inputsOf(ctx, r).map((inp) => {
    const u = scen.unitCost(inp.id);
    return {
      id: inp.id,
      name: inp.name,
      icon: inp.icon,
      grade: inp.grade,
      quantity: inp.quantity,
      upgradeBase: !!inp.upgradeBase,
      server: buyPrice(ctx, 'server', inp.id, settings),
      world: buyPrice(ctx, 'world', inp.id, settings),
      npc: ctx.npc.get(String(inp.id)) ?? null,
      chosen: u,
      total: u.cost * inp.quantity,
    };
  });
}

// ---------- volume ----------

/**
 * Estimate sales from hourly history points [ts, min, ?, ?, listingCount]:
 * every drop in the listing count between consecutive hours is counted as
 * sold. This is a floor for sales (a sale and a new listing in the same hour
 * cancel out) and also counts the odd cancellation or expiry.
 */
export function estimateVolume(points) {
  const pts = (points ?? []).filter((p) => Number.isFinite(p?.[4])).sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) return { soldPerDay: null, hours: 0, sold: 0, samples: pts.length };
  let sold = 0;
  for (let i = 1; i < pts.length; i++) sold += Math.max(0, pts[i - 1][4] - pts[i][4]);
  const hours = (pts[pts.length - 1][0] - pts[0][0]) / 3600_000;
  return { soldPerDay: hours > 0 ? (sold / hours) * 24 : null, hours, sold, samples: pts.length };
}

/** The listed item id whose history describes `id` on a market. */
export function historyItemId(ctx, market, id) {
  return findListing(ctx, market, id)?.itemId ?? null;
}

/**
 * Volume-adjusted figures for a row, using whatever estimates have loaded.
 * You can sell up to your `salesShare` of each item's daily sales on each
 * market, best-paying market first. Your server usually pays more per sale
 * (lower tax), the world sells more. A market with nothing listed counts as
 * no sales (its demand can't be seen).
 *
 * The ordinary item and a different combo item (a Splendent) have separate
 * buyers, so each has its own limit, and anything made beyond it counts for
 * nothing. Finds the number of crafts a day that earns the most: profit only
 * changes direction where one item's sales run out, so those are checked.
 * `soldPerDay` and `market` describe the item that brings in most of the money.
 */
export function rowVolume(ctx, settings, row) {
  const market = row.best.sellMarket;
  if (row.bound || !row.best.complete || (market !== 'server' && market !== 'world')) return null;
  let pending = false;
  let waiting = false;
  const items = row.best.sells.filter((x) => x.units > 0).map((x) => {
    const parts = [];
    for (const { market: m, net } of x.on) {
      if (m === 'keep') { parts.push({ market: m, net, soldPerDay: null, limit: Infinity }); continue; }
      const hid = historyItemId(ctx, m, x.item.id);
      const v = hid != null ? ctx.volume[m].get(String(hid)) : { soldPerDay: 0 };
      if (!v) { pending = true; continue; }
      parts.push({ market: m, net, soldPerDay: v.soldPerDay, limit: (v.soldPerDay ?? 0) * settings.salesShare });
    }
    if (!parts.length) waiting = true;
    return { ...x, parts };
  });
  if (waiting || !items.length) return { market, loaded: false };

  const profitAt = (crafts) => items.reduce((sum, x) => {
    let left = crafts * x.units;
    for (const p of x.parts) {
      const n = Math.min(left, p.limit);
      sum += n * p.net;
      left -= n;
    }
    return sum;
  }, -crafts * row.best.cost);
  const stops = [];
  for (const x of items) {
    let total = 0;
    for (const p of x.parts) {
      total += p.limit;
      if (total > 0 && Number.isFinite(total)) stops.push({ crafts: total / x.units, item: x, profit: 0 });
    }
  }
  for (const s of stops) s.profit = profitAt(s.crafts);
  let best = stops.reduce((a, b) => (a && a.profit >= b.profit ? a : b), null);
  // Never pays: show what the smallest of those amounts would lose.
  if (best && best.profit <= 0) best = stops.reduce((a, b) => (b.crafts < a.crafts ? b : a));
  const crafts = best?.crafts ?? 0;

  for (const x of items) {
    let left = crafts * x.units;
    for (const p of x.parts) {
      p.yourUnits = Math.min(left, p.limit);
      left -= p.yourUnits;
    }
    x.unsold = left;
    const used = x.parts.filter((p) => p.yourUnits > 1e-9);
    const shown = used.length ? used : [x.parts[0]];
    x.market = shown.length > 1 ? 'both' : shown[0].market;
    x.soldPerDay = shown.some((p) => p.soldPerDay == null) ? null : shown.reduce((n, p) => n + p.soldPerDay, 0);
  }
  const key = items.reduce((a, b) => (b.units * b.parts[0].net > a.units * a.parts[0].net ? b : a));
  return {
    loaded: true,
    pending,
    items,
    key,
    market: key.market,
    soldPerDay: key.soldPerDay,
    profitPerDay: best?.profit ?? 0,
    craftsPerDay: crafts,
    limitedBy: best?.item ?? null,
  };
}

/**
 * Straight market-to-market flips between the server and its world market.
 * profit = destination price after fees - source price.
 */
export function arbitrage(ctx, settings) {
  const ids = new Set([...ctx.markets.server.keys(), ...ctx.markets.world.keys()]);
  const out = [];
  for (const id of ids) {
    const s = ctx.markets.server.get(id);
    const w = ctx.markets.world.get(id);
    if (!s || !w) continue;
    const ovS = overridePrice(settings, 'server', id);
    const ovW = overridePrice(settings, 'world', id);
    const buyS = ovS ?? basisPrice(s, settings.buyBasis);
    const buyW = ovW ?? basisPrice(w, settings.buyBasis);
    const sellW = ovW ?? basisPrice(w, settings.sellBasis);
    // Your server's buyers can buy on the world market instead (see salePrice).
    const sellS = ovS ?? Math.min(basisPrice(s, settings.sellBasis), settings.capAtWorld ? sellW : Infinity);
    const toServer = sellS * keepRate(settings, 'server') - buyW; // buy world, sell server
    const toWorld = sellW * keepRate(settings, 'world') - buyS; // buy server, sell world
    const slowHere = toServer >= toWorld ? slowOnServer(ctx, settings, id) : null;
    const dir = toServer >= toWorld && slowHere == null ? 'toServer' : 'toWorld';
    const profit = dir === 'toServer' ? toServer : toWorld;
    const buy = dir === 'toServer' ? buyW : buyS;
    const dest = dir === 'toServer' ? 'server' : 'world';
    out.push({
      id,
      name: ctx.names.get(id) ?? id,
      icon: ctx.icons.get(id),
      grade: ctx.grades.get(id),
      server: s,
      world: w,
      dir,
      dest,
      slowHere, // selling on your server pays more, but too few sell there
      buy,
      profit,
      margin: buy > 0 ? profit / buy : null,
      destListings: dest === 'server' ? s.listings : w.listings,
    });
  }
  return out;
}

/**
 * Daily figures for a flip. You sell up to your `salesShare` of the
 * destination's sales, but can't flip more than you can buy: what's listed on
 * the source market now, or what sells there a day if that's more (sellers
 * keep restocking at about that rate).
 */
export function flipVolume(ctx, settings, f) {
  const source = f.dest === 'server' ? 'world' : 'server';
  const sold = (m) => ctx.volume[m].get(String(f.id))?.soldPerDay ?? null;
  if (!ctx.volume[f.dest].has(String(f.id))) return { loaded: false };
  const soldPerDay = sold(f.dest);
  const sourceSold = sold(source);
  const buyable = Math.max(f[source].listings ?? 0, sourceSold ?? 0);
  const canSell = soldPerDay != null ? soldPerDay * settings.salesShare : null;
  const yourUnits = canSell != null ? Math.min(canSell, buyable) : null;
  return {
    loaded: true,
    source,
    soldPerDay,
    sourceSold,
    sourceLoaded: ctx.volume[source].has(String(f.id)),
    buyable,
    yourUnits,
    limitedBy: canSell != null && buyable < canSell ? 'buying' : 'selling',
    profitPerDay: yourUnits != null ? f.profit * yourUnits : null,
  };
}

// ---------- Abyss Supply Requests ----------
export const SUPPLY_TAB_NAMES = { tab_01: 'Emergency', tab_02: 'Weekly', tab_03: 'Regular: Craft', tab_04: 'Regular: Boss' };
export const ABYSS_POINTS_ID = '930100003';
export const ENHANCE_STONE_ID = '930100023';

/**
 * Price every supply request at its cheapest fill: for each eligible item the
 * cheapest of buying it (allowed markets) or crafting it (scen.unitCost), then
 * the cheapest item × the number required. kinahPerAp is that cost, minus the
 * value you put on the Enhance Stones it also pays, per Abyss Point.
 */
export function evaluateSupply(ctx, settings, scen, requests) {
  const esValue = Number(settings.enhanceStoneValue) || 0;
  return requests.map((req) => {
    const byName = new Map(); // the same item can appear under several ids
    for (const it of req.items) {
      const u = scen.unitCost(it.id);
      const prev = byName.get(it.name);
      if (!prev || u.cost < prev.cost) byName.set(it.name, { ...it, cost: u.cost, source: u.source, via: u.via ?? null });
    }
    const options = [...byName.values()].sort((a, b) => a.cost - b.cost);
    const best = options[0] ?? null;
    const complete = !!best && Number.isFinite(best.cost);
    const cost = complete ? best.cost * req.count : null;
    const ap = req.rewards.find((r) => r.id === ABYSS_POINTS_ID)?.count ?? 0;
    const stones = req.rewards.find((r) => r.id === ENHANCE_STONE_ID)?.count ?? 0;
    const other = req.rewards.filter((r) => r.id !== ABYSS_POINTS_ID && r.id !== ENHANCE_STONE_ID);
    const net = complete ? cost - stones * esValue : null;
    return {
      ...req,
      type: SUPPLY_TAB_NAMES[req.tab] ?? req.tab,
      options, best, complete, cost, ap, stones, other, net,
      kinahPerAp: complete && ap > 0 ? net / ap : null,
    };
  });
}

/** Item name -> best Abyss Points per item delivered, for tagging crafting rows. */
export function supplyDemand(requests) {
  const out = new Map();
  for (const req of requests) {
    const ap = req.rewards.find((r) => r.id === ABYSS_POINTS_ID)?.count ?? 0;
    if (!ap) continue;
    const per = ap / (req.count || 1);
    for (const it of req.items) {
      const cur = out.get(it.name);
      if (!cur || per > cur.apPerItem) out.set(it.name, { apPerItem: per, request: req.name, type: SUPPLY_TAB_NAMES[req.tab] ?? req.tab });
    }
  }
  return out;
}

// ---------- Training (mastery levelling) ----------
// XP per craft isn't in questlog's data. These are players' measurements
// (aion2.gaming.tools for the global version; guards and the level-80
// material from Inven posts on the Korean one). They depend only on the
// recipe's level and type, and line up closely: a recipe without a combo gives
// 1/1.3 of one with a combo, and gear gives about 2.7 / 4 / 5 times as much
// (basic / Expert's / Artisan's). Gaps are filled in from that and flagged.
const XP_MEASURED = {
  combo: { 1: 26, 5: 31, 10: 39, 20: 60, 25: 74, 30: 97, 35: 120, 40: 147, 45: 181 },
  plain: { 1: 20, 5: 24, 51: 195, 65: 260 },
  batch: { 25: 112 }, // x10 / x30 recipes
  gear: { 3: 76, 5: 84, 15: 193, 20: 240, 30: 488, 35: 600 },
};
const XP_CURVE = [[1, 20], [5, 23.8], [10, 30], [20, 46.2], [25, 56.9], [30, 74.6], [35, 92.3], [40, 113], [45, 139], [51, 195], [65, 260], [80, 383]];
const XP_GEAR_FACTOR = { 600: 2.7, 700: 4, 800: 5 }; // by craft gauge (tier)
export const XP_FAIL = 0.3; // of the normal XP
export const XP_COMBO = 1.3;
export const XP_COMBO_FAIL = 0.65;
const XP_TOP = XP_CURVE.at(-1)[0]; // beyond this nobody has published figures

function curveXp(level) {
  if (level >= XP_TOP) return XP_CURVE.at(-1)[1];
  for (let i = 1; i < XP_CURVE.length; i++) {
    const [l0, x0] = XP_CURVE[i - 1], [l1, x1] = XP_CURVE[i];
    if (level <= l1) return x0 * (x1 / x0) ** ((level - l0) / (l1 - l0));
  }
}

/**
 * Mastery XP for one successful craft (no combo): { xp, source } where source
 * is 'yours' | 'measured' | 'estimated', or null when there's nothing to go on.
 */
export function recipeXp(r, own = {}) {
  if (own[r.id] > 0) return { xp: Number(own[r.id]), source: 'yours' };
  const level = r.masteryLevel;
  if (r.isMorph || !level || craftKind(r) !== 'craft') return null;
  const out = r.recipeOutputItems ?? {};
  const gear = r.craftGauge > 400;
  const batch = !gear && (out.productItem?.quantity ?? 1) >= 10;
  const type = gear ? (out.comboProductItem ? 'gear' : null) : batch ? 'batch' : out.comboProductItem ? 'combo' : 'plain';
  const known = type && XP_MEASURED[type][level];
  if (known) return { xp: known, source: 'measured' };
  let k = out.comboProductItem ? XP_COMBO : 1;
  if (gear) k *= XP_GEAR_FACTOR[r.craftGauge] ?? NaN; // Dragon Lord gear: unknown
  if (batch) k *= 112 / 56.9;
  const xp = Math.round(curveXp(level) * k);
  return xp > 0 ? { xp, source: 'estimated' } : null;
}

/** Average XP of one attempt, counting failures, combos and failed combos. */
export function expectedXp(r, settings, xp) {
  const { sr } = successRate(r, settings.mastery[r.mainCategory] ?? 0);
  const { p, pc } = comboInfo(r, settings);
  return xp * (sr * (1 - p + p * (pc * XP_COMBO + (1 - pc) * XP_COMBO_FAIL)) + (1 - sr) * XP_FAIL);
}

const LISTINGS_PER_DAY = 10; // world market: 10 a day; server: 10 slots
const CLOSE_ENOUGH = 0.05; // costs this close count as equal: fewer crafts wins
const STAY = 0.15; // keep crafting the same thing unless switching saves this much

/**
 * A crafting route as things to do, per attempt: what to buy, then what to
 * morph or craft first (deepest first, so each is ready when it's needed).
 * `sig` changes whenever the way of doing it does.
 */
export function routeActions(tree, r) {
  const buys = new Map();
  const makes = new Map();
  const stack = [];
  for (const n of tree) {
    const parent = stack[n.depth - 1] ?? null; // { make } of what this goes into
    stack.length = n.depth;
    const use = parent
      ? { kind: parent.kind, name: parent.name }
      : { kind: 'craft', name: r.recipeOutputItems.productItem.name };
    if (parent) {
      const i = parent.inputs.get(n.id) ?? { id: n.id, name: n.name, quantity: 0 };
      i.quantity += n.quantity;
      parent.inputs.set(n.id, i);
    }
    const shared = { id: n.id, name: n.name, icon: n.icon, grade: n.grade };
    if (!n.how) {
      const key = n.id + '|' + n.chosen.source;
      const b = buys.get(key) ?? { ...shared, key, source: n.chosen.source, quantity: 0, total: 0, uses: new Map() };
      b.quantity += n.quantity;
      b.total += n.total;
      b.uses.set(use.kind + '|' + use.name, use);
      buys.set(key, b);
      continue;
    }
    const sub = n.how.recipe ?? null;
    const key = `${n.how.kind}|${sub?.id ?? n.chosen.via.id}|${n.id}`;
    const out = sub?.recipeOutputItems.productItem;
    const m = makes.get(key) ?? {
      ...shared, key, kind: n.how.kind, recipe: sub, depth: 0, attempts: 0, quantity: 0, total: 0, inputs: new Map(),
      // Made only as a lucky combo of another recipe (e.g. the Splendent version).
      viaCombo: sub && String(out.id) !== n.id && out.name !== n.name ? out.name : null,
      profession: n.how.profession, level: n.how.level,
      perCraft: sub ? out.quantity : n.how.perAttempt,
      buyInstead: Math.min(n.server ?? Infinity, n.world ?? Infinity, n.npc ?? Infinity),
    };
    m.depth = Math.max(m.depth, n.depth);
    m.attempts += n.how.attempts;
    m.quantity += n.quantity;
    m.total += n.total;
    makes.set(key, m);
    stack[n.depth] = m;
  }
  const list = [...makes.values()].sort((a, b) => b.depth - a.depth);
  return { buys: [...buys.values()], makes: list, sig: [...buys.keys(), ...makes.keys()].sort().join(' ') };
}

/** Add `n` attempts of a route to a stage, starting a new part if the route changed. */
function addRoute(step, route, level, n) {
  let part = step.parts.at(-1);
  if (part?.sig !== route.sig) {
    part = { sig: route.sig, from: level, to: level + 1, attempts: 0, buys: new Map(), makes: new Map() };
    step.parts.push(part);
  }
  part.to = level + 1;
  part.attempts += n;
  for (const b of route.buys) {
    const e = part.buys.get(b.key) ?? { ...b, quantity: 0, total: 0 };
    e.quantity += n * b.quantity;
    e.total += n * b.total;
    part.buys.set(b.key, e);
  }
  for (const m of route.makes) {
    const e = part.makes.get(m.key) ?? { ...m, attempts: 0, quantity: 0, total: 0, perAttempt: [...m.inputs.values()].map((i) => ({ ...i, quantity: i.quantity / m.attempts })) };
    e.attempts += n * m.attempts;
    e.quantity += n * m.quantity;
    e.total += n * m.total;
    part.makes.set(m.key, e);
  }
}

/**
 * Turn a part's average amounts into whole crafts, working back from the
 * recipe itself, so each thing you make is enough for the step after it
 * (a x10 batch needs all its ingredients even if you only use six).
 */
function wholeCrafts(ctx, part, r) {
  const ceil = (n) => Math.ceil(n - 1e-6);
  const need = new Map();
  const add = (id, q) => need.set(String(id), (need.get(String(id)) ?? 0) + q);
  const planned = new Map(); // how much of each item the route gets in total
  for (const x of [...part.buys.values(), ...part.makes.values()]) planned.set(x.id, (planned.get(x.id) ?? 0) + x.quantity);
  part.attempts = ceil(part.attempts);
  for (const i of inputsOf(ctx, r)) add(i.id, i.quantity * part.attempts);
  for (const m of [...part.makes.values()].reverse()) {
    const unit = m.total / m.quantity;
    const q = (need.get(m.id) ?? 0) * (m.quantity / planned.get(m.id));
    const attempts = ceil(q / (m.quantity / m.attempts));
    for (const i of m.perAttempt) add(i.id, i.quantity * attempts);
    Object.assign(m, { attempts, quantity: q, total: q * unit });
  }
  for (const b of part.buys.values()) {
    const unit = b.total / b.quantity;
    const q = ceil((need.get(b.id) ?? 0) * (b.quantity / planned.get(b.id)));
    Object.assign(b, { quantity: q, total: q * unit });
  }
}

/** Everything about training on recipe `r` at the mastery in `settings`. */
function trainingOption(ctx, settings, scen, r, own, sell, measuredOnly = false) {
  const x = recipeXp(r, own);
  if (!x || (measuredOnly && x.source === 'estimated')) return null;
  const { cost } = scen.recipeCost(r);
  if (!Number.isFinite(cost)) return null;
  const tree = craftTree(ctx, settings, scen, r);
  // Ingredients you craft yourself in the same profession give XP too.
  let xp = expectedXp(r, settings, x.xp);
  const subs = []; // ingredient crafts per attempt: { recipe, attempts }
  let guess = x.source === 'estimated';
  for (const n of tree) {
    if (n.how?.kind === 'craft') subs.push({ recipe: n.how.recipe, attempts: n.how.attempts });
    if (n.how?.kind === 'craft' && n.how.profession === r.mainCategory) {
      const sub = recipeXp(n.how.recipe, own);
      if (sub && !(measuredOnly && sub.source === 'estimated')) {
        xp += expectedXp(n.how.recipe, settings, sub.xp) * n.how.attempts;
        if (sub.source === 'estimated') guess = true;
      }
    }
  }
  const { sr } = successRate(r, settings.mastery[r.mainCategory] ?? 0);
  const { product, combo, p, pc } = comboInfo(r, settings);
  const sales = new Map(); // item id -> { units, net } sold per attempt
  const made = new Map(); // item id -> units you end up with per attempt
  const addMade = (item, units) => {
    if (!(units > 0)) return;
    const id = String(item.id);
    made.set(id, { name: item.name, units: (made.get(id)?.units ?? 0) + units });
    const v = sell ? scen.unitSale(item.id) : null;
    if (!v || v.market === 'keep') return;
    const e = sales.get(id) ?? { units: 0, net: v.net, market: v.market };
    e.units += units;
    sales.set(id, e);
  };
  addMade(product, sr * (1 - p) * product.quantity);
  if (combo) addMade(combo, sr * p * pc * combo.quantity);
  return { recipe: r, gear: r.craftGauge > 400, cost, xp, xpEach: x.xp, xpSource: x.source, guess, sr, tree, route: routeActions(tree, r), subs, made, work: 1 + subs.reduce((n, c) => n + c.attempts, 0), sales };
}

/**
 * Cheapest way to train `prof` from level `from` to `to`. Level by level it
 * crafts whatever has the lowest net cost per XP at that mastery. Selling the
 * results lowers the cost, but only for as many as you could sell in
 * `sellDays` (your share of each item's estimated daily sales); with no sales
 * estimate nothing is counted. Gear doesn't stack, so it's also limited to 10
 * listings a day per market. Assumes XP per craft doesn't fall as you
 * outlevel a recipe (nobody reports that it does).
 * @param levels  [{level, exp}] XP needed for each level
 */
export function trainingPlan(ctx, settings, race, prof, { from, to, levels, sell = true, sellDays = 7, measuredOnly = false, ownXp = {} }) {
  const need = new Map(levels.map((l) => [l.level, l.exp]));
  const recipes = ctx.recipes.filter((r) => r.mainCategory === prof && r.recipeInputItems?.length && (!r.qualificationRace || r.qualificationRace === race));
  const left = new Map(); // item id -> units you could still sell
  const sellOn = (id) => marketsToSell(ctx, settings, id, settings.sellWorld ? ['server', 'world'] : ['server']);
  const capacity = (id) => {
    if (!left.has(id)) {
      let n = 0;
      for (const m of sellOn(id)) {
        const hid = historyItemId(ctx, m, id);
        n += (hid != null ? ctx.volume[m].get(String(hid))?.soldPerDay ?? 0 : 0) * settings.salesShare * sellDays;
      }
      left.set(id, n);
    }
    return left.get(id);
  };
  // Gear is listed one piece at a time, and listings are limited per market.
  const slots = { server: LISTINGS_PER_DAY * sellDays, world: settings.sellWorld ? LISTINGS_PER_DAY * sellDays : 0 };
  const gearMarkets = (ids) => ['server', 'world'].filter((m) => ids.some((id) => sellOn(id).includes(m)));
  const gearSlots = (ids) => gearMarkets(ids).reduce((n, m) => n + slots[m], 0);
  const steps = [];
  const at = (level) => {
    const s = { ...settings, trainProf: prof, mastery: { ...settings.mastery, [prof]: level } };
    const scen = makeScenario(ctx, s, {
      buyMarkets: s.buyWorld ? ['server', 'world'] : ['server'],
      sellMarkets: s.sellWorld ? ['server', 'world'] : ['server'],
    });
    return { s, scen };
  };
  let stuck = null;
  for (let level = from; level < to && stuck == null; level++) {
    const { s, scen } = at(level);
    if (level === 50) {
      // The promotion test: craft one item that can't fail and hand it in.
      const r = recipes.find((x) => x.learnType === 'advancement' && x.masteryLevel === 50);
      const cost = r ? scen.recipeCost(r).cost : NaN;
      const tree = r ? craftTree(ctx, s, scen, r) : [];
      const step = { kind: 'promotion', recipe: r, from: 50, to: 51, attempts: 1, cost: Number.isFinite(cost) ? cost : 0, priced: Number.isFinite(cost), sold: 0, xp: 0, parts: [], made: new Map() };
      steps.push(step);
      if (Number.isFinite(cost)) {
        const route = routeActions(tree, r);
        addRoute(step, route, 50, 1);
      }
      continue;
    }
    const options = recipes.filter((r) => canCraft(r, s))
      .map((r) => trainingOption(ctx, s, scen, r, ownXp, sell, measuredOnly))
      .filter(Boolean);
    let xpLeft = need.get(level) ?? 0;
    for (let guard = 0; xpLeft > 1e-6 && guard < 500; guard++) {
      const all = [];
      for (const o of options) {
        let live = [...o.sales].filter(([id]) => capacity(id) > 1e-6);
        if (o.gear && gearSlots(live.map(([id]) => id)) < 1e-6) live = [];
        const sold = live.reduce((n, [, x]) => n + x.units * x.net, 0);
        all.push({ o, live, sold, perXp: (o.cost - sold) / o.xp });
      }
      if (!all.length) { stuck = level; break; }
      // Cheapest per XP; among near-equals the one needing the fewest crafts,
      // and no switching recipe for a small gain.
      const low = all.reduce((a, b) => (b.perXp < a.perXp ? b : a));
      const gross = (c) => c.o.cost / c.o.xp;
      const within = (c, k) => c.perXp - low.perXp <= k * Math.min(gross(c), gross(low));
      const near = all.filter((c) => within(c, CLOSE_ENOUGH));
      const pace = (c) => c.o.xp / c.o.work;
      let best = near.reduce((a, b) => (pace(b) > pace(a) ? b : a));
      const same = all.find((c) => c.o.recipe === steps.at(-1)?.recipe && within(c, STAY));
      if (same && pace(same) * 1.5 >= pace(best)) best = same;
      const { o, live, sold } = best;
      let n = xpLeft / o.xp;
      for (const [id, x] of live) n = Math.min(n, capacity(id) / x.units);
      if (o.gear && live.length) {
        const pieces = live.reduce((k, [, x]) => k + x.units, 0);
        const ids = live.map(([id]) => id);
        n = Math.min(n, gearSlots(ids) / pieces);
        let used = n * pieces;
        for (const m of gearMarkets(ids)) {
          const k = Math.min(slots[m], used);
          slots[m] -= k;
          used -= k;
        }
      }
      for (const [id, x] of live) left.set(id, Math.max(0, left.get(id) - n * x.units));
      xpLeft -= n * o.xp;
      const last = steps.at(-1);
      const step = last?.recipe === o.recipe ? last
        : { kind: 'craft', recipe: o.recipe, from: level, to: level + 1, attempts: 0, cost: 0, sold: 0, xp: 0, xpEach: o.xpEach, xpSource: o.xpSource, guess: false, subs: new Map(), parts: [], made: new Map() };
      if (step !== last) steps.push(step);
      step.to = level + 1;
      step.attempts += n;
      step.cost += n * o.cost;
      step.sold += n * sold;
      step.xp += n * o.xp;
      step.guess ||= o.guess;
      addRoute(step, o.route, level, n);
      for (const [id, x] of o.made) {
        const e = step.made.get(id) ?? { name: x.name, units: 0, sold: 0, markets: new Set() };
        e.units += n * x.units;
        const s1 = live.find(([k]) => k === id)?.[1];
        if (s1) { e.sold += n * s1.units; e.markets.add(s1.market); }
        step.made.set(id, e);
      }
      for (const c of o.subs) step.subs.set(c.recipe, (step.subs.get(c.recipe) ?? 0) + n * c.attempts);
    }
  }
  const shopping = new Map();
  for (const step of steps) {
    for (const part of step.parts) {
      wholeCrafts(ctx, part, step.recipe);
      for (const b of part.buys.values()) {
        const e = shopping.get(b.key) ?? { ...b, quantity: 0, total: 0, uses: new Map() };
        e.quantity += b.quantity;
        e.total += b.total;
        for (const [k, u] of b.uses) e.uses.set(k, u);
        shopping.set(b.key, e);
      }
      // A one-off craft costs what you actually have to buy for it.
      if (step.kind === 'promotion') step.cost = [...part.buys.values()].reduce((n, b) => n + b.total, 0);
    }
  }
  const sum = (k) => steps.reduce((n, x) => n + x[k], 0);
  return {
    steps, stuck,
    shopping: [...shopping.values()].sort((a, b) => b.total - a.total),
    cost: sum('cost'), sold: sum('sold'), net: sum('cost') - sum('sold'), xp: sum('xp'),
    crafts: steps.filter((x) => x.kind === 'craft').reduce((n, x) => n + x.attempts + [...x.subs.values()].reduce((a, b) => a + b, 0), 0),
  };
}

/** Every trainable recipe at one mastery level, cheapest per XP first. */
export function trainingOptions(ctx, settings, race, prof, level, ownXp = {}) {
  const s = { ...settings, trainProf: prof, mastery: { ...settings.mastery, [prof]: level } };
  const scen = makeScenario(ctx, s, {
    buyMarkets: s.buyWorld ? ['server', 'world'] : ['server'],
    sellMarkets: s.sellWorld ? ['server', 'world'] : ['server'],
  });
  return ctx.recipes
    .filter((r) => r.mainCategory === prof && r.recipeInputItems?.length && (!r.qualificationRace || r.qualificationRace === race) && canCraft(r, s))
    .map((r) => trainingOption(ctx, s, scen, r, ownXp, true))
    .filter(Boolean)
    .map((o) => {
      const sold = [...o.sales.values()].reduce((n, x) => n + x.units * x.net, 0);
      return { ...o, sold, costPerXp: o.cost / o.xp, netPerXp: (o.cost - sold) / o.xp };
    })
    .sort((a, b) => a.costPerXp - b.costPerXp);
}

// ---------- gathering ----------

/** Gathers the game allows per day on one server (since 28 October 2026). */
export const GATHER_CAP = 1000;
/**
 * Grade odds aren't published. These are units of each grade from the one
 * complete session a player has posted (Diamond nodes, a bit over an hour:
 * inven.co.kr/board/aion2/6444/501). Better numbers: your own counts.
 */
export const GATHER_SAMPLE = [183, 50, 4, 1];
/** Chance per level of Plentiful Harvest (double) and Appraiser (reroll). */
export const GATHER_SKILL = [0, 0.1, 0.2, 0.3];

/**
 * Chance of each result of one gather. Nodes with two results (herbs: normal
 * or Fresh, cooking: 1 or 3) use the chance of a Fine or better one, as
 * nothing has been recorded for them. Appraiser sometimes rolls again and
 * never gives a lower grade, so the better of the two rolls is kept.
 */
export function gatherOdds(tierCount, counts, appraiser = 0) {
  const total = counts.reduce((n, c) => n + c, 0);
  let p = total > 0 ? counts.map((c) => c / total) : GATHER_SAMPLE.map((c) => c / GATHER_SAMPLE.reduce((a, b) => a + b, 0));
  if (tierCount < p.length) p = [...p.slice(0, tierCount - 1), p.slice(tierCount - 1).reduce((a, b) => a + b, 0)];
  const a = GATHER_SKILL[appraiser] ?? 0;
  let below = 0; // chance of rolling a lower result
  return p.map((x) => {
    const best = (below + x) ** 2 - below ** 2; // the better of two rolls is this one
    below += x;
    return (1 - a) * x + a * best;
  });
}

/**
 * The most one gathered unit can bring in: sold as it is, or morphed (any
 * number of times) into something that sells for more. Morphing needs the
 * right profession level. Returns { net, sale, steps } or null; `units` is
 * how many of the final item one gathered unit turns into.
 */
export function bestUse(ctx, settings, scen, race, id, seen = new Set()) {
  id = String(id);
  const sale = isTradable(ctx, id) ? scen.unitSale(id) : null;
  let best = sale ? { net: sale.net, sale, id, units: 1, steps: [] } : null;
  const visited = new Set(seen).add(id);
  for (const m of ctx.morphs) {
    const [inp, ...more] = m.recipeInputItems;
    if (more.length || String(inp.id) !== id) continue; // only morphs that need nothing else
    if (m.qualificationRace && m.qualificationRace !== race) continue;
    if (!canCraft(m, settings)) continue;
    const out = m.recipeOutputItems.productItem;
    if (visited.has(String(out.id))) continue;
    const next = bestUse(ctx, settings, scen, race, out.id, visited);
    if (!next) continue;
    const rate = (out.quantity * m.successRates[0]) / inp.quantity;
    if (!best || next.net * rate > best.net + 1e-9) {
      best = { ...next, net: next.net * rate, units: next.units * rate, steps: [{ from: inp, to: out, profession: m.mainCategory, level: m.masteryLevel }, ...next.steps] };
    }
  }
  return best;
}

/**
 * What gathering each material is worth.
 * opts: counts (units of each grade seen, best estimate of the odds),
 *       skills { family: { harvest: 0-3, appraiser: 0-3 } },
 *       perHour (successful gathers an hour), pace { name: perHour }, perDay.
 * Values are averages per successful gather after tax. `steady` is the part
 * that comes from the two common results, without rare Pure / Radiant finds.
 */
export function gatherPlan(ctx, settings, scen, data, race, opts) {
  const perDay = Math.min(GATHER_CAP, opts.perDay);
  const zones = new Set(data.places.filter((p) => p.race === race).map((p) => p.zone));
  const uses = new Map();
  const use = (id) => {
    if (!uses.has(id)) uses.set(id, bestUse(ctx, settings, scen, race, id));
    return uses.get(id);
  };
  return data.materials.map((mat) => {
    const nodes = Object.entries(mat.zones).filter(([z]) => zones.has(z));
    if (!nodes.length) return null;
    const skill = { harvest: 0, appraiser: 0, ...opts.skills?.[mat.family] };
    const value = (harvest, appraiser, upTo = Infinity) => {
      const odds = gatherOdds(mat.tiers.length, opts.counts, appraiser);
      return (1 + GATHER_SKILL[harvest]) * mat.tiers.reduce((n, t, i) => n + (i < upTo ? odds[i] * t.count * (use(t.id)?.net ?? 0) : 0), 0);
    };
    const odds = gatherOdds(mat.tiers.length, opts.counts, skill.appraiser);
    const tiers = mat.tiers.map((t, i) => {
      const u = use(t.id);
      const units = odds[i] * t.count * (1 + GATHER_SKILL[skill.harvest]);
      const sold = {};
      for (const m of ['server', 'world']) {
        const hid = u && historyItemId(ctx, m, u.id);
        sold[m] = hid == null ? 0 : ctx.volume[m].get(String(hid))?.soldPerDay ?? null;
      }
      return { ...t, chance: odds[i], use: u, asIs: isTradable(ctx, t.id) ? scen.unitSale(t.id) : null, perDay: units * perDay, value: units * (u?.net ?? 0), sold };
    });
    const perGather = value(skill.harvest, skill.appraiser);
    const pace = opts.pace?.[mat.name] > 0 ? opts.pace[mat.name] : opts.perHour;
    return {
      name: mat.name, family: mat.family, gauge: mat.gauge, bonus: mat.bonus, icon: mat.tiers[0].icon,
      tiers, skill, pace,
      nodes: nodes.reduce((n, [, c]) => n + c, 0), zones: Object.fromEntries(nodes),
      perGather,
      steady: value(skill.harvest, skill.appraiser, 2),
      perHour: perGather * pace,
      perDay: perGather * perDay,
      hours: perDay / pace,
      missing: tiers.filter((t) => !t.use).map((t) => t.name),
      // What maxing each specialty skill would add per gather.
      harvestGain: value(3, skill.appraiser) - value(0, skill.appraiser),
      appraiserGain: value(skill.harvest, 3) - value(skill.harvest, 0),
    };
  }).filter(Boolean);
}

/** Teleport points ranked by what one gather from every node around is worth. */
export function gatherPlaces(rows, data, race, only = null) {
  const by = new Map(rows.map((r) => [r.name, r]));
  return data.places.filter((p) => p.race === race).map((p) => {
    const nodes = Object.entries(p.nodes).filter(([n]) => by.has(n) && (!only || n === only))
      .map(([n, count]) => ({ name: n, count, value: count * by.get(n).perGather })).sort((a, b) => b.value - a.value);
    const count = nodes.reduce((n, x) => n + x.count, 0);
    const value = nodes.reduce((n, x) => n + x.value, 0);
    return { zone: p.zone, name: p.name, nodes, count, value, perGather: count ? value / count : 0 };
  }).filter((p) => p.count).sort((a, b) => b.value - a.value);
}
