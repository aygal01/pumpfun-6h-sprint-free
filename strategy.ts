// Threshold rider for the pump.fun bonding-curve replay.
//
// Idea: a coin is worth buying only once it has proved it can pull real
// money in — when its real SOL reserve first crosses a threshold (tier A:
// 20 SOL, tier B: 8 SOL). The payoff is a fat right tail: most coins dump
// after the touch, but the few that run print multiples, so the bot takes
// profit fast at +15%, trails winners tightly, and cuts losers on a hard
// stop. A buy the market refuses is retried, never chased; a coin counts as
// entered only once its buy actually fills.
//
// Pure function of the batches the harness sends: no clock, no randomness,
// no I/O. Iteration is over insertion-ordered maps fed by the batch stream,
// so the two graded executions produce byte-identical action logs.

export interface TierParams {
  /** Real SOL a curve must first reach to earn an entry on this tier. */
  rqSol: number;
  /** Stake (SOL). */
  stakeSol: number;
  /** Take-profit: sell when value reaches cost * (1 + tp). Huge = off. */
  tp: number;
  /** Trailing stop arms once value reaches cost * (1 + arm). */
  trailArm: number;
  /** Trailing stop: sell on a fall of this much from the peak value. */
  trail: number;
  /** Stop loss: sell when value falls to cost * (1 - sl). */
  sl: number;
  /** Max hold (slots). */
  maxHold: number;
  /** Minimum net SOL bought over the flow window at entry. */
  minFlowSol: number;
  /** Minimum size (SOL) of the trade that first pushes real SOL over the
   * threshold: a big crossing trade starts a cascade; a small one is noise. */
  minCrossSol: number;
}

export interface Params {
  tierA: TierParams;
  tierB: TierParams;
  /** Entry filters, both tiers: minimum trades seen before the touch. */
  minTrades: number;
  /** Minimum distinct non-creator buyers seen before the touch. */
  minBuyers: number;
  /** Flow window (slots) for the entry net-flow check. */
  flowWindow: number;
  /** Exit when net SOL over the flow window falls below minus this (SOL). */
  exitFlowSol: number;
  /** Exit at once on any single non-creator sell of at least this (SOL). */
  bigSellSol: number;
  /** Exit at once when the creator sells while a position is held. */
  exitOnDevSell: boolean;
  /** Slippage allowed on buys (bps): a buy whose price jumps more than this
   * in the latency is refused and retried, never chased. */
  buySlipBps: number;
}

export const DEFAULT_PARAMS: Params = {
  tierA: {
    rqSol: 20,
    stakeSol: 0.2,
    tp: 0.15,
    trailArm: 0.1,
    trail: 0.05,
    sl: 0.08,
    maxHold: 1500,
    minFlowSol: 0,
    minCrossSol: 0,
  },
  tierB: {
    rqSol: 8,
    stakeSol: 0.05,
    tp: 0.15,
    trailArm: 0.1,
    trail: 0.1,
    sl: 0.1,
    maxHold: 1000,
    minFlowSol: 0,
    minCrossSol: 0,
  },
  minTrades: 5,
  minBuyers: 3,
  flowWindow: 100,
  exitFlowSol: 1000,
  bigSellSol: 1000,
  exitOnDevSell: true,
  buySlipBps: 10_000,
};

const FEE_BPS = 125n;
const BPS = 10_000n;

type Pubkey = string;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: TradeTick[];
  /** Slot of the first touch of each tier's threshold (-1 = not touched). */
  touchSlotA: number;
  touchSlotB: number;
  /** Real SOL seen on the last trade (to spot the crossing trade). */
  lastRq: number;
  /** Size (SOL) of the trade that first pushed real SOL over each threshold. */
  crossA: number;
  crossB: number;
  /** Tier of the entry taken on this coin ('' = none yet). */
  entered: '' | 'A' | 'B';
  /** Tier of a buy currently in flight ('' = none). */
  buyTier: '' | 'A' | 'B';
  done: boolean;
}

interface Held {
  tier: 'A' | 'B';
  openedSlot: number;
  /** Tx fees paid on this position's orders so far. */
  txPaid: bigint;
  /** Best close value seen (lamports). */
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** A fraction as basis points of a bigint, for exact comparisons. */
function bpsOf(num: bigint, den: bigint): bigint {
  return den > 0n ? (num * BPS) / den : 0n;
}

/** Minimal structural view of the state the strategy needs. */
export interface StateLike {
  hello: {
    caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
    fees: { base_fee_lamports: string; priority_fee_lamports: string };
  };
  slot: number;
  positions: Map<Pubkey, { token_amount: bigint; cost_lamports: bigint }>;
  curves: Map<
    Pubkey,
    {
      virtual_token_reserves: bigint;
      virtual_quote_reserves: bigint;
      real_token_reserves: bigint;
      real_quote_reserves: bigint;
      complete: boolean;
    }
  >;
  pending: Map<Pubkey, { order: { side: string; mint: Pubkey } }>;
  maxBuyLamports(mint: Pubkey): bigint;
  freeCashLamports(): bigint;
  txFeeLamports(): bigint;
  committedPositionCount(): number;
}

export interface OrderInput {
  side: 'buy' | 'sell';
  mint: Pubkey;
  quote_lamports?: bigint;
  token_amount?: bigint;
  max_slippage_bps: number;
}

export interface BatchLike {
  seq: number;
  slot: number;
  events: any[];
  marks: any[];
  fills: any[];
  account: any;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): { onBatch(state: StateLike, batch: BatchLike): OrderInput[] } {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.buy ? t.sol : -t.sol;
    return net;
  }

