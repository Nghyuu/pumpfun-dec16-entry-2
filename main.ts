// Pump.fun 6H paper sprint bot (original implementation).
//
// Idea in one paragraph: most fresh bonding curves bleed out, so this bot only
// joins a coin while many different buyers are still pushing it up together,
// it sizes each ticket as a small slice of the curve's real SOL reserve, and
// it leaves quickly — on a modest profit target, a tight stop, a trailing
// give-back, a flip in recent order flow, or simply because time ran out.
// A pacing rule relaxes the entry bar late in the window if too few distinct
// coins have been round-tripped, so the 20-coin guardrail is met without
// forcing junk trades early. Everything is deterministic: no clock, no
// randomness, no network, no files — stdin NDJSON in, stdout NDJSON out.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface Curve {
  mint: string;
  createdSlot: number | null;
  seenSince: number;
  complete: boolean;
  vSol: number; // virtual SOL reserves, in SOL
  vTok: number; // virtual token reserves, raw units
  realSol: number;
  price: number; // SOL per raw token unit (scaled, only ratios matter)
  lastSlot: number;
  trades: number;
  // Rolling window of recent trades, pruned by slot.
  hist: { slot: number; buy: boolean; sol: number; user: string; price: number }[];
  peakPrice: number;
  lastSellSlot: number; // last slot we sent a sell for this mint
  lastBuySlot: number;
  entries: number;
}

interface Holding {
  tokens: bigint;
  cost: number; // SOL, fees included
  entrySlot: number;
  entryPrice: number;
  peakRet: number; // best mark-to-entry return seen
  sellSent: boolean;
}

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const tradedMints = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let cashSol = 10;
let firstSlot = -1;
let nowSlot = 0;
let orderSeq = 0;
let totalEntries = 0;
let lastEntrySlot = -1e9;
let maxPositions = 5;
let maxOrders = 16;
let orderBpsCap = 100;

function priceOf(vSol: number, vTok: number): number {
  return vTok > 0 ? vSol / vTok : 0;
}

function getCurve(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, seenSince: nowSlot, complete: false, vSol: 0, vTok: 0, realSol: 0,
      price: 0, lastSlot: nowSlot, trades: 0, hist: [], peakPrice: 0,
      lastSellSlot: -1e9, lastBuySlot: -1e9, entries: 0,
    };
    curves.set(mint, c);
  }
  return c;
}

// Summarise a curve's recent order flow over the last `span` slots.
function flow(c: Curve, span: number) {
  let buySol = 0, sellSol = 0, buys = 0, sells = 0;
  const buyers = new Set<string>();
  let oldestPrice = 0, biggestSell = 0;
  for (const h of c.hist) {
    if (nowSlot - h.slot > span) continue;
    if (oldestPrice === 0) oldestPrice = h.price;
    if (h.buy) { buySol += h.sol; buys++; buyers.add(h.user); }
    else { sellSol += h.sol; sells++; if (h.sol > biggestSell) biggestSell = h.sol; }
  }
  return { buySol, sellSol, buys, sells, buyers: buyers.size, oldestPrice, biggestSell };
}

function handleHello(msg: any): void {
  cashSol = Number(BigInt(msg.capital?.lamports ?? '10000000000')) / LAMPORTS;
  maxPositions = msg.caps?.max_open_positions ?? 5;
  maxOrders = msg.caps?.max_orders_per_batch ?? 16;
  orderBpsCap = msg.caps?.max_order_bps_of_real_reserve ?? 100;
}

