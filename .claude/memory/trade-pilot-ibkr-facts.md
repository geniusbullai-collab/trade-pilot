---
name: trade-pilot-ibkr-facts
description: IBKR Web API facts verified while building Trade Pilot (bracket orders, ids, volume units, fields)
metadata:
  type: reference
---
Verified 2026-12-14 through the shared gateway:
- Bracket = 3 orders in one POST: parent LMT with cOID X, children STP (price = auxPrice = stop) and LMT target with
  parentId X, tif GTC. Accepted on paper (DUT…): parent Submitted, children PreSubmitted; IBKR returns the ids in
  reverse order but each reply row carries our cOID (X, X-stop, X-target), so match by cOID. Cancelling the parent
  cancels the children (a later DELETE on a child says "filled or canceled").
- What-if (/orders/whatif) works on paper; commission shown as "1.00 USD".
- Daily/5-min history volume is in lots of 100 for US stocks (x100 gives AAPL ~51M/day).
- Snapshot 7282 avg volume comes formatted ("50.1M"); 7289 market cap came back empty.
- Real login and paper login can be used at the same time (paths / and /paper on the gateway).
- Conid lookup for ~140 symbols takes ~40 s the first time; cached in the Desk's SQLite afterwards.
