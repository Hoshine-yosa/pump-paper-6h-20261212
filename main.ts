// Early Breadth Paper Sprint — pumpfun-replay/v2 paper bot (no real funds).
//
// Where a cautious bot waits for a coin to prove itself, this one races the
// proof: it enters in the first minutes of a coin's life, but only when the
// buying is already broad (ten-plus distinct wallets in a minute),
// one-sided (buys at least triple the sells by volume) and backed by real
// SOL in the curve — the footprint of genuine early demand rather than one
// wallet painting the chart. On the dev window, looser filters and bigger
// tickets mostly bought fees and price impact, so tickets stay small.
// Exits are mechanical and quicker than a trend follower's: a +42%
// take-profit, a -15% stop, a trailing stop after +20%, a 550-slot time
// stop, and an exit on a stale tape. A completed curve takes no more
// orders, so a holding there is left to the harness close instead of
// being re-sold (and rejected) every batch. Size is the smallest of a
// fixed ticket, 90% of the harness order cap (1% of real reserves) and a
// tenth of cash. Strict candidates always trade first; only when none
// qualify and distinct round trips fall behind guardrail pace does a
// smaller, looser tier buy never-traded coins to keep breadth — loosening
// further late in the window if breadth is still short.
//
// NDJSON in (hello, batch..., done), one deterministic reply per batch out.
import { createInterface } from "node:readline";

