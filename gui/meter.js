"use strict";

/**
 * Pure token-speed math for the TPS Meter GUI plugin.
 *
 * Ported from OpenCode-TPS-Meter's service: SSE deltas become estimated tokens
 * with a per-session character-to-token ratio that calibrates on step end;
 * rate is a 2s sliding window, avg is a 60s rolling average, and the chart is
 * 30 one-second buckets. No timers, network, or host APIs live here.
 */

const CHART_SECONDS = 30;
const AVG_SECONDS = 60;
const KEEP_SECONDS = Math.max(CHART_SECONDS, AVG_SECONDS) + 5;
const RATE_WINDOW_MS = 2000;
const IDLE_AFTER_MS = 2500;
const RECENT_KEEP_MS = 6000;
const MAX_SESSIONS = 256;
const DEFAULT_RATIO = 0.25;
const MIN_RATIO = 0.15;
const MAX_RATIO = 0.5;

const DELTA_TYPES = new Set([
  "session.reasoning.delta",
  "session.text.delta",
  "session.tool.input.delta",
]);

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function round1(v) {
  return Math.round(Math.max(0, v) * 10) / 10;
}

function eventTime(event, now) {
  const t = Number(event && event.created);
  if (Number.isFinite(t) && t > 0 && Math.abs(now - t) < 120000) return t;
  return now;
}

function modelKey(model) {
  if (!model) return "";
  const id = String(model.id || "");
  if (!id) return "";
  const provider = String(model.providerID || "");
  return provider ? `${provider}/${id}` : id;
}

function formatRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return "0";
  if (rate < 10) return (Math.round(rate * 10) / 10).toFixed(1).replace(/\.0$/, "");
  return String(Math.round(rate));
}

function fmtCompact(n) {
  const v = Math.max(0, num(n));
  if (v < 1000) return String(Math.round(v));
  const units = ["K", "M", "B", "T"];
  let u = -1;
  let x = v;
  while (x >= 1000 && u < units.length - 1) {
    x /= 1000;
    u += 1;
  }
  const fixed = x >= 100 ? x.toFixed(0) : x.toFixed(1);
  return `${fixed.replace(/\.0$/, "")}${units[u]}`;
}

function hostPlatform() {
  try {
    if (typeof process !== "undefined" && process && typeof process.platform === "string") return process.platform;
  } catch {
    // Fall through to navigator detection inside the plugin sandbox.
  }
  try {
    if (typeof navigator !== "undefined" && /Win/i.test(String(navigator.platform || navigator.userAgent || ""))) return "win32";
  } catch {
    // Fall through to the POSIX default.
  }
  return "linux";
}

