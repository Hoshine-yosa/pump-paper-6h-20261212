// Early Breadth Paper Sprint — pumpfun-replay/v2 paper bot (no real funds).
//
// Where a cautious bot waits for a coin to prove itself, this one races the
// proof: it enters in the first minutes of a coin's life, but only when the
// buying is already broad (several distinct wallets), one-sided (buys at
// least twice the sells by volume) and backed by real SOL in the curve —
// the footprint of genuine early demand rather than one wallet painting
// the chart. Exits are mechanical and quicker than a trend follower's:
// a +45% take-profit, a -14% stop, a trailing stop after +20%, a 450-slot
// time stop, and instant exit on curve completion or a stale tape.
// Size is the smallest of a fixed ticket, 90% of the harness order cap
// (1% of real reserves) and a tenth of cash. If distinct round trips fall
// behind guardrail pace, filters loosen and tickets shrink to keep breadth
// without paying much for it.
//
// NDJSON in (hello, batch..., done), one deterministic reply per batch out.
import { createInterface } from "node:readline";

const LAMPORTS = 1e9;
const CFG = {
  takeProfit: 0.42, stopLoss: 0.15, trailArm: 0.20, trailGive: 0.15,
  maxHoldSlots: 550, holdPnlFloor: 0.05, staleSlots: 350, rebuyCooldown: 900,
  youngest: 15, oldest: 450, minReserveSol: 5, maxReserveSol: 80,
  flowWindow: 60, minTrades: 8, minBuySol: 2.2, minBuyers: 6,
  buySellRatio: 1.9, maxRunUp: 0.95, ticketSol: 0.26,
};

interface Tape { slot: number; sol: number; isBuy: boolean; wallet: string }
interface Market {
  vSol: number; vTok: number; rSol: number; bornSlot: number; lastSlot: number;
  creator: string; done: boolean; tape: Tape[]; marks: [number, number][];
}
interface Holding { amount: bigint; cost: number; since: number; entryPx: number; highPx: number }

const markets = new Map<string, Market>();
const holdings = new Map<string, Holding>();
const resting = new Map<string, number>();       // mint -> rebuy allowed slot
const inFlightBuy = new Set<string>();
const inFlightSell = new Set<string>();
const finished = new Set<string>();              // distinct round-tripped mints
let cashLamports = 10 * LAMPORTS;
let capPositions = 5, capOrderBps = 100, capOrders = 16;
let startSlot = -1, ticketNo = 0, batches = 0;

const pxOf = (m: Market) => (m.vTok > 0 ? m.vSol / m.vTok : 0);

function freshMarket(slot: number, creator: string): Market {
  return { vSol: 0, vTok: 0, rSol: 0, bornSlot: slot, lastSlot: slot,
           creator, done: false, tape: [], marks: [] };
}

function ingestTrade(e: any, slot: number) {
  let m = markets.get(e.mint);
  if (!m) { m = freshMarket(slot, e.creator ?? ""); markets.set(e.mint, m); }
  m.vSol = Number(e.virtual_sol_reserves ?? e.virtual_quote_reserves ?? m.vSol);
  m.vTok = Number(e.virtual_token_reserves ?? m.vTok);
  m.rSol = Number(e.real_sol_reserves ?? e.real_quote_reserves ?? m.rSol);
  m.lastSlot = slot;
  m.tape.push({ slot, sol: Number(e.sol_amount ?? e.quote_amount ?? 0),
                isBuy: !!e.is_buy, wallet: String(e.user ?? "") });
  if (m.tape.length > 360) m.tape.splice(0, m.tape.length - 260);
  const px = pxOf(m);
  if (px > 0 && (m.marks.length === 0 || slot - m.marks[m.marks.length - 1][0] >= 8)) {
    m.marks.push([slot, px]);
    if (m.marks.length > 260) m.marks.splice(0, m.marks.length - 180);
  }
}

