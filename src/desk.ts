// The desk: one Durable Object that owns every trade, from "New trade" to closed. It runs the scan, keeps the plans,
// checks live KPIs every minute while the market is open, asks the trader before every order, places the orders at
// IBKR, and alerts the phone.

import { DurableObject } from "cloudflare:workers";
import Anthropic from "@anthropic-ai/sdk";
import { IbkrClient, IbkrError } from "./ibkr/client";
import { Market, type Account, type Bar, type Quote } from "./ibkr/market";
import { computeKpis, conditionMet, liveValues, type Kpis } from "./analysis/kpis";
import { kpisFor, moodOf, scanMarket, sessionOf } from "./analysis/screen";
import { Analyst } from "./ai/analyst";
import { attachOption, entryBlock, nyEpoch, requestWarnings, sizePlan, staleReason, stockStopBroken, tradingDays } from "./planner";
import { periodDays, periodInstants, summarize, type CostKind, type CostRow, type Period, type TradeRow } from "./journal";
import { evidence, inR, replayPlan, trackRecord, trackRecordText, type Lesson, type Outcome } from "./learning";
import { bracketOrders, bracketSpec, closeOrderBody, stopOrderBody } from "./orders";
import { makeNotifier } from "./notify";
import { closeMinutes, isTradingDay, marketOpen, marketStatusText, nyClock } from "./market-hours";
import { ACTIVE, RISK, type Ask, type Plan, type Trade, type TradeRequest } from "./types";

export interface Env {
  DESK: DurableObjectNamespace<Desk>;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY: string;
  CLAUDE_MODEL?: string;
  IBKR_GATEWAY_URL: string;
  IBKR_GATEWAY_TOKEN: string;
  IBKR_ACCOUNT_ID?: string;
  IBKR_MODE?: string; // "live" | "paper"
  PUSHOVER_TOKEN?: string;
  PUSHOVER_USER?: string;
  APP_URL?: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ALLOWED_EMAIL: string;
  OPS_TOKEN?: string;
}

