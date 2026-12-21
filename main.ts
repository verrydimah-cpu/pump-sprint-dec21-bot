// Pump Sprint Dec 21 — patient paper bot for make.fun pumpfun-replay/v2.
//
// Protocol in one breath: the harness opens with a `hello` line (10 SOL paper
// capital, position/order caps, fees, 2-slot latency), then sends one `batch`
// per slot holding that slot's curve events, marks for coins we hold, fills of
// earlier orders and the authoritative account. Every batch gets exactly one
// reply line of `orders` echoing its seq. Because an order decided on slot s
// only fills at s+2, momentum chasing systematically buys the last tick of a
// pump; this bot therefore only buys weakness that buyers are already
// defending, and most slots it does nothing at all.
//
// Three entry lanes, in priority order:
//   A. Defended dip — a curve with >= 45 SOL of real reserve, trading at
//      42–68% of a slowly decaying peak, at least 6% off its post-peak low,
//      with net-buying flow and no recent vertical candle (volatility guard:
//      a coin that just moved >35% in a few prints can gap through our fill).
//   B. Survivor — a coin still trading actively >= 25 minutes after first
//      sighting with >= 35 SOL reserve, bought below 82% of peak. Longevity
//      on pump.fun is itself a signal; most launches are dead in minutes.
//   C. Guardrail probe — the minimum bar is a >= 0.01 SOL round trip on >= 20
//      distinct coins. 0.013 SOL probes on liquid, active, below-peak curves
//      clear it for a few thousand lamports of fees, paced so they never
//      occupy more than three of the five position slots at once.
//
// Risk shape: stakes 0.08–0.15 SOL (always inside the 1%-of-real-reserve cap),
// at most 0.65 SOL total exposure, at most 12 real entries per run, one shot
// per coin ever, and a hard brake: once equity is 1.2% under the starting
// bankroll only probes may open. Exits bank everything at +16% (partial exits
// leave the remainder to mean-revert on these curves), stop at -6%, trail
// after +9% with a 4.5-point give-back, and cut trades that go stale or
// overstay. Buy slippage is capped at 125 bps so a coin that ran away during
// the latency is refused, not chased; sell slippage is wide so exits fill.
//
// Fully deterministic: no clock, no randomness, no network, no dependencies.
// All state comes from hello/batch lines, so repeat runs emit identical orders.

type Json = Record<string, unknown>;

const LAMPORTS = 1_000_000_000;

const CFG = {
  dipReserve: 45,
  dipPeakLo: 0.42,
  dipPeakHi: 0.68,
  dipBounce: 1.06,
  dipMinTrades: 90,
  survivorAgeSlots: 4500, // ~30 min wall: long enough to prove survival, short
  // enough that the lane can actually trigger inside a 6-hour window where
  // every coin is first sighted after the window opens
  survivorReserve: 35,
  survivorPeakHi: 0.82,
  survivorMinTrades: 300,
  probeReserve: 22,
  probeStake: 0.013,
  probeGoal: 23, // distinct covered coins to aim for (bar is 20)
  probeMaxConcurrent: 3,
  stakeLo: 0.08,
  stakeHi: 0.15,
  maxExposure: 0.65,
  maxRealEntries: 12,
  takeProfit: 1.16,
  stopLoss: 0.94,
  trailArm: 1.09,
  trailGiveBack: 0.045,
  realMaxHold: 5400,
  probeMaxHold: 40, // probes exist to clear the guardrail bar, not to trade:
  // a shorter leash frees slots sooner and caps fee/drift bleed per probe
  staleSlots: 700,
  buySlipBps: 125,
  sellSlipBps: 3000,
  equityBrake: 0.988, // stop real entries below 98.8% of start
  volGuard: 1.35, // skip entries if price swung beyond this within recent prints
};

interface CoinState {
  mint: string;
  bornSlot: number;
  lastTradeSlot: number;
  tradeCount: number;
  price: number;
  peak: number;
  peakSlot: number;
  lowSincePeak: number;
  realSol: number;
  vQuote: number;
  vToken: number;
  graduated: boolean;
  flow: number[]; // signed SOL per recent trade, buys positive
  prints: number[]; // recent trade prices
}

interface Position {
  tokens: bigint;
  costSol: number;
  sinceSlot: number;
  bestRatio: number;
  isProbe: boolean;
}

