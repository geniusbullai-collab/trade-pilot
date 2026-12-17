// Market data, account and orders on IBKR, in the shapes the rest of Trade Pilot uses.

import { IbkrClient, IbkrError } from "./client";

export interface Bar {
  t: number; // ms epoch, bar start
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Quote {
  symbol: string;
  conid: number;
  last: number;
  bid: number;
  ask: number;
  changePct: number;
  open: number;
  high: number;
  low: number;
  priorClose: number;
  volume: number;
  avgVolume: number;
  marketCap: number;
  pe: number;
  eps: number;
  high52: number;
  low52: number;
  histVol: number;
  impliedVol: number;
  realtime: boolean;
  name?: string;
}

export interface OptionContract {
  conid: number;
  symbol: string;
  right: "C" | "P";
  strike: number;
  expiry: string; // YYYYMMDD
  bid: number;
  ask: number;
  last: number;
  delta: number;
  iv: number;
}

export interface Account {
  id: string;
  paper: boolean;
  baseCurrency: string;
  netLiqUsd: number;
  usdCash: number;
  buyingPowerUsd: number;
  availableFundsUsd: number;
}

export interface Position {
  conid: number;
  symbol: string;
  quantity: number;
  avgCost: number;
  assetClass: string;
}

export interface OrderState {
  id: string;
  status: "working" | "filled" | "cancelled" | "rejected" | "partial";
  filledQty: number;
  avgPrice: number;
  text?: string;
}

const F = {
  last: 31,
  bid: 84,
  ask: 86,
  changePct: 83,
  high: 70,
  low: 71,
  open: 7295,
  priorClose: 7741,
  volume: 7762,
  avgVolume: 7282,
  marketCap: 7289,
  pe: 7290,
  eps: 7291,
  high52: 7293,
  low52: 7294,
  histVol: 7087,
  impliedVol: 7283,
  availability: 6509,
  name: 55,
  delta: 7308,
  optIv: 7633,
};
const QUOTE_FIELDS = [F.last, F.bid, F.ask, F.changePct, F.high, F.low, F.open, F.priorClose, F.volume, F.avgVolume, F.marketCap, F.pe, F.eps, F.high52, F.low52, F.histVol, F.impliedVol, F.availability].join(",");
const OPTION_FIELDS = [F.last, F.bid, F.ask, F.delta, F.optIv, F.availability].join(",");

/** IBKR formats many fields as text: "C123.45" (closing price), "1.2M", "12.5%", "1,234". */
export function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return NaN;
  const s = v.trim().replace(/,/g, "").replace(/^[A-Za-z]+(?=[-\d.])/, "").replace(/%$/, "");
  const m = /^(-?\d*\.?\d+)([KMBT])?$/i.exec(s);
  if (!m) return NaN;
  const mult = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[(m[2] ?? "").toUpperCase() as "K"] ?? 1;
  return parseFloat(m[1]) * mult;
}
const z = (x: number) => (Number.isFinite(x) ? x : 0);

const US_EXCHANGES = /NASDAQ|NYSE|ARCA|AMEX|BATS|CBOE|IEX/i;

export interface ConidCache {
  get(symbol: string): Promise<number | undefined>;
  set(symbol: string, conid: number): Promise<void>;
}

// IBKR refuses (429) more than five chart-history requests at a time for the whole login, which Genius Bull shares.
const HISTORY_AT_ONCE = 3;
const HISTORY_GAP_MS = 300;
let historyNext = 0;
let historyBusy = 0;
const historyWaiting: (() => void)[] = [];
export async function historySlot<T>(fn: () => Promise<T>): Promise<T> {
  if (historyBusy >= HISTORY_AT_ONCE) await new Promise<void>((r) => historyWaiting.push(r)); // the slot is handed over
  else historyBusy++;
  try {
    const wait = Math.min(5_000, historyNext - Date.now());
    historyNext = Math.max(Date.now(), historyNext) + HISTORY_GAP_MS;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return await fn();
  } finally {
    const next = historyWaiting.shift();
    if (next) next();
    else historyBusy--;
  }
}

export class Market {
  private optionsReady = new Set<string>();
  constructor(
    readonly ib: IbkrClient,
    private readonly cache: ConidCache,
  ) {}

  async conid(symbol: string): Promise<number> {
    const s = symbol.toUpperCase();
    const hit = await this.cache.get(s);
    if (hit) return hit;
    const id = await this.search(s);
    await this.cache.set(s, id);
    return id;
  }

