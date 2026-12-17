import type { Condition, Kpis } from "./analysis/kpis";

export type RiskLevel = "low" | "medium" | "high";
export type Instruments = "stocks" | "options" | "both";
export type Horizon = "intraday" | "swing";

export interface TradeRequest {
  budget: number; // US$ the trade may use
  risk: RiskLevel;
  instruments: Instruments;
  horizon: Horizon;
}

export interface RiskProfile {
  label: string;
  lossPctOfBudget: number; // most the trade may lose, as % of the budget
  minRR: number; // reward:risk the plan must offer at least
  maxAtrPct: number; // daily ATR% above this is too wild for the level
  minAtrPct: number;
  minPrice: number;
  minDollarVolM: number; // average daily $ volume, millions
  allowShort: boolean;
  allowScanners: boolean;
}

export const RISK: Record<RiskLevel, RiskProfile> = {
  low: { label: "Low", lossPctOfBudget: 2, minRR: 2, maxAtrPct: 3.5, minAtrPct: 0.6, minPrice: 20, minDollarVolM: 300, allowShort: false, allowScanners: false },
  medium: { label: "Medium", lossPctOfBudget: 4, minRR: 1.8, maxAtrPct: 6, minAtrPct: 0.8, minPrice: 10, minDollarVolM: 60, allowShort: true, allowScanners: true },
  high: { label: "High", lossPctOfBudget: 7, minRR: 1.5, maxAtrPct: 10, minAtrPct: 1, minPrice: 5, minDollarVolM: 20, allowShort: true, allowScanners: true },
};

export interface OptionPick {
  conid: number;
  right: "C" | "P";
  strike: number;
  expiry: string;
  delta: number;
  premium: number; // per share
  stopPremium: number;
  targetPremium: number;
  label: string;
}

/** One shortlisted idea with its full plan (Claude's output, checked and sized by code). */
export interface Plan {
  symbol: string;
  name: string;
  direction: "long" | "short";
  instrument: "stock" | "option";
  setup: string;
  score: number; // 0-100, Claude's conviction
  thesis: string;
  marketFit: string;
  fundamentals: string;
  risks: string[];
  entry: number; // limit price of the underlying
  maxEntry: number; // furthest price it may chase to (above for long, below for short)
  stop: number;
  target: number;
  invalidation: number; // price that cancels the plan before entry
  validUntil: string; // ISO time the plan expires if never entered
  holdUntil: string; // ISO time by which to be out (time stop)
  entryConditions: Condition[];
  exitSignals: Condition[];
  // filled in by code
  quantity: number;
  option?: OptionPick;
  cost: number;
  maxLoss: number;
  potentialProfit: number;
  rr: number;
  problems: string[]; // why code refused it, if it did
}

export type TradeStatus =
  | "scanning"
  | "proposed"
  | "no_trade"
  | "armed"
  | "entry_ready"
  | "ordering"
  | "working"
  | "open"
  | "exit_ready"
  | "closing"
  | "closed"
  | "expired"
  | "cancelled"
  | "failed";

export const ACTIVE: TradeStatus[] = ["scanning", "armed", "entry_ready", "ordering", "working", "open", "exit_ready", "closing"];

export interface TradeEvent {
  at: string;
  kind: "info" | "ai" | "order" | "alert" | "error";
  text: string;
}

export interface Ask {
  type: "enter" | "close" | "move_stop";
  reason: string;
  since: string;
  newStop?: number;
  preview?: { commission: string; initMargin: string; equityAfter: string; warning?: string };
}

export interface MarketView {
  at: string;
  status: string;
  spy?: Kpis;
  qqq?: Kpis;
  iwm?: Kpis;
  sectors: { symbol: string; name: string; changePct: number }[];
  mood: "risk-on" | "neutral" | "risk-off"; // mostly the daily trend of SPY and QQQ
  session?: "rising" | "mixed" | "falling"; // today only
  brief: string;
  headlines: string[];
}

export interface Trade {
  id: string;
  createdAt: string;
  status: TradeStatus;
  request: TradeRequest;
  progress: { step: number; steps: string[]; note: string };
  market?: MarketView;
  candidates?: (Kpis & { ruleScore: number; direction: "long" | "short"; tags: string[] })[];
  shortlist?: Plan[];
  pick?: number;
  aiPick?: number; // the AI's own pick; "pick" changes when the trader approves another idea
  pickReason?: string;
  plan?: Plan; // the approved/selected plan
  live?: { at: string; kpis: Kpis; values: Record<string, number>; met: (boolean | null)[]; exitMet: (boolean | null)[]; bid: number; ask: number };
  ask?: Ask;
  order?: {
    entryId?: string;
    stopId?: string;
    targetId?: string;
    cOID: string;
    qty: number;
    conid: number;
    openSide: "BUY" | "SELL";
    isOption: boolean;
    limit: number;
    fill?: number;
    filledAt?: string;
    exitFill?: number;
    exitId?: string;
    exitReason?: string;
    stop: number;
    target: number;
    stockAtEntry?: number; // the stock's price when an option order was sent (fill is the option's price)
    closingAt?: string;
    closeLate?: boolean; // the trader was told the close is taking long
    closedQty?: number; // already sold by a partly filled exit, and for how much in total
    closedValue?: number;
    stockStopAsked?: boolean; // option: the trader was asked after the stock broke the plan's stop
  };
  optionMark?: number;
  dismissedUntil?: string;
  pnl?: number;
  closedAt?: string;
  lastReviewAt?: string;
  aiNotes: { at: string; text: string }[];
  events: TradeEvent[];
  cost: { claudeUsd: number };
  error?: string;
}