const coins = new Map<string, CoinState>();
const positions = new Map<string, Position>();
const inFlightBuys = new Map<string, { mint: string; probe: boolean }>();
const inFlightSells = new Set<string>();
const probeFlag = new Map<string, boolean>();
const coveredMints = new Set<string>();
const exitedAt = new Map<string, number>();

let caps = { maxPositions: 5, maxOrderBps: 100, maxOrders: 16 };
let cashSol = 0;
let startSol = 0;
let seqCounter = 0;
let realEntries = 0;

function asNum(v: unknown): number {
  if (typeof v === "string") return Number(v);
  if (typeof v === "number") return v;
  return 0;
}

function coinFor(mint: string, slot: number): CoinState {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, bornSlot: slot, lastTradeSlot: slot, tradeCount: 0, price: 0,
      peak: 0, peakSlot: slot, lowSincePeak: 0, realSol: 0, vQuote: 0,
      vToken: 0, graduated: false, flow: [], prints: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function applyReserves(c: CoinState, e: Json, slot: number): void {
  c.vQuote = asNum(e.virtual_quote_reserves);
  c.vToken = asNum(e.virtual_token_reserves);
  c.realSol = asNum(e.real_quote_reserves) / LAMPORTS;
  if (c.vToken <= 0 || c.vQuote <= 0) return;
  c.price = c.vQuote / c.vToken;
  // Peak decays with a ~28k-slot half-life-ish horizon so an ancient blow-off
  // top does not define "cheap" for the whole six hours.
  const decayedPeak = c.peak * Math.exp(-Math.max(0, slot - c.peakSlot) / 28000);
  if (c.price >= decayedPeak) {
    c.peak = c.price;
    c.lowSincePeak = c.price;
  } else {
    c.peak = decayedPeak;
    if (c.lowSincePeak === 0 || c.price < c.lowSincePeak) c.lowSincePeak = c.price;
  }
  c.peakSlot = slot;
}

function flowWindow(c: CoinState, n: number): { net: number; buyShare: number; n: number } {
  const slice = c.flow.slice(-n);
  let buys = 0;
  let sells = 0;
  for (const s of slice) {
    if (s >= 0) buys += s;
    else sells -= s;
  }
  const gross = buys + sells;
  return { net: buys - sells, buyShare: gross > 0 ? buys / gross : 0, n: slice.length };
}

/** SOL we would actually receive selling everything now, net of ~125bps fees. */
function liquidationValue(c: CoinState, tokens: bigint): number {
  const t = Number(tokens);
  if (!(t > 0) || c.vToken <= 0) return 0;
  return ((c.vQuote * t) / (c.vToken + t) / LAMPORTS) * 0.9875;
}

function openExposure(): number {
  let sum = 0;
  for (const p of positions.values()) sum += p.costSol;
  return sum;
}

function equityNow(): number {
  let eq = cashSol;
  for (const [mint, p] of positions) {
    const c = coins.get(mint);
    eq += c ? liquidationValue(c, p.tokens) : p.costSol;
  }
  return eq;
}

interface Idea { coin: CoinState; score: number; probe: boolean; stake: number }

function scanForEntries(slot: number, committed: Set<string>): Idea[] {
  const ideas: Idea[] = [];
  const probesStillNeeded = coveredMints.size + committed.size < CFG.probeGoal;
  for (const c of coins.values()) {
    if (c.graduated || c.price <= 0 || c.peak <= 0) continue;
    if (committed.has(c.mint) || exitedAt.has(c.mint)) continue; // one shot per coin
    if (slot - c.lastTradeSlot > 50) continue; // must be trading right now
    const peakRatio = c.price / c.peak;
    const flow = flowWindow(c, 14);
    const orderCapSol = (c.realSol * caps.maxOrderBps) / 10000;
    const turningUp = c.prints.length >= 4 && c.price >= c.prints[c.prints.length - 4];
    // Volatility guard: refuse coins whose recent prints span a vertical move;
    // at 2-slot latency the fill price is a lottery on those.
    const recent = c.prints.slice(-8);
    const swing = recent.length >= 4
      ? Math.max(...recent) / Math.max(1e-30, Math.min(...recent))
      : 1;
    if (swing > CFG.volGuard) continue;

    const dipOk =
      c.realSol >= CFG.dipReserve &&
      peakRatio >= CFG.dipPeakLo && peakRatio <= CFG.dipPeakHi &&
      c.lowSincePeak > 0 && c.price >= c.lowSincePeak * CFG.dipBounce &&
      c.tradeCount >= CFG.dipMinTrades &&
      flow.n >= 10 && flow.net >= 1 && flow.buyShare >= 0.66 &&
      turningUp && orderCapSol >= CFG.stakeLo;
    if (dipOk) {
      const stake = Math.min(CFG.stakeHi, Math.max(CFG.stakeLo, orderCapSol * 0.75));
      ideas.push({
        coin: c, probe: false, stake,
        score: 2 * (1 - peakRatio) + flow.buyShare + Math.min(1, c.realSol / 70),
      });
      continue;
    }

    const survivorOk =
      slot - c.bornSlot >= CFG.survivorAgeSlots &&
      c.tradeCount >= CFG.survivorMinTrades &&
      c.realSol >= CFG.survivorReserve &&
      peakRatio >= 0.5 && peakRatio <= CFG.survivorPeakHi &&
      flow.n >= 10 && flow.net >= 0.5 && flow.buyShare >= 0.62 &&
      turningUp && orderCapSol >= CFG.stakeLo;
    if (survivorOk) {
      const stake = Math.min(0.12, Math.max(CFG.stakeLo, orderCapSol * 0.55));
      ideas.push({
        coin: c, probe: false, stake,
        score: 0.7 + (1 - peakRatio) + 0.5 * flow.buyShare,
      });
      continue;
    }

    const probeOk =
      probesStillNeeded &&
      !coveredMints.has(c.mint) &&
      c.realSol >= CFG.probeReserve &&
      peakRatio <= 0.85 &&
      flow.n >= 6 && flow.buyShare >= 0.52 &&
      orderCapSol >= CFG.probeStake * 1.25;
    if (probeOk) {
      ideas.push({ coin: c, probe: true, stake: CFG.probeStake, score: 0.1 + 0.1 * flow.buyShare });
    }
  }
  ideas.sort((a, b) => b.score - a.score);
  return ideas;
}

function decideOrders(slot: number): Json[] {
  const orders: Json[] = [];

  // Exits before entries: a freed slot is worth more than a new idea.
  for (const [mint, p] of positions) {
    if (orders.length >= caps.maxOrders) break;
    if (inFlightSells.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.graduated || p.costSol <= 0 || p.tokens <= 0n) continue;
    const ratio = liquidationValue(c, p.tokens) / p.costSol;
    if (ratio > p.bestRatio) p.bestRatio = ratio;
    const held = slot - p.sinceSlot;
    const shouldExit = p.isProbe
      ? ratio >= 1.035 || ratio <= 0.965 || held >= CFG.probeMaxHold
      : ratio >= CFG.takeProfit ||
        ratio <= CFG.stopLoss ||
        (p.bestRatio >= CFG.trailArm && ratio <= p.bestRatio - CFG.trailGiveBack) ||
        held >= CFG.realMaxHold ||
        (slot - c.lastTradeSlot >= CFG.staleSlots && ratio < 1.02);
    if (shouldExit) {
      orders.push({
        side: "sell", client_id: `s${++seqCounter}`, mint,
        token_amount: p.tokens.toString(), max_slippage_bps: CFG.sellSlipBps,
      });
      inFlightSells.add(mint);
    }
  }

  const committed = new Set<string>(positions.keys());
  for (const b of inFlightBuys.values()) committed.add(b.mint);
  let freeSlots = caps.maxPositions - committed.size;
  if (freeSlots <= 0 || orders.length >= caps.maxOrders) return orders;

  let probesOpen = 0;
  for (const p of positions.values()) if (p.isProbe) probesOpen += 1;
  for (const b of inFlightBuys.values()) if (b.probe) probesOpen += 1;

  const realAllowed =
    realEntries < CFG.maxRealEntries &&
    (startSol === 0 || equityNow() >= startSol * CFG.equityBrake);

  let realBuysThisBatch = 0;
  for (const idea of scanForEntries(slot, committed)) {
    if (freeSlots <= 0 || orders.length >= caps.maxOrders) break;
    if (idea.probe) {
      if (probesOpen >= CFG.probeMaxConcurrent) continue;
      // Never let probes starve real trades of the last two slots once the
      // guardrail bar itself (20) is already covered.
      if (freeSlots <= 2 && coveredMints.size >= 20) continue;
    } else {
      if (!realAllowed || realBuysThisBatch >= 2) continue;
      if (openExposure() + idea.stake > CFG.maxExposure) continue;
    }
    if (cashSol < idea.stake + 0.01) continue;
    const clientId = `b${++seqCounter}`;
    orders.push({
      side: "buy", client_id: clientId, mint: idea.coin.mint,
      quote_lamports: String(Math.floor(idea.stake * LAMPORTS)),
      max_slippage_bps: CFG.buySlipBps,
    });
    inFlightBuys.set(clientId, { mint: idea.coin.mint, probe: idea.probe });
    probeFlag.set(idea.coin.mint, idea.probe);
    cashSol -= idea.stake;
    freeSlots -= 1;
    if (idea.probe) probesOpen += 1;
    else { realBuysThisBatch += 1; realEntries += 1; }
  }
  return orders;
}

function onBatch(batch: Json): Json[] {
  const slot = asNum(batch.slot);

  for (const f of (batch.fills as Json[]) ?? []) {
    const clientId = String(f.client_id ?? "");
    const mint = String(f.mint ?? "");
    if (f.side === "buy") {
      const info = inFlightBuys.get(clientId);
      inFlightBuys.delete(clientId);
      if (f.status === "filled" && asNum(f.quote_lamports) >= 0.01 * LAMPORTS) {
        coveredMints.add(mint);
      }
      if (f.status !== "filled" && info) probeFlag.delete(mint);
    } else if (f.side === "sell") {
      inFlightSells.delete(mint);
      if (f.status === "filled") exitedAt.set(mint, slot);
    }
  }

  const account = (batch.account as Json) ?? {};
  cashSol = asNum(account.cash_lamports) / LAMPORTS;
  const stillHeld = new Set<string>();
  for (const p of (account.positions as Json[]) ?? []) {
    const mint = String(p.mint ?? "");
    const tokens = BigInt(String(p.token_amount ?? "0"));
    if (tokens <= 0n) continue;
    stillHeld.add(mint);
    const existing = positions.get(mint);
    if (existing) {
      existing.tokens = tokens;
      existing.costSol = asNum(p.cost_lamports) / LAMPORTS;
    } else {
      positions.set(mint, {
        tokens,
        costSol: asNum(p.cost_lamports) / LAMPORTS,
        sinceSlot: slot,
        bestRatio: 1,
        isProbe: probeFlag.get(mint) ?? false,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!stillHeld.has(mint)) {
      positions.delete(mint);
      if (!exitedAt.has(mint)) exitedAt.set(mint, slot);
    }
  }

  for (const m of (batch.marks as Json[]) ?? []) {
    applyReserves(coinFor(String(m.mint ?? ""), slot), m, asNum(m.slot) || slot);
  }

  for (const e of (batch.events as Json[]) ?? []) {
    const mint = String(e.mint ?? "");
    if (!mint) continue;
    const c = coinFor(mint, slot);
    if (e.event === "CreateEvent") {
      c.vQuote = asNum(e.virtual_quote_reserves);
      c.vToken = asNum(e.virtual_token_reserves);
      c.realSol = 0;
      if (c.vToken > 0) {
        c.price = c.vQuote / c.vToken;
        c.peak = c.price;
        c.peakSlot = slot;
        c.lowSincePeak = c.price;
      }
    } else if (e.event === "TradeEvent") {
      applyReserves(c, e, slot);
      c.tradeCount += 1;
      c.lastTradeSlot = slot;
      const sol = asNum(e.quote_amount || e.sol_amount) / LAMPORTS;
      c.flow.push(e.is_buy ? sol : -sol);
      if (c.flow.length > 40) c.flow.splice(0, c.flow.length - 40);
      c.prints.push(c.price);
      if (c.prints.length > 12) c.prints.shift();
    } else if (e.event === "CompleteEvent") {
      c.graduated = true;
    }
  }

  return decideOrders(slot);
}

// Line loop: consume hello/batch/done, answer every batch exactly once.
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  pending += chunk;
  let nl = pending.indexOf("\n");
  while (nl >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    nl = pending.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line) as Json;
    if (msg.type === "hello") {
      const h = (msg.caps as Json) ?? {};
      caps = {
        maxPositions: asNum(h.max_open_positions) || 5,
        maxOrderBps: asNum(h.max_order_bps_of_real_reserve) || 100,
        maxOrders: asNum(h.max_orders_per_batch) || 16,
      };
      cashSol = asNum((msg.capital as Json)?.lamports) / LAMPORTS;
      startSol = cashSol;
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
