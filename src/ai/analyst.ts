// Claude as the analyst: (1) researches the market and the finalists on the web, (2) shortlists five trades and
// writes a full, machine-checkable plan for each, (3) reviews an open trade now and then.
//
// Claude proposes; code checks every number (sides of stop/target, reward:risk, size, budget) before you see it.

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { LIVE_KPIS, LIVE_KPI_HELP, type Kpis } from "../analysis/kpis";
import type { Candidate } from "../analysis/screen";
import { RISK, type MarketView, type Plan, type TradeRequest } from "../types";

const BETAS = ["server-side-fallback-2026-07-01"];
// Claude Opus 5.5 list prices, US$ per token, and web search per use.
const PRICE_IN = 4 / 1e6;
const PRICE_OUT = 20 / 1e6;
const PRICE_CACHE_READ = 0.2 / 1e6;
const PRICE_CACHE_WRITE = 5 / 1e6;
const PRICE_SEARCH = 10 / 1000;

export interface AiEnv {
  ANTHROPIC_API_KEY: string;
  CLAUDE_MODEL?: string;
}

function usageCost(u: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; server_tool_use?: { web_search_requests?: number } | null }): number {
  return (u.input_tokens ?? 0) * PRICE_IN + (u.cache_read_input_tokens ?? 0) * PRICE_CACHE_READ + (u.cache_creation_input_tokens ?? 0) * PRICE_CACHE_WRITE + (u.output_tokens ?? 0) * PRICE_OUT + (u.server_tool_use?.web_search_requests ?? 0) * PRICE_SEARCH;
}

const ConditionZ = z.object({
  kpi: z.enum(LIVE_KPIS),
  op: z.enum(["above", "below", "between"]),
  value: z.number(),
  value2: z.number().nullable(),
  label: z.string(),
});

const PlanZ = z.object({
  symbol: z.string(),
  name: z.string(),
  direction: z.enum(["long", "short"]),
  instrument: z.enum(["stock", "option"]),
  setup: z.string(),
  score: z.number(),
  thesis: z.string(),
  market_fit: z.string(),
  fundamentals: z.string(),
  risks: z.array(z.string()),
  entry: z.number(),
  max_entry: z.number(),
  stop: z.number(),
  target: z.number(),
  invalidation: z.number(),
  valid_minutes: z.number(),
  hold_days: z.number(),
  entry_conditions: z.array(ConditionZ),
  exit_signals: z.array(ConditionZ),
});

const ShortlistZ = z.object({
  shortlist: z.array(PlanZ),
  pick_index: z.number(),
  pick_reason: z.string(),
  no_trade: z.boolean(),
  no_trade_reason: z.string(),
});

const ReviewZ = z.object({
  action: z.enum(["hold", "move_stop", "close"]),
  new_stop: z.number().nullable(),
  note: z.string(),
});

const LessonsZ = z.object({
  summary: z.string(),
  lessons: z.array(z.object({ text: z.string(), why: z.string() })),
  suggestions: z.array(z.string()),
});

export type RawPlan = z.infer<typeof PlanZ>;

const fmtK = (k: Kpis) =>
  `${k.symbol}: price ${k.price}, chg ${k.changePct}%, gap ${k.gapPct}%, VWAP ${k.vwap} (${k.vwapDistPct}%), RSI 5m ${k.rsi5m} / 1d ${k.rsi1d}, EMA9-21 5m ${k.emaTrend5mPct}%, SMA20/50/200 ${k.sma20}/${k.sma50}/${k.sma200}, trend ${k.trend1d}, ATR ${k.atr1d} (${k.atrPct}%), relVol ${k.relVolume}x, MACD hist ${k.macdHist1d}, support ${k.support} (-${k.distSupportPct}%), resistance ${k.resistance} (+${k.distResistancePct}%), day range ${k.dayLow}-${k.dayHigh} (pos ${k.dayRangePos}), 52w ${k.low52}-${k.high52}, 5d ${k.ret5dPct}%, 20d ${k.ret20dPct}%, $vol ${k.avgDollarVolM}M/day, mcap ${k.marketCapB}B, P/E ${k.pe}`;

