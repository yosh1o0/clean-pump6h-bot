// Pullback reversion on established pump.fun curves.
//
// Where momentum bots chase inflow, this bot waits for the opposite shape
// on a curve old enough to have survived its launch: price 25-55% below
// its 600-slot high, real SOL reserve still deep (12-80 SOL, so the curve
// is not abandoned), and the first sign of a bounce — net inflow over the
// last 60 slots from several buyers and price already lifting off the
// window low. It buys small, adds once only if the bounce holds above
// cost, and takes profit mechanically at +22% rather than riding a memecoin
// round trip back down.
//
// Exits: take-profit at 1.22x cost, an 12% stop, a trailing stop after
// +12%, and time stops (4000 slots without progress, 8000 hard) so the
// 6-hour window is recycled. At most three positions and 0.9 SOL of cost
// are open at once — drawdown stays far inside the 50% guardrail.
//
// Guardrail pacing: a >=0.01 SOL round trip on at least 20 coins is
// required. Real trades count; if completed round trips lag a slot-based
// pace, one 0.02 SOL probe on a liquid curve (sold as soon as it lands)
// runs in a reserved position slot.
//
// Deterministic: no clock, no randomness, no network.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const COOLDOWN = 1500;
const MAX_ENTRIES = 2;
const PROBE_SOL = 0.02;
const PROBE_TARGET = 23;

export interface Params {
  minAge: number; minRq: number; maxRq: number;
  lookback: number; minDrawdown: number; maxDrawdown: number;
  bounceWindow: number; minBounceNet: number; minBuyers: number;
  initialSol: number; addSol: number; maxStake: number; maxMain: number;
  maxExposure: number; takeProfit: number; stop: number;
  trailArm: number; trail: number; timeExit: number; hardTimeExit: number;
}
export const DEFAULT_PARAMS: Params = {
  // Revised after dev-window replay (first version: 24h -0.067 SOL, first
  // 6h -0.018, mostly probe costs): deeper required pullback, younger
  // minimum age and a tighter stop took 24h to +0.0003 SOL and the first
  // 6h to -0.014 with 23 round-trip coins and 0.2% max drawdown.
  minAge: 3000, minRq: 12, maxRq: 80,
  lookback: 600, minDrawdown: 0.35, maxDrawdown: 0.55,
  bounceWindow: 60, minBounceNet: 0.2, minBuyers: 4,
  initialSol: 0.06, addSol: 0.04, maxStake: 0.3, maxMain: 3,
  maxExposure: 0.9, takeProfit: 1.22, stop: 0.93,
  trailArm: 1.12, trail: 0.88, timeExit: 4000, hardTimeExit: 8000,
};

interface Tape { slot: number; sol: number; buy: boolean; user: string; price: number }
interface Coin {
  created: number | null; tape: Tape[]; lastSlot: number;
  entries: number; cooldownUntil: number; peakRatio: number;
  entrySlot: number; lastBuySlot: number; probe: boolean;
}

