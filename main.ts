// Pump.fun 6H paper sprint bot: small-clip sniper with fast rotation.
//
// Structure (fixed by prior rounds'复盘): 0.02 SOL clips, at most 5 open
// positions, one round trip per mint, many distinct mints (>=20 guardrail),
// hard take-profit / stop-loss / max-hold exits. No averaging down, no
// pyramiding, no buy-and-hold. Deterministic: no clock, no randomness,
// decisions only from harness batches.
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const CLIP = 20_000_000n; // 0.02 SOL per coin
const MIN_CLIP = 11_000_000n; // stay above the 0.01 SOL round-trip floor
const MAX_OPEN = 5;

// Entry window: young coins with proven buy pressure but not yet extended.
const MIN_TRADES = 6;
const MAX_AGE_SLOTS = 300; // ~4 minutes after create
const MIN_REAL_SOL = 2_000_000_000n; // 1.2 SOL real reserves (clip cap headroom)
const MAX_REAL_SOL = 20_000_000_000n; // 40 SOL: beyond this the move is crowded
const MIN_BUY_SHARE = 0.70; // buys must dominate recent flow

// Exits, valued at curve spot price.
const TAKE_PROFIT = 2.2;
const STOP_LOSS = 0.85;
const MAX_HOLD_SLOTS = 1200; // ~6 minutes
const STALL_SLOTS = 250; // no trade on the mint for ~2.5 minutes: leave

interface MintInfo {
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  buys: number;
  sells: number;
  buySol: bigint;
  sellSol: bigint;
  traded: boolean; // already round-tripped or holding: never re-enter
}

interface HoldingInfo {
  entrySlot: number;
}

const mints = new Map<string, MintInfo>();
const holdings = new Map<string, HoldingInfo>();
let totalEntries = 0;
let lastEntrySlot = -100000;
const MAX_TOTAL_ENTRIES = 48;
const ENTRY_SPACING_SLOTS = 120;

function info(mint: string, slot: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = {
      createdSlot: null,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      buys: 0,
      sells: 0,
      buySol: 0n,
      sellSol: 0n,
      traded: false,
    };
    mints.set(mint, m);
  }
  return m;
}

/** Spot value of a token amount at current virtual reserves, in lamports. */
function spotValue(state: BotState, mint: string, tokens: bigint): bigint | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return null;
  return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const slot = batch.slot;

  // Fold flow statistics from this batch's events.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const m = info(e.mint, slot);
      m.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const m = info(e.mint, slot);
      m.lastTradeSlot = e.slot;
      const sol = BigInt(e.quote_amount || e.sol_amount || '0');
      if (e.is_buy) {
        m.buys += 1;
        m.buySol += sol;
      } else {
        m.sells += 1;
        m.sellSol += sol;
      }
    }
  }

  // Record entry slots for positions the account now shows.
  for (const mint of state.positions.keys()) {
    if (!holdings.has(mint)) holdings.set(mint, { entrySlot: slot });
    const m = mints.get(mint);
    if (m) m.traded = true;
  }
  for (const mint of [...holdings.keys()]) {
    if (!state.positions.has(mint)) holdings.delete(mint);
  }

  const pendingSells = new Set<string>();
  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    else pendingBuys.add(p.order.mint);
  }

  // Exits first: free slots before considering new entries.
  for (const [mint, pos] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const held = holdings.get(mint);
    const age = held ? slot - held.entrySlot : 0;
    const value = spotValue(state, mint, pos.token_amount);
    const m = mints.get(mint);
    let exit = false;
    if (value !== null && pos.cost_lamports > 0n) {
      const ratio = Number(value) / Number(pos.cost_lamports);
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS) exit = true;
    }
    if (age >= MAX_HOLD_SLOTS) exit = true;
    if (m && slot - m.lastTradeSlot >= STALL_SLOTS && age >= 75) exit = true;
    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }

  // Entries: young, buy-dominated coins, smallest clip that clears the floor.
  let openCount = state.committedPositionCount();
  // Positions we just decided to sell still occupy slots until filled; be strict.
  if (openCount < MAX_OPEN && totalEntries < MAX_TOTAL_ENTRIES && slot - lastEntrySlot >= ENTRY_SPACING_SLOTS) {
    const candidates: { mint: string; score: number }[] = [];
    for (const [mint, m] of mints) {
      if (m.traded || pendingBuys.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const born = m.createdSlot ?? m.firstSeenSlot;
      if (slot - born > MAX_AGE_SLOTS) continue;
      if (m.buys + m.sells < MIN_TRADES) continue;
      const total = m.buySol + m.sellSol;
      if (total === 0n) continue;
      const buyShare = Number(m.buySol) / Number(total);
      if (buyShare < MIN_BUY_SHARE) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
      if (slot - m.lastTradeSlot > 50) continue; // flow must be live now
      const score = buyShare * Math.min(m.buys, 20);
      candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (openCount >= MAX_OPEN) break;
      if (orders.length >= 12) break;
      const cap = state.maxBuyLamports(c.mint);
      let clip = CLIP;
      const capClip = (cap * 95n) / 100n;
      if (capClip < clip) clip = capClip;
      if (clip < MIN_CLIP) continue;
      if (state.freeCashLamports() < clip + state.txFeeLamports() * 4n) break;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: clip,
        max_slippage_bps: 1200,
      });
      const m = mints.get(c.mint);
      if (m) m.traded = true;
      openCount += 1;
      totalEntries += 1;
      lastEntrySlot = slot;
    }
  }

  return orders;
}

await runBot({ onBatch });
