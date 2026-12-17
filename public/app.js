// Trade Pilot phone app. Plain JavaScript; every piece of text goes through textContent (no HTML injection).
"use strict";

const $app = document.getElementById("app");
const state = { overview: null, trade: null, sel: null, tf: "5m", timers: [], chart: null, chartKey: "" };

// ---------- helpers ----------
function show(...kids) {
  $app.replaceChildren(...kids.flat(3).filter((k) => k !== null && k !== undefined && k !== false));
}
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.setAttribute("style", v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(3)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const svgNS = "http://www.w3.org/2000/svg";
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  kids.forEach((k) => el.append(k));
  return el;
}
const money = (x, d = 0) => (x === undefined || x === null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const px = (x) => (x === undefined || x === null || !isFinite(x) ? "—" : Number(x).toFixed(2));
const pct = (x) => (x === undefined || x === null || !isFinite(x) ? "—" : (x > 0 ? "+" : "") + Number(x).toFixed(2) + "%");
const signCls = (x) => (x > 0 ? "green" : x < 0 ? "red" : "muted");
const timeNY = (iso) => new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const dateNY = (iso) => new Date(iso).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });

function toast(msg, err) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.className = "toast" + (err ? " err" : "");
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), err ? 6000 : 3000);
}

async function api(path, opts = {}) {
  const res = await fetch(path, { method: opts.body ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: "include" });
  if (res.status === 401) {
    const j = await res.json().catch(() => ({}));
    if (/expired|Not signed/i.test(j.error || "")) location.reload();
    throw new Error(j.error || "Not signed in");
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `Request failed (${res.status})`);
  return j;
}

function clearTimers() {
  state.timers.forEach(clearInterval);
  state.timers = [];
}
function every(ms, fn) {
  state.timers.push(setInterval(fn, ms));
}

const STATUS = {
  scanning: ["Scanning", "blue"],
  proposed: ["Plan ready", "violet"],
  no_trade: ["No trade", "muted"],
  armed: ["Watching entry", "blue"],
  entry_ready: ["Go-ahead?", "amber"],
  ordering: ["Sending order", "amber"],
  working: ["Order working", "blue"],
  open: ["In trade", "green"],
  exit_ready: ["Exit?", "amber"],
  closing: ["Closing", "amber"],
  closed: ["Closed", "muted"],
  expired: ["Expired", "muted"],
  cancelled: ["Cancelled", "muted"],
  failed: ["Failed", "red"],
};
const statusPill = (s) => h("span", { class: "pill " + (STATUS[s]?.[1] || "muted") }, STATUS[s]?.[0] || s);

// ---------- router ----------
async function route() {
  clearTimers();
  destroyChart();
  const hash = location.hash || "#/";
  const m = /^#\/trade\/([\w-]+)/.exec(hash);
  const tab = hash === "#/admin" ? "admin" : "trade";
  document.getElementById("tabs").hidden = hash === "#/new" || !!m;
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
  try {
    if (hash === "#/new") await viewNew();
    else if (m) await viewTrade(m[1]);
    else if (tab === "admin") await viewAdmin();
    else await viewHome();
  } catch (e) {
    show(h("div", { class: "card" }, h("h3", {}, "Something went wrong"), h("p", {}, e.message), h("button", { class: "btn", onclick: route }, "Try again")));
  }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);

function setTopbar(ov) {
  const mode = document.getElementById("mode");
  mode.textContent = ov.paper ? "Paper" : "Live";
  mode.className = "pill " + (ov.paper ? "paper" : "live");
  document.getElementById("mkt").textContent = ov.market;
}

// ---------- home ----------
async function viewHome() {
  const draw = async () => {
    const ov = await api("/api/overview");
    state.overview = ov;
    setTopbar(ov);
    const a = ov.account;
    const active = ov.trades.filter((t) => ["scanning", "proposed", "armed", "entry_ready", "ordering", "working", "open", "exit_ready", "closing"].includes(t.status));
    const past = ov.trades.filter((t) => !active.includes(t));
    const closed = past.filter((t) => t.status === "closed");
    const totalPnl = closed.reduce((s, t) => s + (t.pnl || 0), 0);
    const wins = closed.filter((t) => (t.pnl || 0) > 0).length;
    show(
      ov.killSwitch ? h("div", { class: "banner red" }, "Kill switch is ON: no new orders will be sent.") : null,
      !ov.aiConfigured ? h("div", { class: "banner" }, "The AI key isn't set yet, so scans can't run.") : null,
      ov.ibkrError ? h("div", { class: "banner red" }, "IBKR: " + ov.ibkrError) : null,
      h(
        "div",
        { class: "card" },
        h("div", { class: "row" }, h("h3", {}, "IBKR account"), h("span", { class: "small muted" }, h("span", { class: "dot " + (a ? "ok" : "bad") }), " ", a ? a.id : "not connected")),
        a
          ? h(
              "div",
              { class: "grid3" },
              h("div", { class: "stat" }, h("div", { class: "k" }, "Net value"), h("div", { class: "v" }, money(a.netLiqUsd))),
              h("div", { class: "stat" }, h("div", { class: "k" }, "USD cash"), h("div", { class: "v" }, money(a.usdCash))),
              h("div", { class: "stat" }, h("div", { class: "k" }, "Buying power"), h("div", { class: "v" }, money(a.buyingPowerUsd))),
            )
          : h("div", { class: "muted small" }, "Prices and orders need the IBKR gateway to be logged in."),
      ),
      h("div", { class: "section-title" }, "Active"),
      active.length ? active.map(tradeRow) : h("div", { class: "empty" }, "No active trades. Tap New trade to let the AI scan the market."),
      h("div", { class: "section-title" }, "History"),
      closed.length
        ? h(
            "div",
            { class: "card" },
            h(
              "div",
              { class: "grid3" },
              h("div", { class: "stat" }, h("div", { class: "k" }, "Closed trades"), h("div", { class: "v" }, closed.length)),
              h("div", { class: "stat" }, h("div", { class: "k" }, "Win rate"), h("div", { class: "v" }, Math.round((wins / closed.length) * 100) + "%")),
              h("div", { class: "stat" }, h("div", { class: "k" }, "Total P&L"), h("div", { class: "v " + signCls(totalPnl) }, money(totalPnl))),
            ),
          )
        : null,
      past.length ? past.slice(0, 20).map(tradeRow) : h("div", { class: "empty" }, "Nothing yet."),
      settingsCard(ov),
      h("button", { class: "btn primary fab", onclick: () => (location.hash = "#/new") }, "＋  New trade"),
    );
  };
  await draw();
  every(15000, () => draw().catch(() => {}));
}

function tradeRow(t) {
  const title = t.symbol ? `${t.symbol}` : `US$${t.request.budget} · ${t.request.risk}`;
  return h(
    "a",
    { class: "list-item", href: `#/trade/${t.id}` },
    h(
      "div",
      { class: "grow" },
      h("div", { class: "row" }, h("span", { class: "title" }, title, " ", t.direction ? h("span", { class: "badge " + t.direction }, t.direction) : null), statusPill(t.status)),
      h("div", { class: "sub" }, `${dateNY(t.createdAt)} · ${t.note || ""}`),
    ),
    t.pnl !== undefined && t.pnl !== null ? h("div", { class: "num " + signCls(t.pnl), style: "font-weight:800" }, money(t.pnl)) : null,
  );
}

