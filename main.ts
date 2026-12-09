// Pump.fun 6H Paper Sprint bot — threshold rider.
//
// A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
// (protocol agent-fun/replay/v2). It speaks the harness wire on stdin/stdout:
// one JSON line per message (hello, then one batch per slot, then done) and
// answers each batch with exactly one reply line carrying its orders.
//
// Strategy (see strategy.ts): watch every bonding curve from its CreateEvent
// and buy the moment its real SOL reserve first crosses a threshold — a coin
// that has pulled real money in is a proven coin, not a fresh launch — then
// ride it with a fast take-profit, a trailing stop and a hard stop loss.
// Paper money only; no network, no secrets, no clock, no randomness.
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types).
// Everything the bot runs is in this repository.

import { createStrategy, DEFAULT_PARAMS, type Params } from './strategy.ts';

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

type U64 = string;
type Pubkey = string;

interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
  shorts: false;
  leverage: false;
}

interface Fees {
  protocol_bps_fallback: number;
  creator_bps_fallback: number;
  base_fee_lamports: U64;
  priority_fee_lamports: U64;
  failed_tx_bps: number;
}

interface Hello {
  type: 'hello';
  protocol: typeof PROTOCOL;
  seed: U64;
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: Fees;
}

interface ChainEvent {
  event: 'TradeEvent' | 'CreateEvent' | 'CompleteEvent';
  mint: Pubkey;
  slot: number;
  [key: string]: unknown;
}

interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Position {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

interface Account {
  cash_lamports: U64;
  positions: Position[];
}

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

interface Done {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}

/** A bonding curve at its latest known reserves. */
export interface Curve {
  mint: Pubkey;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  trades: number;
  complete: boolean;
}

export interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

export interface PendingOrder {
  order: WireOrder;
  seq: number;
  decided_slot: number;
}

export interface WireOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: U64;
  token_amount?: U64;
  max_slippage_bps: number;
}

export interface OrderInput {
  side: 'buy' | 'sell';
  mint: Pubkey;
  quote_lamports?: bigint | string | number;
  token_amount?: bigint | string | number;
  max_slippage_bps: number;
  client_id?: string;
}

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;
const U64_MAX = 18_446_744_073_709_551_615n;

/** Everything the strategy knows, kept current before each batch. */
export class BotState {
  readonly hello: Hello;
  seq = -1;
  slot = -1;
  account: Account;
  cash: bigint;
  readonly positions = new Map<Pubkey, Holding>();
  readonly curves = new Map<Pubkey, Curve>();
  readonly pending = new Map<string, PendingOrder>();
  #used = new Set<string>();
  #next = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
    this.cash = BigInt(hello.capital.lamports);
  }

  clientId(): string {
    for (;;) {
      const id = `o${this.#next++}`;
      if (!this.#used.has(id)) {
        this.#used.add(id);
        return id;
      }
    }
  }

  /** Base + priority fee every sent order pays, filled or not. */
  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /** Most this batch's buys on a mint may spend together (1% of its real SOL reserve). */
  maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  /** Mints held plus mints with a buy pending: what counts against the position cap. */
  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  /** Cash minus what pending orders will take if they fill (amounts and every tx fee). */
  freeCashLamports(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports ?? '0');
    }
    return free;
  }

  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.#setAccount(batch.account);
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reserves_slot) continue;
      const curve = c ?? this.#newCurve(m.mint, null, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = this.#newCurve(e.mint, e.slot, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves as string);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves as string);
        curve.real_token_reserves = BigInt(e.real_token_reserves as string);
        curve.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, null, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves as string);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves as string);
        curve.real_token_reserves = BigInt(e.real_token_reserves as string);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves as string);
        curve.reserves_slot = e.slot;
        curve.trades += 1;
      } else {
        const curve = this.curves.get(e.mint) ?? this.#newCurve(e.mint, null, e.slot);
        curve.complete = true;
      }
    }
  }

  applyDone(done: Done): void {
    this.seq = done.seq;
    this.#setAccount(done.account);
  }

  /** Validate what the strategy returned and turn it into wire orders. */
  toOrders(result: unknown): WireOrder[] {
    if (result === undefined || result === null) return [];
    if (!Array.isArray(result)) throw new Error(`batch ${this.seq}: onBatch must return an array of orders`);
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) {
      throw new Error(`batch ${this.seq}: ${result.length} orders, over max_orders_per_batch (${cap})`);
    }
    const taken = new Set<string>();
    const orders: WireOrder[] = [];
    for (let i = 0; i < result.length; i++) {
      const o = result[i] as Record<string, unknown>;
      if (typeof o !== 'object' || o === null || Array.isArray(o)) {
        throw new Error(`batch ${this.seq} order ${i}: expected an order object`);
      }
      if (o.side !== 'buy' && o.side !== 'sell') {
        throw new Error(`batch ${this.seq} order ${i}: side must be "buy" or "sell"`);
      }
      const allowed = o.side === 'buy'
        ? ['side', 'client_id', 'mint', 'quote_lamports', 'max_slippage_bps']
        : ['side', 'client_id', 'mint', 'token_amount', 'max_slippage_bps'];
      for (const k of Object.keys(o)) {
        if (!allowed.includes(k)) throw new Error(`batch ${this.seq} order ${i}: unknown key "${k}"`);
      }
      if (typeof o.mint !== 'string' || !PUBKEY_RE.test(o.mint)) {
        throw new Error(`batch ${this.seq} order ${i}: mint must be a base58 address`);
      }
      const amountKey = o.side === 'buy' ? 'quote_lamports' : 'token_amount';
      const amount = toU64(o[amountKey]);
      const bps = o.max_slippage_bps;
      if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) {
        throw new Error(`batch ${this.seq} order ${i}: max_slippage_bps must be an integer 0..10000`);
      }
      let clientId = o.client_id as string | undefined;
      if (clientId !== undefined) {
        if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) {
          throw new Error(`batch ${this.seq} order ${i}: bad client_id`);
        }
        if (taken.has(clientId) || this.#used.has(clientId)) {
          throw new Error(`batch ${this.seq} order ${i}: duplicate client_id ${clientId}`);
        }
      } else {
        clientId = this.clientId();
      }
      taken.add(clientId);
      orders.push(
        o.side === 'buy'
          ? { side: 'buy', client_id: clientId, mint: o.mint, quote_lamports: amount, max_slippage_bps: bps }
          : { side: 'sell', client_id: clientId, mint: o.mint, token_amount: amount, max_slippage_bps: bps },
      );
    }
    return orders;
  }

  recordOrders(orders: readonly WireOrder[]): void {
    for (const order of orders) {
      this.#used.add(order.client_id);
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }

  #newCurve(mint: Pubkey, created: number | null, slot: number): Curve {
    const curve: Curve = {
      mint,
      created_slot: created,
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      reserves_slot: slot,
      trades: 0,
      complete: false,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  #setAccount(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const p of account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
  }
}

