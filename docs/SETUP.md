# Trade Pilot setup (one time)

## 1. Google sign-in (Cloudflare Access)
1. Google Cloud console (signed in as geniusbull.ai@gmail.com) → APIs & Services → OAuth consent screen: External,
   app name "Trade Pilot", your email; add yourself as a test user. Then Credentials → Create credentials →
   OAuth client ID → Web application. Authorized JavaScript origin: `https://jolly-surf-c593.cloudflareaccess.com`.
   Authorized redirect URI: `https://jolly-surf-c593.cloudflareaccess.com/cdn-cgi/access/callback`. Keep the
   Client ID and Client secret on screen.
2. Cloudflare dashboard → Zero Trust → Settings → Authentication → Login methods → Add new → Google. Paste the
   Client ID and secret, Save, then Test (should say "Your connection works").
3. Cloudflare dashboard → Workers & Pages → trade-pilot → Settings → Domains & Routes → workers.dev →
   Enable Cloudflare Access. Then Manage Cloudflare Access → the application → Policies: one Allow policy,
   Include → Emails → geniusbull.ai@gmail.com. Login methods: Google only. Session duration: 1 month.
4. In that application's Overview, copy the **Application Audience (AUD) Tag** and give it to Claude
   (it is not a secret). Claude sets ACCESS_AUD in wrangler.jsonc and deploys.

## 2. Keys (pasted with Run buttons, never typed into chat)
- Anthropic: console.anthropic.com → API keys → Create key "trade-pilot" (set a monthly spend limit).
  Copy it, then run `cd ~/Trade-Pilot && pbpaste | npx wrangler secret put ANTHROPIC_API_KEY`.
- Pushover: pushover.net → Create an Application "Trade Pilot" → copy its API token, run
  `cd ~/Trade-Pilot && pbpaste | npx wrangler secret put PUSHOVER_TOKEN`. Then copy "Your User Key" from the
  pushover.net home page and run `cd ~/Trade-Pilot && pbpaste | npx wrangler secret put PUSHOVER_USER`.

## 3. On the phone
Open https://trade-pilot.genius-bull.workers.dev in Safari → sign in with Google → Share → Add to Home Screen.