function settingsCard(ov) {
  return h(
    "div",
    { class: "card", style: "margin-top:18px" },
    h("h3", {}, "Settings"),
    h(
      "div",
      { class: "row", style: "margin-bottom:12px" },
      h("div", {}, h("div", { style: "font-weight:700" }, "Kill switch"), h("div", { class: "small muted" }, "Blocks every new order. Open positions keep their IBKR stop and target.")),
      h("button", { class: "switch" + (ov.killSwitch ? " on" : ""), "aria-label": "Kill switch", onclick: async () => {
        await api("/api/settings", { body: { killSwitch: !ov.killSwitch } });
        toast(!ov.killSwitch ? "Kill switch ON" : "Kill switch off");
        route();
      } }, h("i")),
    ),
    h("div", { class: "row small muted" }, h("span", {}, `Phone alerts: ${ov.pushConfigured ? "on" : "not set up"}`), h("span", {}, `AI spend so far: ${money(ov.claudeSpentUsd, 2)}`)),
    ov.pushConfigured ? h("button", { class: "btn ghost", style: "margin-top:8px;min-height:40px", onclick: async () => { await api("/api/test-push", { body: {} }); toast("Test alert sent"); } }, "Send a test alert") : null,
    h("button", { class: "btn ghost", style: "min-height:40px", onclick: async (e) => {
      const out = e.currentTarget.nextElementSibling;
      out.textContent = "Checking…";
      try {
        const r = await api("/api/check", { body: {} });
        out.replaceChildren(...Object.entries(r).map(([k, v]) => h("div", { class: /FAILED|not/.test(v) ? "red" : "green" }, `${/FAILED|not/.test(v) ? "✕" : "✓"} ${k}: ${v}`)));
      } catch (err) {
        out.textContent = err.message;
      }
    } }, "Check connections"),
    h("div", { class: "small" }),
  );
}

// ---------- admin ----------
const PERIODS = [["day", "Day"], ["week", "Week"], ["month", "Month"], ["ytd", "YTD"], ["custom", "Custom"]];
const COST_LABEL = { ai_scan: "AI market scans", ai_review: "AI reviews of open trades", ai_learning: "AI learning reviews", commission: "IBKR commissions" };
const RESULT_LABEL = { target: "would have hit its target", stop: "would have hit its stop", time: "ran to the time stop", cancelled: "cancelled before entry", not_triggered: "never triggered" };
const dayLabel = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const todayNY = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const signed = (x) => (x > 0 ? "+" : "") + money(x, 2);
const admin = { period: "day", from: "", to: "" }; // kept while moving between screens

async function viewAdmin() {
  const body = h("div", {});
  let asked = 0;
  const load = async () => {
    const n = ++asked;
    body.style.opacity = "0.5";
    const q = new URLSearchParams({ period: admin.period, ...(admin.period === "custom" ? { from: admin.from, to: admin.to } : {}) });
    try {
      const r = await api(`/api/report?${q}`);
      if (n === asked) body.replaceChildren(...adminReport(r));
    } catch (e) {
      if (n === asked) body.replaceChildren(h("div", { class: "banner red" }, e.message));
    }
    if (n === asked) body.style.opacity = "";
  };
  const bar = h("div", {});
  const drawBar = () => {
    const date = (key, label) => h("label", {}, h("span", { class: "small muted" }, label), h("input", { type: "date", value: admin[key], max: todayNY(), onchange: (e) => { admin[key] = e.target.value; if (admin.from && admin.to) load(); } }));
    bar.replaceChildren(
      h("div", { class: "periods" }, PERIODS.map(([k, label]) => h("button", { class: admin.period === k ? "on" : "", onclick: () => {
        admin.period = k;
        if (k === "custom" && !admin.from) admin.from = admin.to = todayNY();
        drawBar();
        load();
      } }, label))),
      admin.period === "custom" ? h("div", { class: "dates" }, date("from", "From"), date("to", "To")) : "",
    );
  };
  drawBar();
  const learnBox = h("div", {});
  const drawLearning = async () => {
    const l = await api("/api/learning");
    learnBox.replaceChildren(learningCard(l, drawLearning));
  };
  show(bar, body, learnBox);
  await Promise.all([load(), drawLearning().catch((e) => learnBox.replaceChildren(h("div", { class: "banner red" }, e.message)))]);
  if (!state.overview) api("/api/overview").then((ov) => { state.overview = ov; setTopbar(ov); }).catch(() => {});
}

function adminReport(r) {
  const stat = (k, v, cls = "") => h("div", { class: "stat" }, h("div", { class: "k" }, k), h("div", { class: "v " + cls }, v));
  const span = r.from === r.to ? dayLabel(r.from) : `${dayLabel(r.from)} – ${dayLabel(r.to)}`;
  const total = r.ai + r.commission;
  return [
    h("div", { class: "card" },
      h("div", { class: "row" }, h("h3", {}, "Result after costs"), h("span", { class: "small muted" }, span)),
      h("div", { class: "big " + signCls(r.net) }, signed(r.net)),
      h("div", { class: "grid3", style: "margin-top:10px" }, stat("Trading P&L", signed(r.pnl), signCls(r.pnl)), stat("AI cost", money(r.ai, 2)), stat("Commissions", money(r.commission, 2))),
      r.commissionError ? h("div", { class: "small amber", style: "margin-top:8px" }, `Commissions may be incomplete: ${r.commissionError}`) : null,
    ),
    r.byDay.length > 1 ? dailyCard(r.byDay) : null,
    h("div", { class: "card" },
      h("h3", {}, "Activity"),
      h("div", { class: "grid3" }, stat("Scans", r.scans), stat("Plans approved", r.approved), stat("Orders sent", r.ordered)),
      h("div", { class: "grid3", style: "margin-top:10px" }, stat("Closed trades", r.closed), stat("Win rate", r.winRate === null ? "—" : r.winRate + "%"), stat("Avg win / loss", r.closed ? `${money(r.avgWin ?? 0, 2)} / ${money(r.avgLoss ?? 0, 2)}` : "—")),
    ),
    h("div", { class: "card" },
      h("div", { class: "row" }, h("h3", {}, "Costs"), h("b", { class: "num" }, money(total, 2))),
      r.costs.map((c) => h("div", { class: "cost" }, h("div", { class: "row small" }, h("span", {}, `${COST_LABEL[c.kind]} (${c.count})`), h("b", { class: "num" }, money(c.usd, 2))), h("div", { class: "meter" }, h("i", { style: `width:${total ? (c.usd / total) * 100 : 0}%` })))),
      r.costLines.length ? h("details", { style: "margin-top:10px" }, h("summary", {}, `Every charge (${r.costLines.length})`), h("ul", { class: "timeline" }, r.costLines.map((c) => h("li", { class: "charge" }, h("span", { class: "t" }, `${dateNY(c.at)} ${timeNY(c.at)}`), h("span", {}, c.detail), h("b", { class: "num" }, money(c.usd, 2)))))) : null,
      h("div", { class: "small muted", style: "margin-top:10px" }, "AI cost is worked out from tokens at list price; your Anthropic invoice is the exact figure. Hosting and data subscriptions aren't included."),
    ),
    h("div", { class: "section-title" }, `Journal · ${r.journalTotal}`),
    r.journal.length ? r.journal.map(journalRow) : h("div", { class: "empty" }, "No scans or trades in this period."),
    r.journalTotal > r.journal.length ? h("div", { class: "small muted", style: "text-align:center" }, `Showing the latest ${r.journal.length}. Pick a shorter period to see the rest; the totals cover everything.`) : null,
  ].flat().filter(Boolean);
}

