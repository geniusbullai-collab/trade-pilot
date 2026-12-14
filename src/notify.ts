// Phone alerts via Pushover (the same alert service Genius Bull uses). A no-op when unconfigured.

export interface Notifier {
  configured: boolean;
  send(title: string, message: string, urgent?: boolean): Promise<boolean>;
}

export function makeNotifier(env: { PUSHOVER_TOKEN?: string; PUSHOVER_USER?: string; APP_URL?: string }): Notifier {
  const token = env.PUSHOVER_TOKEN?.trim();
  const user = env.PUSHOVER_USER?.trim();
  if (!token || !user) return { configured: false, send: async () => false };
  return {
    configured: true,
    async send(title, message, urgent = false) {
      const body = new URLSearchParams({
        token,
        user,
        title,
        message,
        priority: urgent ? "1" : "0",
        sound: urgent ? "siren" : "cashregister",
        ...(env.APP_URL ? { url: env.APP_URL, url_title: "Open Trade Pilot" } : {}),
      });
      try {
        const res = await fetch("https://api.pushover.net/1/messages.json", { method: "POST", body });
        if (!res.ok) console.error(`Pushover rejected the alert (${res.status}): ${await res.text()}`);
        return res.ok;
      } catch (err) {
        console.error("push failed", err);
        return false;
      }
    },
  };
}