const LAMPORTS = 1e9;
const CFG = {
  takeProfit: 0.42, stopLoss: 0.15, trailArm: 0.20, trailGive: 0.15,
  maxHoldSlots: 550, holdPnlFloor: 0.05, staleSlots: 350, rebuyCooldown: 900,
  youngest: 15, oldest: 450, minReserveSol: 12, maxReserveSol: 80,
  flowWindow: 60, minTrades: 8, minBuySol: 5, minBuyers: 10,
  buySellRatio: 3.0, maxRunUp: 0.60, ticketSol: 0.15,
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
const lastBuyTry = new Map<string, number>();  // mint -> slot of last buy order sent
const lastSellTry = new Map<string, number>(); // mint -> slot of last sell order sent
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
    // A completed curve rejects every order; leave that holding to the
    // harness close instead of re-selling it (rejected) every batch.
    if (!m || m.done || inFlightSell.has(mint) || out.length >= capOrders) continue;
    const px = pxOf(m);
    h.highPx = Math.max(h.highPx, px);
    const pnl = h.cost > 0 ? (Number(h.amount) * px * 0.9875) / h.cost - 1 : 0;
    const trailing = h.entryPx > 0 && h.highPx / h.entryPx - 1 >= CFG.trailArm &&
                     px < h.highPx * (1 - CFG.trailGive);
    // A failed/rejected sell is retried after a short pause, not on the
    // very next batch: instant retries mostly pay another tx fee into
    // the same stale tape.
    if ((pnl >= CFG.takeProfit || pnl <= -CFG.stopLoss || trailing ||
        (slot - h.since > CFG.maxHoldSlots && pnl < CFG.holdPnlFloor) ||
        slot - m.lastSlot > CFG.staleSlots) &&
        slot - (lastSellTry.get(mint) ?? -99) >= 10) {
      out.push({ side: "sell", client_id: `x${ticketNo++}`, mint,
                 token_amount: h.amount.toString(), max_slippage_bps: 1500 });
      inFlightSell.add(mint);
      lastSellTry.set(mint, slot);
    }
  }
  // Holdings on completed curves no longer take a trading slot.
  let liveHeld = 0;
  for (const mint of holdings.keys()) if (!markets.get(mint)?.done) liveHeld++;
  const slotsFree = capPositions - liveHeld - inFlightBuy.size;
  if (slotsFree <= 0 || out.length >= capOrders) return out;

  // Breadth pace: about one new distinct coin per 1500 slots keeps the
  // 20-coin guardrail comfortably in reach. Strict candidates always
  // trade first at full size; the loose tier is only a breadth filler
  // for when none qualify and pace is behind.
  const elapsed = startSlot >= 0 ? slot - startSlot : 0;
  const breadth = finished.size + liveHeld;
  const behindPace = breadth < Math.min(24, elapsed / 1500);
  // Late and still short of the guardrail: loosen the filler further
  // rather than finish the window non-compliant.
  const urgent = elapsed > 36000 && breadth < 20;

  type Tier = { needBuySol: number; needReserve: number; oldestOk: number;
                needBuyers: number; needRatio: number; needTrades: number;
                ticketSol: number; freshOnly: boolean };
  const scan = (tier: Tier) => {
    type Cand = { rank: number; mint: string; m: Market };
    const cands: Cand[] = [];
    for (const [mint, m] of markets) {
      if (holdings.has(mint) || inFlightBuy.has(mint) || m.done) continue;
      if (tier.freshOnly && finished.has(mint)) continue; // breadth means new coins
      if (slot < (resting.get(mint) ?? 0)) continue;
      if (slot - (lastBuyTry.get(mint) ?? -999) < 40) continue; // no retry spam after a failed buy
      const age = slot - m.bornSlot;
      if (age < CFG.youngest || age > tier.oldestOk) continue;
      const reserveSol = m.rSol / LAMPORTS;
      if (reserveSol < tier.needReserve || reserveSol > CFG.maxReserveSol) continue;
      if (slot - m.lastSlot > 50) continue;
      let buySol = 0, sellSol = 0, seen = 0, creatorSold = false;
      const wallets = new Set<string>();
      // Tape is chronological; walk it backwards and stop at the window edge.
      for (let i = m.tape.length - 1; i >= 0; i--) {
        const t = m.tape[i];
        if (slot - t.slot > CFG.flowWindow) break;
        seen++;
        if (t.isBuy) { buySol += t.sol; wallets.add(t.wallet); }
        else {
          sellSol += t.sol;
          if (t.wallet === m.creator && t.sol > 0.25 * LAMPORTS) creatorSold = true;
        }
      }
      if (seen < tier.needTrades || creatorSold) continue;
      buySol /= LAMPORTS; sellSol /= LAMPORTS;
      if (buySol < tier.needBuySol || wallets.size < tier.needBuyers) continue;
      if (buySol < tier.needRatio * Math.max(sellSol, 0.01)) continue;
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
    return cands;
  };
  const buyFrom = (tier: Tier, maxNew: number) => {
    let bought = 0;
    // Walk the ranked list until the slots are filled: a top candidate
    // whose reserve cap makes the ticket too small must not waste a slot.
    for (const { mint, m } of scan(tier)) {
      if (bought >= maxNew || out.length >= capOrders) break;
      const byReserve = m.rSol * (capOrderBps / 10000) * 0.9;
      const quote = Math.floor(Math.min(tier.ticketSol * LAMPORTS, byReserve, cashLamports * 0.10));
      if (quote < 15_000_000) continue;
      out.push({ side: "buy", client_id: `e${ticketNo++}`, mint,
                 quote_lamports: String(quote), max_slippage_bps: 1200 });
      inFlightBuy.add(mint);
      lastBuyTry.set(mint, slot);
      bought++;
    }
    return bought;
  };
  const strict: Tier = { needBuySol: CFG.minBuySol, needReserve: CFG.minReserveSol,
    oldestOk: CFG.oldest, needBuyers: CFG.minBuyers, needRatio: CFG.buySellRatio,
    needTrades: CFG.minTrades, ticketSol: CFG.ticketSol, freshOnly: false };
  if (buyFrom(strict, Math.min(2, slotsFree)) === 0 && behindPace) {
    buyFrom(urgent
      ? { needBuySol: 0.2, needReserve: 0.8, oldestOk: 3600, needBuyers: 2,
          needRatio: 1.05, needTrades: 3, ticketSol: 0.05, freshOnly: true }
      : { needBuySol: 0.35, needReserve: 1.2, oldestOk: 2400, needBuyers: 3,
          needRatio: 1.15, needTrades: 4, ticketSol: 0.06, freshOnly: true },
      Math.min(2, slotsFree));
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
        // True entry price from what was paid, not the (already moved)
        // mark on the batch the position first shows up in the account.
        const m = markets.get(p.mint);
        const amount = BigInt(p.token_amount);
        const entryPx = amount > 0n ? Number(p.cost_lamports) / Number(amount)
                                    : (m ? pxOf(m) : 0);
        holdings.set(p.mint, { amount, cost: Number(p.cost_lamports),
                               since: slot, entryPx,
                               highPx: Math.max(entryPx, m ? pxOf(m) : 0) });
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
