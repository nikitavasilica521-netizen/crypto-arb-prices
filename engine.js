/*
 * Grid bot simulation engine (paper trading only — never places real orders).
 * Long futures grid on a USDT-margined perpetual, simulated on 1-minute candles.
 *
 * Rules
 *  - Range = start price ± rangePct, split into `levels` steps (geometric).
 *  - Each step ("slot") buys at its lower price and sells at its upper price.
 *  - At start, slots above the current price are bought at market so they can sell on the way up.
 *  - Grid orders are limit orders (maker fee). Market orders pay taker fee.
 *  - Funding is charged on the open long position every 8 hours (default 0.01%).
 *  - Stop-loss: if price falls stopPct below the bottom of the range, everything is closed at market
 *    and the grid restarts around the new price.
 *  - If price rises above the top of the range (everything sold), the grid restarts around the new price.
 */
(function (root) {
  "use strict";

  const DEFAULTS = {
    capital: 10000,     // USDT
    leverage: 1,
    rangePct: 8,        // ± % around start price
    levels: 20,         // number of grid steps
    makerFee: 0.02,     // % (limit orders)
    takerFee: 0.05,     // % (market orders)
    fundingPct: 0.01,   // % per 8h paid by longs (typical default rate)
    stopPct: 4,         // % below range bottom -> close all and restart
    maintPct: 0.5,      // % maintenance margin (liquidation check)
    trendHours: 24,     // after a stop-loss, wait in cash until price is back above its N-hour average (0 = restart at once)
  };

  function buildGrid(st, price, t, reason) {
    const c = st.cfg;
    const lower = price * (1 - c.rangePct / 100), upper = price * (1 + c.rangePct / 100);
    const ratio = Math.pow(upper / lower, 1 / c.levels);
    const lv = [];
    for (let i = 0; i <= c.levels; i++) lv.push(lower * Math.pow(ratio, i));
    const equity = equityAt(st, price);
    const perSlot = (equity * c.leverage) / c.levels; // notional per step
    st.grid = { lower, upper, levels: lv, center: price, t };
    st.slots = [];
    let bought = 0;
    for (let i = 0; i < c.levels; i++) {
      const buy = lv[i], sell = lv[i + 1];
      const qty = perSlot / buy;
      const slot = { buy, sell, qty, holding: false, entry: 0 };
      if (buy > price) { // above current price: buy now at market, sell at its level
        slot.holding = true; slot.entry = price;
        const fee = qty * price * c.takerFee / 100;
        st.cash -= fee; st.fees += fee; bought += qty;
      }
      st.slots.push(slot);
    }
    st.resets.push({ t, price, reason, equity: round2(equityAt(st, price)) });
    if (bought > 0) addTrade(st, t, "BUY", price, bought, null, "grid start (market)");
  }

  function sma(st, n) {
    const h = st.hourly; if (!n || h.length < n) return null;
    let s = 0; for (let i = h.length - n; i < h.length; i++) s += h[i]; return s / n;
  }
  // hourlyCloses: optional recent hourly closes (oldest first) to warm up the trend filter
  function create(cfg, price, t, hourlyCloses) {
    const st = {
      v: 1,
      cfg: Object.assign({}, DEFAULTS, cfg || {}),
      startT: t, startPrice: price, lastT: t, lastPrice: price,
      cash: 0, fees: 0, funding: 0, gridProfit: 0, roundTrips: 0,
      trades: [], resets: [], equityCurve: [], hourly: [], paused: false, pausedSince: null,
      peak: 0, maxDD: 0, lastFundingT: t, liquidated: false,
    };
    st.cash = st.cfg.capital;
    if (hourlyCloses && hourlyCloses.length) st.hourly = hourlyCloses.slice(-200);
    buildGrid(st, price, t, "start");
    st.peak = equityAt(st, price);
    point(st, t, price, true);
    return st;
  }

  function position(st) {
    let qty = 0, cost = 0;
    for (const s of st.slots) if (s.holding) { qty += s.qty; cost += s.qty * s.entry; }
    return { qty, avg: qty ? cost / qty : 0, notional: cost };
  }
  function equityAt(st, price) {
    if (!st.slots) return st.cash;
    let u = 0;
    for (const s of st.slots) if (s.holding) u += s.qty * (price - s.entry);
    return st.cash + u;
  }
  function round2(x) { return Math.round(x * 100) / 100; }

  function addTrade(st, t, side, price, qty, pnl, note) {
    st.trades.push({ t, side, price: +price.toPrecision(8), qty: +qty.toPrecision(6), pnl: pnl == null ? null : round2(pnl), note: note || "" });
    if (st.trades.length > 400) st.trades.splice(0, st.trades.length - 400);
  }

  // Move price from a to b (one straight segment), filling grid orders crossed.
  function move(st, a, b, t) {
    const c = st.cfg;
    if (b < a) {
      for (let i = st.slots.length - 1; i >= 0; i--) {
        const s = st.slots[i];
        if (!s.holding && s.buy < a && s.buy >= b) {
          s.holding = true; s.entry = s.buy;
          const fee = s.qty * s.buy * c.makerFee / 100;
          st.cash -= fee; st.fees += fee;
          addTrade(st, t, "BUY", s.buy, s.qty, null, "grid buy");
        }
      }
    } else if (b > a) {
      for (const s of st.slots) {
        if (s.holding && s.sell > a && s.sell <= b) {
          const fee = s.qty * s.sell * c.makerFee / 100;
          const pnl = s.qty * (s.sell - s.entry) - fee;
          st.cash += s.qty * (s.sell - s.entry) - fee; st.fees += fee;
          if (s.entry === s.buy) { st.roundTrips++; st.gridProfit += pnl; }
          s.holding = false; s.entry = 0;
          addTrade(st, t, "SELL", s.sell, s.qty, pnl, "grid sell");
        }
      }
    }
  }

  function closeAll(st, price, t, why) {
    const c = st.cfg;
    let qty = 0, pnl = 0;
    for (const s of st.slots) if (s.holding) {
      const fee = s.qty * price * c.takerFee / 100;
      const p = s.qty * (price - s.entry) - fee;
      st.cash += p; st.fees += fee; pnl += p; qty += s.qty;
      s.holding = false; s.entry = 0;
    }
    if (qty > 0) addTrade(st, t, "SELL", price, qty, pnl, why);
  }

  function point(st, t, price, force) {
    const eq = equityAt(st, price);
    if (eq > st.peak) st.peak = eq;
    const dd = st.peak > 0 ? (st.peak - eq) / st.peak : 0;
    if (dd > st.maxDD) st.maxDD = dd;
    const last = st.equityCurve[st.equityCurve.length - 1];
    if (force || !last || t - last[0] >= 3600000) {
      st.equityCurve.push([t, round2(eq), +price.toPrecision(8)]);
      if (st.equityCurve.length > 2200) st.equityCurve.splice(1, 1);
    }
  }

  // candles: [[openTime, open, high, low, close], ...] 1-minute, ascending
  function step(st, candles) {
    const c = st.cfg;
    for (const k of candles) {
      const [t, o, h, l, cl] = k;
      if (t <= st.lastT) continue;
      if (st.liquidated) break;
      const path = cl >= o ? [o, l, h, cl] : [o, h, l, cl];
      let prev = st.lastPrice;
      for (const p of path) { move(st, prev, p, t); prev = p; }
      st.lastPrice = cl; st.lastT = t;
      if (t % 3600000 === 3540000) { st.hourly.push(cl); if (st.hourly.length > 200) st.hourly.shift(); }

      // funding every 8h
      while (t - st.lastFundingT >= 8 * 3600000) {
        st.lastFundingT += 8 * 3600000;
        const pos = position(st);
        const f = pos.qty * cl * c.fundingPct / 100;
        st.cash -= f; st.funding += f;
      }
      // liquidation check (worst price in candle)
      const pos = position(st);
      if (pos.qty > 0 && c.leverage > 1) {
        const eqLow = equityAt(st, l);
        if (eqLow <= pos.qty * l * c.maintPct / 100) {
          closeAll(st, l, t, "LIQUIDATED");
          st.liquidated = true; point(st, t, l, true); break;
        }
      }
      // paused after a stop-loss: restart only when the trend turns up
      if (st.paused) {
        const m = sma(st, c.trendHours);
        if (t % 3600000 === 3540000 && m != null && cl > m) { st.paused = false; st.pausedSince = null; buildGrid(st, cl, t, "trend turned up — restart"); }
        point(st, t, cl, false);
        continue;
      }
      // stop-loss below range / restart above range
      if (cl < st.grid.lower * (1 - c.stopPct / 100)) {
        closeAll(st, cl, t, "stop-loss (below range)");
        if (c.trendHours > 0) { st.paused = true; st.pausedSince = t; st.slots = []; st.resets.push({ t, price: cl, reason: "stop-loss — paused, waiting for trend", equity: round2(st.cash) }); }
        else buildGrid(st, cl, t, "stop-loss restart");
      } else if (cl > st.grid.upper && position(st).qty === 0) {
        buildGrid(st, cl, t, "above range restart");
      }
      point(st, t, cl, false);
    }
    return st;
  }

  function summary(st) {
    const price = st.lastPrice, eq = equityAt(st, price), pos = position(st);
    const days = (st.lastT - st.startT) / 86400000;
    return {
      equity: round2(eq), pnl: round2(eq - st.cfg.capital), pnlPct: (eq / st.cfg.capital - 1) * 100,
      holdPct: (price / st.startPrice - 1) * 100 * st.cfg.leverage,
      gridProfit: round2(st.gridProfit), roundTrips: st.roundTrips,
      fees: round2(st.fees), funding: round2(st.funding),
      unrealized: round2(eq - st.cash), cash: round2(st.cash),
      posQty: pos.qty, posAvg: pos.avg, posNotional: round2(pos.qty * price),
      maxDDPct: st.maxDD * 100, days, resets: st.resets.length - 1, paused: st.paused, pausedSince: st.pausedSince,
      trendAvg: sma(st, st.cfg.trendHours),
      price, startPrice: st.startPrice, liquidated: st.liquidated,
      grid: st.grid,
    };
  }

  const api = { DEFAULTS, create, step, summary, equityAt, position, sma };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.GridEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