const touched = new Set<string>();
function applyEvents(events: any[]): void {
  touched.clear();
  for (const e of events ?? []) {
    if (!e || typeof e.mint !== 'string') continue;
    const c = getCurve(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot ?? nowSlot;
      c.vSol = Number(BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0')) / LAMPORTS;
      c.vTok = Number(BigInt(e.virtual_token_reserves ?? '0'));
      c.realSol = 0;
      c.price = priceOf(c.vSol, c.vTok);
      c.peakPrice = c.price;
    } else if (e.event === 'TradeEvent') {
      c.vSol = Number(BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0')) / LAMPORTS;
      c.vTok = Number(BigInt(e.virtual_token_reserves ?? '0'));
      c.realSol = Number(BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? '0')) / LAMPORTS;
      c.price = priceOf(c.vSol, c.vTok);
      if (c.price > c.peakPrice) c.peakPrice = c.price;
      c.lastSlot = nowSlot;
      c.trades++;
      const sol = Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / LAMPORTS;
      touched.add(e.mint);
      c.hist.push({ slot: nowSlot, buy: !!e.is_buy, sol, user: String(e.user ?? ''), price: c.price });
      if (c.hist.length > 220) c.hist.splice(0, c.hist.length - 220);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
}

function applyMarks(marks: any[]): void {
  for (const m of marks ?? []) {
    const c = getCurve(m.mint);
    c.vSol = Number(BigInt(m.virtual_quote_reserves ?? '0')) / LAMPORTS;
    c.vTok = Number(BigInt(m.virtual_token_reserves ?? '0'));
    c.realSol = Number(BigInt(m.real_quote_reserves ?? '0')) / LAMPORTS;
    const p = priceOf(c.vSol, c.vTok);
    if (p > 0) c.price = p;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
  }
}

function applyFills(fills: any[]): void {
  for (const f of fills ?? []) {
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        const spent = Number(BigInt(f.quote_lamports ?? '0')) / LAMPORTS;
        if (spent >= 0.01) tradedMints.add(f.mint);
        const c = curves.get(f.mint);
        if (c && !holdings.has(f.mint)) {
          holdings.set(f.mint, {
            tokens: BigInt(f.token_amount ?? '0'), cost: spent,
            entrySlot: nowSlot, entryPrice: c.price, peakRet: 0, sellSent: false,
          });
        }
      }
    } else if (f.side === 'sell' && f.status === 'filled') {
      holdings.delete(f.mint);
    } else if (f.side === 'sell') {
      const h = holdings.get(f.mint);
      if (h) h.sellSent = false;
    }
  }
}

function applyAccount(account: any): void {
  if (!account) return;
  cashSol = Number(BigInt(account.cash_lamports ?? '0')) / LAMPORTS;
  const seen = new Set<string>();
  for (const p of account.positions ?? []) {
    seen.add(p.mint);
    const h = holdings.get(p.mint);
    if (h) {
      h.tokens = BigInt(p.token_amount ?? '0');
      h.cost = Number(BigInt(p.cost_lamports ?? '0')) / LAMPORTS;
    } else {
      const c = curves.get(p.mint);
      holdings.set(p.mint, {
        tokens: BigInt(p.token_amount ?? '0'),
        cost: Number(BigInt(p.cost_lamports ?? '0')) / LAMPORTS,
        entrySlot: nowSlot, entryPrice: c?.price ?? 0, peakRet: 0, sellSent: false,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) holdings.delete(mint);
  }
}

// ---- strategy knobs (kept round on purpose; tuned for robustness, not fit) ----
const MIN_REAL_SOL = 2.5;      // below this the 1% cap makes tickets too small
const MAX_REAL_SOL = 85;       // near migration the curve is crowded/exhausted
const MAX_TICKET_SOL = 0.30;
const MAX_ENTRIES = 48;       // selectivity over churn: fees eat frequent traders
const ENTRY_GAP_SLOTS = 500;  // minimum spacing between buys
const MIN_TICKET_SOL = 0.02;   // comfortably above the 0.01 round-trip floor
const TAKE_PROFIT = 0.14;      // +10% mark vs entry price
const STOP_LOSS = -0.07;      // -7%
const TRAIL_ARM = 0.08;       // once up 5.5%, protect most of it
const TRAIL_FLOOR = 0.025;     // exit if it fades back to +1.8%
const MAX_HOLD_SLOTS = 240;    // ~2 minutes; momentum here is a sprint
const REENTRY_COOLDOWN = 3000;  // slots before re-buying the same mint
const TARGET_DISTINCT = 26;    // guardrail is 20; keep a margin

function exitOrders(orders: Order[]): void {
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrders) return;
    if (h.sellSent || h.tokens <= 0n) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.price <= 0 || h.entryPrice <= 0) continue;
    const ret = c.price / h.entryPrice - 1;
    if (ret > h.peakRet) h.peakRet = ret;
    const held = nowSlot - h.entrySlot;
    const recent = flow(c, 45);
    const flowFlip = held >= 25 && recent.sellSol > recent.buySol * 1.15 && recent.sells >= 3;
    const stale = held >= 90 && ret < 0.012 && recent.buys < 3;
    const shouldExit =
      ret >= TAKE_PROFIT ||
      ret <= STOP_LOSS ||
      (h.peakRet >= TRAIL_ARM && ret <= TRAIL_FLOOR) ||
      held >= MAX_HOLD_SLOTS ||
      flowFlip ||
      stale;
    if (!shouldExit) continue;
    h.sellSent = true;
    c.lastSellSlot = nowSlot;
    orders.push({
      side: 'sell', client_id: `s${++orderSeq}`, mint,
      token_amount: h.tokens.toString(), max_slippage_bps: 900,
    });
  }
}