export function createStrategy(P: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const bought = new Set<string>();
  const roundTripped = new Set<string>();
  let firstSlot = -1;
  let probeMint: string | null = null;

  const coin = (mint: string): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = { created: null, tape: [], lastSlot: -1, entries: 0, cooldownUntil: -1, peakRatio: 0, entrySlot: -1, lastBuySlot: -1, probe: false };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();

      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) bought.add(f.mint);
        if (f.side === 'sell' && bought.has(f.mint)) roundTripped.add(f.mint);
      }

      const active: string[] = [];
      for (const e of batch.events) {
        const c = coin(e.mint);
        if (e.event === 'CreateEvent') c.created = e.slot;
        if (e.event === 'TradeEvent') {
          const vq = Number(BigInt(e.virtual_quote_reserves));
          const vt = Number(BigInt(e.virtual_token_reserves));
          c.tape.push({
            slot: e.slot,
            sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
            buy: e.is_buy,
            user: e.user,
            price: vt > 0 ? vq / vt : 0,
          });
          c.lastSlot = e.slot;
          if (c.tape.length > 900) c.tape.splice(0, c.tape.length - 900);
          if (!active.includes(e.mint)) active.push(e.mint);
        }
      }
      if (batch.seq % 2000 === 1999) {
        for (const [mint, c] of coins) {
          if (slot - c.lastSlot > 30_000 && !state.positions.has(mint)) coins.delete(mint);
        }
      }

      const valueRatio = (mint: string): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve || pos.cost_lamports === 0n) return 0;
        const tokens = Number(pos.token_amount);
        const gross = (tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens);
        return gross / Number(pos.cost_lamports);
      };
      const netOver = (c: Coin, span: number): number => {
        let net = 0;
        for (const t of c.tape) if (t.slot >= slot - span) net += t.buy ? t.sol : -t.sol;
        return net;
      };

      const pendingSells = new Set<string>();
      const pendingBuys = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSells.add(p.order.mint);
        else pendingBuys.add(p.order.mint);
      }

      // --- exits --------------------------------------------------------
      let mainHeld = 0;
      let exposure = 0;
      for (const [mint, pos] of state.positions) {
        const c = coin(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (pendingSells.has(mint)) { if (!c.probe) { mainHeld++; exposure += cost; } continue; }
        if (c.probe) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          c.probe = false;
          if (probeMint === mint) probeMint = null;
          continue;
        }
        mainHeld++;
        exposure += cost;
        const ratio = valueRatio(mint);
        c.peakRatio = Math.max(c.peakRatio, ratio);
        const held = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
        const exit =
          ratio >= P.takeProfit ||
          ratio < P.stop ||
          (c.peakRatio >= P.trailArm && ratio < P.trail * c.peakRatio) ||
          (held > P.timeExit && ratio < 1.03) ||
          held > P.hardTimeExit;
        if (exit && !state.curves.get(mint)?.complete) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          c.cooldownUntil = slot + COOLDOWN;
          c.peakRatio = 0;
          c.entrySlot = -1;
          mainHeld--;
          exposure -= cost;
        }
      }
      const selling = new Set(orders.map((o) => o.mint));

      // --- one add if the bounce holds ----------------------------------
      for (const [mint, pos] of state.positions) {
        const c = coin(mint);
        if (c.probe || selling.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost >= P.maxStake || exposure >= P.maxExposure) continue;
        if (slot - c.lastBuySlot < 200) continue;
        const ratio = valueRatio(mint);
        if (ratio < 1.0 || ratio > 1.15) continue;
        if (netOver(c, P.bounceWindow) <= 0) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(Math.min(P.addSol, P.maxStake - cost, P.maxExposure - exposure) * LAMPORTS));
        const amount = want < cap ? want : cap;
        if (amount < 20_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1200 });
        free -= amount + tx;
        exposure += Number(amount) / LAMPORTS;
        c.lastBuySlot = slot;
      }

      // --- entries: deep pullback + first bounce -------------------------
      for (const mint of active) {
        if (mainHeld >= P.maxMain || exposure >= P.maxExposure) break;
        if (state.positions.has(mint) || pendingBuys.has(mint) || selling.has(mint)) continue;
        const c = coin(mint);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.created === null) continue;
        if (slot - c.created < P.minAge || slot < c.cooldownUntil || c.entries >= MAX_ENTRIES) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < P.minRq || rq > P.maxRq) continue;
        let high = 0, low = Infinity, lastPrice = 0, bounceNet = 0, bounceBuys = 0;
        const buyers = new Set<string>();
        let bounceFirstPrice = 0;
        for (const t of c.tape) {
          if (t.slot < slot - P.lookback || t.price <= 0) continue;
          high = Math.max(high, t.price);
          low = Math.min(low, t.price);
          lastPrice = t.price;
          if (t.slot >= slot - P.bounceWindow) {
            if (bounceFirstPrice === 0) bounceFirstPrice = t.price;
            bounceNet += t.buy ? t.sol : -t.sol;
            if (t.buy) { bounceBuys++; buyers.add(t.user); }
          }
        }
        if (high <= 0 || lastPrice <= 0 || !Number.isFinite(low)) continue;
        const drawdown = 1 - lastPrice / high;
        if (drawdown < P.minDrawdown || drawdown > P.maxDrawdown) continue;
        if (lastPrice < low * 1.03) continue; // still making lows: no bounce yet
        if (bounceNet < P.minBounceNet || bounceBuys < 3 || buyers.size < P.minBuyers) continue;
        if (bounceFirstPrice > 0 && lastPrice <= bounceFirstPrice) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.floor(Math.min(P.initialSol, P.maxExposure - exposure) * LAMPORTS));
        const amount = want < cap ? want : cap;
        if (amount < 30_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1200 });
        free -= amount + tx;
        exposure += Number(amount) / LAMPORTS;
        mainHeld++;
        c.entries++;
        c.entrySlot = slot;
        c.lastBuySlot = slot;
        c.peakRatio = 0;
      }

      // --- guardrail probe pacing ---------------------------------------
      const elapsed = slot - firstSlot;
      const paceTarget = Math.min(PROBE_TARGET, 4 + Math.floor(elapsed / 2000));
      const probeBusy = probeMint !== null && (state.positions.has(probeMint) || pendingBuys.has(probeMint));
      if (!probeBusy) probeMint = null;
      if (
        roundTripped.size < paceTarget &&
        probeMint === null &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions
      ) {
        for (const mint of active) {
          if (state.positions.has(mint) || pendingBuys.has(mint) || roundTripped.has(mint) || bought.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < 2.2 || rq > 90) continue;
          const amount = BigInt(Math.floor(PROBE_SOL * LAMPORTS));
          if (amount > state.maxBuyLamports(mint) || free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 2500 });
          coin(mint).probe = true;
          probeMint = mint;
          break;
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