export interface OpenPosition {
  stockEntry: number; // the stock's price at entry, also for an option
  stockStop: number;
  minutesHeld: number;
  option?: { label: string; qty: number; paid: number; now?: number; stop: number; target: number };
}

/** What Claude sees when it reviews an open trade. Stock prices and option premiums are kept apart by name. */
export function reviewPrompt(plan: Plan, k: Kpis, spy: Kpis | undefined, pos: OpenPosition): string {
  const o = pos.option;
  return `Trade: ${plan.direction} ${plan.symbol} (${plan.setup})${o ? `, held through a bought option: ${o.qty} x ${o.label}` : ""}. Entered ${pos.minutesHeld} minutes ago with the STOCK at ${pos.stockEntry}.
STOCK levels: stop ${pos.stockStop}, target ${plan.target}. Time stop ${plan.holdUntil}.${o ? `\nOPTION premium per share (never compare these with the stock levels): paid ${o.paid}, now ${o.now ?? "unknown"}, stop order at ${o.stop}, take-profit at ${o.target}. Time decay works against this position.` : ""}
Thesis: ${plan.thesis}
Now: ${fmtK(k)}
Market: ${spy ? fmtK(spy) : "n/a"}
Answer: action hold | ${o ? "" : "move_stop (give new_stop, e.g. to breakeven once well in profit) | "}close (thesis broken or the move is done); note: one or two sentences for the trader.${o ? " Moving the stop is not available for options: answer hold or close, new_stop null." : ""}`;
}

export class Analyst {
  private client: Anthropic;
  private model: string;
  spent = 0;

