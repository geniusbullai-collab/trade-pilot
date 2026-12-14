// US stock market hours (NYSE), in New York time.

const HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);
/** Days the market closes at 1:00 pm. */
const EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);

export interface NyClock {
  date: string; // YYYY-MM-DD
  minutes: number; // minutes after midnight, New York
  weekday: number; // 0 = Sunday
}

export function nyClock(now = Date.now()): NyClock {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" })
      .formatToParts(new Date(now))
      .map((p) => [p.type, p.value]),
  );
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute), weekday };
}

export function isTradingDay(c: NyClock): boolean {
  return c.weekday >= 1 && c.weekday <= 5 && !HOLIDAYS.has(c.date);
}

export const OPEN_MIN = 9 * 60 + 30;
export function closeMinutes(c: NyClock): number {
  return EARLY_CLOSE.has(c.date) ? 13 * 60 : 16 * 60;
}

export function marketOpen(now = Date.now()): boolean {
  const c = nyClock(now);
  return isTradingDay(c) && c.minutes >= OPEN_MIN && c.minutes < closeMinutes(c);
}

/** Minutes since today's open (negative before it), and minutes left until the close. */
export function sessionPosition(now = Date.now()): { sinceOpen: number; toClose: number; tradingDay: boolean } {
  const c = nyClock(now);
  return { sinceOpen: c.minutes - OPEN_MIN, toClose: closeMinutes(c) - c.minutes, tradingDay: isTradingDay(c) };
}

export function marketStatusText(now = Date.now()): string {
  const c = nyClock(now);
  if (!isTradingDay(c)) return "Market closed today";
  if (c.minutes < OPEN_MIN) return "Pre-market";
  if (c.minutes >= closeMinutes(c)) return "After hours";
  return "Market open";
}