  private async search(symbol: string): Promise<number> {
    const rows = await this.ib.request<{ conid?: string | number; symbol?: string; description?: string; sections?: { secType?: string }[] }[]>("GET", "/iserver/secdef/search", { query: { symbol, secType: "STK" } });
    const list = (Array.isArray(rows) ? rows : []).filter((r) => (r.symbol ?? "").toUpperCase() === symbol && r.conid);
    const pick = list.find((r) => US_EXCHANGES.test(r.description ?? "") && r.sections?.some((x) => x.secType === "OPT")) ?? list.find((r) => US_EXCHANGES.test(r.description ?? "")) ?? list[0];
    if (!pick) throw new IbkrError(`IBKR doesn't know the symbol ${symbol}.`);
    this.optionsReady.add(symbol);
    return Number(pick.conid);
  }

  private async snapshotRows(conids: number[], fields: string): Promise<Record<number, Record<string, unknown>>> {
    const out: Record<number, Record<string, unknown>> = {};
    for (let i = 0; i < conids.length; i += 50) {
      const batch = conids.slice(i, i + 50);
      // The first call only subscribes; ask again until the prices arrive (at most three tries).
      for (let attempt = 0; attempt < 3; attempt++) {
        const rows = await this.ib.request<Record<string, unknown>[]>("GET", "/iserver/marketdata/snapshot", { query: { conids: batch.join(","), fields } });
        for (const r of rows ?? []) if (r.conid) out[Number(r.conid)] = r;
        if (batch.every((c) => out[c]?.[String(F.last)] !== undefined || out[c]?.[String(F.bid)] !== undefined)) break;
        await new Promise((r) => setTimeout(r, 700));
      }
    }
    return out;
  }

  async quotes(symbols: string[]): Promise<Record<string, Quote>> {
    const ids: Record<string, number> = {};
    for (const s of symbols) {
      try {
        ids[s] = await this.conid(s);
      } catch {
        /* unknown symbol: skipped */
      }
    }
    const rows = await this.snapshotRows(Object.values(ids), QUOTE_FIELDS);
    const out: Record<string, Quote> = {};
    for (const [symbol, conid] of Object.entries(ids)) {
      const r = rows[conid];
      if (!r) continue;
      const g = (f: number) => num(r[String(f)]);
      const last = z(g(F.last));
      out[symbol] = {
        symbol,
        conid,
        last,
        bid: z(g(F.bid)),
        ask: z(g(F.ask)),
        changePct: z(g(F.changePct)),
        open: z(g(F.open)),
        high: z(g(F.high)),
        low: z(g(F.low)),
        priorClose: z(g(F.priorClose)),
        volume: z(g(F.volume)),
        avgVolume: z(g(F.avgVolume)),
        marketCap: z(g(F.marketCap)),
        pe: z(g(F.pe)),
        eps: z(g(F.eps)),
        high52: z(g(F.high52)),
        low52: z(g(F.low52)),
        histVol: z(g(F.histVol)),
        impliedVol: z(g(F.impliedVol)),
        realtime: String(r[String(F.availability)] ?? "").startsWith("R"),
      };
    }
    return out;
  }

  async quote(symbol: string): Promise<Quote> {
    const q = (await this.quotes([symbol]))[symbol];
    if (!q) throw new IbkrError(`No price for ${symbol} from IBKR.`);
    return q;
  }

  /** Release every streaming line this login holds (IBKR caps them; scans leave many open). */
  async releaseLines() {
    await this.ib.request("GET", "/iserver/marketdata/unsubscribeall").catch(() => undefined);
  }