/** Net result per day: one bar up or down from zero; tap or hover a day for its numbers. */
function dailyCard(days) {
  const W = 340, H = 130, pad = 6;
  const hi = Math.max(0, ...days.map((d) => d.net)), lo = Math.min(0, ...days.map((d) => d.net));
  const y = (v) => pad + ((hi - v) / (hi - lo || 1)) * (H - 2 * pad);
  const slot = W / days.length, bw = Math.min(24, Math.max(1, slot - 2));
  const info = h("div", { class: "small num", style: "min-height:40px" });
  const pick = (i) => {
    const d = days[i];
    info.replaceChildren(h("b", {}, `${dayLabel(d.date)}: ${signed(d.net)}`), h("div", { class: "muted" }, `P&L ${signed(d.pnl)} · AI ${money(d.ai, 2)} · commissions ${money(d.commission, 2)}`));
    bars.forEach((b, j) => b.setAttribute("opacity", j === i ? 1 : 0.5));
  };
  const bars = days.map((d, i) => {
    const x = i * slot + (slot - bw) / 2, z = y(0), e = y(d.net), len = Math.abs(e - z), r = Math.min(4, bw / 2, len), s = d.net >= 0 ? -1 : 1;
    return svg("path", { d: `M${x},${z}V${z + s * (len - r)}Q${x},${z + s * len} ${x + r},${z + s * len}H${x + bw - r}Q${x + bw},${z + s * len} ${x + bw},${z + s * (len - r)}V${z}Z`, fill: d.net >= 0 ? "var(--green)" : "var(--red)" });
  });
  const hits = days.map((d, i) => {
    const hit = svg("rect", { x: i * slot, y: 0, width: slot, height: H, fill: "transparent" });
    hit.addEventListener("pointerenter", () => pick(i));
    hit.addEventListener("click", () => pick(i));
    return hit;
  });
  const plot = svg("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": `Result after costs per day, from ${money(lo, 2)} to ${money(hi, 2)}` }, svg("line", { x1: 0, x2: W, y1: y(0), y2: y(0), stroke: "var(--line)" }), ...bars, ...hits);
  pick(days.length - 1);
  return h("div", { class: "card" }, h("h3", {}, "After costs, by day"), info, plot,
    h("div", { class: "row small muted" }, h("span", {}, dayLabel(days[0].date)), h("span", {}, dayLabel(days[days.length - 1].date))),
    h("details", { style: "margin-top:8px" }, h("summary", {}, "Show as a table"), h("table", { class: "tbl" }, h("tr", {}, ["Day", "P&L", "AI", "Fees", "Net"].map((x) => h("th", {}, x))), days.slice().reverse().map((d) => h("tr", {}, h("td", {}, dayLabel(d.date)), h("td", {}, signed(d.pnl)), h("td", {}, money(d.ai, 2)), h("td", {}, money(d.commission, 2)), h("td", {}, h("b", {}, signed(d.net))))))));
}

function journalRow(t) {
  const q = t.request;
  return h("details", { class: "journal" },
    h("summary", {},
      h("div", { class: "row" }, h("span", { class: "title" }, t.symbol || "Scan", " ", t.direction ? h("span", { class: "badge " + t.direction }, t.direction) : null), h("span", { style: "display:flex;gap:8px;align-items:center" }, t.status === "closed" ? h("b", { class: "num " + signCls(t.pnl) }, signed(t.pnl)) : null, statusPill(t.status))),
      h("div", { class: "small muted" }, `${dateNY(t.createdAt)} ${timeNY(t.createdAt)} · ${money(q.budget)} · ${q.risk} risk · cost ${money(t.ai + t.commission, 2)}`),
    ),
    h("div", { class: "text-block small" },
      t.setup ? [h("div", { class: "k" }, t.approved ? "Setup" : "Best idea"), h("p", {}, t.setup)] : null,
      t.fill ? [h("div", { class: "k" }, "Fills"), h("p", {}, `${t.quantity} at ${px(t.fill)}${t.exitFill ? `, out at ${px(t.exitFill)}` : ""}`)] : null,
      t.pickReason ? [h("div", { class: "k" }, "Why"), h("p", {}, t.pickReason)] : null,
      t.replays.length ? [h("div", { class: "k" }, "What the ideas would have done"), t.replays.map((o) => h("p", {}, h("b", {}, o.symbol), o.picked ? " (pick) " : " ", RESULT_LABEL[o.result], o.netR === null ? "" : `, ${o.netR > 0 ? "+" : ""}${o.netR}R after fees`))] : null,
      t.aiNotes.length ? [h("div", { class: "k" }, "AI notes"), t.aiNotes.map((n) => h("p", {}, `${timeNY(n.at)} ${n.text}`))] : null,
      h("div", { class: "k" }, "Log"),
      h("ul", { class: "timeline" }, t.events.map((e) => h("li", {}, h("span", { class: "t" }, timeNY(e.at)), h("span", { class: e.kind }, e.text)))),
      h("a", { class: "btn ghost", style: "min-height:40px;margin-top:8px", href: `#/trade/${t.id}` }, "Open this trade"),
    ),
  );
}

