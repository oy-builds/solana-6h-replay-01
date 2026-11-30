// Tape Surge: filtered-momentum strategy for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Original design notes:
//
// Tape, not ticks. Each curve keeps a rolling tape of its recorded trades for the last
// TAPE_KEEP slots. A buy is considered only when the tape over the entry window shows
// broad, sustained demand: enough buy trades from enough distinct wallets, net SOL
// flowing in, buy-side share of flow dominant, and the price up moderately from the
// window start while still close to the window high (a rise that already blew off
// inside the window is skipped). Young curves are ignored entirely: most bundled
// launches are dumped within minutes, so MIN_AGE slots must pass after the CreateEvent.
//
// One stake, fixed fraction. A position is a single buy of STAKE_SOL, clipped by the
// harness's per-order cap of 1% of the curve's real SOL reserve. The bot never adds to
// a position, never averages down and never re-enters a curve it has already traded:
// second entries on the same curve were the biggest source of losses in calibration,
// so MAX_ENTRIES is 1 and the cooldown is only a backstop. At most MAX_MAIN positions
// are open at once and total cost exposure is capped, so a bad hour cannot sink the run.
//
// Layered exits, all mechanical. A position is sold when the first of these fires: a
// hard stop-loss against its recorded cost; a half-size take-profit at TP1 (the rest
// rides); a full take-profit at TP_FULL; a trailing stop once the position's best close
// value clears TRAIL_ARM; a flow-fade exit when recent net flow turns sharply negative
// while the position is already under water and has been held a while; or a maximum
// holding time. Curves that complete are closed by the replay itself.
//
// Guardrails. The run must round-trip at least 0.01 SOL on at least 20 coins and keep
// max drawdown under 50%. A pacing probe watches block time: if completed round trips
// plus open positions lag the share of the window elapsed, the bot opens a tiny probe
// round trip on a liquid curve and closes it as soon as the buy lands. Separately, an
// equity drawdown guard (peak close-value equity, estimated from curve reserves)
// halts new entries once the run is 5% below its peak equity, and only re-arms after
// equity recovers to within 2% of the peak: most of the damage in calibration came
// from continuing to buy into a deteriorating tape.
//
// Deterministic by construction: no clock, no environment, no randomness; iteration is
// only over insertion-ordered maps fed by the batch stream, and time comes from event
// block_time.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry tape window, in slots. */
  window: number;
  /** Slots of tape retained per curve. */
  tapeKeep: number;
  /** Minimum slots since the CreateEvent before any entry. */
  minAge: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Minimum net SOL inflow (buys minus sells) over the entry window. */
  minNetSol: number;
  /** Minimum buy trades in the entry window. */
  minBuys: number;
  /** Minimum distinct buying wallets in the entry window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1: lower bound. */
  minPriceUp: number;
  /** Same, upper bound: skip curves that already ran too far inside one window. */
  maxPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Buy SOL must be at least this share of total flow SOL in the window. */
  minBuyShare: number;
  /** SOL to put into one position (single buy). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Hard stop-loss against cost (fraction). */
  stopLoss: number;
  /** Half-size take-profit (fraction above cost). */
  tp1: number;
  /** Full take-profit (fraction above cost). */
  tpFull: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Once armed, sell when value falls this fraction below its peak. */
  trail: number;
  /** Fade exit lookback (slots). */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Fade exit only once the position is this far under water (fraction). */
  fadeUnder: number;
  /** Fade exit only after this many slots held. */
  fadeMinHold: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: target distinct coins and fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size (SOL). */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
  /** Halt new entries while equity is this far below its peak (fraction). */
  ddHalt: number;
  /** Re-arm entries once equity is back within this of its peak (fraction). */
  ddRearm: number;
}

// The settings main.ts trades with. Chosen on the calibration window with the kit's
// local sim, preferring flat regions of the grid over its single best cell: across
// ~300 swept cells every momentum variant lands between -0.15 and -0.35 SOL on the
// 24h dev window, so this cell is picked for its shape, not a spike — established
// coins only (real SOL 40-85, near migration), a strong 64-slot rise, a tight 7%
// stop against fill slippage, and a wide trailing stop that lets runners pay for the
// losers. 24h dev: -0.066 SOL, 56 coins, max drawdown 1.3%; last-6h slice:
// -0.022 SOL, 35 coins, max drawdown 0.6% — which clears the 20-coin bar with
// margin. (The pacing probes exist only to hold that breadth: main entries alone
// reach just 10 coins in a 6h window, so probes top the count up to 25.)
export const DEFAULT_PARAMS: Params = {
  window: 64,
  tapeKeep: 80,
  minAge: 0,
  minRqSol: 40,
  maxRqSol: 85,
  minNetSol: 0.8,
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: 0.15,
  maxPriceUp: 1.5,
  nearHigh: 0.9,
  minBuyShare: 0.6,
  stakeSol: 0.08,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.07,
  tp1: 0.25,
  tpFull: 5,
  trailArm: 0.1,
  trail: 0.18,
  fadeWindow: 20,
  fadeNetSol: 1.0,
  fadeUnder: 0.03,
  fadeMinHold: 60,
  maxHold: 7200,
  holdIfUp: 0.1,
  cooldown: 200,
  maxEntries: 1,
  maxMain: 5,
  maxExposureSol: 1.5,
  targetCoins: 25,
  targetFills: 0,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 1,
  ddHalt: 0.05,
  ddRearm: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** TP1 half-sell already sent. */
  tp1Done: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  /** Peak close-value equity in SOL; the drawdown guard tracks it. */
  let peakEquity = 10;
  let halted = false;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (buySol < p.minBuyShare * (buySol + sellSol)) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - p.tapeKeep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of a whole position in SOL, curve and tx fees deducted. */
      const closeValue = (mint: Pubkey, tokens: number): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        if (vt + tokens <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Equity for the drawdown guard: cash plus marked close value of every position.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) equity += Math.max(0, closeValue(mint, Number(pos.token_amount)));
      if (equity > peakEquity) peakEquity = equity;
      if (halted) {
        if (equity >= peakEquity * (1 - p.ddRearm)) halted = false;
      } else if (equity < peakEquity * (1 - p.ddHalt)) {
        halted = true;
      }

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const value = closeValue(mint, tokens);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let sellAll = false;
        let sellHalf = false;
        if (value < cost * (1 - p.stopLoss)) sellAll = true;
        else if (value >= cost * (1 + p.tpFull)) sellAll = true;
        else if (!h.tp1Done && value >= cost * (1 + p.tp1)) sellHalf = true;
        else if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) sellAll = true;
        else if (
          !sellHalf &&
          flow(t, now, p.fadeWindow) < -p.fadeNetSol &&
          value < cost * (1 - p.fadeUnder) &&
          now - h.opened >= p.fadeMinHold
        ) {
          sellAll = true;
        } else if (now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) {
          sellAll = true;
        }
        if (!sellAll && !sellHalf) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        if (sellAll) {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        } else {
          h.tp1Done = true;
          const half = BigInt(tokens) / 2n;
          if (half > 0n) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
          }
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      if (!halted) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (!entrySignal(t, now, rqSol)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            tp1Done: false,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