  function readEvents(batch: BatchLike): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          touchSlotA: -1,
          touchSlotB: -1,
          lastRq: 0,
          crossA: 0,
          crossB: 0,
          entered: '',
          buyTier: '',
          done: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        const rqNow = Number(e.real_quote_reserves) / 1e9;
        const crossSol = Number(e.sol_amount) / 1e9;
        if (c.touchSlotA < 0 && c.lastRq < p.tierA.rqSol && rqNow >= p.tierA.rqSol && e.is_buy) {
          c.touchSlotA = e.slot;
          c.crossA = crossSol;
        }
        if (c.touchSlotB < 0 && c.lastRq < p.tierB.rqSol && rqNow >= p.tierB.rqSol && e.is_buy) {
          c.touchSlotB = e.slot;
          c.crossB = crossSol;
        }
        c.lastRq = rqNow;
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        }
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) c.done = true;
      }
    }
  }

  return {
    onBatch(state: StateLike, batch: BatchLike): OrderInput[] {
      readEvents(batch);
      const now = batch.slot;
      const txFee = state.txFeeLamports();
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fold fills: track tx fees paid, forget closed positions, and free any
      // buy whose fill was rejected or failed so the coin can be retried.
      const bigSell = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) c.buyTier = '';
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'sell') selling.delete(f.mint);
        if (f.side === 'buy') {
          const c = coins.get(f.mint);
          if (f.status === 'filled') {
            if (h === undefined && c !== undefined) {
              held.set(f.mint, {
                tier: c.buyTier === 'A' ? 'A' : 'B',
                openedSlot: f.slot,
                txPaid: BigInt(f.tx_fee_lamports),
                best: 0n,
                devSoldAtOpen: c.devSold,
              });
            }
            if (c !== undefined && c.entered === '') c.entered = c.buyTier === 'A' ? 'A' : 'B';
            if (c !== undefined) c.buyTier = '';
          } else {
            // Rejected or failed: the coin is not entered; it may be bought
            // again while its touch is still fresh.
            if (c !== undefined) c.buyTier = '';
          }
        }
      }
      // A big sell in this batch's tape forces an exit below.
      for (const e of batch.events) {
        if (e.event === 'TradeEvent' && !e.is_buy && BigInt(e.sol_amount) >= BigInt(Math.floor(p.bigSellSol * 1e9))) {
          bigSell.add(e.mint);
        }
      }
      for (const mint of [...selling]) {
        let stillPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') { stillPending = true; break; }
        }
        if (!stillPending) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          let pendingBuy = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'buy') { pendingBuy = true; break; }
          }
          if (!pendingBuy && !selling.has(mint)) held.delete(mint);
        }
      }

      // Exits first: take profit, trailing stop, stop loss, time, flow, dev sell.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { tier: 'B', openedSlot: now, txPaid: txFee, best: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - txFee;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        const t = h.tier === 'A' ? p.tierA : p.tierB;
        let exit = false;
        if (basis > 0n) {
          if (bpsOf(value, basis) >= BPS + BigInt(Math.round(t.tp * 10_000))) exit = true;
          if (bpsOf(value, basis) <= BPS - BigInt(Math.round(t.sl * 10_000))) exit = true;
          if (bpsOf(h.best, basis) >= BPS + BigInt(Math.round(t.trailArm * 10_000)) && bpsOf(value, h.best) <= BPS - BigInt(Math.round(t.trail * 10_000))) exit = true;
        }
        if (now - h.openedSlot >= t.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (bigSell.has(mint)) exit = true;
          if (flow(c, now) < -BigInt(Math.floor(p.exitFlowSol * 1e9))) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: buy on the first touch of a tier's threshold. Tier A first
      // (it takes the scarce position slots), then B.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;
      for (const tier of ['A', 'B'] as const) {
        if (orders.length >= cap) break;
        const t = tier === 'A' ? p.tierA : p.tierB;
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.done || c.entered !== '' || c.buyTier !== '') continue;
          // One entry chance per tier, on the touch batch itself: a coin
          // whose touch was an earlier batch has already had its chance.
          const touchSlot = tier === 'A' ? c.touchSlotA : c.touchSlotB;
          if (touchSlot < 0 || touchSlot !== now) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / 1e9;
          if (rqSol < t.rqSol) continue;
          // First touch of this tier's threshold: a later dip below the line
          // can never re-trigger an entry on this coin for this tier.
          const cross = tier === 'A' ? c.crossA : c.crossB;
          if (cross < t.minCrossSol) continue;
          if (open >= maxOpen) continue;
          if (c.trades < p.minTrades || c.buyers.size < p.minBuyers) continue;
          if (flow(c, now) < BigInt(Math.floor(t.minFlowSol * 1e9))) continue;
          const amount = BigInt(Math.floor(t.stakeSol * 1e9));
          const maxBuy = state.maxBuyLamports(c.mint);
          const buy = amount < maxBuy ? amount : maxBuy;
          if (buy < 10_000_000n) continue; // guardrail round trips need >= 0.01 SOL
          if (free < buy + txFee) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: buy, max_slippage_bps: p.buySlipBps });
          free -= buy + txFee;
          c.buyTier = tier;
          open += 1;
        }
      }
      return orders;
    },
  };
}