function toU64(value: unknown): U64 {
  let n: bigint | null = null;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && U64_RE.test(value)) n = BigInt(value);
  if (n === null || n < 0n || n > U64_MAX) throw new Error(`amount must be a u64, got ${String(value)}`);
  return n.toString();
}

/** Split stdin into lines; a trailing `\r` is dropped. */
async function* readLines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buf = '';
  for await (const chunk of input) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      let line = buf.slice(0, nl);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      yield line;
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  }
  buf += decoder.decode();
  if (buf.length > 0) {
    let line = buf;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    yield line;
  }
}

async function writeLine(text: string): Promise<void> {
  const ok = process.stdout.write(text);
  if (ok === false) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}

/**
 * Speak agent-fun/replay/v2 on stdin/stdout until done. One hello, then one
 * batch per slot: each batch gets exactly one reply with this slot's orders.
 * Deterministic by construction: no clock, no environment, no randomness —
 * the same hello and batches always produce the same orders, so the two
 * graded executions agree byte for byte.
 */
/**
 * The bot's tuned settings: the defaults in strategy.ts, overridden here
 * where the local grade says a different value earns more. Edit the numbers,
 * re-grade, repeat — the strategy itself never changes shape.
 */
const PARAMS: Params = {
  ...DEFAULT_PARAMS,
};

async function runBot(): Promise<void> {
  const bot = createStrategy(PARAMS);
  let state: BotState | null = null;
  let batches = 0;
  for await (const line of readLines(process.stdin)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: unknown };
    if (msg.type === 'hello') {
      const hello = msg as unknown as Hello;
      if (state !== null) throw new Error('a second hello');
      if (hello.protocol !== PROTOCOL) throw new Error(`the harness speaks ${String(hello.protocol)}; this bot speaks ${PROTOCOL}`);
      state = new BotState(hello);
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      if (state === null) throw new Error('a batch before hello');
      state.applyBatch(batch);
      const orders = state.toOrders(bot.onBatch(state, batch));
      await writeLine(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
      state.recordOrders(orders);
      batches++;
    } else if (msg.type === 'done') {
      const done = msg as unknown as Done;
      if (state === null) throw new Error('done before hello');
      state.applyDone(done);
      console.error(`done after ${batches} batches; cash ${state.cash.toString()} lamports`);
      return;
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
  throw new Error(state === null ? 'input ended before hello' : `input ended before done (after ${batches} batches)`);
}

await runBot();