const MIN = 60_000;
const REVIEW_EVERY = 30 * MIN;
const ASK_TIMEOUT = 20 * MIN;
const CLOSE_LATE = 2 * MIN; // a close still unfilled after this alerts the trader
const nowIso = () => new Date().toISOString();
const r2 = (x: number) => Math.round(x * 100) / 100;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class Desk extends DurableObject<Env> {
  private sql: SqlStorage;
  private lock: Promise<unknown> = Promise.resolve();
  private ibkr?: Market;
  private dailyCache = new Map<string, { day: string; bars: Bar[] }>();
  private accountCache?: { at: number; value: Account };
  private scanning = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS trades (id TEXT PRIMARY KEY, created_at TEXT, status TEXT, json TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS conids (symbol TEXT PRIMARY KEY, conid INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS costs (id TEXT PRIMARY KEY, at TEXT, kind TEXT, trade_id TEXT, usd REAL, detail TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS costs_at ON costs (at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS outcomes (trade_id TEXT, idx INTEGER, day TEXT, json TEXT, PRIMARY KEY (trade_id, idx))");
    // Scans made before the cost ledger existed: one entry each, from the cost stored on the trade.
    if (!this.kvGet("costsBackfilled", false)) {
      this.sql.exec("INSERT OR IGNORE INTO costs SELECT 'scan-' || id, created_at, 'ai_scan', id, json_extract(json, '$.cost.claudeUsd'), 'Market scan' FROM trades WHERE json_extract(json, '$.cost.claudeUsd') > 0");
      this.kvSet("costsBackfilled", true);
    }
    try {
      this.restateResults();
    } catch (e) {
      console.error("restating results", e); // never in the way of watching an open trade
    }
  }

  /** Until 2026-12-17 R was measured from the ideal entry, so a normal stop looked like -1.7R. Restates those results once
   *  and lets the next review write its lessons again from the corrected numbers. */
  private restateResults() {
    if (this.kvGet("rFromMaxEntry", false)) return;
    const rows = this.outcomes();
    for (const o of rows) {
      const plan = this.read(o.tradeId)?.shortlist?.[o.idx];
      if (!plan || o.entry === undefined || o.exit === undefined) continue;
      this.sql.exec("UPDATE outcomes SET json = ? WHERE trade_id = ? AND idx = ?", JSON.stringify({ ...o, ...inR(plan, o.entry, o.exit) }), o.tradeId, o.idx);
    }
    if (rows.length) {
      const old = this.kvGet<{ at?: string } | null>("lessons", null);
      if (old) this.kvSet("lessonsBeforeRFix", old);
      this.kvSet("lessons", { at: old?.at ?? "", cases: 0, summary: "Past results were restated after a measuring error was fixed. New lessons follow after the next close.", lessons: [], suggestions: [] });
      this.kvSet("lessonsPending", rows.map((o) => `${o.tradeId}|${o.idx}`));
    }
    this.kvSet("rFromMaxEntry", true);
  }

  // ---- plumbing --------------------------------------------------------------------------------------------------

  private get paper() {
    return (this.env.IBKR_MODE ?? "live") === "paper";
  }

  private market(): Market {
    if (!this.env.IBKR_GATEWAY_URL || !this.env.IBKR_GATEWAY_TOKEN) throw new HttpError(503, "The IBKR gateway isn't configured (IBKR_GATEWAY_URL / IBKR_GATEWAY_TOKEN).");
    if (!this.ibkr) {
      const sql = this.sql;
      this.ibkr = new Market(new IbkrClient({ url: this.env.IBKR_GATEWAY_URL, token: this.env.IBKR_GATEWAY_TOKEN, paper: this.paper, accountId: this.env.IBKR_ACCOUNT_ID }), {
        async get(symbol) {
          const row = sql.exec<{ conid: number }>("SELECT conid FROM conids WHERE symbol = ?", symbol).toArray()[0];
          return row?.conid;
        },
        async set(symbol, conid) {
          sql.exec("INSERT OR REPLACE INTO conids (symbol, conid) VALUES (?, ?)", symbol, conid);
        },
      });
    }
    return this.ibkr;
  }

  private kvGet<T>(k: string, fallback: T): T {
    const row = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = ?", k).toArray()[0];
    return row ? (JSON.parse(row.v) as T) : fallback;
  }
  private kvSet(k: string, v: unknown) {
    this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", k, JSON.stringify(v));
  }

  private read(id: string): Trade | undefined {
    const row = this.sql.exec<{ json: string }>("SELECT json FROM trades WHERE id = ?", id).toArray()[0];
    return row ? (JSON.parse(row.json) as Trade) : undefined;
  }
  private write(t: Trade) {
    this.sql.exec("INSERT OR REPLACE INTO trades (id, created_at, status, json) VALUES (?, ?, ?, ?)", t.id, t.createdAt, t.status, JSON.stringify(t));
  }
  private list(limit = 50): Trade[] {
    return this.sql
      .exec<{ json: string }>("SELECT json FROM trades ORDER BY created_at DESC LIMIT ?", limit)
      .toArray()
      .map((r) => JSON.parse(r.json) as Trade);
  }
  private active(): Trade[] {
    const marks = ACTIVE.map(() => "?").join(",");
    return this.sql
      .exec<{ json: string }>(`SELECT json FROM trades WHERE status IN (${marks}) ORDER BY created_at`, ...ACTIVE)
      .toArray()
      .map((r) => JSON.parse(r.json) as Trade);
  }

  /** Every change to a trade goes through here: one at a time, on a fresh copy. */
  private update(id: string, fn: (t: Trade) => void | Promise<void>): Promise<Trade> {
    const run = this.lock.then(async () => {
      const t = this.read(id);
      if (!t) throw new HttpError(404, "No such trade.");
      await fn(t);
      this.write(t);
      return t;
    });
    this.lock = run.catch(() => undefined);
    return run;
  }

  private event(t: Trade, kind: Trade["events"][number]["kind"], text: string) {
    t.events.push({ at: nowIso(), kind, text });
    if (t.events.length > 200) t.events.splice(0, t.events.length - 200);
  }

  private async push(t: Trade | undefined, title: string, message: string, urgent = false) {
    const url = this.env.APP_URL ? `${this.env.APP_URL.replace(/\/$/, "")}/${t ? `#/trade/${t.id}` : ""}` : undefined;
    await makeNotifier({ ...this.env, APP_URL: url }).send(title, message, urgent);
  }

  private async scheduleSoon(ms = 1_000) {
    const cur = await this.ctx.storage.getAlarm();
    const at = Date.now() + ms;
    if (!cur || cur > at) await this.ctx.storage.setAlarm(at);
  }

  // ---- public API (called by the Worker) ---------------------------------------------------------------------------

  async overview() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(this.nextHousekeeping());
    let account: Account | undefined;
    let ibkrError: string | undefined;
    try {
      account = await this.account();
    } catch (e) {
      ibkrError = (e as Error).message;
    }
    const trades = this.list(40).map((t) => this.summary(t));
    return {
      now: nowIso(),
      market: marketStatusText(),
      paper: this.paper,
      account,
      ibkrError,
      killSwitch: this.kvGet("killSwitch", false),
      pushConfigured: !!(this.env.PUSHOVER_TOKEN && this.env.PUSHOVER_USER),
      aiConfigured: !!this.env.ANTHROPIC_API_KEY,
      claudeSpentUsd: r2(this.kvGet("claudeSpent", 0)),
      trades,
    };
  }

  private summary(t: Trade) {
    return {
      id: t.id,
      createdAt: t.createdAt,
      status: t.status,
      request: t.request,
      symbol: t.plan?.symbol ?? (t.shortlist && t.pick !== undefined ? t.shortlist[t.pick]?.symbol : undefined),
      direction: t.plan?.direction,
      instrument: t.plan?.instrument,
      price: t.live?.kpis.price,
      entry: t.order?.fill ?? t.plan?.entry,
      stop: t.order?.stop ?? t.plan?.stop,
      target: t.order?.target ?? t.plan?.target,
      pnl: t.pnl,
      ask: t.ask?.type,
      note: t.progress.note,
      closedAt: t.closedAt,
    };
  }

  private async account(force = false): Promise<Account> {
    if (!force && this.accountCache && Date.now() - this.accountCache.at < 60_000) return this.accountCache.value;
    const value = await this.market().account();
    this.accountCache = { at: Date.now(), value };
    return value;
  }

  getTrade(id: string): Trade {
    const t = this.read(id);
    if (!t) throw new HttpError(404, "No such trade.");
    return t;
  }

  async newTrade(req: TradeRequest): Promise<Trade> {
    if (!(req.budget >= 100)) throw new HttpError(400, "Budget must be at least US$100.");
    if (!RISK[req.risk]) throw new HttpError(400, "Pick a risk level.");
    if (!this.env.ANTHROPIC_API_KEY) throw new HttpError(503, "The AI key (ANTHROPIC_API_KEY) isn't set yet.");
    if (this.active().some((t) => t.status === "scanning")) throw new HttpError(409, "A scan is already running.");
    const t: Trade = {
      id: crypto.randomUUID().slice(0, 8),
      createdAt: nowIso(),
      status: "scanning",
      request: { budget: Math.round(req.budget), risk: req.risk, instruments: req.instruments ?? "stocks", horizon: req.horizon ?? "intraday" },
      progress: { step: 0, steps: ["Market", "Scan", "Charts & KPIs", "AI research", "Shortlist & plan"], note: "Starting" },
      aiNotes: [],
      events: [],
      cost: { claudeUsd: 0 },
    };
    this.event(t, "info", `New trade: budget US$${t.request.budget}, ${RISK[t.request.risk].label} risk, ${t.request.instruments}, ${t.request.horizon}.`);
    this.write(t);
    await this.scheduleSoon(100);
    return t;
  }

  /** A free look before a paid scan: does this request have a fair chance right now? No AI involved. */
  async precheck(req: TradeRequest): Promise<{ warnings: string[]; market?: string }> {
    if (!RISK[req.risk]) throw new HttpError(400, "Pick a risk level.");
    const warnings = requestWarnings(req);
    if (!marketOpen()) warnings.push("The market is closed, so prices are from the last session and no entry can trigger until it opens.");
    const m = this.market();
    const quotes = await m.quotes(["SPY", "QQQ"]);
    const [spy, qqq] = await Promise.all(["SPY", "QQQ"].map((s) => kpisFor(m, s, quotes[s]).catch(() => undefined)));
    if (!spy) throw new HttpError(502, "No live market data right now.");
    const mood = moodOf(spy, qqq);
    if (RISK[req.risk].allowShort === false && req.instruments === "stocks" && ((mood === "risk-off" && req.horizon !== "intraday") || (spy.vwapDistPct < 0 && spy.emaTrend5mPct < 0)))
      warnings.push("The market is weak and Low risk can only buy, so this scan will probably end in \"no trade\".");
    return { warnings, market: `Longer trend ${mood}, today ${sessionOf(spy, qqq)}. SPY ${spy.price} (${spy.changePct}% today), ${spy.vwapDistPct >= 0 ? "above" : "below"} VWAP.` };
  }

  /** Operator check: does each key work? Costs nothing (token count, Pushover user validation, IBKR read). */
  async checkKeys() {
    const out: Record<string, string> = {};
    try {
      const a = new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY });
      const r = await a.messages.countTokens({ model: this.env.CLAUDE_MODEL || "claude-opus-5-5", messages: [{ role: "user", content: "ping" }] });
      out.anthropic = `ok (${this.env.CLAUDE_MODEL}, ${r.input_tokens} tokens counted)`;
    } catch (e) {
      out.anthropic = `FAILED: ${(e as Error).message.slice(0, 160)}`;
    }
    try {
      const token = (this.env.PUSHOVER_TOKEN ?? "").trim();
      const user = (this.env.PUSHOVER_USER ?? "").trim();
      // Shape only (length, letters/digits), never the value itself.
      const shape = (v: string) => `${v.length} chars${/^[A-Za-z0-9]{30}$/.test(v) ? "" : ", should be 30 letters/digits"}`;
      const res = await fetch("https://api.pushover.net/1/users/validate.json", { method: "POST", body: new URLSearchParams({ token, user }) });
      const j = (await res.json()) as { status?: number; devices?: string[]; errors?: string[]; token?: string; user?: string };
      out.pushover = j.status === 1
        ? `ok (${j.devices?.length ?? 0} device(s))`
        : `FAILED: ${(j.errors ?? []).join("; ")} [app token ${shape(token)}${j.token ? " – REJECTED" : ""}; user key ${shape(user)}${j.user ? " – REJECTED" : ""}]`;
    } catch (e) {
      out.pushover = `FAILED: ${(e as Error).message}`;
    }
    try {
      const m = this.market();
      const st = await m.ib.authStatus();
      const acct = await m.account();
      out.ibkr = st.authenticated ? `ok (${acct.paper ? "paper" : "real"} account ${acct.id.slice(0, 3)}…, net US$${Math.round(acct.netLiqUsd)})` : "gateway not logged in";
    } catch (e) {
      out.ibkr = `FAILED: ${(e as Error).message}`;
    }
    out.access = this.env.ACCESS_AUD ? "AUD set" : "AUD not set yet (app locked)";
    return out;
  }

  async settings(patch: { killSwitch?: boolean; learningOn?: boolean }) {
    if (typeof patch.learningOn === "boolean") this.kvSet("learningOn", patch.learningOn);
    if (typeof patch.killSwitch === "boolean") this.kvSet("killSwitch", patch.killSwitch);
    return { killSwitch: this.kvGet("killSwitch", false) };
  }

  async testPush() {
    await this.push(undefined, "Trade Pilot", "Test alert: your phone alerts work.");
    return { ok: true };
  }

  async chart(symbol: string, tf: string): Promise<Bar[]> {
    const m = this.market();
    if (tf === "1d") return m.bars(symbol, "6m", "1d");
    if (tf === "15m") return m.bars(symbol, "5d", "15min");
    return m.bars(symbol, "2d", "5min");
  }

  async action(id: string, body: { action: string; index?: number }): Promise<Trade> {
    switch (body.action) {
      case "approve":
        return this.approve(id, body.index);
      case "place":
        return this.place(id);
      case "skip":
        return this.update(id, (t) => {
          if (t.status !== "entry_ready") throw new HttpError(409, "Nothing is waiting for a go-ahead.");
          t.status = "armed";
          t.ask = undefined;
          t.dismissedUntil = new Date(Date.now() + 10 * MIN).toISOString();
          this.event(t, "info", "Entry skipped; watching again in 10 minutes.");
        });
      case "close":
        return this.closePosition(id, "Closed on your confirmation.");
      case "keep":
        return this.update(id, (t) => {
          if (t.status !== "exit_ready") throw new HttpError(409, "Nothing to keep.");
          t.status = "open";
          this.event(t, "info", `Kept the trade (${t.ask?.type === "move_stop" ? "stop not moved" : "not closed"}).`);
          t.ask = undefined;
          t.dismissedUntil = new Date(Date.now() + 30 * MIN).toISOString();
        });
      case "move_stop":
        return this.moveStop(id);
      case "cancel":
        return this.cancelTrade(id);
      default:
        throw new HttpError(400, "Unknown action.");
    }
  }

  /** Local development only: a proposed trade built from live prices with a made-up plan, to exercise the screens. */
  async seedDemo(): Promise<Trade> {
    const m = this.market();
    const syms = ["AAPL", "MSFT", "XLU"];
    const plans: Plan[] = [];
    let market: Trade["market"];
    for (const s of syms) {
      const { k, spy } = await this.liveKpis(s);
      market ??= { at: nowIso(), status: marketStatusText(), spy, sectors: [{ symbol: "XLU", name: "Utilities", changePct: 1.2 }, { symbol: "XLK", name: "Tech", changePct: -0.8 }], mood: "neutral", brief: "Demo brief: this plan is made up to test the screens.", headlines: ["Demo headline"] };
      const a = k.atr1d;
      plans.push(
        sizePlan(
          {
            symbol: s, name: s, direction: "long", instrument: "stock", setup: "Demo: VWAP reclaim", score: 60 + plans.length * 5,
            thesis: "Demo thesis.", market_fit: "Demo.", fundamentals: "Demo.", risks: ["Demo risk"],
            entry: k.price, max_entry: k.price + 0.1 * a, stop: k.price - 0.5 * a, target: k.price + 1.2 * a, invalidation: k.price - 0.6 * a,
            valid_minutes: 120, hold_days: 0,
            entry_conditions: [
              { kpi: "vwap_dist_pct", op: "above", value: 0, value2: null, label: "Price above VWAP" },
              { kpi: "rsi14_5m", op: "between", value: 40, value2: 70, label: "5-min RSI 40-70" },
              { kpi: "spy_change_pct", op: "above", value: -1, value2: null, label: "SPY not down more than 1%" },
            ],
            exit_signals: [{ kpi: "vwap_dist_pct", op: "below", value: -0.5, value2: null, label: "Price loses VWAP by 0.5%" }],
          },
          { budget: 2000, risk: "medium", instruments: "stocks", horizon: "intraday" },
        ),
      );
    }
    await m.releaseLines();
    const t: Trade = {
      id: "demo" + Math.floor(Math.random() * 1e4),
      createdAt: nowIso(),
      status: "proposed",
      request: { budget: 2000, risk: "medium", instruments: "stocks", horizon: "intraday" },
      progress: { step: 5, steps: ["Market", "Scan", "Charts & KPIs", "AI research", "Shortlist & plan"], note: "Demo" },
      market,
      shortlist: plans,
      pick: 1,
      pickReason: "Demo pick reason.",
      aiNotes: [],
      events: [],
      cost: { claudeUsd: 0 },
    };
    this.write(t);
    return t;
  }

  // ---- the scan ------------------------------------------------------------------------------------------------------

  private async runScan(id: string) {
    if (this.scanning.has(id)) return;
    this.scanning.add(id);
    const analyst = new Analyst(this.env);
    const step = (n: number, note: string) =>
      this.update(id, (t) => {
        if (t.status !== "scanning") throw new HttpError(409, "cancelled");
        t.progress.step = n;
        t.progress.note = note;
      }).then(() => undefined);
    try {
      const t0 = this.getTrade(id);
      const req = t0.request;
      const m = this.market();
      await step(0, "Reading the market");
      let stage = 0;
      const scan = await scanMarket(m, req, (note) => step(stage++ < 1 ? 0 : 1, note));
      await step(2, `Ranked ${scan.candidates.length} of ${scan.scanned} names by chart and KPIs${scan.tooDear ? ` (${scan.tooDear} cost more than the budget)` : ""}`);
      if (scan.missed.length) await this.update(id, (t) => this.event(t, "info", `IBKR gave no chart for ${scan.missed.length} name${scan.missed.length > 1 ? "s" : ""}, so this scan left them out: ${scan.missed.slice(0, 12).join(", ")}${scan.missed.length > 12 ? "…" : ""}.`));
      if (!scan.candidates.length) {
        await this.update(id, (t) => {
          t.status = "no_trade";
          t.market = scan.market;
          t.progress.note = `Nothing passed the filters for this risk level right now.${scan.tooDear ? ` ${scan.tooDear} names cost more per share than your budget.` : ""}`;
        });
        return;
      }
      await step(3, "Claude is researching news, macro and fundamentals");
      const research = await analyst.research(scan.market, scan.candidates).catch((e) => ({ brief: `Research unavailable: ${(e as Error).message}`, headlines: [] as string[], notes: {} as Record<string, string> }));
      const market = { ...scan.market, brief: research.brief, headlines: research.headlines };
      await this.update(id, (t) => {
        t.market = market;
        t.candidates = scan.candidates;
      });
      await step(4, "Claude is shortlisting the best 5 and writing the plans");
      const out = await analyst.shortlist(req, market, scan.candidates, research.notes, this.learningText());
      let plans = out.shortlist.slice(0, 5).map((raw) => sizePlan(raw, req, Date.now(), scan.candidates.find((c) => c.symbol === raw.symbol.toUpperCase())?.atr1d));
      let pick = Math.min(Math.max(0, Math.round(out.pick_index)), Math.max(0, plans.length - 1));
      // The pick must pass every check; otherwise the next one that does.
      if (plans[pick]?.problems.length) {
        const ok = plans.findIndex((p) => !p.problems.length);
        if (ok >= 0) pick = ok;
      }
      if (plans[pick]?.instrument === "option") {
        const hold = req.horizon === "intraday" ? 0 : 3;
        plans[pick] = await attachOption(m, plans[pick], req, hold).catch((e) => ({ ...plans[pick], problems: [...plans[pick].problems, `Option lookup failed: ${(e as Error).message}`] }));
      }
      await m.releaseLines();
      const spent = analyst.spent;
      const t = await this.update(id, (t) => {
        if (t.status !== "scanning") return;
        t.cost.claudeUsd = r2(spent);
        t.shortlist = plans;
        t.pick = pick;
        t.aiPick = pick;
        t.pickReason = out.pick_reason;
        const usable = plans.length > 0 && !plans[pick].problems.length && !out.no_trade;
        t.status = usable ? "proposed" : "no_trade";
        t.progress.step = 5;
        t.progress.note = usable ? `Pick: ${plans[pick].symbol}` : out.no_trade ? out.no_trade_reason : "No idea passed the risk checks.";
        this.event(t, "ai", usable ? `Shortlist ready. Pick ${plans[pick].symbol}: ${out.pick_reason}` : `No trade: ${t.progress.note}`);
      });
      if (t.status === "proposed") await this.push(t, `Trade idea: ${t.shortlist![t.pick!].symbol}`, `${t.shortlist![t.pick!].direction.toUpperCase()} ${t.shortlist![t.pick!].symbol}. Open the app to review the plan.`);
      else if (t.status === "no_trade") await this.push(t, "No trade right now", t.progress.note);
    } catch (e) {
      if ((e as Error).message === "cancelled") return;
      await this.update(id, (t) => {
        if (t.status !== "scanning") return;
        t.status = "failed";
        t.error = (e as Error).message;
        t.progress.note = `Scan failed: ${(e as Error).message}`;
        this.event(t, "error", t.progress.note);
      }).catch(() => undefined);
    } finally {
      // Failed and cancelled scans cost money too.
      this.recordCost("ai_scan", analyst.spent, id, "Market scan");
      this.scanning.delete(id);
    }
  }

  // ---- journal, costs and learning (the Admin tab) -----------------------------------------------------------------

  private recordCost(kind: CostKind, usd: number, tradeId: string | null, detail: string, id = `${kind}-${crypto.randomUUID()}`, at = nowIso()) {
    if (!(usd > 0)) return;
    this.sql.exec("INSERT OR REPLACE INTO costs (id, at, kind, trade_id, usd, detail) VALUES (?, ?, ?, ?, ?, ?)", id, at, kind, tradeId, usd, detail);
    if (kind !== "commission") this.kvSet("claudeSpent", this.kvGet("claudeSpent", 0) + usd);
  }

  /** Copies the commission of every Trade Pilot fill from IBKR (orders carry our "tp-<trade>-" reference). */
  private async syncCommissions() {
    for (const x of await this.market().executions()) {
      const tradeId = /^tp-([\w]+)-/.exec(x.ref)?.[1];
      if (tradeId && x.commission > 0) this.recordCost("commission", x.commission, tradeId, `IBKR ${x.symbol} ${x.side}`, `exec-${x.id}`, new Date(x.at).toISOString());
    }
  }

  async report(q: { period: Period; from?: string; to?: string }) {
    let range: { from: string; to: string };
    try {
      range = periodDays(q.period, q.from, q.to);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    let commissionError: string | undefined;
    await this.syncCommissions().catch((e) => (commissionError = (e as Error).message));
    const { start, end } = periodInstants(range);
    const f = "(created_at >= ? AND created_at < ?) OR (json_extract(json, '$.closedAt') >= ? AND json_extract(json, '$.closedAt') < ?)";
    const trades = this.sql
      .exec<{ id: string; created_at: string; status: string; closed: string | null; pnl: number | null; plan: string | null; ord: string | null }>(
        `SELECT id, created_at, status, json_extract(json, '$.closedAt') closed, json_extract(json, '$.pnl') pnl, json_extract(json, '$.plan.symbol') plan, json_extract(json, '$.order.cOID') ord FROM trades WHERE ${f} ORDER BY created_at DESC`,
        start, end, start, end,
      )
      .toArray()
      .map((r): TradeRow => ({ id: r.id, createdAt: r.created_at, status: r.status, closedAt: r.closed, pnl: r.pnl, approved: !!r.plan, ordered: !!r.ord }));
    const costs = this.sql
      .exec<{ at: string; kind: CostKind; trade_id: string | null; usd: number; detail: string }>("SELECT at, kind, trade_id, usd, detail FROM costs WHERE at >= ? AND at < ? ORDER BY at DESC", start, end)
      .toArray()
      .map((r): CostRow => ({ at: r.at, kind: r.kind, tradeId: r.trade_id, usd: r.usd, detail: r.detail }));
    const shown = trades.slice(0, 100);
    const journal = shown.map((row) => {
      const t = this.read(row.id)!;
      const p = t.plan ?? t.shortlist?.[t.pick ?? 0];
      const own = this.sql.exec<{ ai: number | null; com: number | null }>("SELECT SUM(CASE WHEN kind != 'commission' THEN usd END) ai, SUM(CASE WHEN kind = 'commission' THEN usd END) com FROM costs WHERE trade_id = ?", t.id).one();
      return {
        ...this.summary(t),
        symbol: p?.symbol,
        direction: p?.direction,
        approved: row.approved,
        quantity: t.order?.qty,
        fill: t.order?.fill,
        exitFill: t.order?.exitFill,
        mood: t.market?.mood,
        setup: p?.setup,
        pickReason: t.pickReason,
        ai: own.ai ?? 0,
        commission: own.com ?? 0,
        aiNotes: t.aiNotes,
        events: t.events,
        replays: this.outcomes("trade_id = ?", t.id).map((o) => ({ symbol: o.symbol, direction: o.direction, picked: o.picked, result: o.result, netR: o.netR })),
      };
    });
    return { ...summarize(trades, costs, range), journal, journalTotal: trades.length, costLines: costs.slice(0, 200), commissionError };
  }

  private outcomes(where = "1 = 1", ...args: string[]): Outcome[] {
    return this.sql.exec<{ json: string }>(`SELECT json FROM outcomes WHERE ${where} ORDER BY day, trade_id, idx`, ...args).toArray().map((r) => JSON.parse(r.json) as Outcome);
  }

  private learningText(): string {
    if (!this.kvGet("learningOn", true)) return "";
    return trackRecordText(trackRecord(this.outcomes()), this.kvGet<{ lessons: Lesson[] }>("lessons", { lessons: [] }).lessons);
  }

  learning() {
    const record = trackRecord(this.outcomes());
    return { on: this.kvGet("learningOn", true), record, evidence: evidence(record.all.n), review: this.kvGet<unknown>("lessons", null), next: new Date(this.nextLearning()).toISOString(), error: this.kvGet<string | null>("learnError", null) };
  }

  /** Replays every undecided idea of the last 10 days. Returns the newly decided ones. */
  private async replayIdeas(): Promise<Outcome[]> {
    const m = this.market();
    const since = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const trades = this.sql.exec<{ json: string }>("SELECT json FROM trades WHERE created_at >= ? AND json_extract(json, '$.shortlist[0].symbol') IS NOT NULL ORDER BY created_at", since).toArray().map((r) => JSON.parse(r.json) as Trade);
    const cache = new Map<string, Promise<[Bar[], Bar[]]>>();
    const bars = (s: string) => {
      if (!cache.has(s)) cache.set(s, Promise.all([m.bars(s, "1y", "1d"), m.bars(s, "10d", "5min")]));
      return cache.get(s)!;
    };
    const fresh: Outcome[] = [];
    for (const t of trades) {
      if (t.id.startsWith("demo")) continue;
      const known = new Set(this.outcomes("trade_id = ?", t.id).map((o) => o.idx));
      const from = Date.parse(t.events.find((e) => e.kind === "ai")?.at ?? t.market?.at ?? t.createdAt);
      for (const [idx, plan] of (t.shortlist ?? []).entries()) {
        if (known.has(idx) || plan.problems.some((p) => p.startsWith("Stop and target"))) continue;
        try {
          const [[daily, five], [sd, sf]] = await Promise.all([bars(plan.symbol), bars("SPY")]);
          const res = replayPlan(plan, from, daily, five, sd, sf);
          if (!res) continue;
          const o: Outcome = { ...res, tradeId: t.id, idx, day: nyClock(from).date, symbol: plan.symbol, direction: plan.direction, instrument: plan.instrument, setup: plan.setup, score: plan.score, mood: t.market?.mood ?? "", risk: t.request.risk, horizon: t.request.horizon, picked: idx === (t.aiPick ?? t.pick), noTrade: t.events.some((e) => e.kind === "ai" && e.text.startsWith("No trade")), approved: t.plan?.symbol === plan.symbol && idx === t.pick };
          this.sql.exec("INSERT OR REPLACE INTO outcomes (trade_id, idx, day, json) VALUES (?, ?, ?, ?)", o.tradeId, o.idx, o.day, JSON.stringify(o));
          fresh.push(o);
        } catch (e) {
          if (plan.symbol === "SPY" || !(e instanceof IbkrError)) throw e;
          console.error(`replay ${plan.symbol}`, e); // one symbol without history must not stop the rest
        }
      }
    }
    return fresh;
  }

  private learningNow = false;
  /** Replay, then let Claude rewrite the lessons when there are new results. */
  async learn(): Promise<{ decided: number }> {
    if (this.learningNow) throw new HttpError(409, "A review is already running.");
    this.learningNow = true;
    try {
      const fresh = await this.replayIdeas();
      const reviewedAt = this.kvGet<{ at?: string }>("lessons", {}).at ?? "";
      const pending = [...this.kvGet<string[]>("lessonsPending", []), ...fresh.map((o) => `${o.tradeId}|${o.idx}`)];
      this.kvSet("lessonsPending", pending); // kept until Claude has seen them, also if this call fails
      const closed = this.list(200).filter((t) => t.status === "closed" && (t.closedAt ?? "") > reviewedAt && !t.id.startsWith("demo"));
      if (pending.length || closed.length) {
        const wanted = new Set(pending);
        const news = [
          ...this.outcomes().filter((o) => wanted.has(`${o.tradeId}|${o.idx}`)).slice(-80).map((o) => `${o.day} ${o.direction} ${o.symbol}${o.picked ? " [pick]" : ""}, ${o.setup}, score ${o.score}, ${o.mood}, ${o.risk} risk, ${o.horizon}: ${o.result}${o.netR === null ? "" : ` ${o.netR}R after fees (${o.r}R before)`}`),
          ...closed.map((t) => `REAL TRADE ${t.plan?.direction} ${t.plan?.symbol} (${t.plan?.setup}): ${t.progress.note}`),
        ].join("\n");
        const a = new Analyst(this.env);
        const current = this.kvGet<{ lessons: Lesson[] }>("lessons", { lessons: [] }).lessons;
        const record = trackRecord(this.outcomes());
        try {
          const out = await a.learn(trackRecordText(record, []) || "No replayed ideas yet.", news, current);
          this.kvSet("lessons", { at: nowIso(), cases: record.all.n, summary: out.summary, lessons: out.lessons.slice(0, 6), suggestions: out.suggestions.slice(0, 3) });
          this.kvSet("lessonsPending", []);
        } finally {
          this.recordCost("ai_learning", a.spent, null, "Learning review");
        }
      }
      this.kvSet("learnError", null);
      return { decided: fresh.length };
    } catch (e) {
      this.kvSet("learnError", (e as Error).message);
      throw e;
    } finally {
      this.learningNow = false;
    }
  }

  /** Ten minutes after the close of the next session whose review hasn't run (30 minutes later after a failure). */
  private nextLearning(): number {
    const retry = this.kvGet("learnRetryAt", 0);
    if (retry > Date.now()) return retry;
    const done = this.kvGet("learnedDay", "");
    const c = nyClock();
    const days = [c.date, ...tradingDays(2)].filter((d, i, a) => a.indexOf(d) === i && d !== done);
    for (const d of days) {
      const noon = nyClock(nyEpoch(d, 720));
      if (isTradingDay(noon)) return nyEpoch(d, closeMinutes(noon) + 10);
    }
    return Date.now() + 86_400_000;
  }

  private nextHousekeeping(): number {
    const due = this.kvGet("commissionsDue", 0);
    return Math.max(Date.now() + 5_000, Math.min(this.nextLearning(), due || Infinity));
  }

  private async housekeeping() {
    const due = this.kvGet("commissionsDue", 0);
    if (due && Date.now() >= due) {
      this.kvSet("commissionsDue", 0); // the Admin tab asks IBKR again anyway
      await this.syncCommissions().catch((e) => console.error("commissions", e));
    }
    if (this.learningNow || Date.now() < this.nextLearning()) return;
    const day = nyClock().date;
    const tries = this.kvGet("learnTries", 0);
    if (!this.kvGet("learningOn", true)) {
      this.kvSet("learnedDay", day);
      return;
    }
    const finished = () => {
      this.kvSet("learnedDay", day);
      this.kvSet("learnTries", 0);
      this.kvSet("learnRetryAt", 0);
    };
    // In the background: an open position must not wait for the review.
    this.kvSet("learnRetryAt", Date.now() + 30 * MIN);
    this.ctx.waitUntil(
      this.learn().then(finished, (e) => {
        console.error("learning", e);
        if (tries >= 3) finished(); // nothing is lost: undecided ideas are picked up at the next close
        else this.kvSet("learnTries", tries + 1);
      }),
    );
  }

  // ---- approve / place / close -------------------------------------------------------------------------------------

  private async approve(id: string, index?: number): Promise<Trade> {
    const t0 = this.getTrade(id);
    if (t0.status !== "proposed" && t0.status !== "no_trade") throw new HttpError(409, "This trade isn't waiting for approval.");
    const i = index ?? t0.pick ?? 0;
    let plan = t0.shortlist?.[i];
    if (!plan) throw new HttpError(400, "No such plan.");
    if (plan.instrument === "option" && !plan.option) {
      plan = await attachOption(this.market(), plan, t0.request, t0.request.horizon === "intraday" ? 0 : 3);
      await this.market().releaseLines();
    }
    if (plan.problems.length) throw new HttpError(400, `This plan can't be traded: ${plan.problems.join(" ")}`);
    // The shortlist may be many minutes old: check it against the live price before watching it.
    const stale = staleReason(plan, (await this.market().quote(plan.symbol)).last);
    if (stale) throw new HttpError(409, stale);
    const fixed = plan;
    const t = await this.update(id, (t) => {
      t.plan = fixed;
      t.pick = i;
      t.status = "armed";
      t.progress.note = "Watching for the entry conditions";
      this.event(t, "info", `Plan approved: ${fixed.direction} ${fixed.quantity} ${fixed.instrument === "option" ? fixed.option?.label : fixed.symbol}. Watching for the entry.`);
    });
    await this.scheduleSoon(500);
    return t;
  }

  private async place(id: string): Promise<Trade> {
    if (this.kvGet("killSwitch", false)) throw new HttpError(423, "The kill switch is on: no new orders.");
    if (!marketOpen()) throw new HttpError(409, "The market is closed; orders go in during regular hours only.");
    const t0 = await this.update(id, (t) => {
      if (t.status !== "entry_ready") throw new HttpError(409, "This trade isn't waiting for a go-ahead.");
      t.status = "ordering";
    });
    const plan = t0.plan!;
    const m = this.market();
    try {
      const q = await m.quote(plan.symbol);
      const long = plan.direction === "long";
      const px = long ? q.ask || q.last : q.bid || q.last;
      const block = entryBlock(plan, px);
      if (block) throw new IbkrError(block);
      let limit: number;
      let qty: number;
      let conid = q.conid;
      if (plan.instrument === "option" && plan.option) {
        const [oq] = await m.optionQuotes([{ conid: plan.option.conid, expiry: plan.option.expiry, strike: plan.option.strike }], plan.symbol, plan.option.right);
        const mid = oq.bid > 0 && oq.ask > 0 ? (oq.bid + oq.ask) / 2 : oq.last;
        if (!(mid > 0)) throw new IbkrError("The option has no live price; not sending.");
        const most = r2(plan.option.premium * 1.1);
        if ((oq.ask || mid) > most) throw new IbkrError(`The option now costs ${oq.ask || mid}, more than 10% above the plan's ${plan.option.premium}; not chasing.`);
        limit = r2(oq.ask || mid);
        if (limit <= plan.option.stopPremium) throw new IbkrError(`The option is at ${limit}, already at its stop ${plan.option.stopPremium}.`);
        const riskPer = (limit - plan.option.stopPremium) * 100;
        const cap = (t0.request.budget * RISK[t0.request.risk].lossPctOfBudget) / 100;
        qty = Math.max(0, Math.min(plan.quantity, Math.floor(cap / riskPer), Math.floor(t0.request.budget / (limit * 100))));
        conid = plan.option.conid;
      } else {
        limit = r2(px);
        const cap = (t0.request.budget * RISK[t0.request.risk].lossPctOfBudget) / 100;
        qty = Math.max(0, Math.min(plan.quantity, Math.floor(cap / Math.abs(limit - plan.stop)), Math.floor(t0.request.budget / limit)));
      }
      if (qty < 1) throw new IbkrError("At today's price the budget and risk allow 0 shares/contracts.");
      const cOID = `tp-${t0.id}-${Date.now().toString(36)}`;
      const spec = bracketSpec(plan, q.conid, limit, qty, cOID);
      const placed = await m.ib.placeOrders(bracketOrders(spec));
      const byRef = (suffix: string) => placed.find((p) => p.cOID === `${cOID}${suffix}`)?.orderId;
      const entryId = byRef("") ?? placed[0]?.orderId;
      const stopId = byRef("-stop") ?? placed[1]?.orderId;
      const targetId = byRef("-target") ?? placed[2]?.orderId;
      const t = await this.update(id, (t) => {
        t.status = "working";
        t.ask = undefined;
        t.order = { entryId, stopId, targetId, cOID, qty, conid, openSide: spec.openSide, isOption: plan.instrument === "option", limit, stop: spec.stop, target: spec.target, stockAtEntry: px };
        t.progress.note = `Order working: ${spec.openSide} ${qty} @ ${limit}`;
        this.event(t, "order", `Sent to IBKR: ${spec.openSide} ${qty} ${plan.instrument === "option" ? plan.option?.label : plan.symbol} limit ${limit}, stop ${spec.stop}, target ${spec.target} (orders ${entryId}/${stopId}/${targetId}).`);
      });
      await this.scheduleSoon(5_000);
      return t;
    } catch (e) {
      const t = await this.update(id, (t) => {
        t.status = "armed";
        t.ask = undefined;
        if (plan.instrument === "option") t.dismissedUntil = new Date(Date.now() + 5 * MIN).toISOString(); // don't ask again every 30 seconds
        this.event(t, "error", `Order not sent: ${(e as Error).message}`);
        t.progress.note = `Order not sent: ${(e as Error).message}`;
      });
      await this.push(t, "Order not sent", (e as Error).message, true);
      throw new HttpError(502, (e as Error).message);
    }
  }

  private async optionQuote(t: Trade) {
    const p = t.plan!.option!;
    const [q] = await this.market().optionQuotes([{ conid: p.conid, expiry: p.expiry, strike: p.strike }], t.plan!.symbol, p.right);
    return q;
  }

  /** Cancels the resting stop and target and waits until IBKR confirms it, so a close can never sell twice.
   *  Returns the exit that filled meanwhile, if one did, and what a partly filled one already sold. */
  private async cancelExits(o: NonNullable<Trade["order"]>): Promise<{ filled?: { price: number; why: string }; soldQty: number; soldValue: number }> {
    const m = this.market();
    const ids = [[o.stopId, "Stop hit"], [o.targetId, "Target hit"]].filter((x): x is [string, string] => !!x[0]);
    for (let round = 0; round < 8; round++) {
      const states = await Promise.all(ids.map(([oid]) => m.orderState(oid)));
      const hit = states.findIndex((s) => s.status === "filled");
      if (hit >= 0) return { filled: { price: states[hit].avgPrice, why: ids[hit][1] }, soldQty: 0, soldValue: 0 };
      if (states.every((s) => s.status === "cancelled" || s.status === "rejected")) {
        return { soldQty: states.reduce((a, s) => a + s.filledQty, 0), soldValue: states.reduce((a, s) => a + s.filledQty * s.avgPrice, 0) };
      }
      if (round === 0) for (const [k, [oid]] of ids.entries()) if (states[k].status === "working" || states[k].status === "partial") await m.cancel(oid).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 700));
    }
    throw new IbkrError("IBKR hasn't confirmed cancelling the stop and target, so no closing order was sent");
  }

  /** After a close that didn't go through: back to "open", with a stop resting at IBKR again if it was cancelled. */
  private async reprotect(id: string, why: string): Promise<Trade> {
    const t0 = this.getTrade(id);
    const o = t0.order!;
    const m = this.market();
    const left = o.qty - (o.closedQty ?? 0);
    let text: string;
    let stopId = o.stopId;
    try {
      const st = o.stopId ? await m.orderState(o.stopId) : undefined;
      if (st?.status === "filled") {
        await this.finish(id, st.avgPrice, "Stop hit");
        return this.getTrade(id);
      }
      if (st?.status === "working" || st?.status === "partial") text = `Your stop ${o.stop} is still at IBKR.`;
      else {
        const [placed] = await m.ib.placeOrders([{ ...stopOrderBody({ ...o, qty: left }, o.stop), cOID: `${o.cOID}-stop-${Date.now().toString(36)}` }]);
        stopId = placed.orderId;
        text = `A new stop at ${o.stop} is at IBKR (order ${stopId}); there is no take-profit order now.`;
      }
    } catch (e) {
      text = `NO STOP is confirmed at IBKR (${(e as Error).message}). Check IBKR now.`;
    }
    const t = await this.update(id, (x) => {
      x.status = "open";
      x.ask = undefined;
      x.order!.stopId = stopId;
      x.order!.exitId = undefined;
      x.order!.closingAt = undefined;
      x.progress.note = `Not closed: ${why}`;
      this.event(x, "error", `Not closed: ${why}. ${text}`);
    });
    await this.push(t, "CLOSE FAILED", `${t.plan?.symbol}: ${why}. ${text} The position is still open.`, true);
    return t;
  }

  private async closePosition(id: string, reason: string): Promise<Trade> {
    const before = this.getTrade(id);
    if (before.status !== "open" && before.status !== "exit_ready") throw new HttpError(409, "There's no open position on this trade.");
    // Checked before anything is cancelled, so a refusal here leaves the stop and target working.
    if (!marketOpen()) throw new HttpError(409, "The market is closed, so nothing was sent. Your stop and target stay at IBKR.");
    if (before.order!.isOption && !((await this.optionQuote(before)).bid > 0)) throw new HttpError(409, "There's no buyer for this option right now, so nothing was sent. Your stop and target stay at IBKR. Try again in a minute.");
    const t0 = await this.update(id, (t) => {
      if (t.status !== "open" && t.status !== "exit_ready") throw new HttpError(409, "There's no open position on this trade.");
      t.status = "closing";
      t.order!.closingAt = nowIso();
      t.order!.closeLate = undefined;
      t.order!.exitId = undefined;
      t.order!.exitReason = reason;
    });
    const o = t0.order!;
    const m = this.market();
    const cOID = `${o.cOID}-close-${Date.now().toString(36)}`;
    let sending = false;
    try {
      const gone = await this.cancelExits(o);
      if (gone.filled) {
        await this.finish(id, gone.filled.price, gone.filled.why);
        return this.getTrade(id);
      }
      const left = o.qty - (o.closedQty ?? 0) - gone.soldQty;
      if (gone.soldQty) await this.bookPartial(id, gone.soldQty, gone.soldValue);
      let limit = 0;
      if (o.isOption) {
        limit = (await this.optionQuote(t0)).bid;
        if (!(limit > 0)) throw new IbkrError("the option lost its buyers just now");
      }
      sending = true;
      const [placed] = await m.ib.placeOrders([closeOrderBody({ ...o, qty: left }, o.isOption, limit, cOID)]);
      return await this.closeSent(id, placed.orderId, limit);
    } catch (e) {
      const msg = (e as Error).message;
      if (sending) {
        // The answer may have been lost after IBKR took the order: look before putting a new stop in.
        const found = await m.ordersByRef(cOID).catch(() => null);
        if (found?.length) return this.closeSent(id, found[0].id, 0);
        // Unknown: stay in "closing"; the watch looks again and recovers.
        if (!found) {
          const t = await this.update(id, (x) => this.event(x, "error", `Close not confirmed: ${msg}. Checking again at IBKR.`));
          await this.push(t, "CLOSE NOT CONFIRMED", `${t.plan?.symbol}: ${msg}. Check IBKR now.`, true);
          return t;
        }
      }
      await this.reprotect(id, msg);
      throw new HttpError(502, msg);
    }
  }

  private async closeSent(id: string, orderId: string, limit: number): Promise<Trade> {
    const t = await this.update(id, (t) => {
      t.order!.exitId = orderId;
      t.ask = undefined;
      t.progress.note = "Closing order sent";
      this.event(t, "order", `Close sent to IBKR (order ${orderId}${limit ? `, limit ${limit}` : ""}). ${t.order!.exitReason ?? ""}`);
    });
    await this.scheduleSoon(4_000);
    return t;
  }

  private bookPartial(id: string, qty: number, value: number) {
    return this.update(id, (x) => {
      x.order!.closedQty = (x.order!.closedQty ?? 0) + qty;
      x.order!.closedValue = (x.order!.closedValue ?? 0) + value;
      this.event(x, "order", `${qty} already closed at ${r2(value / qty)}.`);
    });
  }

  /** Follows a closing order until it fills: an option's limit keeps moving to the current bid. */
  private async watchClose(t: Trade, open: boolean) {
    const o = t.order!;
    const m = this.market();
    const age = Date.now() - Date.parse(o.closingAt ?? nowIso());
    if (!o.exitId) {
      if (age < 90_000) return; // closePosition is still at work
      const [found] = await m.ordersByRef(`${o.cOID}-close`);
      if (found) await this.closeSent(t.id, found.id, 0);
      else await this.reprotect(t.id, "the close was interrupted before an order was sent");
      return;
    }
    const st = await m.orderState(o.exitId);
    if (st.status === "filled") return this.finish(t.id, st.avgPrice, o.exitReason ?? "Closed");
    if (st.status === "cancelled" || st.status === "rejected") {
      if (st.filledQty > 0) await this.bookPartial(t.id, st.filledQty, st.filledQty * st.avgPrice);
      await this.reprotect(t.id, `the closing order was ${st.status}${st.text ? ` (${st.text})` : ""}`);
      return;
    }
    if (o.isOption && open) {
      const bid = (await this.optionQuote(t)).bid;
      const last = await m.orderLimit(o.exitId);
      if (bid > 0 && last > 0 && r2(bid) !== r2(last)) {
        const { cOID: _ref, ...body } = closeOrderBody({ ...o, qty: o.qty - (o.closedQty ?? 0) }, true, bid, "");
        const err = await m.ib.modifyOrder(o.exitId, body).then(() => undefined, (e) => (e as Error).message); // it may have filled meanwhile
        await this.update(t.id, (x) => this.event(x, "order", err ? `Couldn't move the closing limit to ${bid}: ${err}` : `Closing limit moved ${last} → ${bid} to follow the bid.`));
      }
    }
    if (age > CLOSE_LATE && !o.closeLate) {
      const tt = await this.update(t.id, (x) => {
        x.order!.closeLate = true;
        this.event(x, "alert", "The closing order still hasn't filled. There is no stop while it waits.");
      });
      await this.push(tt, "CLOSE NOT FILLED YET", `${t.plan?.symbol}: the closing order is still waiting and there is no stop. Check IBKR.`, true);
    }
  }

  private async moveStop(id: string): Promise<Trade> {
    const t0 = this.getTrade(id);
    if (t0.status !== "exit_ready" || t0.ask?.type !== "move_stop" || !t0.ask.newStop) throw new HttpError(409, "No stop move is waiting.");
    const o = t0.order!;
    if (!o.stopId) throw new HttpError(409, "No stop order on record.");
    const newStop = t0.ask.newStop;
    await this.market().ib.modifyOrder(o.stopId, stopOrderBody(o, newStop));
    return this.update(id, (t) => {
      this.event(t, "order", `Stop moved ${t.order!.stop} → ${newStop} at IBKR.`);
      t.order!.stop = newStop;
      t.status = "open";
      t.ask = undefined;
    });
  }

  private async cancelTrade(id: string): Promise<Trade> {
    const t0 = this.getTrade(id);
    if (t0.status === "open" || t0.status === "exit_ready" || t0.status === "closing") throw new HttpError(409, "The position is open: close it instead.");
    if (t0.status === "working" && t0.order?.entryId) {
      const m = this.market();
      await m.cancel(t0.order.entryId);
      const st = await m.orderState(t0.order.entryId).catch(() => undefined);
      if (st && st.filledQty > 0) throw new HttpError(409, "The entry has (partly) filled: it's an open position now.");
    }
    return this.update(id, (t) => {
      if (["closed", "cancelled", "expired"].includes(t.status)) return;
      t.status = "cancelled";
      t.ask = undefined;
      t.progress.note = "Cancelled";
      this.event(t, "info", "Trade cancelled.");
    });
  }

  // ---- the minute-by-minute watch --------------------------------------------------------------------------------

  async alarm() {
    const trades = this.active();
    const open = marketOpen();
    for (const t of trades) {
      try {
        if (t.status === "scanning") {
          if (!this.scanning.has(t.id)) this.ctx.waitUntil(this.runScan(t.id));
          continue;
        }
        await this.watch(t, open);
      } catch (e) {
        await this.update(t.id, (x) => {
          const msg = (e as Error).message;
          if (x.events.at(-1)?.text !== `Check failed: ${msg}`) this.event(x, "error", `Check failed: ${msg}`);
        }).catch(() => undefined);
      }
    }
    await this.housekeeping();
    const still = this.active();
    const later = this.nextHousekeeping();
    if (!still.length) await this.ctx.storage.setAlarm(later);
    else {
      const busy = still.some((t) => ["working", "closing", "ordering"].includes(t.status));
      const armed = still.some((t) => t.status === "armed" || t.status === "entry_ready");
      await this.ctx.storage.setAlarm(Math.min(later, Date.now() + (open ? (busy ? 15_000 : armed ? 30_000 : MIN) : 10 * MIN)));
    }
  }

  private async liveKpis(symbol: string): Promise<{ k: Kpis; spy?: Kpis; q: Quote }> {
    const m = this.market();
    const day = nyClock().date;
    const daily = async (s: string) => {
      const hit = this.dailyCache.get(s);
      if (hit && hit.day === day) return hit.bars;
      const bars = await m.bars(s, "1y", "1d");
      this.dailyCache.set(s, { day, bars });
      return bars;
    };
    const quotes = await m.quotes(symbol === "SPY" ? ["SPY"] : [symbol, "SPY"]);
    const q = quotes[symbol];
    if (!q) throw new IbkrError(`No live price for ${symbol}.`);
    const [d, five] = await Promise.all([daily(symbol), m.bars(symbol, "5d", "5min")]);
    const k = computeKpis(symbol, d, five, q);
    let spy: Kpis | undefined;
    if (symbol === "SPY") spy = k;
    else {
      const [sd, sf] = await Promise.all([daily("SPY"), m.bars("SPY", "2d", "5min")]);
      spy = computeKpis("SPY", sd, sf, quotes.SPY);
    }
    return { k, spy, q };
  }

  private async watch(t: Trade, open: boolean) {
    const plan = t.plan;
    if (!plan) return;
    const m = this.market();

    // Orders first: they can change state even after hours.
    if (t.status === "working" && t.order?.entryId) {
      const st = await m.orderState(t.order.entryId);
      if (st.status === "filled" || (st.status === "partial" && st.filledQty > 0 && !open)) {
        const tt = await this.update(t.id, (x) => {
          x.status = "open";
          x.order!.fill = st.avgPrice;
          x.order!.qty = st.filledQty || x.order!.qty;
          x.order!.filledAt = nowIso();
          x.progress.note = `In the trade from ${st.avgPrice}`;
          this.event(x, "order", `Filled: ${st.filledQty} @ ${st.avgPrice}. Stop ${x.order!.stop} and target ${x.order!.target} are live at IBKR.`);
        });
        await this.push(tt, `Filled: ${plan.symbol}`, `${tt.order!.openSide} ${tt.order!.qty} @ ${st.avgPrice}. Stop ${tt.order!.stop}, target ${tt.order!.target} placed at IBKR.`);
        return;
      }
      if (st.status === "cancelled" || st.status === "rejected") {
        const tt = await this.update(t.id, (x) => {
          x.status = st.filledQty > 0 ? "open" : "expired";
          if (st.filledQty > 0) {
            x.order!.fill = st.avgPrice;
            x.order!.qty = st.filledQty;
          }
          x.progress.note = st.filledQty > 0 ? "Partly filled" : `Entry order ${st.status}${st.text ? `: ${st.text}` : ""}`;
          this.event(x, "order", x.progress.note);
        });
        await this.push(tt, `${plan.symbol}: entry ${st.status}`, tt.progress.note);
      }
      return;
    }
    if (t.status === "closing" && t.order) return this.watchClose(t, open);
    if ((t.status === "open" || t.status === "exit_ready") && t.order) {
      for (const [oid, why] of [
        [t.order.stopId, "Stop hit"],
        [t.order.targetId, "Target hit"],
      ] as const) {
        if (!oid) continue;
        const st = await m.orderState(oid).catch(() => undefined);
        if (st?.status === "filled") {
          await this.finish(t.id, st.avgPrice, why);
          return;
        }
      }
    }

    if (!open) return;

    // Live KPIs against the plan.
    const { k, spy, q } = await this.liveKpis(plan.symbol);
    const values = liveValues(k, spy);
    const met = plan.entryConditions.map((c) => conditionMet(c, values));
    const exitMet = plan.exitSignals.map((c) => conditionMet(c, values));
    let optionMark: number | undefined;
    if (t.order?.isOption && plan.option && (t.status === "open" || t.status === "exit_ready")) {
      const oq = await this.optionQuote(t);
      optionMark = oq.bid > 0 && oq.ask > 0 ? (oq.bid + oq.ask) / 2 : oq.last;
    }
    const long = plan.direction === "long";
    const now = Date.now();
    let pushMsg: [string, string, boolean] | undefined;

    let review: Awaited<ReturnType<Analyst["review"]>> | undefined;
    if (t.status === "open" && t.order?.fill && (!t.lastReviewAt || now - new Date(t.lastReviewAt).getTime() > REVIEW_EVERY) && this.env.ANTHROPIC_API_KEY) {
      const a = new Analyst(this.env);
      const o = t.order;
      const option = o.isOption && plan.option ? { label: plan.option.label, qty: o.qty, paid: t.order.fill, now: optionMark || undefined, stop: o.stop, target: o.target } : undefined;
      review = await a
        .review(plan, k, spy, { stockEntry: option ? (o.stockAtEntry ?? plan.entry) : t.order.fill, stockStop: option ? plan.stop : o.stop, minutesHeld: Math.round((now - new Date(o.filledAt ?? now).getTime()) / MIN), option })
        .catch(() => undefined);
      this.recordCost("ai_review", a.spent, t.id, `Review of ${plan.symbol}`);
    }

    const tt = await this.update(t.id, (x) => {
      x.live = { at: nowIso(), kpis: k, values, met, exitMet, bid: q.bid, ask: q.ask };
      if (optionMark !== undefined) x.optionMark = optionMark;
      const dismissed = x.dismissedUntil && new Date(x.dismissedUntil).getTime() > now;

      if (x.status === "armed" || x.status === "entry_ready") {
        if (long ? k.price <= plan.invalidation : k.price >= plan.invalidation) {
          x.status = "expired";
          x.ask = undefined;
          x.progress.note = `Plan cancelled: price ${k.price} broke the invalidation level ${plan.invalidation}.`;
          this.event(x, "alert", x.progress.note);
          pushMsg = [`${plan.symbol}: plan cancelled`, x.progress.note, false];
          return;
        }
        if (now > new Date(plan.validUntil).getTime()) {
          x.status = "expired";
          x.ask = undefined;
          x.progress.note = "Plan expired: the entry conditions never lined up in time.";
          this.event(x, "info", x.progress.note);
          pushMsg = [`${plan.symbol}: plan expired`, x.progress.note, false];
          return;
        }
        const allMet = met.every((v) => v === true);
        const priceOk = long ? k.price <= plan.maxEntry && k.price > plan.stop : k.price >= plan.maxEntry && k.price < plan.stop;
        if (x.status === "armed" && allMet && priceOk && !dismissed) {
          x.status = "entry_ready";
          x.ask = { type: "enter", reason: `All ${met.length} entry conditions are met at ${k.price}.`, since: nowIso() };
          x.progress.note = "Entry conditions met: waiting for your go-ahead";
          this.event(x, "alert", x.ask.reason);
          pushMsg = [`GO? ${plan.direction.toUpperCase()} ${plan.symbol}`, `Entry conditions met at ${k.price}. Tap to confirm the order (${plan.quantity} ${plan.instrument === "option" ? "contracts" : "shares"}).`, true];
        } else if (x.status === "entry_ready") {
          const age = now - new Date(x.ask?.since ?? nowIso()).getTime();
          if (!priceOk || age > ASK_TIMEOUT) {
            x.status = "armed";
            x.ask = undefined;
            x.progress.note = !priceOk ? `Price ${k.price} moved out of the entry zone; watching again.` : "No go-ahead within 20 minutes; watching again.";
            this.event(x, "info", x.progress.note);
          }
        }
        return;
      }

      if ((x.status === "open" || x.status === "exit_ready") && x.order?.fill) {
        const mark = x.order.isOption ? (optionMark ?? x.optionMark ?? x.order.fill) : k.price;
        const sign = x.order.openSide === "BUY" ? 1 : -1;
        x.pnl = r2(sign * (mark - x.order.fill) * x.order.qty * (x.order.isOption ? 100 : 1));
        x.progress.note = `${x.pnl >= 0 ? "Up" : "Down"} US$${Math.abs(x.pnl)} (${k.price})`;
        if (review) {
          x.lastReviewAt = nowIso();
          x.aiNotes.push({ at: nowIso(), text: `${review.action === "hold" ? "Hold" : review.action === "close" ? "Suggests closing" : `Suggests stop → ${review.new_stop}`}: ${review.note}` });
          if (x.aiNotes.length > 50) x.aiNotes.shift();
        }
        const ask = (a: Ask, title: string) => {
          x.status = "exit_ready";
          x.ask = a;
          this.event(x, "alert", a.reason);
          pushMsg = [title, `${a.reason} Tap to decide.`, true];
        };
        // An option's IBKR stop watches the option's own price; the stock's stop level is watched here. The first break
        // asks at once, even over another question or after "keep"; later ones follow the usual 30 minutes.
        if (x.order.isOption && stockStopBroken(plan, k.price) && (!x.order.stockStopAsked || (x.status === "open" && !dismissed))) {
          x.order.stockStopAsked = true;
          return ask({ type: "close", reason: `${plan.symbol} is at ${k.price}, through the plan's stop ${plan.stop}. The option's own stop (${x.order.stop}) hasn't been hit yet.`, since: nowIso() }, `STOP LEVEL BROKEN: CLOSE? ${plan.symbol}`);
        }
        if (x.status === "exit_ready") return;
        if (now > new Date(plan.holdUntil).getTime()) return ask({ type: "close", reason: `Time stop reached (${new Date(plan.holdUntil).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })} ET).`, since: nowIso() }, `CLOSE? ${plan.symbol}`);
        if (dismissed) return;
        const fired = plan.exitSignals.filter((_, i) => exitMet[i] === true);
        if (fired.length) return ask({ type: "close", reason: `Exit signal: ${fired.map((c) => c.label).join("; ")}.`, since: nowIso() }, `CLOSE? ${plan.symbol}`);
        if (review?.action === "close") return ask({ type: "close", reason: `Claude suggests closing: ${review.note}`, since: nowIso() }, `CLOSE? ${plan.symbol}`);
        if (review?.action === "move_stop" && review.new_stop && !x.order.isOption) {
          const ns = r2(review.new_stop);
          const better = long ? ns > x.order.stop && ns < k.price - 0.1 * k.atr1d : ns < x.order.stop && ns > k.price + 0.1 * k.atr1d;
          if (better) return ask({ type: "move_stop", newStop: ns, reason: `Claude suggests moving the stop ${x.order.stop} → ${ns}: ${review.note}`, since: nowIso() }, `Move stop? ${plan.symbol}`);
        }
      }
    });
    if (pushMsg) await this.push(tt, pushMsg[0], pushMsg[1], pushMsg[2]);
    // Preview the entry order at IBKR so the go-ahead screen shows commission and margin.
    if (tt.status === "entry_ready" && tt.ask?.type === "enter" && !tt.ask.preview && plan.instrument === "stock") {
      const spec = bracketSpec(plan, q.conid, long ? q.ask || q.last : q.bid || q.last, plan.quantity, "preview");
      const preview = await m.whatIf(bracketOrders(spec)[0]).catch(() => undefined);
      if (preview) await this.update(t.id, (x) => {
        if (x.ask?.type === "enter") x.ask.preview = preview;
      });
    }
  }

  private async finish(id: string, exitPrice: number, why: string) {
    const t = await this.update(id, (x) => {
      const o = x.order!;
      const sign = o.openSide === "BUY" ? 1 : -1;
      const sold = o.closedQty ?? 0;
      const avg = sold ? ((o.closedValue ?? 0) + exitPrice * (o.qty - sold)) / o.qty : exitPrice;
      o.exitFill = sold ? Math.round(avg * 1e4) / 1e4 : exitPrice;
      x.pnl = r2(sign * (avg - (o.fill ?? avg)) * o.qty * (o.isOption ? 100 : 1));
      x.status = "closed";
      x.closedAt = nowIso();
      x.ask = undefined;
      x.progress.note = `${why}: ${x.pnl >= 0 ? "+" : "-"}US$${Math.abs(x.pnl)}`;
      this.event(x, "order", `${why} at ${exitPrice}. Result ${x.progress.note}.`);
    });
    // Whichever exit didn't fill is cancelled by IBKR as a bracket; cancel it ourselves too, to be sure.
    const m = this.market();
    for (const oid of [t.order?.stopId, t.order?.targetId]) {
      if (!oid) continue;
      const st = await m.orderState(oid).catch(() => undefined);
      if (st && st.status === "working") await m.cancel(oid).catch(() => undefined);
    }
    await this.push(t, `${t.plan?.symbol} closed`, t.progress.note, true);
    this.kvSet("commissionsDue", Date.now() + 2 * MIN); // IBKR posts the commission shortly after the fill
  }
}
