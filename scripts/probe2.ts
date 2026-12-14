import { readFileSync } from "node:fs";
import { IbkrClient } from "../src/ibkr/client";
import { Market } from "../src/ibkr/market";
import { kpisFor } from "../src/analysis/screen";
const vars = Object.fromEntries(readFileSync(".dev.vars", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const ib = new IbkrClient({ url: vars.IBKR_GATEWAY_URL, token: vars.IBKR_GATEWAY_TOKEN, paper: false, accountId: vars.IBKR_ACCOUNT_ID });
const ids = new Map<string, number>();
const m = new Market(ib, { get: async (s) => ids.get(s), set: async (s, c) => void ids.set(s, c) });
await ib.accountId();
for (const s of ["AAPL", "NVDA", "SPY", "BMY"]) {
  try { const k = await kpisFor(m, s); console.log(s, k.price, "atr%", k.atrPct, "$vol M", k.avgDollarVolM, "rv", k.relVolume, "vwapd", k.vwapDistPct, "rsi5", k.rsi5m, "sma200", k.sma200); }
  catch (e) { console.log(s, "ERR", (e as Error).message); }
}
const d = await m.bars("AAPL", "1y", "1d"); console.log("AAPL daily bars", d.length, d.at(-1));