function learningCard(l, redraw) {
  const rec = l.record, v = l.review;
  const strength = { "too early": "Too early to trust", early: "Early signs only", useful: "Enough to be useful" }[l.evidence];
  const line = (g) => h("tr", {}, h("td", {}, g.label), h("td", {}, g.n), h("td", {}, `${Math.round((g.wins / g.n) * 100)}%`), h("td", { class: signCls(g.avgR) }, `${g.avgR > 0 ? "+" : ""}${g.avgR}R`));
  return h("div", { class: "card", style: "margin-top:18px" },
    h("div", { class: "row" }, h("h3", {}, "Learning"), h("button", { class: "switch go" + (l.on ? " on" : ""), "aria-label": "Use past results in new scans", onclick: async () => {
      await api("/api/settings", { body: { learningOn: !l.on } }).then(redraw).catch((e) => toast(e.message, true));
    } }, h("i"))),
    h("div", { class: "small muted" }, l.on ? "After each close the app replays every idea, including those you skipped, and the AI updates its lessons. New scans use them." : "Off: new scans don't use past results."),
    l.error ? h("div", { class: "banner red", style: "margin-top:10px" }, `The last review failed: ${l.error}`) : null,
    rec.all.n
      ? [h("div", { class: "grid3", style: "margin-top:12px" }, [["Independent cases", rec.all.n, ""], ["Won", Math.round((rec.all.wins / rec.all.n) * 100) + "%", ""], ["Average", `${rec.all.avgR > 0 ? "+" : ""}${rec.all.avgR}R`, signCls(rec.all.avgR)]].map(([k, x, c]) => h("div", { class: "stat" }, h("div", { class: "k" }, k), h("div", { class: "v " + c }, x)))),
        h("div", { class: "small amber", style: "margin-top:6px" }, `${strength}. These are replays, not real trades. 1R is the planned risk; results are after fees.`)]
      : h("div", { class: "small", style: "margin-top:10px" }, rec.ideas ? `${rec.ideas} ideas checked; none would have been entered, so there is no win rate yet.` : `No results yet. Next review: ${dateNY(l.next)}, ${timeNY(l.next)} ET.`),
    v ? h("div", { class: "text-block small" }, h("div", { class: "k" }, `Last review · ${dateNY(v.at)}`), h("p", {}, v.summary),
      v.lessons.length ? [h("div", { class: "k" }, "Lessons now in use"), v.lessons.map((x) => h("p", {}, h("b", {}, x.text), " ", h("span", { class: "muted" }, x.why)))] : null,
      v.suggestions.length ? [h("div", { class: "k" }, "Suggestions for you"), v.suggestions.map((x) => h("p", {}, x))] : null) : null,
    rec.groups.length ? h("details", { style: "margin-top:10px" }, h("summary", {}, "Results by type"), h("table", { class: "tbl" }, h("tr", {}, ["", "Cases", "Won", "Avg"].map((x) => h("th", {}, x))), rec.groups.map(line))) : null,
    h("button", { class: "btn ghost", style: "min-height:40px;margin-top:10px", onclick: async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      b.textContent = "Reviewing… (up to 2 minutes)";
      try {
        const r = await api("/api/learning", { body: {} });
        toast(r.decided ? `${r.decided} new results reviewed` : "No new results to review");
      } catch (err) {
        toast(err.message, true);
      }
      redraw().catch(() => {});
    } }, "Review results now"),
  );
}

// ---------- new trade ----------
const RISKS = {
  low: { label: "Low", loss: 2, rr: 2, note: "ETFs & mega caps, long only" },
  medium: { label: "Medium", loss: 4, rr: 1.8, note: "Liquid stocks, long or short" },
  high: { label: "High", loss: 7, rr: 1.5, note: "Movers & momentum" },
};
async function viewNew() {
  const ov = state.overview || (await api("/api/overview"));
  setTopbar(ov);
  const form = { budget: Math.min(2000, Math.floor(ov.account?.usdCash || 1000) || 1000), risk: "medium", instruments: "stocks", horizon: "intraday" };
  let warn = null; // result of the free pre-scan check, when it has something to say
  const avail = ov.account ? Math.max(0, Math.floor(ov.account.netLiqUsd)) : 0;
  const draw = () => {
    const r = RISKS[form.risk];
    const seg = (key, opts, cols) =>
      h("div", { class: `seg c${cols}` }, opts.map(([v, label, sub]) => h("button", { class: (form[key] === v ? "on " : "") + (key === "risk" ? "r-" + v : ""), onclick: () => { form[key] = v; warn = null; draw(); } }, h("b", {}, label), sub ? h("small", {}, sub) : null)));
    const input = h("input", { type: "number", inputmode: "decimal", min: "100", step: "50", value: form.budget, oninput: (e) => { form.budget = Number(e.target.value) || 0; sum.textContent = summary(); }, onchange: () => { if (warn) { warn = null; draw(); } } });
    const summary = () => `Most this trade can lose: ${money((form.budget * r.loss) / 100)} (${r.loss}% of budget). Needs at least ${r.rr}× reward for the risk.`;
    const sum = h("div", { class: "summary-box" }, summary());
    show(
      h("div", { class: "row", style: "margin:4px 4px 14px" }, h("a", { href: "#/", class: "muted" }, "‹ Back"), h("b", {}, "New trade"), h("span", { style: "width:40px" })),
      h(
        "div",
        { class: "card" },
        h("div", { class: "field" }, h("label", {}, "Budget for this trade (US$)"), h("div", { class: "money" }, h("span", {}, "$"), input), h("div", { class: "chips" }, [500, 1000, 2000, 5000].map((v) => h("button", { class: "chip", onclick: () => { form.budget = v; warn = null; draw(); } }, money(v))), avail ? h("span", { class: "chip muted" }, `Account ${money(avail)}`) : null)),
        h("div", { class: "field" }, h("label", {}, "Risk level"), seg("risk", Object.entries(RISKS).map(([k, v]) => [k, v.label, `max loss ${v.loss}%`]), 3), h("div", { class: "small muted", style: "margin-top:6px" }, r.note)),
        h("div", { class: "field" }, h("label", {}, "Instruments"), seg("instruments", [["stocks", "Stocks/ETFs"], ["options", "Options"], ["both", "Both"]], 3)),
        h("div", { class: "field" }, h("label", {}, "Holding time"), seg("horizon", [["intraday", "Intraday", "flat by the close"], ["swing", "1–5 days", "swing"]], 2)),
        sum,
      ),
      h("div", { class: "small muted", style: "margin:0 6px 14px" }, "The AI scans the market, shortlists 5 trades and picks one with a full plan. Nothing is ordered until you approve the plan and then confirm the entry."),
      warn ? h("div", { class: "banner" }, h("b", {}, "Before you pay for a scan"), ...warn.warnings.map((w) => h("div", { style: "margin-top:6px" }, w)), warn.market ? h("div", { class: "small muted", style: "margin-top:6px" }, warn.market) : null) : null,
      h("button", { class: "btn primary fab", onclick: start }, warn ? "Scan anyway (about $0.70)" : "Scan the market"),
    );
  };
  async function start(e) {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      if (!warn) {
        btn.textContent = "Checking the market (free)…";
        const r = await api("/api/precheck", { body: form }).catch((err) => ({ warnings: [`The free check failed: ${err.message}`] }));
        if (r.warnings.length) {
          warn = r;
          draw();
          return;
        }
      }
      const t = await api("/api/trades", { body: form });
      location.hash = `#/trade/${t.id}`;
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.textContent = "Scan the market";
    }
  }
  draw();
}

// ---------- trade ----------
async function viewTrade(id) {
  let lastStatus = null;
  const draw = async () => {
    const t = await api(`/api/trades/${id}`);
    const changed = t.status !== lastStatus;
    lastStatus = t.status;
    state.trade = t;
    if (state.sel === null || state.sel >= (t.shortlist || []).length || changed) state.sel = t.plan ? t.pick : t.pick ?? 0;
    renderTrade(t);
    return t;
  };
  const t = await draw();
  if (state.overview) setTopbar(state.overview);
  else api("/api/overview").then((ov) => { state.overview = ov; setTopbar(ov); }).catch(() => {});
  every(60000, () => state.chartReload && state.chartReload());
  every(t.status === "scanning" ? 2500 : 8000, async () => {
    // Don't redraw a proposal while it's being read; only live states refresh.
    const cur = state.trade;
    if (cur && ["proposed", "no_trade", "closed", "expired", "cancelled", "failed"].includes(cur.status)) return;
    await draw().catch(() => {});
  });
}

