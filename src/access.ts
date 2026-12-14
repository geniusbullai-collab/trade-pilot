// Sign-in: Cloudflare Access (Google login) sits in front of the app; the Worker also checks Access's signed token
// itself, so a request that somehow skips Access is still refused. Only ALLOWED_EMAIL gets in.

export interface AuthEnv {
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ALLOWED_EMAIL: string;
}

interface Jwk extends JsonWebKey {
  kid: string;
}
let jwks: { at: number; keys: Jwk[] } | null = null;

function b64url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function keys(team: string): Promise<Jwk[]> {
  if (jwks && Date.now() - jwks.at < 3_600_000) return jwks.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  const body = (await res.json()) as { keys: Jwk[] };
  jwks = { at: Date.now(), keys: body.keys };
  return body.keys;
}

export type AuthResult = { ok: true; email: string } | { ok: false; why: string };

export async function authenticate(req: Request, env: AuthEnv): Promise<AuthResult> {
  const url = new URL(req.url);
  if (!env.ACCESS_AUD) {
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return { ok: true, email: "local" };
    return { ok: false, why: "Sign-in isn't set up yet (Cloudflare Access AUD missing)." };
  }
  const token = req.headers.get("Cf-Access-Jwt-Assertion") ?? /CF_Authorization=([^;]+)/.exec(req.headers.get("Cookie") ?? "")?.[1];
  if (!token) return { ok: false, why: "Not signed in." };
  const [h, p, sig] = token.split(".");
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(h))) as { kid: string; alg: string };
    const payload = JSON.parse(new TextDecoder().decode(b64url(p))) as { aud: string | string[]; email?: string; exp: number; iss: string };
    const jwk = (await keys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === header.kid);
    if (!jwk) return { ok: false, why: "Unknown signing key." };
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig), new TextEncoder().encode(`${h}.${p}`));
    if (!valid) return { ok: false, why: "Bad signature." };
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(env.ACCESS_AUD)) return { ok: false, why: "Wrong application." };
    if (payload.exp * 1000 < Date.now()) return { ok: false, why: "Session expired." };
    if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return { ok: false, why: "Wrong issuer." };
    if ((payload.email ?? "").toLowerCase() !== env.ALLOWED_EMAIL.toLowerCase()) return { ok: false, why: `${payload.email} isn't allowed.` };
    return { ok: true, email: payload.email! };
  } catch {
    return { ok: false, why: "Unreadable sign-in token." };
  }
}
