// Pump.fun 6H paper bot: early-momentum scalper for agent-fun/replay/v2.
//
// Idea: most pump.fun curves die within minutes, but a real launch shows a short,
// violent burst of buy flow from many distinct wallets in its first minute, before
// the price has run far. This bot watches every curve from its CreateEvent, keeps a
// short rolling tape of its trades, and buys one small fixed stake (0.08 SOL) when
// that burst appears: at least 20 distinct buyers and 1 SOL of net inflow inside a
// 5-slot window, price up 8%+ and sitting near its window high, with the creator
// barely involved. It never pyramids (adds bought higher and lost money in every
// sweep) and never takes profit at a fixed level — the few runners pay for the many
// small losers, so the only hard exit is a 10% stop-loss, plus a trailing stop, a
// fade in net flow, the creator selling, or a time limit. Positions are small (4
// momentum slots + 1 probe slot of the 5-position cap), so the worst case is a slow
// bleed of small losses, never a deep drawdown.
//
// Guardrail probes: the competition needs a >= 0.01 SOL round trip on at least 20 coins.
// When the bot's own fills or distinct coins lag a pace prorated over the 6h window, it
// opens tiny 0.02 SOL probe round trips on liquid curves and sells them as soon as the buy
// lands. Probes cost a few percent each, so they only fire when the momentum entries are
// behind pace.
//
// Deterministic by construction: no clock, no Math.random, no environment reads. Every
// iteration is over insertion-ordered maps fed by the batch stream, in the order the
// harness delivers events. All randomness the harness needs (failed-tx draws) is seeded
// by the hello message, never by this bot.

