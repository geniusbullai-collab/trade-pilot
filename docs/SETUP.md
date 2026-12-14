# Trade Pilot: one-time setup, step by step

Do the four tasks in this order. Never paste a key or secret into the Claude chat; only the AUD tag in task 4 is
safe to share.

## Task 1: GitHub repo (2 minutes)
1. On the computer, open https://github.com/new, signed in as **geniusbullai-collab**.
2. Owner: geniusbullai-collab. Repository name: `trade-pilot`.
3. Choose **Private**.
4. Leave "Add a README", ".gitignore" and "license" all OFF (the repo must be empty).
5. Click **Create repository**. Tell Claude "repo created"; Claude pushes the code.

## Task 2: Anthropic API key (5 minutes)
1. Open https://console.anthropic.com and sign in (the account you pay for API use with).
2. Credits: Settings → Billing. If the balance is low, buy credits (US$25 is plenty to start; one scan costs
   about US$0.50–1.50, each 30-minute review of an open trade about US$0.05).
3. Spend cap (recommended): Settings → Limits → set a monthly limit, e.g. US$50.
4. Settings → API keys → **Create Key**. Name `trade-pilot`, workspace Default → Create.
5. Click **Copy** (the key starts with `sk-ant-` and is shown only once). Don't paste it anywhere else.
6. Run in Terminal (or the Run button in the Claude chat):
   `cd ~/Trade-Pilot && pbpaste | npx wrangler secret put ANTHROPIC_API_KEY`
   It should end with "✨ Success! Uploaded secret ANTHROPIC_API_KEY".
7. Copy any other text afterwards so the key leaves the clipboard.

## Task 3: Pushover alerts (5 minutes)
Same Pushover account and phone app as Genius Bull; Trade Pilot gets its own application token.
1. Open https://pushover.net and log in.
2. Scroll to **Your Applications** → **Create an Application/API Token**.
3. Name `Trade Pilot`, Type Application, Description "AI trade desk", URL
   https://trade-pilot.genius-bull.workers.dev. Icon (optional): upload `~/Trade-Pilot/public/icon-512.png`.
4. Tick the terms box → **Create Application**.
5. On the page that opens, copy **API Token/Key** (30 characters), then run:
   `cd ~/Trade-Pilot && pbpaste | npx wrangler secret put PUSHOVER_TOKEN`
6. Go back to the pushover.net home page; at the top right copy **Your User Key**, then run:
   `cd ~/Trade-Pilot && pbpaste | npx wrangler secret put PUSHOVER_USER`

## Task 4: Google sign-in (15 minutes)

### 4a. Google: create the sign-in client
1. Open https://console.cloud.google.com signed in as **geniusbull.ai@gmail.com**.
2. Top bar → project picker → **New project** → name `Trade Pilot` → Create. Make sure it's selected.
3. Menu ☰ → **APIs & Services** → **OAuth consent screen** (may show as "Google Auth Platform") →
   **Get started**:
   - App name `Trade Pilot`, user support email geniusbull.ai@gmail.com → Next
   - Audience: **External** → Next
   - Contact email geniusbull.ai@gmail.com → Next → agree → **Create**
4. **Audience** (left menu) → Test users → **Add users** → geniusbull.ai@gmail.com → Save.
5. **Clients** (left menu; older screens: Credentials → Create credentials → OAuth client ID) → **Create client**:
   - Application type: **Web application**, name `Cloudflare Access`
   - Authorized JavaScript origins → Add URI: `https://jolly-surf-c593.cloudflareaccess.com`
   - Authorized redirect URIs → Add URI: `https://jolly-surf-c593.cloudflareaccess.com/cdn-cgi/access/callback`
   - **Create**
6. A box shows **Client ID** and **Client secret**. Keep it open (or Download JSON) for 4b.

### 4b. Cloudflare: add Google as a login method
1. Open https://dash.cloudflare.com (login roab81@me.com), account **Genius Bull**.
2. Left menu → **Zero Trust**.
3. **Settings → Authentication → Login methods → Add new** (newer screens: Integrations → Identity providers →
   Add an identity provider) → **Google**.
4. Name `Google`. App ID = the Google **Client ID**; Client secret = the Google **Client secret** → **Save**.
5. Next to Google in the list click **Test** → sign in as geniusbull.ai@gmail.com → it should say
   "Your connection works!". Close that tab.

### 4c. Cloudflare: protect Trade Pilot with that login
1. Back in the main dashboard: **Workers & Pages** (may be under Compute) → **trade-pilot** →
   **Settings** → **Domains & Routes**.
2. On the `trade-pilot.genius-bull.workers.dev` row, choose **Enable Cloudflare Access** → confirm.
3. Click **Manage Cloudflare Access** (opens the Access application in Zero Trust).
4. **Policies** tab → edit the policy that's there (or Add a policy):
   - Policy name `Only me`, Action **Allow**
   - Include → Selector **Emails** → `geniusbull.ai@gmail.com`; remove any other Include rows → Save.
5. **Login methods** tab: turn OFF "Accept all available identity providers", tick **Google** only, turn ON
   **Instant Auth** → Save.
6. **Session duration**: 1 month → Save.
7. **Overview** (or Basic information) → copy the **Application Audience (AUD) Tag** (64 letters/numbers) and
   send it to Claude in the chat. Claude sets it and deploys; until then the app stays locked.

## After setup: on the phone
1. iPhone Safari → https://trade-pilot.genius-bull.workers.dev → Continue with Google → geniusbull.ai@gmail.com.
2. Share → **Add to Home Screen** → Add.
3. In the app: Settings → **Send a test alert** (the Pushover app should ring).
4. Every trading day the IBKR gateway logs in at 9:00 am ET: approve the newest IBKR Mobile request within
   3 minutes. Don't log in to IBKR's website or app with the main username while trading: it logs the gateway out.
