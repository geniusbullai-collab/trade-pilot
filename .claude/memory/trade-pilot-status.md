---
name: trade-pilot-status
description: Trade Pilot (new AI trade desk, separate from Genius Bull) — what is built, deployed, and what's pending
metadata:
  type: project
---
2026-12-14: Roozbeh asked for a NEW stock/ETF/options trading app (not Genius Bull; reuse only the IBKR
connection and push alerts): mobile-first, Gmail login, "New trade" asks budget + risk, AI scans, shortlists 5,
picks one with a visual plan, waits for entry conditions, asks go-ahead, places the IBKR order with stop/target,
watches and asks before closing.

Owner decisions 2026-12-14: REAL account from day one (not paper first; told the picker is unproven); Google
sign-in via Cloudflare Access; NEW Anthropic key + NEW Pushover app token; name "Trade Pilot".

Built + deployed 2026-12-14 (~15:00 ET): https://trade-pilot.genius-bull.workers.dev (version 6d620858), commit
1e24ce6+. Model claude-opus-5-5 (research with web search at medium effort, shortlist at high effort, reviews
medium; server-side fallbacks on). Secrets set: IBKR_GATEWAY_URL/TOKEN, IBKR_ACCOUNT_ID=U28752184. Verified
live: real-time quotes, account (net ~US$2,429, USD cash ~US$1,061), scanners, scan ~55 s for 140 names; UI
checked on a mobile viewport with a demo plan (live KPIs, chart levels).
NOT YET verified: a real Claude scan (no key yet), push alerts, the go-ahead → real order path (format verified
on paper only), option trades end to end.

Pending from the owner (steps in docs/SETUP.md): Google OAuth client + Access app → AUD tag to Claude;
ANTHROPIC_API_KEY, PUSHOVER_TOKEN, PUSHOVER_USER via pbpaste. DONE 2026-12-14: private GitHub repo
geniusbullai-collab/trade-pilot created by owner, code pushed (git core.sshCommand uses ~/.ssh/github_genius_bull).

**Why:** next chat must know the app is locked (fails closed) until ACCESS_AUD is set, and what is untested.
**How to apply:** after AUD arrives, set ACCESS_AUD in wrangler.jsonc, deploy, have owner sign in on phone;
then a first real scan watched together; first real order should be small. See [[trade-pilot-ibkr-facts]].

**Setup finished 2026-12-14 (evening):** owner created the GitHub repo, stored the Anthropic key (the first one
was pasted into the terminal by accident; owner was asked to replace it and delete the old one, not confirmed),
both Pushover values, and set up Google login + the Access app. ACCESS_AUD read from the Access login redirect
and set in wrangler.jsonc; preview_urls false; deployed version 4b1bf2b8. Settings has "Check connections"
(POST /api/check: Anthropic token count, Pushover validate, IBKR read; costs nothing). Next: owner signs in on
the phone, runs Check connections + test alert, then a first small real scan during market hours.

**2026-12-14 late:** owner signed in on the phone (Access policy had to be attached to the trade-pilot app) and
added the app to the Home Screen. Pushover failed at first: the "Trade Pilot" Pushover application had never been
created; owner created it and stored its token. Check connections: all green (Anthropic, Pushover, IBKR, Access).
Next: first real scan on the next trading day after 9:45 ET — small budget, Low risk, Stocks/ETFs, Intraday.

