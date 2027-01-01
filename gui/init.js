"use strict";

/**
 * TPS Meter — OpenCode Desktop GUI plugin.
 *
 * Puts a small live tokens-per-second box on the composer's top-right edge.
 * It uses the composer's own fill, corners and elevation so it reads as a
 * protrusion of the composer, not a separate pill: no chevron, no arrow.
 * Clicking the box expands a detail panel (tokens/s, avg 1m, last 30s chart,
 * project tokens); clicking the header again collapses it back to the small box.
 *
 * Live data comes from the server event stream through Server.OnEvent
 * (session.step.*, session.*.delta, session.usage.updated). The project total
 * is read from GET /api/session and patched live by session.usage.updated.
 */

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const meterLib = require("./meter.js");
const visibility = require("./visibility.js");

const POLL_SECONDS = 0.5;
const PROJECT_TTL_MS = 4000;
const PROJECT_DIRTY_MIN_MS = 1500;
const PROJECT_MAX_PAGES = 20;
const PROJECT_PAGE_LIMIT = 1000;

// Composer geometry: corner radius 10, fill layer1 (dark) / bg-base (light).
const RADIUS = 10;
const RIGHT_INSET = 10;
const OPEN_WIDTH = 276;
const BOX_HEIGHT = 30;
const SLOT_GAP = 8;
const SEAM_OVERLAP = 1;
const HIDDEN_DRAG_HEIGHT = 200;
const DRAG_THRESHOLD = 24;
const DRAG_SLOP = 6;
const DRAG_FADE_MIN = 0.35;
const ENTER_TRANSITION = "fade slide-up:16 spring:0.2";
const EXIT_TRANSITION = "fade slide-down:16 spring:0.2";
// Strong ink: white on dark themes, near-black on light themes.
const WHITE = "text-strong";
const CLEAR = ui.hex("#00000000");

