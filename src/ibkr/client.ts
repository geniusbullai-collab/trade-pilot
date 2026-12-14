// HTTP client for IBKR's Client Portal Web API, reached through the trader's own gateway server (the IBeam
// gateway on DigitalOcean that Genius Bull already runs). The gateway holds the IBKR login; requests carry the
// gateway's secret header and nothing is signed here.
//
// Adapted from Genius Bull's IBKR connection (the one part, with push alerts, that Trade Pilot reuses).

export interface GatewayConfig {
  /** e.g. https://142-93-112-189.sslip.io — "/paper" is appended for the paper login. */
  url: string;
  token: string;
  paper: boolean;
  /** The real account id (U…); paper discovers its own DU… id. */
  accountId?: string;
}

/** IBKR answers some orders with a question first; these are the only ones answered "yes" automatically. */
const AUTO_CONFIRM = [
  /price.*outside|outside.*price/i,
  /market data.*not.*subscri/i,
  /exceeds? the (size|value) limit/i,
  /this order will most likely/i,
  /confirm.*mandatory cap/i,
  /exceeds\s+the\s+percentage\s+constraint/i,
  /submitting\s+an\s+order\s+without\s+market\s+data/i,
  /submit\s+an\s+order\s+without\s+having\s+market\s+data/i,
  /price\s+check[\s\S]*cannot\s+be\s+performed/i,
  /about to submit a stop order/i,
  /stop order.*trigger/i,
  /you are submitting an order.*(outside|after).*regular trading hours/i,
];

// IBKR's gateway takes about 10 requests a second; stay well under it.
const MIN_GAP_MS = 125;
let nextTurn = 0;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function takeTurn() {
  const now = Date.now();
  if (nextTurn - now > 5_000) nextTurn = now;
  const at = Math.max(now, nextTurn);
  nextTurn = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}

export class IbkrError extends Error {}

export class IbkrClient {
  private account?: string;
  private accountsQueried = false;
  private lastTickle = 0;

  constructor(private readonly cfg: GatewayConfig) {}

  get paper() {
    return this.cfg.paper;
  }

  private get base() {
    return `${this.cfg.url.replace(/\/+$/, "")}${this.cfg.paper ? "/paper" : ""}/v1/api`;
  }