function normalizeDir(value, platform = hostPlatform()) {
  if (value == null) return "";
  let d = String(value).trim();
  if (!d) return "";
  if (platform === "win32") {
    d = d.replace(/\//g, "\\").replace(/\\{2,}/g, "\\");
    while (d.length > 3 && d.endsWith("\\")) d = d.slice(0, -1);
    return d.toLowerCase();
  }
  d = d.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (d.length > 1 && d.endsWith("/")) d = d.slice(0, -1);
  return d;
}

function baseName(dir) {
  if (!dir) return "";
  const parts = String(dir).replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

function tokenTotal(tokens) {
  const t = tokens && typeof tokens === "object" ? tokens : {};
  const c = t.cache && typeof t.cache === "object" ? t.cache : {};
  return num(t.input) + num(t.output) + num(t.reasoning) + num(c.read) + num(c.write);
}

function summarizeProject(rows, projectID, directory, platform = hostPlatform()) {
  const seen = new Set();
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cache = 0;
  let count = 0;
  const dir = normalizeDir(directory, platform);
  const list = Array.isArray(rows) ? rows : [];
  for (let index = 0; index < list.length; index++) {
    const x = list[index];
    if (!x || typeof x !== "object") continue;
    const loc = x.location && typeof x.location === "object" ? x.location : {};
    const xdir = normalizeDir(loc.directory, platform);
    const match = (projectID && x.projectID === projectID) || (dir && xdir && xdir === dir);
    if (!match) continue;
    const key = x.id ? String(x.id) : `row-${index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t = x.tokens && typeof x.tokens === "object" ? x.tokens : {};
    const c = t.cache && typeof t.cache === "object" ? t.cache : {};
    input += num(t.input);
    output += num(t.output);
    reasoning += num(t.reasoning);
    cache += num(c.read) + num(c.write);
    count += 1;
  }
  return { total: input + output + reasoning + cache, input, output, reasoning, cache, count };
}

function applyUsageUpdate(rows, data) {
  if (!Array.isArray(rows) || !data || typeof data !== "object") return rows;
  const id = data.sessionID;
  if (!id || !data.tokens || typeof data.tokens !== "object") return rows;
  let changed = false;
  const next = rows.map((row) => {
    if (!row || row.id !== id) return row;
    changed = true;
    return { ...row, tokens: data.tokens, cost: data.cost != null ? data.cost : row.cost };
  });
  return changed ? next : rows;
}

function createMeter() {
  let globalRatio = DEFAULT_RATIO;
  const modelRatios = new Map();
  const sessions = new Map();

  function evictOldestSession() {
    let oldestId = null;
    let oldestAt = Infinity;
    for (const [id, s] of sessions) {
      if (s.lastEventAt < oldestAt) {
        oldestAt = s.lastEventAt;
        oldestId = id;
      }
    }
    if (oldestId !== null) sessions.delete(oldestId);
  }

  function getSession(id, now) {
    const key = String(id || "");
    if (!key) return null;
    let s = sessions.get(key);
    if (!s) {
      s = {
        id: key,
        model: null,
        agent: null,
        buckets: new Map(),
        firstBucketSec: 0,
        recent: [],
        ratio: globalRatio,
        current: null,
        burstStartAt: 0,
        lastDeltaAt: 0,
        lastEventAt: now,
        lastStep: null,
      };
      sessions.set(key, s);
      if (sessions.size > MAX_SESSIONS) evictOldestSession();
    }
    return s;
  }

  function pruneSession(s, ts) {
    const cutoffSec = Math.floor(ts / 1000) - KEEP_SECONDS;
    for (const sec of s.buckets.keys()) {
      if (sec < cutoffSec) s.buckets.delete(sec);
    }
    const cutoffMs = ts - RECENT_KEEP_MS;
    while (s.recent.length > 0 && s.recent[0].ts < cutoffMs) s.recent.shift();
  }

  function beginMessage(s, msgId, startedAt, ts) {
    s.current = {
      id: msgId || null,
      startedAt: startedAt > 0 ? startedAt : ts,
      firstTokenAt: 0,
      firstDeltaAt: 0,
      chars: 0,
    };
  }

  function handleEvent(event, now = Date.now()) {
    if (!event || typeof event.type !== "string") return false;
    const type = event.type;
    const d = event.data && typeof event.data === "object" ? event.data : {};
    const ts = eventTime(event, now);

    if (type === "session.step.started") {
      const s = getSession(d.sessionID, now);
      if (!s) return false;
      s.lastEventAt = ts;
      if (d.agent) s.agent = String(d.agent);
      if (d.model && typeof d.model === "object") {
        s.model = {
          id: String(d.model.id || ""),
          providerID: String(d.model.providerID || ""),
          variant: d.model.variant != null ? String(d.model.variant) : null,
        };
        const key = modelKey(s.model);
        if (key && modelRatios.has(key) && (!s.current || s.current.chars === 0)) {
          s.ratio = modelRatios.get(key);
        }
      }
      if (!s.current || s.current.id !== d.assistantMessageID) {
        beginMessage(s, d.assistantMessageID, num(d.started), ts);
      } else if (!s.current.startedAt) {
        s.current.startedAt = num(d.started) || ts;
      }
      return true;
    }

    if (type === "session.step.first-token") {
      const s = getSession(d.sessionID, now);
      if (!s) return false;
      s.lastEventAt = ts;
      if (s.current && s.current.id === d.assistantMessageID) {
        s.current.firstTokenAt = ts;
      }
      return true;
    }

    if (DELTA_TYPES.has(type)) {
      const text = typeof d.delta === "string" ? d.delta : "";
      if (!text) return false;
      const s = getSession(d.sessionID, now);
      if (!s) return false;
      s.lastEventAt = ts;
      if (!s.current || s.current.id !== d.assistantMessageID) {
        beginMessage(s, d.assistantMessageID, ts, ts);
      }
      const msg = s.current;
      msg.chars += text.length;
      if (!msg.firstDeltaAt) msg.firstDeltaAt = ts;

      if (s.lastDeltaAt === 0 || ts - s.lastDeltaAt > 1500 || ts < s.lastDeltaAt) {
        s.burstStartAt = ts;
      }
      if (ts > s.lastDeltaAt) s.lastDeltaAt = ts;

      const tokens = text.length * s.ratio;
      const sec = Math.floor(ts / 1000);
      if (!s.firstBucketSec) s.firstBucketSec = sec;
      s.buckets.set(sec, num(s.buckets.get(sec)) + tokens);
      s.recent.push({ ts, tokens });
      pruneSession(s, ts);
      return true;
    }

    if (type === "session.step.ended") {
      const s = getSession(d.sessionID, now);
      if (!s) return false;
      s.lastEventAt = ts;
      const tok = d.tokens && typeof d.tokens === "object" ? d.tokens : {};
      const generated = Math.max(0, num(tok.output) + num(tok.reasoning));
      if (s.current && s.current.id === d.assistantMessageID) {
        const chars = s.current.chars;
        if (chars >= 20 && generated > 0) {
          const observed = generated / chars;
          if (observed >= 0.12 && observed <= 0.6) {
            s.ratio = clamp(s.ratio * 0.4 + observed * 0.6, MIN_RATIO, MAX_RATIO);
            globalRatio = clamp(globalRatio * 0.5 + observed * 0.5, MIN_RATIO, MAX_RATIO);
            const key = modelKey(s.model);
            if (key) {
              const prev = modelRatios.get(key);
              modelRatios.set(key, prev === undefined ? observed : clamp(prev * 0.4 + observed * 0.6, MIN_RATIO, MAX_RATIO));
            }
          }
        }
        s.lastStep = {
          id: d.assistantMessageID,
          generated,
          chars,
          at: ts,
          finish: d.finish != null ? String(d.finish) : null,
        };
        s.current = null;
      }
      return true;
    }

    if (type === "session.step.failed") {
      const s = getSession(d.sessionID, now);
      if (!s) return false;
      s.lastEventAt = ts;
      if (s.current && s.current.id === d.assistantMessageID) s.current = null;
      return true;
    }

    if (type === "session.usage.updated") {
      return true;
    }

    return false;
  }

  function sessionRate(s, now) {
    if (!s || !s.lastDeltaAt) return 0;
    if (now - s.lastDeltaAt > IDLE_AFTER_MS) return 0;
    const cutoff = now - RATE_WINDOW_MS;
    let tokens = 0;
    for (const p of s.recent) {
      if (p.ts > cutoff && p.ts <= now + 250) tokens += p.tokens;
    }
    if (tokens <= 0) return 0;
    const burstAge = Math.max(0, now - s.burstStartAt);
    const denomMs = Math.max(250, Math.min(RATE_WINDOW_MS, burstAge > 0 ? burstAge : 250));
    return tokens / (denomMs / 1000);
  }

  function windowTokens(s, now, seconds) {
    const nowSec = Math.floor(now / 1000);
    const fromSec = nowSec - seconds + 1;
    let tokens = 0;
    for (const [sec, v] of s.buckets) {
      if (sec < fromSec || sec > nowSec) continue;
      let t = num(v);
      if (sec === nowSec && s.lastDeltaAt > 0 && now - s.lastDeltaAt <= IDLE_AFTER_MS) {
        const elapsed = Math.max(200, now - nowSec * 1000);
        t *= 1000 / elapsed;
      }
      tokens += t;
    }
    return tokens;
  }

  function sessionMinuteAverage(s, now) {
    if (!s || !s.firstBucketSec) return 0;
    const nowSec = Math.floor(now / 1000);
    const tokens = windowTokens(s, now, AVG_SECONDS);
    if (tokens <= 0) return 0;
    const fromSec = nowSec - AVG_SECONDS + 1;
    const startSec = Math.max(fromSec, s.firstBucketSec);
    const span = Math.max(1, nowSec - startSec + 1);
    return tokens / span;
  }

  function buildChart(s, now, allSessions) {
    const nowSec = Math.floor(now / 1000);
    const firstSec = nowSec - CHART_SECONDS + 1;
    const values = [];
    let peak = 0;
    const anyLive = allSessions
      ? Array.from(sessions.values()).some((st) => st.lastDeltaAt > 0 && now - st.lastDeltaAt <= IDLE_AFTER_MS)
      : Boolean(s && s.lastDeltaAt > 0 && now - s.lastDeltaAt <= IDLE_AFTER_MS);

    for (let sec = firstSec; sec <= nowSec; sec++) {
      let raw = 0;
      if (allSessions) {
        for (const st of sessions.values()) raw += num(st.buckets.get(sec));
      } else if (s) {
        raw = num(s.buckets.get(sec));
      }
      let v = raw;
      if (sec === nowSec) {
        if (!anyLive) {
          v = 0;
        } else {
          const elapsed = Math.max(200, now - sec * 1000);
          v = raw * (1000 / elapsed);
        }
      }
      v = round1(v);
      if (v > peak) peak = v;
      values.push(v);
    }
    return { values, max: Math.max(10, Math.ceil(peak * 1.12)) };
  }

  function view(params = {}) {
    const now = Number.isFinite(params.now) ? params.now : Date.now();
    const sessionId = params.sessionId ? String(params.sessionId) : "";
    const directory = params.directory ? String(params.directory) : "";
    const rows = Array.isArray(params.sessions) ? params.sessions : null;
    const allSessions = !sessionId;
    const s = sessionId ? sessions.get(sessionId) || null : null;

    let rate = 0;
    let avgRate = 0;
    if (allSessions) {
      for (const st of sessions.values()) {
        rate += sessionRate(st, now);
        avgRate += sessionMinuteAverage(st, now);
      }
    } else {
      rate = sessionRate(s, now);
      avgRate = sessionMinuteAverage(s, now);
    }
    const live = rate > 0;
    const chart = buildChart(s, now, allSessions);
    const shown = formatRate(rate);
    const avgShown = formatRate(avgRate);

    let tooltip = "Live output token rate over the last 2s";
    let avgTip = "Average output token rate over the last 60s";
    if (allSessions) {
      tooltip = "All sessions · live rate over the last 2s";
      avgTip = "All sessions · average output token rate over the last 60s";
    } else if (s && s.model && s.model.id) {
      const variant = s.model.variant ? ` (${s.model.variant})` : "";
      tooltip = `${s.model.id}${variant} · live rate over the last 2s`;
      avgTip = `${s.model.id}${variant} · average output token rate over the last 60s`;
    } else if (sessionId) {
      tooltip = live ? "Live rate over the last 2s" : "Waiting for stream deltas on this session";
    }
    if (tooltip.length > 200) tooltip = tooltip.slice(0, 197) + "...";
    if (avgTip.length > 200) avgTip = avgTip.slice(0, 197) + "...";

    let project = null;
    let projectPending = false;
    const requestedProjectID = params.projectID ? String(params.projectID) : null;
    let projectID = requestedProjectID;
    let dir = normalizeDir(directory);
    if (!projectID && !dir && sessionId && rows) {
      const cur = rows.find((x) => x && x.id === sessionId);
      if (cur) {
        projectID = cur.projectID || null;
        if (!dir) dir = normalizeDir(cur.location && cur.location.directory);
      }
    }
    const hasContext = Boolean(projectID || dir);
    if (hasContext) {
      if (rows) {
        const stats = summarizeProject(rows, projectID, dir);
        const label = baseName(directory) || baseName(dir) || "project";
        let tip = `${label} · ${stats.count} session${stats.count === 1 ? "" : "s"} · in ${fmtCompact(stats.input)} · out ${fmtCompact(stats.output)} · think ${fmtCompact(stats.reasoning)} · cache ${fmtCompact(stats.cache)}`;
        if (tip.length > 200) tip = tip.slice(0, 197) + "...";
        project = {
          label,
          total: stats.total,
          input: stats.input,
          output: stats.output,
          reasoning: stats.reasoning,
          cache: stats.cache,
          count: stats.count,
          value: `${fmtCompact(stats.total)} tok`,
          tip,
        };
      } else {
        projectPending = true;
      }
    }

    let summary = `${shown} tok/s · 1m ${avgShown}`;
    if (summary.length > 60) summary = summary.slice(0, 60);

    return {
      live,
      rate: round1(rate),
      avg1m: round1(avgRate),
      rateText: shown,
      avgText: avgShown,
      tipRate: tooltip,
      tipAvg: avgTip,
      chart,
      project,
      projectPending,
      summary,
      model: s && s.model ? s.model : null,
    };
  }

  return { handleEvent, view };
}

module.exports = {
  createMeter,
  formatRate,
  fmtCompact,
  normalizeDir,
  summarizeProject,
  applyUsageUpdate,
  tokenTotal,
  baseName,
  CHART_SECONDS,
  AVG_SECONDS,
  DEFAULT_RATIO,
  MIN_RATIO,
  MAX_RATIO,
};