**First live session 2026-12-15 (reviewed from the app's records):** 7 scans, US$4.76 of AI, no orders sent, no errors.
4 "no trade", 3 approved plans (DIS twice, AMZN) cancelled at their invalidation level before entry. SPY fell ~700 to
692 and Low risk is long only, so staying out was right. Fixed and deployed the same day (version e13aa313), without
loosening loss or reward:risk limits:
1. Approve rechecks the live price and refuses out-of-date plans (`staleReason`); it no longer extends expired ones.
2. Entry width: `widenMaxEntry` (up to 0.15 ATR, only while reward:risk and budget hold), price bands aligned to it,
   prompt asks for the same, armed plans checked every 30 s instead of 60 s.
3. Stocks-only scans skip names dearer than the budget. Option ideas show no size until a contract is attached.
4. Free `/api/precheck` before every scan: warns on Low risk in a weak market, tiny option budgets, closed market.
NOT yet exercised: a paid scan on the new code, a go-ahead, a real order. The seven-scan day is no evidence of an edge.
Local run needs `ACCESS_AUD=""` in .dev.vars (set) to skip sign-in. Right after a deploy the Desk can run old code for
a few seconds (RPC "does not implement"). Records can be read from the signed-in app in the browser pane.

**Admin tab + learning loop (built and DEPLOYED 2026-12-15, version 1caec5f0):**
Admin (#/admin): journal, P&L and costs by day / week / month / YTD / custom (New York days; P&L on the closing day, costs
on the day spent). `costs` table = every scan (failed ones too), review, learning run, IBKR commission
(/iserver/account/trades, matched by order_ref "tp-<trade>-", only 7 days back, so it is synced after each close).
Learning: 10 min after each close every shortlisted idea, approved or not, is replayed on 5-min bars with the live
entry rules (`src/learning.ts`), then Claude rewrites at most 6 lessons; track record + lessons go into the next
shortlist prompt. It can't change loss limits, reward:risk or confirmations. Same stock/day/direction counts once;
under 10 cases = "too early". Replays of the 12-15 DIS/AMZN plans matched what happened live (cancelled).
Plans now show risk and gain at the worst allowed fill (`maxEntry`), not at the ideal entry.
Fees and scan cost are large against small trades; raised with the owner.

First REAL trade, 2026-12-15: short 8 NKE filled 33.565 (12:50 ET), stopped out 33.935 (about 15:05 ET), P&L -US$2.96 before
commissions. Entry, bracket, stop fill and target cancellation all worked live at IBKR.
Admin tab + learning deployed 2026-12-15 about 15:30 ET, after the owner confirmed the app was idle.
Still to check: /api/report and /api/learning in the live app; the first AI lessons call is untested.

**Option path review, 2026-12-15 (fixed the same day, see below).** Works on live data: contract choice (NKE, BAC), sizing, real-account
order previews; a BUY option bracket was accepted and cancelled on PAPER. No real option trade yet. Found by reading the code, to fix
BEFORE the first one: (1) `review()` gets the option premium as fill/stop but the stock's target and price, so its advice can be
wrong; (2) `closePosition` cancels stop+target, then sends one limit at the bid; if it doesn't fill nothing reprices or alerts;
(3) `place()` doesn't recheck the stock price against maxEntry/stop for options; (4) the option stop is premium-only, nothing acts when
the stock itself breaks `plan.stop`. IBKR refused a ~US$1,465 SPY call preview (account equity must stay above CAD 2,500).
Early exit: exit signals (each minute) and Claude reviews (every 30 min) only ASK; only the IBKR stop acts alone. NKE: no exit ask came
before the stop; its VWAP signal was reached only as the stop was hit.

**Option fixes, 2026-12-15 (all four above; owner chose "fix them", NOT the automatic early exit).** `closePosition`: refuses before
cancelling anything if the market is closed or there is no bid; waits for IBKR to confirm stop+target are cancelled; then sells;
`watchClose` moves an option's limit to the bid every ~15 s and alerts after 2 min; `reprotect` puts a new stop in after a failed close.
`entryBlock` rechecks the stock at go-ahead; `stockStopBroken` asks (never closes by itself) when the stock breaks the plan's stop;
`reviewPrompt` separates stock and option prices. Tested end to end on PAPER with a BAC call (buy, ask, keep, cancelled close, repriced
close); the AI review wording only in unit tests. Paper has no live quotes: the test used a local relay (market data GETs to the real
login, all else to /paper) and `wrangler dev --env-file` (.dev.vars beats --var).
Option fixes DEPLOYED 2026-12-15 16:21 ET (version 0191c986), after the 16:10 learning review window. Still to check in the signed-in app:
the first learning review's result, Admin numbers for the day (P&L -2.96, commissions 2.01). First real option trade: one contract.

**"No trades" review, 2026-12-17 (read from the live app).** 12-16/17: 8 scans in a row ended "no trade" at US$300-500, then the ninth
(c1f1de1e) gave PLTR: long 2 @ 191.28, stop 186.30, target 202.80, held to 12-22 15:50 at the latest; both exits confirmed at IBKR.
Connections, scans and AI calls all worked. Causes (all fixed later that day, see below):
1. Budget: fees ~US$2 round trip against the lesson "fees under 0.25R" make US$300 Medium (US$12 loss cap) nearly untradable; the
   free precheck doesn't say so before a paid scan.
2. Learning bug: `replayPlan` divides by |entry - stop| but may enter as far as maxEntry, so a normal stop shows as about -1.7R. The AI
   took that as slippage and shrinks size again, although `sizePlan` already sizes from maxEntry (double counting).
3. Scan slots: ATR is checked only AFTER picking 26 names; all 14 "mover" slots went to names over the 6% ATR limit (leveraged ETFs,
   small caps), while AMZN, PANW, SHOP, UBER, BAC, AAPL were never charted.
4. `kpisFor(...).catch(() => undefined)` hides IBKR 429s: names vanish silently (1 candidate at 12:14 ET, 7 at 12:16; likely cause).
5. `moodOf` is mostly the daily trend, so it said "risk-off" all day with SPY +2.7%; right for 1-5 days, misleading for intraday.
Chart: a failed first load left the error on screen for good; now a note plus retry every 10 s (tested locally).
Don't run heavy probes against the live gateway while the owner is scanning or in a trade: mine caused 429s at 12:24 ET.

**Fixes for the five causes, 2026-12-17 (owner: "Yes, fix and deploy"). No loss limit, reward:risk or confirmation changed.**
1. `requestWarnings` warns before a paid stock scan when ~US$2 of fees would pass a quarter of a typical risk (Medium intraday: under US$550).
2. R is now measured from maxEntry to the stop (`inR`); `restateResults` corrects stored outcomes once (kv `rFromMaxEntry`), clears the old
   lessons (kept in kv `lessonsBeforeRFix`) and queues every case for the next 16:10 review. Prompts say size is already safe.
3. `scanMarket` checks fit before giving a place: `clearlyWild` uses IBKR's quoted yearly volatility (ATR% is about HV/15), then daily charts;
   up to 8 movers, 20 names in all. Daily charts are reused within the day (`dailyToday`).
4. `historySlot`: at most 3 history requests at once, 300 ms apart, one retry; names still lost are listed in the trade's log (`missed`).
   IBKR still answers 429 when two scans run back to back (shared login), so a few names can be lost then.
5. `market.session` (rising/mixed/falling today) next to `mood` (longer trend); for intraday the prompt puts today first.
Not changed: `ruleScore` still leans on the daily trend, so on a rebound day it tags strong names "short"; Claude may disagree.
DEPLOYED 2026-12-17 12:39 ET (version ec444958) with PLTR open; stop/target and monitoring confirmed afterwards. Restated record: 9 cases, 2 won, average -0.78R after fees (was -1.35R). Not yet seen: a paid scan on the new code, and the 16:10 review.