  async request<T = unknown>(method: string, path: string, opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; raw?: boolean } = {}): Promise<T> {
    if (!opts.raw && Date.now() - this.lastTickle > 55_000) {
      this.lastTickle = Date.now();
      await this.request("POST", "/tickle", { raw: true }).catch(() => undefined);
    }
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let attempt = 0, tooMany = 0; attempt < 6; attempt++) {
      await takeTurn();
      const headers: Record<string, string> = { "X-Gb-Gateway-Token": this.cfg.token, Accept: "application/json", "User-Agent": "trade-pilot/1.0" };
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(url.toString(), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
      if (res.ok) return (await res.json().catch(() => ({}))) as T;
      const text = (await res.text()).slice(0, 300);
      if (res.status === 403 && /Not allowed/.test(text)) throw new IbkrError("The IBKR gateway refused Trade Pilot's secret (IBKR_GATEWAY_TOKEN).");
      if (res.status === 401 || /no bridge|not authenticated/i.test(text)) {
        throw new IbkrError("The IBKR gateway isn't logged in right now. On trading days it logs in from 9:00 am ET: approve the newest IBKR Mobile request within 3 minutes.");
      }
      if (res.status === 429 && tooMany < 3) {
        await sleep(2_000 * 2 ** tooMany++);
        continue;
      }
      if (res.status >= 500 && attempt < 2) {
        await sleep(800);
        continue;
      }
      const title = /<title>\s*([^<]*?)\s*<\/title>/i.exec(text)?.[1];
      throw new IbkrError(`IBKR ${method} ${path} failed (${res.status}): ${/^\s*</.test(text) ? title || "error page" : text}`);
    }
    throw new IbkrError(`IBKR ${method} ${path} failed after retries`);
  }

  /** IBKR wants /iserver/accounts read once per session before quotes and orders. */
  async accountId(): Promise<string> {
    if (!this.accountsQueried) {
      const res = await this.request<{ accounts?: string[]; selectedAccount?: string }>("GET", "/iserver/accounts");
      this.accountsQueried = true;
      const ids = res.accounts ?? [];
      if (this.cfg.paper) this.account = res.selectedAccount ?? ids[0];
      else {
        if (this.cfg.accountId && ids.length && !ids.includes(this.cfg.accountId)) throw new IbkrError(`The gateway login doesn't hold account ${this.cfg.accountId}.`);
        this.account = this.cfg.accountId ?? res.selectedAccount ?? ids[0];
      }
    }
    if (!this.account) throw new IbkrError("IBKR returned no account for this login.");
    return this.account;
  }

  async authStatus(): Promise<{ authenticated: boolean; connected: boolean }> {
    const res = await this.request<{ authenticated?: boolean; connected?: boolean }>("POST", "/iserver/auth/status", { raw: true });
    return { authenticated: !!res.authenticated, connected: !!res.connected };
  }

  /** Place orders (one, or a bracket) and answer IBKR's known confirmation questions. Returns ids matched by cOID. */
  async placeOrders(orders: Record<string, unknown>[]): Promise<{ orderId: string; cOID?: string; status?: string }[]> {
    const account = await this.accountId();
    let reply: unknown = await this.request("POST", `/iserver/account/${account}/orders`, { body: { orders } });
    for (let round = 0; round < 6; round++) {
      const rows = (Array.isArray(reply) ? reply : [reply]) as Record<string, unknown>[];
      if (rows[0]?.error) throw new IbkrError(`IBKR rejected the order: ${rows[0].error}`);
      const placed = rows.filter((r) => r?.order_id ?? r?.orderId);
      if (placed.length >= orders.length) {
        return placed.map((r) => ({ orderId: String(r.order_id ?? r.orderId), cOID: (r.local_order_id ?? r.cOID) as string | undefined, status: r.order_status as string | undefined }));
      }
      const ask = rows.find((r) => r?.id && Array.isArray(r.message) && (r.message as string[]).length);
      const question = ((ask?.message as string[]) ?? []).join(" ").trim();
      if (!ask || !question) throw new IbkrError(`IBKR gave an unexpected order response: ${JSON.stringify(reply).slice(0, 300)}`);
      if (!AUTO_CONFIRM.some((re) => re.test(question))) throw new IbkrError(`IBKR asked something Trade Pilot won't answer for you: "${question.slice(0, 240)}"`);
      reply = await this.request("POST", `/iserver/reply/${ask.id}`, { body: { confirmed: true } });
    }
    throw new IbkrError("IBKR kept asking questions about this order; it was not placed.");
  }

  async modifyOrder(orderId: string, order: Record<string, unknown>): Promise<void> {
    const account = await this.accountId();
    let reply: unknown = await this.request("POST", `/iserver/account/${account}/order/${orderId}`, { body: order });
    for (let round = 0; round < 6; round++) {
      const rows = (Array.isArray(reply) ? reply : [reply]) as Record<string, unknown>[];
      if (rows[0]?.error) throw new IbkrError(`IBKR refused the change: ${rows[0].error}`);
      if (rows.some((r) => r?.order_id ?? r?.orderId)) return;
      const ask = rows.find((r) => r?.id && Array.isArray(r.message));
      const question = ((ask?.message as string[]) ?? []).join(" ");
      if (!ask) return;
      if (!AUTO_CONFIRM.some((re) => re.test(question))) throw new IbkrError(`IBKR asked something Trade Pilot won't answer for you: "${question.slice(0, 240)}"`);
      reply = await this.request("POST", `/iserver/reply/${ask.id}`, { body: { confirmed: true } });
    }
  }
}