  constructor(env: AiEnv) {
    this.client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 600_000 });
    this.model = env.CLAUDE_MODEL || "claude-opus-5-5";
  }

  /** Web research: today's market backdrop and news/fundamentals/earnings for the finalists. */
  async research(market: MarketView, candidates: Candidate[]): Promise<{ brief: string; headlines: string[]; notes: Record<string, string> }> {
    const today = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", year: "numeric", month: "long", day: "numeric" });
    const prompt = `Today is ${today} (New York). You are the research desk for a short-term US trader (stocks, ETFs, options; trades held minutes to a few days).

Our data right now: ${market.status}. ${market.spy ? fmtK(market.spy) : ""}
${market.qqq ? fmtK(market.qqq) : ""}
Sectors today: ${market.sectors.map((s) => `${s.symbol} ${s.changePct}%`).join(", ")}

Search the web (be efficient, about 4-6 searches) and report:
1. The market backdrop today: index direction and why, VIX level, rates/dollar, macro data or Fed events today and this week, anything that changes risk appetite.
2. For each of these symbols: the news driving it now, upcoming earnings date (flag if within 7 days), analyst moves, and one line on fundamentals: ${candidates.map((c) => c.symbol).join(", ")}.

Answer in exactly this plain-text format, no markdown:
MARKET: <at most 90 words>
HEADLINES:
- <headline 1>
- <headline 2>
- <headline 3>
SYMBOLS:
<SYMBOL>: <at most 45 words, include "EARNINGS <date>" if known>`;

    let messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
    let text = "";
    for (let turn = 0; turn < 4; turn++) {
      const res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 8000,
        betas: BETAS,
        fallbacks: "default",
        output_config: { effort: "medium" },
        tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 6 }],
        messages,
      });
      this.spent += usageCost(res.usage);
      for (const b of res.content) if (b.type === "text") text += b.text;
      if (res.stop_reason !== "pause_turn") break;
      messages = [...messages, { role: "assistant", content: res.content }];
    }
    const brief = /MARKET:\s*([\s\S]*?)(?:\nHEADLINES:|$)/.exec(text)?.[1]?.trim() ?? "";
    const headlines = (/HEADLINES:\s*([\s\S]*?)(?:\nSYMBOLS:|$)/.exec(text)?.[1] ?? "")
      .split("\n")
      .map((l) => l.replace(/^[-•*]\s*/, "").trim())
      .filter(Boolean)
      .slice(0, 5);
    const notes: Record<string, string> = {};
    const sym = /SYMBOLS:\s*([\s\S]*)$/.exec(text)?.[1] ?? "";
    for (const line of sym.split("\n")) {
      const m = /^\s*[-*]?\s*([A-Z.]{1,6}):\s*(.+)$/.exec(line);
      if (m) notes[m[1]] = m[2].trim();
    }
    return { brief, headlines, notes };
  }

  /** Five trade ideas with full plans, and the one to take. */
  async shortlist(req: TradeRequest, market: MarketView, candidates: Candidate[], notes: Record<string, string>, trackRecord = ""): Promise<z.infer<typeof ShortlistZ>> {
    const p = RISK[req.risk];
    const now = new Date().toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "full", timeStyle: "short" });
    const instruments = req.instruments === "stocks" ? "stocks/ETFs only (instrument must be \"stock\")" : req.instruments === "options" ? "options only (instrument \"option\"; we buy a single call for long ideas or a single put for short ideas, about 0.55 delta)" : "stocks/ETFs or single options (you choose per idea)";
    const system = `You are the head trader of a one-person desk that trades US stocks, ETFs and options for small, steady profits (not long-term investing). You turn a market scan into concrete trade plans the trader can approve on a phone. You are disciplined: you would rather say "no trade" than force a weak one.

How a plan works in our system:
- "entry" is the limit price for the underlying stock. "max_entry" is the furthest it may chase (higher than entry for long, lower for short). The order is only sent when every entry condition is true AND the trader taps go-ahead.
- Entry width: conditions are sampled about every 30 seconds, so a window of a few cents is missed. Leave at least 0.15 x daily ATR between "entry" and "max_entry", choose stop and target so the required reward:risk still holds at max_entry, and never use a price "between" band tighter than that. If the chart does not allow it, the idea is not good enough.
- "stop" and "target" are prices of the underlying. They are sent to IBKR as real stop and take-profit orders when the entry fills. Long: stop < entry < target. Short: target < entry < stop.
- Size is set by our code, not by you: shares x distance from max_entry to stop stays inside the loss limit, so the worst allowed fill is already covered. Do not shrink or reject an idea again for entry slippage. Fees are about US$2 per round trip.
- "invalidation": if the underlying trades through this before entry, the plan is cancelled (long: below it; short: above it). Usually at or just beyond the stop.
- "valid_minutes": how long the plan may wait for its entry conditions (market minutes, 15-390).
- "hold_days": 0 means flat before today's close (intraday); 1-5 means it may be held that many trading days.
- entry_conditions and exit_signals use ONLY these live KPIs, checked every minute:
${LIVE_KPIS.map((k) => `  ${k}: ${LIVE_KPI_HELP[k]}`).join("\n")}
  Use 2-4 entry conditions that confirm the setup (e.g. trend, VWAP, RSI band, volume, market direction) and a price condition. Exit signals (1-3) are warnings that the thesis is breaking before the stop; when one fires the trader is asked whether to close early.
- Labels are short, plain English the trader reads on a checklist (e.g. "Price holds above VWAP").`;

    const user = `Now: ${now}. ${market.status}.
Trader's request: budget US$${req.budget}, risk level ${p.label} (most the trade may lose: ${p.lossPctOfBudget}% of budget = US$${((req.budget * p.lossPctOfBudget) / 100).toFixed(0)}; reward:risk at least ${p.minRR}), instruments: ${instruments}, horizon: ${req.horizon === "intraday" ? "intraday (hold_days 0)" : "swing, 1-5 trading days"}.${p.allowShort ? "" : " Long ideas only at this risk level."}

MARKET. Longer trend (daily averages, changes over weeks): ${market.mood}. Today's session so far: ${market.session ?? "mixed"}.
${req.horizon === "intraday" ? "This trade ends today, so today's session counts more than the longer trend; the longer trend alone is not a reason to stand aside." : "This trade may be held for days, so the longer trend and scheduled events count as much as today's session."}
${market.brief}
${market.spy ? fmtK(market.spy) : ""}
${market.qqq ? fmtK(market.qqq) : ""}
${market.iwm ? fmtK(market.iwm) : ""}
Sectors: ${market.sectors.map((s) => `${s.name} ${s.changePct}%`).join(", ")}

CANDIDATES (ranked by our rule score; direction is the rules' suggestion, you may disagree):
${candidates.map((c) => `- [${c.ruleScore} ${c.direction}; ${c.tags.join(", ")}] ${fmtK(c)}\n  News: ${notes[c.symbol] ?? "none found"}`).join("\n")}

${trackRecord ? `${trackRecord}\n\n` : ""}Pick the 5 best trades from these candidates (fewer if fewer are any good), best first, each with a complete plan. Base stop and target on the chart levels and ATR above, not round numbers. Avoid names with earnings inside the holding period unless the trader is high risk. Then choose the single best one (pick_index, 0-based) and explain why in 2-3 sentences. If the market or the setups are poor right now, set no_trade true with the reason (still list what you looked at).
Write thesis, market_fit and fundamentals in at most 35 words each; risks as 2-3 short items; score 0-100 is your conviction.`;

    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 16000,
      betas: BETAS,
      fallbacks: "default",
      output_config: { effort: "high", format: betaZodOutputFormat(ShortlistZ) },
      system,
      messages: [{ role: "user", content: user }],
    });
    this.spent += usageCost(res.usage);
    if (res.stop_reason === "refusal" || !res.parsed_output) throw new Error(`Claude gave no usable plan (${res.stop_reason}).`);
    return res.parsed_output;
  }

  /** After the session: what do the results say? Writes the short list of lessons the next shortlist will see. */
  async learn(record: string, today: string, current: { text: string; why: string }[]): Promise<z.infer<typeof LessonsZ>> {
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 8000,
      betas: BETAS,
      fallbacks: "default",
      output_config: { effort: "medium", format: betaZodOutputFormat(LessonsZ) },
      system: `You review the results of a short-term trading desk whose plans you write, and keep its list of lessons. Be a sceptical statistician: a handful of trades proves nothing, results on one day are correlated, and a rule fitted to a few cases usually fails next week.
- 1R is the loss from the worst allowed entry (max_entry) to the stop, the amount the position is sized for. A stop should therefore cost about -1R or less before fees; only a price gap makes it worse.
- lessons: at most 6, each one sentence the desk can act on when it picks setups, entry conditions, stops or targets, or decides to stand aside. "why" states the evidence with its number of cases. Keep, reword, merge or drop the current lessons as the evidence requires; drop any that the results contradict. Facts about mechanics (an entry that can't trigger, fees that eat the target) may rest on few cases; claims about what makes money need at least 10. With little evidence return few lessons or none.
- Lessons can never loosen the loss limit, the minimum reward:risk or the trader's confirmations.
- suggestions: at most 3 things only the trader can change (budget, risk level, holding time, rules in the code), or none.
- summary: two or three plain sentences for the trader about what the results show and how sure that is.`,
      messages: [{ role: "user", content: `${record}\n\nNEWLY DECIDED IDEAS AND REAL TRADES\n${today}\n\nCURRENT LESSONS\n${current.length ? current.map((l) => `- ${l.text} (${l.why})`).join("\n") : "none"}` }],
    });
    this.spent += usageCost(res.usage);
    if (res.stop_reason === "refusal" || !res.parsed_output) throw new Error(`Claude gave no lessons (${res.stop_reason}).`);
    return res.parsed_output;
  }

  /** A look at an open trade: hold, tighten the stop, or suggest closing. */
  async review(plan: Plan, k: Kpis, spy: Kpis | undefined, pos: OpenPosition): Promise<z.infer<typeof ReviewZ>> {
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 4000,
      betas: BETAS,
      fallbacks: "default",
      output_config: { effort: "medium", format: betaZodOutputFormat(ReviewZ) },
      system: "You manage an open short-term trade for a trader who confirms every action. Be calm: suggest a change only when the chart or the market clearly argues for it. Never widen a stop. A moved stop must stay on the protective side of price (below for long, above for short) with at least half an ATR of room.",
      messages: [{ role: "user", content: reviewPrompt(plan, k, spy, pos) }],
    });
    this.spent += usageCost(res.usage);
    if (!res.parsed_output) return { action: "hold", new_stop: null, note: "Review unavailable." };
    if (pos.option && res.parsed_output.action === "move_stop") return { ...res.parsed_output, action: "hold", new_stop: null };
    return res.parsed_output;
  }
}