// Score a candidate curve; null means "not worth a ticket right now".
// `urgency` (0..1) rises when distinct-coin pacing falls behind schedule.
function entryScore(c: Curve, urgency: number): number | null {
  if (c.complete || c.price <= 0) return null;
  if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) return null;
  if (nowSlot - c.lastSlot > 25) return null;
  if (nowSlot - c.lastBuySlot < REENTRY_COOLDOWN) return null;
  if (holdings.has(c.mint) || pendingBuy.has(c.mint)) return null;

  const f = flow(c, 130);
  const total = f.buySol + f.sellSol;
  if (total <= 0) return null;
  const buyShare = f.buySol / total;
  const net = f.buySol - f.sellSol;
  const drift = f.oldestPrice > 0 ? c.price / f.oldestPrice - 1 : 0;
  const offPeak = c.peakPrice > 0 ? c.price / c.peakPrice - 1 : 0;
  const age = nowSlot - (c.createdSlot ?? c.seenSince);
  if (f.biggestSell > Math.max(1.5, f.buySol * 0.5)) return null;

  // Pocket A: broad-based momentum still rising, not yet parabolic.
  const momentum =
    f.buys >= 7 && f.buyers >= 5 && buyShare >= 0.68 - 0.08 * urgency &&
    net >= 0.8 - 0.4 * urgency && drift >= 0.04 && drift <= 0.5 && offPeak >= -0.14;
  // Pocket B: an older survivor that dipped hard and buyers are returning.
  const dipRecovery =
    age >= 2500 && offPeak <= -0.10 && offPeak >= -0.5 &&
    buyShare >= 0.54 - 0.04 * urgency && net > 0 && f.buyers >= 4 && f.buys >= 5;
  if (!momentum && !dipRecovery) return null;

  let score = 0;
  score += Math.min(buyShare, 0.95) * 3;
  score += Math.min(f.buyers, 14) * 0.16;
  score += Math.min(Math.max(net, 0), 6) * 0.35;
  score += Math.min(Math.max(drift, 0), 0.35) * 4;
  if (dipRecovery) score += 1.0;
  if (c.realSol >= 6 && c.realSol <= 45) score += 0.6;
  if (!tradedMints.has(c.mint)) score += 1.2;
  // Once the distinct-coin target is met, only the best setups trade.
  const bar = urgency > 0 ? 4.6 - 1.1 * urgency : 5.6;
  return score >= bar ? score : null;
}

function decide(): Order[] {
  const orders: Order[] = [];
  exitOrders(orders);

  const committed = new Set<string>([...holdings.keys(), ...pendingBuy]);
  // Slots freed by sells sent this batch still count as occupied (latency),
  // so only open new positions into genuinely free slots.
  if (totalEntries >= MAX_ENTRIES) return orders;
  let freeSlots = maxPositions - committed.size;
  if (freeSlots <= 0 || orders.length >= maxOrders) return orders;

  // Pacing: aim to have TARGET_DISTINCT coins done well before the window
  // ends. 6h is roughly 54k slots; assume we should be there by ~60% of it.
  const elapsed = firstSlot >= 0 ? nowSlot - firstSlot : 0;
  const doneDistinct = tradedMints.size + committed.size;
  const expected = TARGET_DISTINCT * Math.min(1, elapsed / 32000);
  const behind = expected - doneDistinct;
  const urgency = doneDistinct >= TARGET_DISTINCT ? 0 : Math.max(0, Math.min(1, behind / 10));

  // Only scan curves that traded very recently; keeps each batch cheap.
  const candidates: { c: Curve; score: number }[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c || nowSlot - c.lastSlot > 25) continue;
    const s = entryScore(c, urgency);
    if (s !== null) candidates.push({ c, score: s });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  let budget = Math.max(0, cashSol - 0.05); // keep a dust reserve for tx fees
  for (const { c, score } of candidates) {
    if (freeSlots <= 0 || orders.length >= maxOrders) break;
    const capByReserve = (c.realSol * orderBpsCap) / 10000 * 0.92;
    // Stronger signals get a bigger ticket, always inside the reserve cap.
    const wanted = 0.10 + Math.min(0.20, Math.max(0, score - 4) * 0.035);
    const ticket = Math.min(MAX_TICKET_SOL, capByReserve, wanted, budget);
    if (ticket < MIN_TICKET_SOL) continue;
    const lamports = BigInt(Math.floor(ticket * LAMPORTS));
    if (lamports <= 0n) continue;
    if (nowSlot - lastEntrySlot < ENTRY_GAP_SLOTS && urgency <= 0.4) break;
    budget -= ticket;
    totalEntries++; lastEntrySlot = nowSlot;
    freeSlots--;
    pendingBuy.add(c.mint);
    c.lastBuySlot = nowSlot;
    c.entries++;
    orders.push({
      side: 'buy', client_id: `b${++orderSeq}`, mint: c.mint,
      quote_lamports: lamports.toString(), max_slippage_bps: 700,
    });
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === 'hello') {
    handleHello(msg);
  } else if (msg.type === 'batch') {
    nowSlot = msg.slot ?? nowSlot;
    if (firstSlot < 0) firstSlot = nowSlot;
    applyFills(msg.fills);
    applyAccount(msg.account);
    applyMarks(msg.marks);
    applyEvents(msg.events);
    // Prune dead curves occasionally so the map stays small over 6 hours.
    if (curves.size > 6000) {
      for (const [mint, c] of curves) {
        if (nowSlot - c.lastSlot > 4000 && !holdings.has(mint)) curves.delete(mint);
      }
    }
    const orders = decide();
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
  // 'done' needs no reply.
});