  /** Chart history. period like "1y", "5d", "2d"; bar like "1d", "5min". Stock volume comes in lots of 100. */
  async bars(symbol: string, period: string, bar: string): Promise<Bar[]> {
    const conid = await this.conid(symbol);
    const res = await historySlot(() => this.ib.request<{ data?: { t: number; o: number; h: number; l: number; c: number; v: number }[] }>("GET", "/iserver/marketdata/history", {
      query: { conid, period, bar, outsideRth: false },
    }));
    return (res.data ?? []).map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: (b.v ?? 0) * 100 }));
  }

  async scanner(type: string, minPrice: number): Promise<string[]> {
    const res = await this.ib
      .request<{ contracts?: { symbol?: string; contract_description_1?: string; sec_type?: string }[] }>("POST", "/iserver/scanner/run", {
        body: { instrument: "STK", location: "STK.US.MAJOR", type, filter: [{ code: "priceAbove", value: minPrice }] },
      })
      .catch(() => ({ contracts: [] }));
    const out: string[] = [];
    for (const c of res.contracts ?? []) {
      const s = String(c.symbol ?? c.contract_description_1 ?? "").split(" ")[0].toUpperCase();
      if (/^[A-Z]{1,5}(\.[A-Z])?$/.test(s) && !out.includes(s)) out.push(s);
    }
    return out;
  }

  // ---- account ---------------------------------------------------------------------------------------------------

  async account(): Promise<Account> {
    const id = await this.ib.accountId();
    const ledger = await this.ib.request<Record<string, { netliquidationvalue?: number; cashbalance?: number; exchangerate?: number; currency?: string }>>("GET", `/portfolio/${id}/ledger`);
    const summary = await this.ib.request<Record<string, { amount?: number; currency?: string }>>("GET", `/portfolio/${id}/summary`).catch(() => ({}) as Record<string, { amount?: number }>);
    const rate = ledger.USD?.exchangerate && ledger.USD.exchangerate > 0 ? ledger.USD.exchangerate : 1;
    const base = Object.entries(ledger).find(([k]) => k !== "BASE" && ledger[k]?.exchangerate === 1)?.[0] ?? "USD";
    const toUsd = (x?: number) => (typeof x === "number" ? x / rate : 0);
    return {
      id,
      paper: this.ib.paper,
      baseCurrency: base,
      netLiqUsd: toUsd(ledger.BASE?.netliquidationvalue),
      usdCash: ledger.USD?.cashbalance ?? 0,
      buyingPowerUsd: toUsd(summary.buyingpower?.amount),
      availableFundsUsd: toUsd(summary.availablefunds?.amount),
    };
  }

  async positions(): Promise<Position[]> {
    const id = await this.ib.accountId();
    const rows = await this.ib.request<{ conid?: number | string; position?: number; avgCost?: number; avgPrice?: number; contractDesc?: string; description?: string; ticker?: string; assetClass?: string; secType?: string }[]>("GET", `/portfolio2/${id}/positions`);
    return (rows ?? [])
      .filter((r) => r.position)
      .map((r) => ({
        conid: Number(r.conid),
        symbol: (r.ticker ?? r.contractDesc ?? r.description ?? "?").split(" ")[0],
        quantity: r.position!,
        avgCost: r.avgPrice ?? r.avgCost ?? 0,
        assetClass: r.assetClass ?? r.secType ?? "STK",
      }));
  }

  // ---- orders ----------------------------------------------------------------------------------------------------

  async whatIf(order: Record<string, unknown>): Promise<{ commission: string; initMargin: string; equityAfter: string; warning?: string }> {
    const id = await this.ib.accountId();
    const res = await this.ib.request<{ amount?: { commission?: string; total?: string }; initial?: { change?: string }; equity?: { after?: string }; warn?: string; error?: string }>("POST", `/iserver/account/${id}/orders/whatif`, { body: { orders: [order] } });
    if (res.error) throw new IbkrError(`IBKR's order preview failed: ${res.error}`);
    return { commission: res.amount?.commission ?? "?", initMargin: res.initial?.change ?? "?", equityAfter: res.equity?.after ?? "?", warning: res.warn || undefined };
  }

  async orderState(orderId: string): Promise<OrderState> {
    const r = await this.ib.request<{ order_status?: string; status?: string; filled_quantity?: string | number; cum_fill?: string | number; size?: string | number; total_size?: string | number; avg_price?: string | number; average_price?: string | number; text?: string }>("GET", `/iserver/account/order/status/${orderId}`);
    const s = (r.order_status ?? r.status ?? "").toLowerCase();
    const filled = z(num(r.filled_quantity ?? r.cum_fill));
    const size = z(num(r.total_size ?? r.size));
    let status: OrderState["status"] = "working";
    if (s.includes("cancel")) status = "cancelled";
    else if (s.includes("reject") || s.includes("inactive")) status = "rejected";
    else if (s.includes("filled") && !s.includes("partial")) status = "filled";
    else if (filled > 0 && size > 0 && filled < size) status = "partial";
    return { id: orderId, status, filledQty: filled, avgPrice: z(num(r.avg_price ?? r.average_price)), text: r.text };
  }

  /** The limit price an order carries right now (0 when IBKR doesn't say). */
  async orderLimit(orderId: string): Promise<number> {
    const r = await this.ib.request<{ limit_price?: string | number; price?: string | number }>("GET", `/iserver/account/order/status/${orderId}`);
    return z(num(r.limit_price ?? r.price));
  }

  async cancel(orderId: string) {
    const id = await this.ib.accountId();
    await this.ib.request("DELETE", `/iserver/account/${id}/order/${orderId}`);
  }

  /** Today's orders whose reference starts with `ref` (the gateway fills this list on the second request). */
  async ordersByRef(ref: string): Promise<{ id: string; ref: string }[]> {
    type Rows = { orders?: { orderId?: number | string; order_ref?: string }[]; snapshot?: boolean };
    let res = await this.ib.request<Rows>("GET", "/iserver/account/orders", { query: { force: true } });
    for (let i = 0; i < 3 && (i === 0 || !res.snapshot); i++) {
      await new Promise((r) => setTimeout(r, 1_000));
      res = await this.ib.request<Rows>("GET", "/iserver/account/orders");
    }
    if (!res.snapshot) throw new IbkrError("IBKR didn't return its order list.");
    return (res.orders ?? []).filter((o) => o.orderId && o.order_ref?.startsWith(ref)).map((o) => ({ id: String(o.orderId), ref: o.order_ref! }));
  }

  /** Fills of the last 7 days (IBKR keeps no more here), with what each cost in commission. */
  async executions(): Promise<{ id: string; ref: string; at: number; symbol: string; side: string; commission: number }[]> {
    const rows = await this.ib.request<{ execution_id?: string; order_ref?: string; trade_time_r?: number; symbol?: string; side?: string; commission?: string | number }[]>("GET", "/iserver/account/trades", { query: { days: 7 } });
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r.execution_id && r.order_ref)
      .map((r) => ({ id: r.execution_id!, ref: r.order_ref!, at: r.trade_time_r ?? Date.now(), symbol: r.symbol ?? "", side: r.side ?? "", commission: Math.abs(num(r.commission)) }));
  }

  // ---- options ---------------------------------------------------------------------------------------------------

  /** Listed option months for a stock, e.g. ["JAN27", "FEB27"]. */
  async optionMonths(symbol: string): Promise<string[]> {
    const rows = await this.ib.request<{ symbol?: string; description?: string; sections?: { secType?: string; months?: string }[] }[]>("GET", "/iserver/secdef/search", { query: { symbol } });
    const row = (rows ?? []).find((r) => r.symbol?.toUpperCase() === symbol.toUpperCase() && US_EXCHANGES.test(r.description ?? "")) ?? rows?.[0];
    const months = row?.sections?.find((x) => x.secType === "OPT")?.months ?? "";
    return months.split(";").filter(Boolean);
  }

  /** Contracts at one strike and month (IBKR returns every expiry of that month). */
  async optionContracts(symbol: string, month: string, strike: number, right: "C" | "P"): Promise<{ conid: number; expiry: string; strike: number }[]> {
    const conid = await this.conid(symbol);
    const rows = await this.ib.request<{ conid?: number; maturityDate?: string; strike?: number; tradingClass?: string }[]>("GET", "/iserver/secdef/info", { query: { conid, sectype: "OPT", month, strike, right, exchange: "SMART" } });
    return (rows ?? []).filter((r) => r.conid && r.maturityDate && r.tradingClass === symbol.toUpperCase()).map((r) => ({ conid: Number(r.conid), expiry: r.maturityDate!, strike: Number(r.strike) }));
  }

  async strikes(symbol: string, month: string): Promise<{ call: number[]; put: number[] }> {
    const conid = await this.conid(symbol);
    const res = await this.ib.request<{ call?: number[]; put?: number[] }>("GET", "/iserver/secdef/strikes", { query: { conid, sectype: "OPT", month, exchange: "SMART" } });
    return { call: res.call ?? [], put: res.put ?? [] };
  }

  async optionQuotes(contracts: { conid: number; expiry: string; strike: number }[], symbol: string, right: "C" | "P"): Promise<OptionContract[]> {
    const rows = await this.snapshotRows(contracts.map((c) => c.conid), OPTION_FIELDS);
    return contracts.map((c) => {
      const r = rows[c.conid] ?? {};
      const g = (f: number) => z(num(r[String(f)]));
      return { conid: c.conid, symbol, right, strike: c.strike, expiry: c.expiry, bid: g(F.bid), ask: g(F.ask), last: g(F.last), delta: g(F.delta), iv: g(F.optIv) };
    });
  }
}
