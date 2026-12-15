// Trade Pilot: the Worker. Serves the phone app and its API; every trade lives in the Desk Durable Object.

import { authenticate } from "./access";
import { Desk, HttpError, type Env } from "./desk";

import type { Period } from "./journal";

export { Desk };

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);

    // Operator check for Claude (key health only, no trading), behind its own secret token.
    if (url.pathname === "/api/ops/check") {
      const tok = req.headers.get("X-Ops-Token") ?? "";
      if (!env.OPS_TOKEN || tok.length !== env.OPS_TOKEN.length || tok !== env.OPS_TOKEN) return json({ error: "Not allowed." }, 403);
      return json(await env.DESK.get(env.DESK.idFromName("desk")).checkKeys());
    }
    const auth = await authenticate(req, env);
    if (!auth.ok) return json({ error: auth.why }, 401);

    const desk = env.DESK.get(env.DESK.idFromName("desk"));
    const body = async <T>() => (req.method === "POST" ? ((await req.json().catch(() => ({}))) as T) : ({} as T));
    const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
    try {
      if (url.pathname === "/api/dev/seed" && auth.email === "local") return json(await desk.seedDemo());
      if (url.pathname === "/api/me") return json({ email: auth.email });
      if (url.pathname === "/api/overview" && req.method === "GET") return json(await desk.overview());
      if (url.pathname === "/api/settings" && req.method === "POST") return json(await desk.settings(await body()));
      if (url.pathname === "/api/test-push" && req.method === "POST") return json(await desk.testPush());
      if (url.pathname === "/api/check" && req.method === "POST") return json(await desk.checkKeys());
      if (url.pathname === "/api/precheck" && req.method === "POST") return json(await desk.precheck(await body()));
      if (url.pathname === "/api/report" && req.method === "GET") {
        const period = url.searchParams.get("period") ?? "day";
        if (!["day", "week", "month", "ytd", "custom"].includes(period)) return json({ error: "Unknown period." }, 400);
        return json(await desk.report({ period: period as Period, from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined }));
      }
      if (url.pathname === "/api/learning" && req.method === "GET") return json(await desk.learning());
      if (url.pathname === "/api/learning" && req.method === "POST") return json(await desk.learn());
      if (url.pathname === "/api/chart" && req.method === "GET") {
        const symbol = (url.searchParams.get("symbol") ?? "").toUpperCase();
        if (!/^[A-Z.]{1,6}$/.test(symbol)) return json({ error: "Bad symbol." }, 400);
        return json(await desk.chart(symbol, url.searchParams.get("tf") ?? "5m"));
      }
      if (url.pathname === "/api/trades" && req.method === "POST") return json(await desk.newTrade(await body()));
      if (parts[1] === "trades" && parts[2] && parts.length === 3 && req.method === "GET") return json(await desk.getTrade(parts[2]));
      if (parts[1] === "trades" && parts[2] && parts[3] === "action" && req.method === "POST") return json(await desk.action(parts[2], await body()));
      return json({ error: "Not found." }, 404);
    } catch (e) {
      const err = e as Error & { status?: number };
      // Errors thrown inside the Durable Object arrive as plain Errors; keep the message.
      const status = e instanceof HttpError ? e.status : err.status ?? (/^(No such|This |There's|Nothing|Unknown|Budget|Pick|A scan|The kill|The market|No stop|The position|The entry)/.test(err.message) ? 409 : 500);
      return json({ error: err.message }, status);
    }
  },
} satisfies ExportedHandler<Env>;