function renderTrade(t) {
  const back = h("div", { style: "margin:4px 4px 12px" }, h("div", { class: "row" }, h("a", { href: "#/", class: "muted", style: "white-space:nowrap" }, "‹ Home"), statusPill(t.status)), h("div", { class: "small muted", style: "text-align:right;margin-top:2px" }, `Budget US$${t.request.budget} · ${t.request.risk} risk · ${t.request.horizon === "intraday" ? "intraday" : "1–5 days"} · ${t.request.instruments}`));
  if (t.status === "scanning" || (t.status === "failed" && !t.shortlist)) return show(back, scanView(t));
  if (t.status === "proposed" || (t.status === "no_trade" && t.shortlist)) return show(back, ...proposalView(t));
  if (t.status === "no_trade") return show(back, t.market ? marketCard(t.market) : null, h("div", { class: "card" }, h("h3", {}, "No trade"), h("p", {}, t.progress.note)), h("button", { class: "btn primary", onclick: () => rescan(t) }, "Scan again"));
  return show(back, ...liveView(t));
}

function scanView(t) {
  const step = t.progress.step;
  return h(
    "div",
    { class: "card" },
    h("h3", {}, t.status === "failed" ? "Scan failed" : "AI is working"),
    h("ul", { class: "steps" }, t.progress.steps.map((s, i) => h("li", { class: i < step ? "done" : i === step && t.status === "scanning" ? "now" : "" }, h("span", { class: "n" }, i < step ? "✓" : i + 1), s))),
    h("div", { class: "radar" }, h("i", { style: `width:${Math.round(((step + 0.5) / t.progress.steps.length) * 100)}%` })),
    h("p", { class: "small " + (t.status === "failed" ? "red" : "muted") }, t.progress.note),
    t.status === "failed" ? h("button", { class: "btn primary", onclick: () => rescan(t) }, "Try again") : h("p", { class: "small muted" }, "This takes 2–4 minutes. You can leave this screen; you'll get an alert when the plan is ready."),
  );
}

async function rescan(t) {
  try {
    const r = await api("/api/precheck", { body: t.request }).catch((err) => ({ warnings: [`The free check failed: ${err.message}`] }));
    if (r.warnings.length && !confirm(`${r.warnings.join("\n\n")}\n\nScan anyway (about $0.70)?`)) return;
    const n = await api("/api/trades", { body: t.request });
    location.hash = `#/trade/${n.id}`;
  } catch (e) {
    toast(e.message, true);
  }
}

function marketCard(m) {
  const moodCls = m.mood === "risk-on" ? "green" : m.mood === "risk-off" ? "red" : "amber";
  const idx = (k) => (k ? h("div", { class: "idx" }, h("div", { class: "row" }, h("span", { class: "s" }, k.symbol), h("span", { class: "t" }, k.trend1d)), h("div", { class: "c " + signCls(k.changePct) }, pct(k.changePct)), h("div", { class: "t" }, `RSI ${k.rsi1d} · ${k.vwapDistPct >= 0 ? "above" : "below"} VWAP`)) : null);
  const maxAbs = Math.max(0.5, ...m.sectors.map((s) => Math.abs(s.changePct)));
  return h(
    "div",
    { class: "card" },
    h("div", { class: "row" }, h("h3", {}, "Market"), h("span", { class: "mood " + moodCls }, "● ", m.session ? `trend ${m.mood} · today ${m.session}` : m.mood)),
    h("div", { class: "grid3" }, idx(m.spy), idx(m.qqq), idx(m.iwm)),
    h(
      "details",
      { style: "margin-top:10px" },
      h("summary", {}, "Sectors & AI brief ▾"),
      h(
        "div",
        { style: "margin-top:8px" },
        m.sectors.map((s) => {
          const w = (Math.abs(s.changePct) / maxAbs) * 50;
          return h("div", { class: "sector" }, h("span", {}, s.name), h("div", { class: "bar" }, h("i", { style: `left:${s.changePct >= 0 ? 50 : 50 - w}%;width:${w}%;background:${s.changePct >= 0 ? "var(--green)" : "var(--red)"}` })), h("span", { class: "num " + signCls(s.changePct), style: "text-align:right" }, pct(s.changePct)));
        }),
        m.brief ? h("p", { class: "small", style: "margin-top:10px" }, m.brief) : null,
        m.headlines?.length ? h("ul", { class: "headlines" }, m.headlines.map((x) => h("li", {}, x))) : null,
      ),
    ),
  );
}

function scoreRing(score) {
  const r = 19;
  const c = 2 * Math.PI * r;
  const col = score >= 70 ? "#22c55e" : score >= 50 ? "#f59e0b" : "#ef4444";
  return h("div", { class: "score" }, svg("svg", { width: 46, height: 46 }, svg("circle", { cx: 23, cy: 23, r, fill: "none", stroke: "#233041", "stroke-width": 4 }), svg("circle", { cx: 23, cy: 23, r, fill: "none", stroke: col, "stroke-width": 4, "stroke-dasharray": `${(c * score) / 100} ${c}`, "stroke-linecap": "round" })), h("b", {}, score));
}

function proposalView(t) {
  const plans = t.shortlist || [];
  const sel = plans[state.sel] || plans[0];
  const out = [];
  if (t.status === "no_trade") out.push(h("div", { class: "banner" }, `AI's verdict: no trade right now. ${t.progress.note}`));
  if (t.market) out.push(marketCard(t.market));
  out.push(h("div", { class: "section-title" }, `Shortlist · ${plans.length}`));
  out.push(
    h(
      "div",
      { class: "shortlist" },
      plans.map((p, i) =>
        h(
          "div",
          { class: "idea" + (i === state.sel ? " sel" : "") + (i === t.pick ? " pick" : "") + (p.problems.length ? " bad" : ""), onclick: () => { state.sel = i; renderTrade(t); } },
          h("div", { class: "row" }, h("div", {}, h("div", { class: "sym" }, p.symbol), h("span", { class: "badge " + p.direction }, p.direction), " ", h("span", { class: "small muted" }, p.instrument)), scoreRing(p.score)),
          h("div", { class: "setup" }, p.setup),
          h("div", { class: "row small" }, h("span", {}, `R:R ${p.rr}`), ...(unsized(p) ? [h("span", { class: "muted" }, "not sized yet")] : [h("span", { class: "red" }, money(-p.maxLoss)), h("span", { class: "green" }, money(p.potentialProfit))])),
          p.problems.length ? h("div", { class: "small red", style: "margin-top:4px" }, "⚠ " + p.problems[0]) : null,
        ),
      ),
    ),
  );
  if (t.pickReason && state.sel === t.pick) out.push(h("div", { class: "card", style: "border-color:var(--violet)" }, h("h3", {}, "Why the AI picked this"), h("div", { class: "small" }, t.pickReason)));
  if (sel) {
    out.push(chartCard(sel, null));
    out.push(planCard(sel));
    out.push(checklistCard("Entry conditions (all must be true)", sel.entryConditions, null, null));
    out.push(checklistCard("Exit warnings (ask you to close early)", sel.exitSignals, null, null));
    out.push(thesisCard(sel));
    if (!sel.problems.length && t.status === "proposed") {
      out.push(h("button", { class: "btn go fab", onclick: (e) => act(t, "approve", e, { index: state.sel }, `Plan approved. Watching ${sel.symbol} for the entry.`) }, `Approve & watch ${sel.symbol}`));
    } else if (t.status === "no_trade" || sel.problems.length) {
      out.push(h("button", { class: "btn primary fab", onclick: () => rescan(t) }, "Scan again"));
    }
    out.push(h("button", { class: "btn ghost", style: "margin-top:4px", onclick: (e) => act(t, "cancel", e, {}, "Discarded").then(() => (location.hash = "#/")) }, "Discard"));
  }
  out.push(h("div", { class: "small muted", style: "text-align:center;margin:10px 0" }, `AI cost of this scan: ${money(t.cost.claudeUsd, 2)}`));
  return out;
}

