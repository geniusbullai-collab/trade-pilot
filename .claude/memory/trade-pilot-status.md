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