const LABEL = Object.freeze({ size: 12, weight: 500, color: "text-weak" });
const VALUE = Object.freeze({ size: 12, weight: 600, tabular: true });
const CHART_META = Object.freeze({ size: 11, weight: 500, color: "text-weaker", tabular: true });

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  let Store = null;
  try {
    Store = ctx.GetService("Store");
  } catch {
    Store = null;
  }
  let Sessions = null;
  try {
    Sessions = ctx.GetService("Sessions");
  } catch {
    Sessions = null;
  }

  const changed = ctx.CreateSignal();
  const meter = meterLib.createMeter();

  const openStore = Store && typeof Store.Value === "function" ? Store.Value("open", false) : null;
  let open = false;
  try {
    open = Boolean(openStore && openStore.Get());
  } catch {
    open = false;
  }

  let alive = true;
  let active = { sessionId: "", directory: "", draft: false };
  let activeKey = "";
  let manualHidden = false;
  let autoHidden = false;
  let seenActivity = false;
  let lastTokenAt = 0;
  let drag = null;
  let suppressPressUntil = 0;

  // Cached session list for the project token total.
  let sessionRows = null;
  let rowsAt = 0;
  let rowsDirty = false;
  let rowsError = "";
  let fetching = false;
  let fetchAgain = false;

  let lastSignature = "";
  let tickTimer = null;

  function later(seconds, callback) {
    if (typeof task !== "undefined" && task && typeof task.delay === "function") {
      try {
        return { task: task.delay(seconds, callback) };
      } catch {
        // Fall through to a timer when the host task clock is unavailable.
      }
    }
    return { timeout: setTimeout(callback, Math.max(0, Number(seconds) || 0) * 1000) };
  }

  function cancelLater(handle) {
    if (!handle) return;
    try {
      if (handle.task !== undefined) {
        if (typeof task !== "undefined" && task && typeof task.cancel === "function") task.cancel(handle.task);
      } else if (handle.timeout !== undefined) {
        clearTimeout(handle.timeout);
      }
    } catch {
      // Cancelling a timer is best effort.
    }
  }

  ctx.Disposing.Connect(() => {
    alive = false;
    cancelLater(tickTimer);
    tickTimer = null;
  });

  function projectWanted(now) {
    if (!active.sessionId && !active.directory) return false;
    if (!sessionRows) {
      return rowsAt === 0 || now - rowsAt >= PROJECT_TTL_MS;
    }
    if (rowsDirty && now - rowsAt >= PROJECT_DIRTY_MIN_MS) return true;
    return now - rowsAt >= PROJECT_TTL_MS;
  }

  async function loadProjectRows() {
    fetching = true;
    fetchAgain = false;
    try {
      const list = [];
      let cursor = null;
      let pages = 0;
      do {
        const path = cursor
          ? `/api/session?limit=${PROJECT_PAGE_LIMIT}&cursor=${Server.EncodeUri(cursor)}`
          : `/api/session?limit=${PROJECT_PAGE_LIMIT}`;
        const res = await Server.RequestAsync("GET", path, null);
        if (!res || !res.ok) {
          const reason = res && res.error ? res.error : `HTTP ${res && res.status ? res.status : 0}`;
          throw new Error(reason);
        }
        const root = res.json;
        const page = Array.isArray(root) ? root : Array.isArray(root && root.data) ? root.data : [];
        for (const item of page) list.push(item);
        const next = root && root.cursor && typeof root.cursor.next === "string" ? root.cursor.next : "";
        cursor = next || null;
        pages += 1;
      } while (cursor && pages < PROJECT_MAX_PAGES);
      if (!alive) return;
      sessionRows = list;
      rowsAt = Date.now();
      rowsDirty = false;
      rowsError = "";
    } catch (error) {
      if (!alive) return;
      rowsAt = Date.now();
      rowsError = String((error && error.message) || error || "failed");
    } finally {
      fetching = false;
      if (alive) {
        if (fetchAgain) {
          fetchAgain = false;
          if (projectWanted(Date.now())) void loadProjectRows();
        }
        refreshNow();
      }
    }
  }

  function ensureProject(now) {
    if (fetching) {
      fetchAgain = true;
      return;
    }
    if (!projectWanted(now)) return;
    void loadProjectRows();
  }

  function buildSnapshot(now) {
    const sid = active.sessionId || "";
    const dir = active.directory || "";
    let projectID = null;
    try {
      if (sid && Sessions && typeof Sessions.Get === "function") {
        const session = Sessions.Get(sid);
        if (session && typeof session.projectId === "string" && session.projectId) projectID = session.projectId;
      }
    } catch {
      projectID = null;
    }
    if (!projectID && sid && Array.isArray(sessionRows)) {
      const cur = sessionRows.find((row) => row && row.id === sid);
      if (cur && typeof cur.projectID === "string" && cur.projectID) projectID = cur.projectID;
    }
    return meter.view({
      sessionId: sid,
      directory: dir,
      projectID,
      sessions: sessionRows,
      now,
    });
  }

  function currentMessages() {
    const sid = active.sessionId || "";
    if (!sid || active.draft) return null;
    try {
      if (Sessions && typeof Sessions.Get === "function") {
        const session = Sessions.Get(sid);
        if (session && typeof session.messages === "number") return session.messages;
      }
    } catch {
      // A missing session read behaves like unknown history until live tokens arrive.
    }
    return null;
  }

  function emptyChat(v, messages) {
    return !visibility.chatHasContent({
      hasSession: Boolean(active.sessionId),
      draft: Boolean(active.draft),
      messages,
      sawActivity: seenActivity,
      live: Boolean(v && v.live),
    });
  }

  function noteActive(sid, dir, draft) {
    const key = `${sid}\n${dir}\n${draft ? 1 : 0}`;
    if (key === activeKey) return;
    activeKey = key;
    active = { sessionId: sid, directory: dir, draft };
    seenActivity = false;
    autoHidden = false;
    lastTokenAt = Date.now();
    drag = null;
  }

  function dragOffsetY() {
    if (!drag || manualHidden || autoHidden) return 0;
    return Math.max(0, Number(drag.y) || 0);
  }

  function dragOpacityFor(y) {
    if (!(y > 0)) return 1;
    const progress = Math.min(1, y / DRAG_THRESHOLD);
    return 1 - progress * (1 - DRAG_FADE_MIN);
  }

  function evaluate(now, v) {
    const messages = currentMessages();
    const live = Boolean(v && v.live);
    if (live || (typeof messages === "number" && messages > 0)) seenActivity = true;
    const empty = emptyChat(v, messages);
    const next = visibility.stepIdle(
      { lastTokenAt, autoHidden },
      { now, empty, live, manualHidden }
    );
    lastTokenAt = next.lastTokenAt;
    autoHidden = next.autoHidden;
    return {
      empty,
      live,
      messages,
      visible: !empty && !manualHidden && !autoHidden,
    };
  }

  function signatureOf(v, state) {
    const chart = v && v.chart && Array.isArray(v.chart.values) ? v.chart.values.join(",") : "";
    const chartMax = v && v.chart ? v.chart.max : 0;
    const project = v && v.project ? `${v.project.count}:${v.project.total}:${v.project.value}` : v && v.projectPending ? "pending" : "";
    const dragY = dragOffsetY();
    return [
      v && v.live ? 1 : 0,
      v ? v.rateText : "",
      v ? v.avgText : "",
      chart,
      chartMax,
      project,
      rowsError,
      active.sessionId,
      active.directory,
      open ? 1 : 0,
      state && state.empty ? 1 : 0,
      state && state.visible ? 1 : 0,
      manualHidden ? 1 : 0,
      autoHidden ? 1 : 0,
      dragY.toFixed(1),
      dragOpacityFor(dragY).toFixed(2),
    ].join("|");
  }

  function refreshNow() {
    if (!alive) return;
    const now = Date.now();
    const v = buildSnapshot(now);
    const state = evaluate(now, v);
    const sig = signatureOf(v, state);
    if (sig === lastSignature) return;
    lastSignature = sig;
    changed.Fire();
  }

  function tick() {
    tickTimer = null;
    if (!alive) return;
    try {
      const now = Date.now();
      ensureProject(now);
      refreshNow();
    } catch {
      // Never let one bad frame stop the meter's clock.
    }
    if (alive) tickTimer = later(POLL_SECONDS, tick);
  }

  function onEvent(event) {
    if (!alive || !event || typeof event.type !== "string") return;
    const type = event.type;
    const now = Date.now();
    if (type.startsWith("session.step.") || type === "session.usage.updated" || type.endsWith(".delta")) {
      meter.handleEvent(event, now);
    }
    if (type === "session.step.ended" || type === "session.step.failed" || type === "session.usage.updated") {
      rowsDirty = true;
    }
    if (type === "session.usage.updated" && event.data) {
      const next = meterLib.applyUsageUpdate(sessionRows, event.data);
      if (next !== sessionRows) sessionRows = next;
    }
    if (
      (autoHidden || !seenActivity) &&
      event.data &&
      event.data.sessionID === active.sessionId
    ) {
      refreshNow();
    }
  }

  try {
    Server.OnEvent("session.", { allServers: true }).Connect(onEvent);
  } catch {
    // The timer still drives the meter; it only misses live deltas.
  }
  try {
    if (Server.Connected && typeof Server.Connected.Connect === "function") {
      Server.Connected.Connect(() => {
        if (!alive) return;
        rowsDirty = true;
        rowsAt = 0;
        rowsError = "";
        refreshNow();
      });
    }
  } catch {
    // Reconnect notifications are optional.
  }
  try {
    if (Sessions && Sessions.Changed && typeof Sessions.Changed.Connect === "function") {
      Sessions.Changed.Connect((session) => {
        if (!alive || !session || session.id !== active.sessionId) return;
        if (!seenActivity && typeof session.messages === "number" && session.messages > 0) {
          refreshNow();
        }
      });
    }
  } catch {
    // Session change notifications are optional; the timer still refreshes.
  }

  function persistOpen(value) {
    try {
      if (openStore && typeof openStore.Set === "function") openStore.Set(value);
    } catch {
      // A failed save must not block the toggle.
    }
  }

  function toggleOpen() {
    if (manualHidden || autoHidden || Date.now() < suppressPressUntil) return;
    open = !open;
    persistOpen(open);
    lastSignature = "";
    refreshNow();
  }

  function hideMeter() {
    if (manualHidden) return;
    manualHidden = true;
    drag = null;
    lastSignature = "";
    refreshNow();
  }

  function showPanel() {
    manualHidden = false;
    autoHidden = false;
    lastTokenAt = Date.now();
    drag = null;
    lastSignature = "";
    refreshNow();
  }

  function handleDrag(event) {
    if (!alive || !event) return;
    const phase = event.phase;
    if (phase === "down") {
      drag = { x: 0, y: 0, fired: false };
      return;
    }
    if (phase === "up") {
      const moved = drag && (Math.abs(drag.x) > DRAG_SLOP || Math.abs(drag.y) > DRAG_SLOP);
      if (moved) suppressPressUntil = Date.now() + 300;
      const hadOffset = dragOffsetY() > 0;
      drag = null;
      if (hadOffset) refreshNow();
      return;
    }
    if (phase !== "move") return;
    if (!drag) drag = { x: 0, y: 0, fired: false };
    drag.x = Number(event.dx) || 0;
    drag.y = Number(event.dy) || 0;
    if (Math.abs(drag.x) > DRAG_SLOP || Math.abs(drag.y) > DRAG_SLOP) {
      suppressPressUntil = Date.now() + 300;
    }
    if (drag.fired) return;
    const inHidden = manualHidden || autoHidden;
    if (!inHidden) {
      if (drag.y >= DRAG_THRESHOLD) {
        drag.fired = true;
        hideMeter();
        return;
      }
      refreshNow();
      return;
    }
    if (drag.y <= -DRAG_THRESHOLD) {
      drag.fired = true;
      showPanel();
    }
  }

  function renderHeader(v, expanded) {
    return ui.row(
      {
        key: "head",
        w: expanded ? "full" : undefined,
        h: BOX_HEIGHT,
        px: 14,
        align: "center",
        corners: [RADIUS, RADIUS, 0, 0],
        hover: "surface-hover",
        hoverTransition: 0.12,
        cursor: drag ? "grabbing" : "pointer",
        focusable: true,
        role: "button",
        label: `Token speed ${v.rateText} tokens per second. ${expanded ? "Hide" : "Show"} details.`,
        help: `${v.tipRate} · Click to ${expanded ? "hide" : "show"} details`,
        onPress: () => toggleOpen(),
        onDrag: (event) => handleDrag(event),
      },
      [
        ui.text(`${v.rateText} tok/s`, {
          key: "rate",
          size: 13,
          weight: 600,
          color: WHITE,
          tabular: true,
          noWrap: true,
        }),
      ]
    );
  }

  function renderMetricRow(key, label, value, color, help) {
    return ui.row(
      { key, w: "full", align: "center", justify: "between", gap: 16, px: 14, py: 10, help },
      [
        ui.text(label, LABEL, { key: "label" }),
        ui.text(value, VALUE, { key: "value", color, tabular: true }),
      ]
    );
  }

  function renderAvgRow(v) {
    return renderMetricRow("avg", "avg 1m", `${v.avgText} tok/s`, "status-success", v.tipAvg);
  }

  function renderChart(v) {
    const chart = v.chart || { values: [], max: 10 };
    const peak = chart.values.reduce((max, n) => Math.max(max, Number(n) || 0), 0);
    return ui.col({ key: "chart", w: "full", gap: 8, px: 14, pt: 11, pb: 13 }, [
      ui.row({ key: "chart-head", w: "full", align: "center", justify: "between" }, [
        ui.text("last 30s", LABEL, { key: "label" }),
        ui.text(`peak ${meterLib.formatRate(peak)}`, CHART_META, { key: "peak", tabular: true }),
      ]),
      ui.chart({
        key: "spark",
        kind: "sparkline",
        w: "full",
        height: 34,
        series: [{ name: "tok/s", values: chart.values, color: WHITE }],
        range: [0, Math.max(10, chart.max || 10)],
      }),
    ]);
  }

  function renderProjectRow(v, rowsErrorText) {
    let value = v.project ? v.project.value : "…";
    let color = WHITE;
    let help = v.project ? v.project.tip : "Loading project tokens…";
    if (!v.project && rowsErrorText) {
      value = "—";
      color = "text-weaker";
      help = `Project tokens unavailable: ${rowsErrorText}`;
    }
    return renderMetricRow("project", "project tokens", value, color, help);
  }

  function divider(key) {
    return ui.divider({ key, w: "full", color: "border-weak" });
  }

  function renderBody(v, rowsErrorText) {
    const children = [renderAvgRow(v), divider("sep-avg"), renderChart(v)];
    if (v.project || v.projectPending || active.sessionId || active.directory) {
      children.push(divider("sep-chart"));
      children.push(renderProjectRow(v, rowsErrorText));
    }
    return ui.col({ key: "body", w: "full", enter: "fade" }, children);
  }

  function pinnedShell(content) {
    return ui.box(
      { key: "tps-slot", w: "full", h: 0 },
      [
        ui.box(
          { key: "tps-anchor", pin: { right: RIGHT_INSET, bottom: -(SLOT_GAP + SEAM_OVERLAP) } },
          [content]
        ),
      ]
    );
  }

  function renderMeter(view) {
    const v = buildSnapshot(Date.now());
    const messages = currentMessages();
    const empty = emptyChat(v, messages);
    if (empty) {
      // Empty chats and drafts keep the slot silent, with no hit area over the composer.
      return pinnedShell(ui.box({ key: "tps-empty-area", w: 0, h: 0, fill: CLEAR }, []));
    }
    if (manualHidden || autoHidden) {
      // Invisible drag surface at the same spot: drag up to bring the meter back.
      return pinnedShell(
        ui.box(
          {
            key: "tps-hidden-area",
            w: OPEN_WIDTH,
            h: HIDDEN_DRAG_HEIGHT,
            fill: CLEAR,
            cursor: "grab",
            role: "button",
            label: manualHidden
              ? "TPS Meter is hidden. Drag up to show."
              : "TPS Meter is idle. Drag up to show.",
            onDrag: (event) => handleDrag(event),
          },
          []
        )
      );
    }
    const dark = Boolean(view && view.dark);
    const expanded = open;
    const fill = dark ? "surface-1" : "bg-base";
    const dragY = dragOffsetY();
    const children = [renderHeader(v, expanded)];
    if (expanded) {
      children.push(divider("sep-head"));
      children.push(renderBody(v, rowsError));
    }
    const box = ui.col(
      {
        key: "tps-box",
        fill,
        corners: [RADIUS, RADIUS, 0, 0],
        shadow: "raised",
        w: expanded ? OPEN_WIDTH : undefined,
        layout: true,
        enter: ENTER_TRANSITION,
        exit: EXIT_TRANSITION,
        opacity: dragY > 0 ? Number(dragOpacityFor(dragY).toFixed(2)) : undefined,
        offset: dragY > 0 ? { x: 0, y: Math.round(dragY * 10) / 10 } : undefined,
        onDrag: (event) => handleDrag(event),
      },
      children
    );
    if (active.draft) {
      // The draft route lays the composer out in a centered column, so keep the
      // tab in flow there. Its wrapper already has a negative bottom margin.
      return ui.row(
        { key: "tps-root", w: "full", justify: "end" },
        [ui.box({ key: "tps-anchor", mr: RIGHT_INSET }, [box])]
      );
    }
    // Session routes: the composer.before wrapper adds an 8pt bottom margin.
    // A normal slot box grows the dock and lifts the timeline's bottom overlay
    // (the subagent capsule) off the composer. A pinned box in a zero-height
    // slot leaves the dock at its wrapper-only height (8pt) and overlays the
    // composer seam instead.
    return pinnedShell(box);
  }

  ctx.AddSlot({
    id: "tps-meter",
    at: "composer.before",
    order: 50,
    render: (view, props) => {
      const sid = props && typeof props.sessionId === "string" ? props.sessionId : "";
      const dir = props && typeof props.directory === "string" ? props.directory : "";
      const draft = Boolean(props && props.draft);
      noteActive(sid, dir, draft);
      const version = `${changed.Version()}|${sid}|${dir}|${open ? 1 : 0}|${view && view.dark ? 1 : 0}`;
      return view.Memo("tps-meter-slot", version, () => renderMeter(view));
    },
  });

  // First tick after the slot has mounted and recorded the active route.
  tickTimer = later(0.1, tick);
});