// An option idea gets its contract and size only when it is the pick or is approved.
const unsized = (p) => p.instrument === "option" && !p.option;

function planCard(p) {
  const opt = p.instrument === "option" && p.option;
  const unit = opt ? "contracts" : "shares";
  const total = p.maxLoss + p.potentialProfit || 1;
  return h(
    "div",
    { class: "card" },
    h("div", { class: "row" }, h("h3", {}, "Trade plan"), h("span", { class: "small muted" }, `valid until ${timeNY(p.validUntil)} ET · out by ${dateNY(p.holdUntil)} ${timeNY(p.holdUntil)}`)),
    h(
      "div",
      { class: "levels" },
      h("div", { class: "level entry" }, h("div", { class: "k" }, p.direction === "long" ? "Buy at" : "Sell short at"), h("div", { class: "v" }, px(p.entry)), h("div", { class: "small muted" }, `chase to ${px(p.maxEntry)}`)),
      h("div", { class: "level qty" }, h("div", { class: "k" }, "Size"), h("div", { class: "v" }, unsized(p) ? "—" : `${p.quantity} ${unit}`), h("div", { class: "small muted" }, unsized(p) ? "contract chosen on approval" : `≈ ${money(p.cost)}`)),
      h("div", { class: "level stop" }, h("div", { class: "k" }, "Stop loss"), h("div", { class: "v" }, px(p.stop)), h("div", { class: "small red" }, unsized(p) ? "" : `risk ${money(p.maxLoss)}`)),
      h("div", { class: "level target" }, h("div", { class: "k" }, "Take profit"), h("div", { class: "v" }, px(p.target)), h("div", { class: "small green" }, unsized(p) ? "" : `gain ${money(p.potentialProfit)}`)),
    ),
    opt ? h("div", { class: "summary-box", style: "margin-top:10px" }, h("b", {}, `Option: ${p.option.label}`), h("div", { class: "small muted" }, `Buy at ~${px(p.option.premium)} (Δ ${p.option.delta}); stop ${px(p.option.stopPremium)}, take profit ${px(p.option.targetPremium)} on the option price. Stock levels above trigger the plan.`)) : null,
    unsized(p) ? null : h("div", { class: "rr" }, h("div", { class: "row small muted", style: "margin-bottom:4px" }, h("span", {}, "Risk"), h("span", {}, `Reward:risk ${p.rr}`), h("span", {}, "Reward")), h("div", { class: "bars" }, h("div", { class: "loss", style: `width:${(p.maxLoss / total) * 100}%` }, money(p.maxLoss)), h("div", { class: "gain", style: `width:${(p.potentialProfit / total) * 100}%` }, money(p.potentialProfit)))),
    h("div", { class: "small muted", style: "margin-top:8px" }, `Plan cancels if price trades ${p.direction === "long" ? "below" : "above"} ${px(p.invalidation)} before entry.`),
    p.problems.length ? h("div", { class: "banner red", style: "margin:10px 0 0" }, p.problems.join(" ")) : null,
  );
}

const KPI_FMT = { price: px, change_pct: pct, vwap_dist_pct: pct, spy_change_pct: pct, spy_vwap_dist_pct: pct, rel_volume: (x) => (isFinite(x) ? x.toFixed(2) + "×" : "—"), ema_trend_5m_pct: (x) => (isFinite(x) ? x.toFixed(3) + "%" : "—"), day_range_pos: (x) => (isFinite(x) ? Math.round(x * 100) + "%" : "—") };
function condText(c) {
  const f = KPI_FMT[c.kpi] || ((x) => (isFinite(x) ? Number(x).toFixed(1) : "—"));
  if (c.op === "between") return `${f(Math.min(c.value, c.value2 ?? c.value))} – ${f(Math.max(c.value, c.value2 ?? c.value))}`;
  return `${c.op === "above" ? ">" : "<"} ${f(c.value)}`;
}
function checklistCard(title, conds, met, values, warn) {
  if (!conds?.length) return null;
  const doneCount = met ? met.filter((x) => x === true).length : null;
  return h(
    "div",
    { class: "card" },
    h("div", { class: "row" }, h("h3", {}, title), met ? h("span", { class: "small " + (warn ? (doneCount ? "amber" : "green") : doneCount === conds.length ? "green" : "muted") }, `${doneCount}/${conds.length}`) : null),
    h(
      "ul",
      { class: "check" },
      conds.map((c, i) => {
        const ok = met ? met[i] : null;
        const f = KPI_FMT[c.kpi] || ((x) => (isFinite(x) ? Number(x).toFixed(1) : "—"));
        const cls = ok === null || ok === undefined ? "" : warn ? (ok ? "warn" : "ok") : ok ? "ok" : "no";
        const sym = ok === null || ok === undefined ? "·" : warn ? (ok ? "!" : "✓") : ok ? "✓" : "✕";
        return h("li", {}, h("span", { class: "ic " + cls }, sym), h("span", { class: "lbl" }, c.label), h("span", { class: "val" }, values ? `now ${f(values[c.kpi])}` : "", h("br"), `need ${condText(c)}`));
      }),
    ),
  );
}

function thesisCard(p) {
  return h(
    "div",
    { class: "card text-block" },
    h("h3", {}, "Analysis"),
    h("div", { class: "k" }, "Thesis"),
    h("p", {}, p.thesis),
    h("div", { class: "k" }, "Market fit"),
    h("p", {}, p.marketFit),
    h("div", { class: "k" }, "Fundamentals & news"),
    h("p", {}, p.fundamentals),
    h("div", { class: "k" }, "Risks"),
    h("ul", { class: "headlines", style: "color:var(--text)" }, p.risks.map((r) => h("li", {}, r))),
  );
}

