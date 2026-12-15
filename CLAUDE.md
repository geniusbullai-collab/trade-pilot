# Trade Pilot

AI trade desk for US stocks, ETFs and options (Cloudflare Worker + one Durable Object, TypeScript).
Live at https://trade-pilot.genius-bull.workers.dev (Cloudflare account "Genius Bull"), sign-in through
Cloudflare Access with Google, only geniusbull.ai@gmail.com.

A NEW project, separate from Genius Bull. From Genius Bull it reuses only two connections:
- the IBKR Client Portal gateway on DigitalOcean (same URL and gateway token; real login at `/`, paper at `/paper`);
- Pushover phone alerts (Trade Pilot has its own Pushover app token).
Nothing else from Genius Bull (strategies, engine, scoring, app) is used or copied.

## Project memory
Read `.claude/memory/MEMORY.md` first; save memories there (not in ~/.claude/projects/...).

## How it works
New trade (budget, risk, instruments, horizon) → `scanMarket` (IBKR scanners + core list, daily and 5-min KPIs,
rule score) → Claude researches the top 10 on the web → Claude shortlists 5 with full plans (structured output)
→ `sizePlan` checks and sizes every plan → the trader approves one → the Desk checks the entry conditions every 30 s
in market hours → asks "Go ahead?" (push) → on the trader's tap a bracket (entry LMT + STP + take-profit LMT)
goes to IBKR → the Desk watches; exit signals, the time stop and Claude's 30-minute reviews ask the trader before
closing or moving the stop. Stop and target rest at IBKR, so they work without the app.

Files: `src/desk.ts` (state machine, alarms), `src/analysis/*` (indicators, KPIs, scan), `src/ai/analyst.ts`
(Claude: research, shortlist, review), `src/planner.ts` (sizing, option pick), `src/orders.ts` (IBKR bodies),
`src/ibkr/*` (gateway client, market data, orders),
`src/journal.ts` (Admin reports: P&L and costs by period), `src/learning.ts` (replays every idea after the close; lessons feed
the next shortlist, never the loss limits), `public/` (phone app, vanilla JS + lightweight-charts).

## Workflow
- `npm test` and `npm run typecheck` before committing; commit and push to GitHub after every change.
- Deploy: `npx wrangler deploy </dev/null` (deploying interrupts a running scan; avoid while a trade is
  scanning or an order is being sent).
- Secrets (`npx wrangler secret put`): ANTHROPIC_API_KEY, PUSHOVER_TOKEN, PUSHOVER_USER, IBKR_GATEWAY_URL,
  IBKR_GATEWAY_TOKEN, IBKR_ACCOUNT_ID. Never print or commit them. `.dev.vars` (local only) holds the gateway ones.
- `IBKR_MODE` in wrangler.jsonc: "live" (real account) or "paper".
- Local run: `npx wrangler dev` (localhost skips sign-in); `/api/dev/seed` makes a demo plan from live prices.
- Read-only probes: `npx tsx scripts/probe.ts`; paper order-format check: `npx tsx scripts/paper-bracket-check.ts`.
