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
