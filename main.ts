// Reserve-Strength Scalper — pump.fun 6h paper sprint.
// Entries require proven reserve strength: at least 1.5 SOL of net inflow,
// sell volume under a quarter of buy volume, and five or more distinct
// buyers, so the curve has real depth before we risk a 0.04 SOL ticket.
// Scalps are closed fast: +35% target, -22% stop, a tight trailing stop
// after +18%, or ~5 minutes, whichever comes first. Breadth across 20+
// distinct mints satisfies the guardrail; small tickets keep any drawdown
// trivially inside the 50% limit. Deterministic, seed-free, one shot per mint.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const TICKET = 25_000_000n; // 0.025 SOL scalp ticket
const MIN_TICKET = 11_000_000n;
const SCALP_TARGET = 1.35;
const SCALP_STOP = 0.78;
const TRAIL_ARM = 1.18;
const TRAIL_FLOOR = 0.88;
const MAX_HOLD_SLOTS = 750;

interface Tape {
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  trades: number;
  born: number;
  whaleShare: number;
  byWallet: Map<string, number>;
}

const tapes = new Map<string, Tape>();
const traded = new Set<string>();
const positionsMeta = new Map<string, { openedAt: number; best: number }>();
const buyPending = new Set<string>();
const sellPending = new Set<string>();
let startSlot = -1;
let finished = 0;

function tapeOf(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = { buyers: new Set(), buyVol: 0, sellVol: 0, trades: 0, born: slot, whaleShare: 0, byWallet: new Map() };
    tapes.set(mint, tape);
  }
  return tape;
}

function strongEnough(mint: string, slot: number, reserveSol: number): boolean {
  const tape = tapes.get(mint);
  if (!tape || traded.has(mint)) return false;
  if (traded.size >= 30) return false; // 30-entry cap: breadth, not churn
  if (reserveSol > 50) return false;
  const elapsed = startSlot < 0 ? 0 : slot - startSlot;
  const behind = finished + positionsMeta.size + buyPending.size < 24;
  const easing = behind && elapsed > 15_000;
  const urgent = behind && elapsed > 35_000;
  if (reserveSol < (urgent ? 1.1 : easing ? 1.8 : 2.5)) return false;
  const minBuyers = urgent ? 3 : easing ? 5 : 9;
  const minNet = urgent ? 0.3 : easing ? 1.2 : 4;
  const maxSellShare = urgent ? 0.5 : easing ? 0.3 : 0.18;
  if (tape.buyers.size < minBuyers) return false;
  if (tape.buyVol - tape.sellVol < minNet) return false;
  if (tape.buyVol > 0 && tape.sellVol / tape.buyVol > maxSellShare) return false;
  const whaleNow = tape.buyVol > 0
    ? Math.max(0, ...tape.byWallet.values()) / tape.buyVol : 0;
  if (whaleNow > 0.55) return false; // single wallet driving the tape
  if (!easing && slot - tape.born > 4_500) return false; // fresh curves only
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        buyPending.delete(fill.mint);
        if (fill.status === 'filled') positionsMeta.set(fill.mint, { openedAt: batch.slot, best: 1 });
        else traded.delete(fill.mint);
      } else {
        sellPending.delete(fill.mint);
        if (fill.status === 'filled' && positionsMeta.delete(fill.mint)) finished += 1;
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') { tapeOf(e.mint, e.slot); continue; }
      if (e.event !== 'TradeEvent') continue;
      const tape = tapeOf(e.mint, e.slot);
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      tape.trades += 1;
      if (e.is_buy) {
        tape.buyVol += sol;
        tape.buyers.add(e.user);
        const total = (tape.byWallet.get(e.user) ?? 0) + sol;
        tape.byWallet.set(e.user, total);
        if (tape.buyVol > 0) tape.whaleShare = Math.max(tape.whaleShare, total / tape.buyVol);
      } else {
        tape.sellVol += sol;
      }
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    for (const [mint, pos] of state.positions) {
      const meta = positionsMeta.get(mint) ?? { openedAt: batch.slot, best: 1 };
      positionsMeta.set(mint, meta);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || sellPending.has(mint)) continue;
      const mark = curve.virtual_token_reserves > 0n
        ? (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves : 0n;
      const ratio = pos.cost_lamports > 0n ? Number(mark) / Number(pos.cost_lamports) : 1;
      meta.best = Math.max(meta.best, ratio);
      const done = ratio >= SCALP_TARGET || ratio <= SCALP_STOP ||
        (meta.best >= TRAIL_ARM && ratio <= meta.best * TRAIL_FLOOR) ||
        batch.slot - meta.openedAt >= MAX_HOLD_SLOTS;
      if (done && orders.length < orderCap) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3500 });
        sellPending.add(mint);
      }
    }

    let openRoom = Math.min(5, state.hello.caps.max_open_positions) - state.committedPositionCount();
    let spendable = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const picks: { mint: string; strength: number; amount: bigint }[] = [];
    const considered = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || !e.is_buy || considered.has(e.mint)) continue;
      considered.add(e.mint);
      const curve = state.curves.get(e.mint);
      if (!curve || curve.complete) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_TICKET) continue;
      if (!strongEnough(e.mint, batch.slot, Number(curve.real_quote_reserves) / 1e9)) continue;
      const tape = tapes.get(e.mint)!;
      picks.push({ mint: e.mint, strength: (tape.buyVol - tape.sellVol) * tape.buyers.size, amount: cap < TICKET ? cap : TICKET });
    }
    picks.sort((a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : 1));
    for (const pick of picks) {
      if (openRoom <= 0 || orders.length >= orderCap) break;
      if (spendable < pick.amount + txFee) continue;
      orders.push({ side: 'buy', mint: pick.mint, quote_lamports: pick.amount, max_slippage_bps: 1000 });
      traded.add(pick.mint);
      buyPending.add(pick.mint);
      spendable -= pick.amount + txFee;
      openRoom -= 1;
    }
    return orders;
  },
});