// ---------- chart ----------
// One chart per screen, kept across the screen's refreshes (rebuilt only when the symbol, timeframe or levels change).
function destroyChart() {
  if (state.chart) {
    try { state.chart.remove(); } catch {}
  }
  state.chart = null;
  state.chartKey = "";
  state.chartEl = null;
  state.chartReload = null;
}
function chartCard(p, t) {
  const o = t?.order;
  const key = [p.symbol, state.tf, p.entry, p.stop, p.target, o?.fill, o?.stop, o?.target].join("|");
  if (state.chartEl && state.chartKey === key) return state.chartEl;
  destroyChart();
  const box = h("div", { class: "chart-wrap" });
  const tfs = h("div", { class: "tf" }, ["5m", "15m", "1d"].map((tf) => h("button", { class: state.tf === tf ? "on" : "", onclick: () => { state.tf = tf; destroyChart(); renderTrade(state.trade); } }, tf.toUpperCase())));
  const card = h("div", { class: "card" }, h("div", { class: "row", style: "margin-bottom:8px" }, h("div", {}, h("span", { class: "sym" }, p.symbol), " ", h("span", { class: "small muted" }, p.name && p.name !== p.symbol ? p.name : "")), tfs), box);
  state.chartEl = card;
  state.chartKey = key;
  requestAnimationFrame(() => drawChart(box, p, t));
  return card;
}
async function drawChart(box, p, t) {
  if (!window.LightweightCharts) return;
  const LC = window.LightweightCharts;
  const chart = LC.createChart(box, {
    autoSize: true,
    layout: { background: { color: "transparent" }, textColor: "#8b98a5", fontSize: 11, attributionLogo: false },
    grid: { vertLines: { color: "rgba(35,48,65,0.4)" }, horzLines: { color: "rgba(35,48,65,0.4)" } },
    rightPriceScale: { borderColor: "#233041" },
    timeScale: { borderColor: "#233041", timeVisible: state.tf !== "1d", secondsVisible: false },
    crosshair: { mode: 0 },
    handleScale: { axisPressedMouseMove: false },
  });
  state.chart = chart;
  const o0 = t?.order;
  const levels = [o0?.fill && !o0.isOption ? o0.fill : p.entry, o0 && !o0.isOption ? o0.stop : p.stop, o0 && !o0.isOption ? o0.target : p.target].filter((x) => isFinite(x) && x > 0);
  const candles = chart.addSeries(LC.CandlestickSeries, {
    upColor: "#22c55e", downColor: "#ef4444", borderVisible: false, wickUpColor: "#22c55e", wickDownColor: "#ef4444",
    // Keep the plan's stop and target in view, not just the candles.
    autoscaleInfoProvider: (orig) => {
      const r = orig();
      if (!r || !levels.length) return r;
      return { priceRange: { minValue: Math.min(r.priceRange.minValue, ...levels), maxValue: Math.max(r.priceRange.maxValue, ...levels) }, margins: r.margins };
    },
  });
  const vol = chart.addSeries(LC.HistogramSeries, { priceScaleId: "", priceFormat: { type: "volume" }, color: "rgba(139,152,165,0.3)" });
  vol.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
  const line = (price, color, title, style = 0) => isFinite(price) && price > 0 && candles.createPriceLine({ price, color, lineWidth: 2, lineStyle: style, axisLabelVisible: true, title });
  const o = t?.order;
  if (o?.fill && !o.isOption) line(o.fill, "#e6edf3", "fill");
  else line(p.entry, "#3b82f6", "entry");
  if (!o?.fill) line(p.maxEntry, "#3b82f6", "max", 2);
  line(o && !o.isOption ? o.stop : p.stop, "#ef4444", "stop");
  line(o && !o.isOption ? o.target : p.target, "#22c55e", "target");
  if (!o?.fill) line(p.invalidation, "#8b98a5", "cancel", 1);
  let first = true;
  const load = async () => {
    const bars = await api(`/api/chart?symbol=${encodeURIComponent(p.symbol)}&tf=${state.tf}`);
    if (state.chart !== chart) return;
    const off = nyOffsetSec(bars.at(-1)?.t || Date.now());
    const data = bars.map((b) => ({ time: Math.floor(b.t / 1000) + off, open: b.o, high: b.h, low: b.l, close: b.c }));
    candles.setData(data);
    vol.setData(bars.map((b) => ({ time: Math.floor(b.t / 1000) + off, value: b.v, color: b.c >= b.o ? "rgba(34,197,94,0.3)" : "rgba(239,68,68,0.3)" })));
    if (first) {
      first = false;
      if (state.tf !== "1d") chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, data.length - 80), to: data.length + 3 });
      else chart.timeScale().fitContent();
    }
  };
  // A failed load (usually IBKR's request limit) shows a note over the chart and tries again; the chart itself stays.
  const note = h("div", { class: "empty chart-note" });
  let retry = 0;
  const reload = async () => {
    clearTimeout(retry);
    try {
      await load();
      note.remove();
    } catch (e) {
      if (state.chart !== chart) return;
      if (first) {
        note.textContent = `Chart data is late, trying again. (${e.message})`;
        box.append(note);
      }
      retry = setTimeout(() => state.chart === chart && reload(), 10000);
    }
  };
  state.chartReload = reload;
  await reload();
}
function nyOffsetSec(ms) {
  const d = new Date(ms);
  const ny = new Date(d.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const utc = new Date(d.toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((ny - utc) / 1000);
}

// ---------- live trade ----------
function liveView(t) {
  const p = t.plan;
  if (!p) return [h("div", { class: "card" }, h("p", {}, t.progress.note || t.status))];
  const out = [];
  const L = t.live;
  const o = t.order;
  const price = L?.kpis.price;

  // hero
  const heroState = {
    armed: "Watching for the entry",
    entry_ready: "Entry conditions met",
    ordering: "Sending the order…",
    working: "Order working at IBKR",
    open: "In the trade",
    exit_ready: "Exit suggested",
    closing: "Closing…",
    closed: "Trade closed",
    expired: "Plan ended",
    cancelled: "Cancelled",
    failed: "Failed",
  }[t.status] || t.status;
  const inPos = ["open", "exit_ready", "closing", "closed"].includes(t.status) && o?.fill;
  out.push(
    h(
      "div",
      { class: "card hero" },
      h("div", { class: "state" }, heroState),
      h("div", { class: "row", style: "justify-content:center;gap:10px;margin-top:6px" }, h("span", { class: "sym" }, p.instrument === "option" && p.option ? p.option.label : p.symbol), h("span", { class: "badge " + p.direction }, p.direction)),
      inPos ? h("div", { class: "big " + signCls(t.pnl) }, money(t.pnl, 2)) : h("div", { class: "big" }, px(price)),
      inPos ? h("div", { class: "small muted" }, `${o.qty} ${o.isOption ? "contracts" : "shares"} from ${px(o.fill)}${o.exitFill ? ` → ${px(o.exitFill)}` : ` · now ${px(o.isOption ? t.optionMark : price)}`}`) : h("div", { class: "small muted" }, L ? `${pct(L.kpis.changePct)} today · updated ${timeNY(L.at)} ET` : "Waiting for the market"),
      progressTrack(t),
    ),
  );

  if (t.ask) out.push(askCard(t));
  if (t.status === "armed" && !L) out.push(h("div", { class: "banner" }, "Checks run every minute while the market is open (9:30–4:00 ET)."));
  out.push(chartCard(p, t));
  if (["armed", "entry_ready", "ordering"].includes(t.status)) out.push(checklistCard("Entry conditions", p.entryConditions, L?.met, L?.values));
  if (["open", "exit_ready", "closing"].includes(t.status)) out.push(checklistCard("Exit warnings", p.exitSignals, L?.exitMet, L?.values, true));
  if (L) out.push(kpiCard(L.kpis));
  if (t.aiNotes?.length) out.push(h("div", { class: "card" }, h("h3", {}, "AI notes"), h("ul", { class: "timeline" }, t.aiNotes.slice().reverse().map((n) => h("li", {}, h("span", { class: "t" }, timeNY(n.at)), h("span", { class: "ai" }, n.text))))));
  out.push(planCard(p));
  out.push(thesisCard(p));
  out.push(
    h(
      "div",
      { class: "card" },
      h("details", {}, h("summary", {}, `Activity log (${t.events.length}) ▾`), h("ul", { class: "timeline", style: "margin-top:8px" }, t.events.slice().reverse().map((e) => h("li", {}, h("span", { class: "t" }, timeNY(e.at)), h("span", { class: e.kind }, e.text))))),
    ),
  );

  // actions
  if (["open"].includes(t.status)) out.push(h("button", { class: "btn danger fab", onclick: (e) => confirmAct(t, "close", e, `Close ${p.symbol} now at market?`, "Closing order sent") }, `Close ${p.symbol} now`));
  if (["armed", "working"].includes(t.status)) out.push(h("button", { class: "btn", onclick: (e) => confirmAct(t, "cancel", e, t.status === "working" ? "Cancel the working entry order?" : "Stop watching this plan?", "Cancelled") }, t.status === "working" ? "Cancel entry order" : "Cancel plan"));
  if (["closed", "expired", "cancelled", "failed"].includes(t.status)) out.push(h("button", { class: "btn primary fab", onclick: () => rescan(t) }, "New scan with the same settings"));
  return out;
}

function progressTrack(t) {
  const p = t.plan;
  const o = t.order;
  const price = t.live?.kpis.price;
  if (!p || !isFinite(price)) return null;
  const stop = o && !o.isOption ? o.stop : p.stop;
  const target = o && !o.isOption ? o.target : p.target;
  const entry = o?.fill && !o.isOption ? o.fill : p.entry;
  const long = p.direction === "long";
  const pos = (x) => {
    const lo = long ? stop : target;
    const hi = long ? target : stop;
    const f = (x - lo) / (hi - lo);
    return Math.max(0, Math.min(100, (long ? f : 1 - f) * 100));
  };
  return h(
    "div",
    { class: "track" },
    h("span", { class: "tick l", style: "left:0%" }, `stop ${px(stop)}`),
    h("span", { class: "tick r", style: "left:100%" }, `target ${px(target)}`),
    h("span", { class: "tick e", style: `left:${pos(entry)}%` }, `${o?.fill ? "fill" : "entry"} ${px(entry)}`),
    h("span", { class: "mark", style: `left:${pos(price)}%` }),
  );
}

function kpiCard(k) {
  const cell = (label, val, cls) => h("div", { class: "stat" }, h("div", { class: "k" }, label), h("div", { class: "v small " + (cls || "") }, val));
  return h(
    "div",
    { class: "card" },
    h("h3", {}, "Live KPIs"),
    h(
      "div",
      { class: "grid3" },
      cell("Change", pct(k.changePct), signCls(k.changePct)),
      cell("vs VWAP", pct(k.vwapDistPct), signCls(k.vwapDistPct)),
      cell("Rel. volume", isFinite(k.relVolume) ? k.relVolume + "×" : "—"),
      cell("RSI 5m", k.rsi5m),
      cell("RSI daily", k.rsi1d),
      cell("Trend 5m", k.emaTrend5mPct > 0 ? "up" : "down", signCls(k.emaTrend5mPct)),
      cell("ATR", `${px(k.atr1d)} (${k.atrPct}%)`),
      cell("Support", px(k.support)),
      cell("Resistance", px(k.resistance)),
    ),
  );
}

function askCard(t) {
  const a = t.ask;
  const p = t.plan;
  if (a.type === "enter") {
    const L = t.live;
    return h(
      "div",
      { class: "card ask" },
      h("h2", {}, `Go ahead: ${p.direction === "long" ? "buy" : p.instrument === "option" ? "buy put" : "sell short"} ${p.symbol}?`),
      h("div", { class: "small" }, a.reason),
      h("div", { class: "grid3", style: "margin:12px 0" }, h("div", { class: "stat" }, h("div", { class: "k" }, "Price"), h("div", { class: "v small" }, px(L?.kpis.price))), h("div", { class: "stat" }, h("div", { class: "k" }, "Bid / ask"), h("div", { class: "v small" }, `${px(L?.bid)} / ${px(L?.ask)}`)), h("div", { class: "stat" }, h("div", { class: "k" }, "Size"), h("div", { class: "v small" }, `${p.quantity} ${p.instrument === "option" ? "ctr" : "sh"}`))),
      a.preview ? h("div", { class: "small muted" }, `IBKR preview: commission ${a.preview.commission}, margin change ${a.preview.initMargin}, equity after ${a.preview.equityAfter}.${a.preview.warning ? " ⚠ " + a.preview.warning : ""}`) : null,
      h("div", { class: "small muted", style: "margin-top:6px" }, `Sends a limit order at the current ${p.direction === "long" || p.instrument === "option" ? "ask" : "bid"} (never past ${px(p.instrument === "option" ? p.option?.premium * 1.1 : p.maxEntry)}), with the stop and take-profit attached at IBKR.`),
      h("div", { class: "btn-row" }, h("button", { class: "btn", onclick: (e) => act(t, "skip", e, {}, "Skipped") }, "Not now"), h("button", { class: "btn go", onclick: (e) => confirmAct(t, "place", e, `Send the ${state.overview?.paper ? "paper " : "REAL-MONEY "}order to IBKR now?`, "Order sent to IBKR") }, "Place order")),
    );
  }
  if (a.type === "move_stop") {
    return h("div", { class: "card ask" }, h("h2", {}, `Move the stop to ${px(a.newStop)}?`), h("div", { class: "small" }, a.reason), h("div", { class: "btn-row" }, h("button", { class: "btn", onclick: (e) => act(t, "keep", e, {}, "Stop unchanged") }, "Keep stop"), h("button", { class: "btn primary", onclick: (e) => act(t, "move_stop", e, {}, "Stop moved at IBKR") }, "Move stop")));
  }
  return h("div", { class: "card ask" }, h("h2", {}, `Close ${p.symbol}?`), h("div", { class: "small" }, a.reason), t.pnl !== undefined ? h("div", { class: "small", style: "margin-top:6px" }, "Result if closed now: ", h("b", { class: signCls(t.pnl) }, money(t.pnl, 2))) : null, h("div", { class: "btn-row" }, h("button", { class: "btn", onclick: (e) => act(t, "keep", e, {}, "Keeping the trade") }, "Keep"), h("button", { class: "btn danger", onclick: (e) => act(t, "close", e, {}, "Closing order sent") }, "Close now")));
}

async function act(t, action, e, extra, okMsg) {
  const btn = e?.currentTarget || e?.target;
  if (btn) btn.disabled = true;
  try {
    const n = await api(`/api/trades/${t.id}/action`, { body: { action, ...extra } });
    if (okMsg) toast(okMsg);
    state.trade = n;
    renderTrade(n);
    return n;
  } catch (err) {
    toast(err.message, true);
    if (btn) btn.disabled = false;
    throw err;
  }
}
function confirmAct(t, action, e, question, okMsg) {
  if (!confirm(question)) return;
  return act(t, action, e, {}, okMsg).catch(() => {});
}

route();
