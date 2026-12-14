// Read-only probe of the IBKR connection and the scan (no orders). Usage: npx tsx scripts/probe.ts [paper]
import { readFileSync } from "node:fs";
import { IbkrClient } from "../src/ibkr/client";
import { Market } from "../src/ibkr/market";
import { scanMarket } from "../src/analysis/screen";

const vars = Object.fromEntries(readFileSync(".dev.vars", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const paper = process.argv[2] === "paper";
const ib = new IbkrClient({ url: vars.IBKR_GATEWAY_URL, token: vars.IBKR_GATEWAY_TOKEN, paper, accountId: paper ? undefined : vars.IBKR_ACCOUNT_ID });
const ids = new Map<string, number>();
const m = new Market(ib, { get: async (s) => ids.get(s), set: async (s, c) => void ids.set(s, c) });
console.log("auth", await ib.authStatus());
const acct = await m.account();
console.log("account", { ...acct, id: acct.id.slice(0, 3) + "…" });
const q = await m.quotes(["SPY", "AAPL"]);
console.log("quotes", Object.values(q).map((x) => ({ s: x.symbol, last: x.last, bid: x.bid, ask: x.ask, chg: x.changePct, rt: x.realtime, avgVol: x.avgVolume, mcap: x.marketCap })));
const t0 = Date.now();
const res = await scanMarket(m, { budget: 2000, risk: "medium", instruments: "stocks", horizon: "intraday" }, async (n) => console.log("  ..", n, `${((Date.now() - t0) / 1000).toFixed(0)}s`));
console.log("mood", res.market.mood, "scanned", res.scanned, "sectors", res.market.sectors.slice(0, 3));
for (const c of res.candidates) console.log(c.ruleScore, c.direction, c.symbol, c.price, `chg ${c.changePct}`, `rv ${c.relVolume}`, `rsi ${c.rsi1d}`, `atr% ${c.atrPct}`, c.tags.join("; "));
console.log("took", ((Date.now() - t0) / 1000).toFixed(0), "s");
