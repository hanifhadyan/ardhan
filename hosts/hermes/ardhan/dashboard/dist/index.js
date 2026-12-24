// Ardhan tab for the Hermes dashboard: a plain IIFE, no build step. Read-only. Renders the JSON of
// `ardhan board --json` (via /api/plugins/ardhan/board) as three sections: Needs you, Running, Recent.
// React escapes every string, so no markup is built from data.
(function () {
  "use strict";

  const SDK = window.__HERMES_PLUGIN_SDK__;
  if (!SDK || !window.__HERMES_PLUGINS__) return;

  const React = SDK.React;
  const h = React.createElement;
  const useState = (SDK.hooks && SDK.hooks.useState) || React.useState;
  const useEffect = (SDK.hooks && SDK.hooks.useEffect) || React.useEffect;
  const C = SDK.components || {};
  // Card parts are documented, but a Hermes version may lack one: fall back to a plain element.
  const Card = C.Card || "section";
  const CardHeader = C.CardHeader || "header";
  const CardTitle = C.CardTitle || "h2";
  const CardContent = C.CardContent || "div";

  const POLL_MS = 3000;
  const EMPTY = "Nothing running. A plain request in chat is enough: /ardhan run <goal or ticket ref>. It starts when nothing is open (assumptions come with their sources), else it asks you first.";
  const MARKS = { merged: "✔", ready: "✔", running: "▶", blocked: "⛔", pending: "○" };

  const clock = (ms) => new Date(ms).toTimeString().slice(0, 5); // local wall clock, "14:08"
  function duration(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return "<1m";
    return m < 60 ? m + "m" : Math.floor(m / 60) + "h" + (m % 60 ? " " + (m % 60) + "m" : "");
  }
  const k = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k" : String(n));
  const tokens = (r) => k(r.tokens || 0) + " new \u00b7 " + k(r.cached || 0) + " cached";

  function api() {
    const url = "/api/plugins/ardhan/board";
    // fetchJSON handles the dashboard's auth in both modes; plain fetch only for a host without it
    return SDK.fetchJSON ? SDK.fetchJSON(url) : fetch(url).then((r) => r.json());
  }

  function mrLink(url) {
    return h("a", { href: url, target: "_blank", rel: "noopener noreferrer", className: "underline" }, "MR");
  }

  function head(r, mark) {
    return h("div", null, mark + " ", h("strong", null, r.title), " ", h("span", null, "(" + r.repo + (r.ticket ? " · " + r.ticket : "") + " · " + r.id + ")"));
  }

  function item(r, children) {
    return h("li", { key: r.id, className: "mb-3" }, children);
  }

  function needsYou(r) {
    const mark = r.stage === "blocked" ? "⛔" : r.stage === "paused" ? "⏸" : "▶";
    const when = (r.stage === "ready" ? "ready " : "since ") + clock(r.at) + (r.resetAt ? " · resets " + clock(r.resetAt) : "");
    return item(r, [
      h("div", { key: "you" }, h("strong", null, r.you)),
      h("div", { key: "head" }, head(r, mark)),
      h("div", { key: "why" }, r.why + " · " + when + (r.mr ? " · " : ""), r.mr ? mrLink(r.mr) : null),
    ]);
  }

  function running(r) {
    return item(r, [
      h("div", { key: "now" }, h("strong", null, "▶ NOW " + r.now)),
      h("div", { key: "head" }, head(r, "")),
      h("div", { key: "step" }, [r.step, "since " + clock(r.startedAt), r.spent, r.left].filter(Boolean).join(" · ") + (r.mr ? " · " : ""), r.mr ? mrLink(r.mr) : null),
      r.tasks.length
        ? h("ul", { key: "tasks", className: "ml-4" }, r.tasks.map((t) => h("li", { key: t.id }, (MARKS[t.state] || "○") + " " + t.id + " " + t.state + " · " + t.title)))
        : null,
    ]);
  }

  function recent(r) {
    const bits = [r.outcome, r.spentMs == null ? null : duration(r.spentMs), tokens(r), "ended " + clock(r.updatedAt)].filter(Boolean).join(" · ");
    return item(r, [
      h("div", { key: "head" }, head(r, r.outcome === "done" ? "✔" : "⏹")),
      h("div", { key: "bits" }, bits + (r.mr ? " · " : ""), r.mr ? mrLink(r.mr) : null),
    ]);
  }

  function section(title, rows, render) {
    return h(Card, { key: title, className: "mb-4" },
      h(CardHeader, null, h(CardTitle, null, title)),
      h(CardContent, null, rows.length ? h("ul", { className: "list-none p-0" }, rows.map(render)) : h("p", null, "None.")));
  }

  function Page() {
    const [board, setBoard] = useState(null);
    const [failed, setFailed] = useState(false);

    useEffect(function () {
      let alive = true;
      function load() {
        api().then(
          (b) => { if (alive) { setBoard(b); setFailed(!!(b && b.error)); } },
          () => { if (alive) setFailed(true); },
        );
      }
      load();
      const t = setInterval(load, POLL_MS);
      return function () { alive = false; clearInterval(t); };
    }, []);

    const idle = board && !board.error && !board.needsYou.length && !board.running.length;
    const ok = board && !board.error;
    return h("div", { className: "p-4" },
      failed ? h("p", { role: "alert" }, "Ardhan board is not reachable" + (board && board.error ? ": " + board.error : "")) : null,
      idle ? h("p", null, EMPTY) : null,
      ok ? [
        section("Needs you", board.needsYou, needsYou),
        section("Running", board.running, running),
        section("Recent", board.recent, recent),
      ] : null,
    );
  }

  window.__HERMES_PLUGINS__.register("ardhan", Page);
})();