function ordersFor(slot: number): any[] {
  const out: any[] = [];
  // Exits: every holding is re-judged against the same five rules each batch.
  for (const [mint, h] of holdings) {
    const m = markets.get(mint);
    if (!m || inFlightSell.has(mint) || out.length >= capOrders) continue;
    const px = pxOf(m);
    h.highPx = Math.max(h.highPx, px);
    const pnl = h.cost > 0 ? (Number(h.amount) * px * 0.9875) / h.cost - 1 : 0;
    const trailing = h.entryPx > 0 && h.highPx / h.entryPx - 1 >= CFG.trailArm &&
                     px < h.highPx * (1 - CFG.trailGive);
    if (m.done || pnl >= CFG.takeProfit || pnl <= -CFG.stopLoss || trailing ||
        (slot - h.since > CFG.maxHoldSlots && pnl < CFG.holdPnlFloor) ||
        slot - m.lastSlot > CFG.staleSlots) {
      out.push({ side: "sell", client_id: `x${ticketNo++}`, mint,
                 token_amount: h.amount.toString(), max_slippage_bps: 1500 });
      inFlightSell.add(mint);
    }
  }
  const slotsFree = capPositions - holdings.size - inFlightBuy.size;
  if (slotsFree <= 0 || out.length >= capOrders) return out;

  // Breadth pace: about one new distinct coin per 1500 slots keeps the
  // 20-coin guardrail comfortably in reach; behind pace, buy smaller and
  // accept older, quieter coins.
  const elapsed = startSlot >= 0 ? slot - startSlot : 0;
  const behindPace = finished.size + holdings.size < Math.min(24, elapsed / 1500);
  const needBuySol = behindPace ? 0.35 : CFG.minBuySol;
  const needReserve = behindPace ? 1.2 : CFG.minReserveSol;
  const oldestOk = behindPace ? 2400 : CFG.oldest;
  const needBuyers = behindPace ? 3 : CFG.minBuyers;
  const needRatio = behindPace ? 1.15 : CFG.buySellRatio;
  const needTrades = behindPace ? 4 : CFG.minTrades;
  const ticketCap = (behindPace ? 0.07 : CFG.ticketSol) * LAMPORTS;

  type Cand = { rank: number; mint: string; m: Market };
  const cands: Cand[] = [];
  for (const [mint, m] of markets) {
    if (holdings.has(mint) || inFlightBuy.has(mint) || m.done) continue;
    if (slot < (resting.get(mint) ?? 0)) continue;
    const age = slot - m.bornSlot;
    if (age < CFG.youngest || age > oldestOk) continue;
    const reserveSol = m.rSol / LAMPORTS;
    if (reserveSol < needReserve || reserveSol > CFG.maxReserveSol) continue;
    if (slot - m.lastSlot > 50) continue;
    let buySol = 0, sellSol = 0, seen = 0, creatorSold = false;
    const wallets = new Set<string>();
    for (const t of m.tape) {
      if (slot - t.slot > CFG.flowWindow) continue;
      seen++;
      if (t.isBuy) { buySol += t.sol; wallets.add(t.wallet); }
      else {
        sellSol += t.sol;
        if (t.wallet === m.creator && t.sol > 0.25 * LAMPORTS) creatorSold = true;
      }
    }
    if (seen < needTrades || creatorSold) continue;
    buySol /= LAMPORTS; sellSol /= LAMPORTS;
    if (buySol < needBuySol || wallets.size < needBuyers) continue;
    if (buySol < needRatio * Math.max(sellSol, 0.01)) continue;
    let refPx = 0;
    for (const [s, p] of m.marks) if (slot - s >= CFG.flowWindow * 0.7) refPx = p;
    if (!refPx) continue;
    const runUp = pxOf(m) / refPx - 1;
    if (runUp < -0.05 || runUp > CFG.maxRunUp) continue;
    // Breadth-weighted flow, discounted by sell pressure and late entry.
    const rank = (buySol * Math.sqrt(wallets.size) * (1 + Math.min(Math.max(runUp, 0), 0.8))) /
                 ((1 + sellSol) * (1 + age / 900));
    cands.push({ rank, mint, m });
  }
  cands.sort((a, b) => b.rank - a.rank || (a.mint < b.mint ? -1 : 1));
  for (const { mint, m } of cands.slice(0, Math.min(2, slotsFree))) {
    if (out.length >= capOrders) break;
    const byReserve = m.rSol * (capOrderBps / 10000) * 0.9;
    const quote = Math.floor(Math.min(ticketCap, byReserve, cashLamports * 0.10));
    if (quote < 15_000_000) continue;
    out.push({ side: "buy", client_id: `e${ticketNo++}`, mint,
               quote_lamports: String(quote), max_slippage_bps: 1200 });
    inFlightBuy.add(mint);
  }
  return out;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (raw) => {
  if (!raw.trim()) return;
  let msg: any;
  try { msg = JSON.parse(raw); } catch { return; }
  if (msg.type === "hello") {
    cashLamports = Number(msg.capital?.lamports ?? cashLamports);
    capPositions = msg.caps?.max_open_positions ?? capPositions;
    capOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? capOrderBps;
    capOrders = msg.caps?.max_orders_per_batch ?? capOrders;
    return;
  }
  if (msg.type !== "batch") return;
  const slot = Number(msg.slot ?? 0);
  if (startSlot < 0) startSlot = slot;
  batches++;
  for (const e of msg.events ?? []) {
    if (e.event === "CreateEvent") {
      if (!markets.has(e.mint)) {
        const m = freshMarket(slot, e.creator ?? "");
        m.vSol = Number(e.virtual_sol_reserves ?? e.virtual_quote_reserves ?? 0);
        m.vTok = Number(e.virtual_token_reserves ?? 0);
        markets.set(e.mint, m);
      }
    } else if (e.event === "CompleteEvent") {
      const m = markets.get(e.mint);
      if (m) m.done = true;
    } else if (e.event === "TradeEvent") {
      ingestTrade(e, slot);
    }
  }
  for (const mk of msg.marks ?? []) {
    const m = markets.get(mk.mint);
    if (m) {
      m.vSol = Number(mk.virtual_quote_reserves ?? m.vSol);
      m.vTok = Number(mk.virtual_token_reserves ?? m.vTok);
      m.rSol = Number(mk.real_quote_reserves ?? m.rSol);
    }
  }
  for (const f of msg.fills ?? []) {
    if (f.side === "buy") inFlightBuy.delete(f.mint);
    if (f.side === "sell") inFlightSell.delete(f.mint);
    if (f.status === "filled" && f.side === "sell") {
      holdings.delete(f.mint);
      finished.add(f.mint);
      resting.set(f.mint, slot + CFG.rebuyCooldown);
    }
  }
  if (msg.account) {
    cashLamports = Number(msg.account.cash_lamports ?? cashLamports);
    const present = new Set<string>();
    for (const p of msg.account.positions ?? []) {
      present.add(p.mint);
      const old = holdings.get(p.mint);
      if (old) {
        old.amount = BigInt(p.token_amount);
        old.cost = Number(p.cost_lamports);
      } else {
        const m = markets.get(p.mint);
        const entryPx = m ? pxOf(m) : 0;
        holdings.set(p.mint, { amount: BigInt(p.token_amount), cost: Number(p.cost_lamports),
                               since: slot, entryPx, highPx: entryPx });
      }
    }
    for (const mint of [...holdings.keys()]) if (!present.has(mint)) holdings.delete(mint);
  }
  if (batches % 500 === 0) {
    for (const [mint, m] of markets) {
      if (!holdings.has(mint) && slot - m.lastSlot > 3000 && slot - m.bornSlot > 3000) {
        markets.delete(mint);
      }
    }
  }
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders: ordersFor(slot) }) + "\n");
});
