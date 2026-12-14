// Places Trade Pilot's 3-order bracket on the IBKR PAPER account far below the market (it cannot fill), reads the
// three order states, then cancels everything. Verifies the order format before any real-money use.
import { readFileSync } from "node:fs";
import { IbkrClient } from "../src/ibkr/client";
import { Market } from "../src/ibkr/market";
import { bracketOrders } from "../src/orders";
const vars = Object.fromEntries(readFileSync(".dev.vars", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const ib = new IbkrClient({ url: vars.IBKR_GATEWAY_URL, token: vars.IBKR_GATEWAY_TOKEN, paper: true });
const ids = new Map<string, number>();
const m = new Market(ib, { get: async (s) => ids.get(s), set: async (s, c) => void ids.set(s, c) });
const acct = await ib.accountId();
if (!acct.startsWith("DU")) throw new Error("Not a paper account: refusing.");
console.log("paper account ok", acct.slice(0, 3) + "…");
const conid = await m.conid("SPY");
const cOID = `tp-check-${Date.now().toString(36)}`;
const orders = bracketOrders({ conid, qty: 1, entryLimit: 400, stop: 390, target: 420, openSide: "BUY", cOID });
const preview = await m.whatIf(orders[0]);
console.log("what-if", preview);
const placed = await ib.placeOrders(orders);
console.log("placed", placed);
await new Promise((r) => setTimeout(r, 2500));
for (const p of placed) console.log("state", p.orderId, await m.orderState(p.orderId));
for (const p of placed) await m.cancel(p.orderId).catch((e) => console.log("cancel", p.orderId, (e as Error).message));
await new Promise((r) => setTimeout(r, 2500));
for (const p of placed) console.log("after cancel", p.orderId, (await m.orderState(p.orderId)).status);