import { LAMPORTS_PER_SOL, runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
// Curve fee: 95 bps protocol + 30 bps creator = 1.25% each way (fallback bps).
const CURVE_FEE = 0.0125;
const TX_FEE_SOL = 0.000105; // base 5000 + priority 100000 lamports per order.
const SELL_SLIP_BPS = 10_000; // sells always go out wide open.

export interface Params {
  // Entry signal: slots of tape the entry signal looks back over.
  window: number;
  // Slots since CreateEvent before a first buy is allowed / after which it is too late.
  minAge: number;
  maxAge: number;
  // Net SOL (buys minus sells) over the window.
  minNetSol: number;
  // Buy trades / distinct buying wallets in the window.
  minBuys: number;
  minBuyers: number;
  // Price rise over the window: at least this, at most this (already ran too far).
  minUp: number;
  maxUp: number;
  // Price now at least this share of the window high.
  nearHigh: number;
  // Newer-half net inflow at least this multiple of the older half.
  accel: number;
  // Largest single buyer's share of window buy SOL.
  maxBuyerShare: number;
  // Real SOL reserve at entry: at least this (so the 1% cap admits >= 0.01 SOL), at most this.
  minRqSol: number;
  maxRqSol: number;
  // Creator's own buys in the create slot, at most.
  maxDevBuySol: number;
  // Sizing: most SOL at cost in one coin / first buy / each pyramid add / adds per position.
  stakeSol: number;
  initialSol: number;
  addSol: number;
  maxAdds: number;
  // Smallest buy worth paying the tx fee for (above the 0.01 SOL round-trip bar).
  minBuySol: number;
  // Buys tolerate this much move across the 2-slot latency (bps).
  buySlipBps: number;
  // Exits: take-profit / stop-loss as multiples of cost.
  takeProfit: number;
  stopLoss: number;
  // Trailing stop: arms once value >= cost * trailArm, then sells at trailKeep of the peak.
  trailArm: number;
  trailKeep: number;
  // Slots held; the time limit does not apply while up >= holdIfUp.
  maxHold: number;
  holdIfUp: number;
  // Fade exit: slots of tape / exit when net flow over it falls below this (SOL).
  fadeWindow: number;
  fadeNetSol: number;
  // Exit at once on any single recorded sell this big (SOL).
  bigSellSol: number;
  // Slots to wait after an exit before re-buying the same coin; most first buys per coin.
  cooldown: number;
  maxEntries: number;
  // Caps: most momentum positions open at once / most SOL at cost across all positions.
  maxMain: number;
  maxExposureSol: number;
  // Guardrail probes: targets / pace window (s) / probe size (SOL) / probes at once.
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  // Fresh-burst entry: a 5-slot window, at least 20 distinct buyers, >= 1 SOL net
  // inflow, price up >= 8% and near its window high, creator barely involved.
  // Tuned on the dev window with the local sim; the strict filter is what keeps
  // the loss rate down (see the sweep notes in the repo history of this file).
  window: 5,
  minAge: 10,
  maxAge: 150,
  minNetSol: 1.0,
  minBuys: 4,
  minBuyers: 20,
  minUp: 0.08,
  maxUp: 2.0,
  nearHigh: 0.92,
  accel: 1.0,
  maxBuyerShare: 0.6,
  minRqSol: 1.0,
  maxRqSol: 50.0,
  maxDevBuySol: 0.25,
  // One 0.08 SOL buy per coin, no pyramiding (adds bought higher and lost money
  // in every sweep cell) and no take-profit (runners pay for the losers; a fixed
  // +8% cap cost more than it saved). The only hard exit is the 10% stop-loss.
  stakeSol: 0.15,
  initialSol: 0.08,
  addSol: 0.05,
  maxAdds: 0,
  minBuySol: 0.012,
  buySlipBps: 2000,
  takeProfit: 100,
  stopLoss: 0.9,
  trailArm: 1.1,
  trailKeep: 0.85,
  maxHold: 2400,
  holdIfUp: 1.1,
  fadeWindow: 30,
  fadeNetSol: -0.5,
  // A single 1 SOL sell used to cut winners mid-run; only a 5 SOL dump exits now.
  bigSellSol: 5.0,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 0.8,
  targetCoins: 30,
  // 60 fills, not 120: each probe round trip is 2 fills, and the fills target
  // was driving ~60 probe trips when 30 already cover the 20-coin guardrail.
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  creatorBuySol: number;
  creatorSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  adds: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

/** Price of a curve from its virtual reserves (SOL per token, as a float). */
function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** Close value in SOL of `tokens` against virtual reserves, curve fee and tx fee deducted. */
function closeValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  const t = Number(tokens);
  const gross = (t * Number(vq)) / (Number(vt) + t) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - TX_FEE_SOL;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const {
    window: WINDOW, minAge: MIN_AGE, maxAge: MAX_AGE, minNetSol: MIN_NET_SOL,
    minBuys: MIN_BUYS, minBuyers: MIN_BUYERS, minUp: MIN_UP, maxUp: MAX_UP,
    nearHigh: NEAR_HIGH, accel: ACCEL, maxBuyerShare: MAX_BUYER_SHARE,
    minRqSol: MIN_RQ_SOL, maxRqSol: MAX_RQ_SOL, maxDevBuySol: MAX_DEV_BUY_SOL,
    stakeSol: STAKE_SOL, initialSol: INITIAL_SOL, addSol: ADD_SOL, maxAdds: MAX_ADDS,
    minBuySol: MIN_BUY_SOL, buySlipBps: BUY_SLIP_BPS,
    takeProfit: TAKE_PROFIT, stopLoss: STOP_LOSS, trailArm: TRAIL_ARM, trailKeep: TRAIL_KEEP,
    maxHold: MAX_HOLD, holdIfUp: HOLD_IF_UP, fadeWindow: FADE_WINDOW, fadeNetSol: FADE_NET_SOL,
    bigSellSol: BIG_SELL_SOL, cooldown: COOLDOWN, maxEntries: MAX_ENTRIES,
    maxMain: MAX_MAIN, maxExposureSol: MAX_EXPOSURE_SOL,
    targetCoins: TARGET_COINS, targetFills: TARGET_FILLS, paceSecs: PACE_SECS,
    probeSol: PROBE_SOL, maxProbes: MAX_PROBES,
  } = p;
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(WINDOW, FADE_WINDOW) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, creatorBuySol: 0, creatorSold: false, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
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

  /** The early-momentum entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
    if (t.created === null || now - t.created < MIN_AGE || now - t.created > MAX_AGE) return false;
    if (t.creatorSold || t.creatorBuySol > MAX_DEV_BUY_SOL) return false;
    const from = now - WINDOW;
    const mid = now - WINDOW / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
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
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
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
    if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
    if (buySol - sellSol < MIN_NET_SOL) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < MIN_UP || up > MAX_UP) return false;
    if (last < high * NEAR_HIGH) return false;
    if (netNew <= 0 || netNew < ACCEL * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > MAX_BUYER_SHARE * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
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
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy && e.slot === t.created) t.creatorBuySol += sol;
            if (!e.is_buy) t.creatorSold = true;
          }
          if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: every held position is re-priced on this batch's marks/curve.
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
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const value = closeValueSol(BigInt(pos.token_amount), vq, vt);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * TAKE_PROFIT) exit = true;
        if (!exit && value <= cost * STOP_LOSS) exit = true;
        if (!exit && h.peakValue >= cost * TRAIL_ARM && value <= h.peakValue * TRAIL_KEEP) exit = true;
        if (!exit && flow(t, now, FADE_WINDOW) < FADE_NET_SOL) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && t.creatorSold) exit = true;
        if (!exit && now - h.opened > MAX_HOLD && value < cost * HOLD_IF_UP) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and pyramid adds, on the coins that traded in this batch.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = MAX_MAIN - held.size;
      let exposure = 0;
      for (const h of held.values()) exposure += h.invested;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = INITIAL_SOL;
        } else {
          // Pyramid into strength only: the position is up, the price stepped up from the
          // last add, and net SOL still flows in over the entry window.
          if (h.exiting || !h.filled || h.adds >= MAX_ADDS || h.invested >= STAKE_SOL - MIN_BUY_SOL) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * 1.0) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(t, now, WINDOW) < 0.1) continue;
          if (rqSol > MAX_RQ_SOL) continue;
          want = Math.min(ADD_SOL, STAKE_SOL - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < MIN_BUY_SOL) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txSol;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            adds: 0,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.adds++;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
        const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
        const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
        if (needCoins || needFills) {
          const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= MAX_PROBES) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < PROBE_SOL + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
            probes.set(mint, false);
            free -= PROBE_SOL + txSol;
          }
        }
      }
      return orders;
    },
  };
}

// The grader runs `node /bot/main.ts`; a test driver importing this file does not.
if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  await runBot(createStrategy());
}
