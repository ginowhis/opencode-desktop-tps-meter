import test from "node:test";
import assert from "node:assert/strict";
import meterLib from "./gui/meter.js";

const {
  createMeter,
  formatRate,
  fmtCompact,
  normalizeDir,
  summarizeProject,
  applyUsageUpdate,
  tokenTotal,
} = meterLib;

function started(sessionID, assistantMessageID, startedAt, model = { providerID: "9router", id: "seek" }) {
  return {
    type: "session.step.started",
    created: startedAt,
    data: { sessionID, assistantMessageID, agent: "build", model, started: startedAt },
  };
}

function delta(sessionID, assistantMessageID, ts, text) {
  return { type: "session.text.delta", created: ts, data: { sessionID, assistantMessageID, delta: text } };
}

function ended(sessionID, assistantMessageID, ts, output, reasoning = 0) {
  return {
    type: "session.step.ended",
    created: ts,
    data: { sessionID, assistantMessageID, finish: "stop", tokens: { input: 10, output, reasoning, cache: { read: 0, write: 0 } } },
  };
}

test("formatRate keeps one decimal below 10 and rounds above", () => {
  assert.equal(formatRate(0), "0");
  assert.equal(formatRate(9.94), "9.9");
  assert.equal(formatRate(10), "10");
  assert.equal(formatRate(23.6), "24");
});

test("fmtCompact formats token totals", () => {
  assert.equal(fmtCompact(0), "0");
  assert.equal(fmtCompact(999), "999");
  assert.equal(fmtCompact(1000), "1K");
  assert.equal(fmtCompact(1500), "1.5K");
  assert.equal(fmtCompact(123456), "123K");
  assert.equal(fmtCompact(1250000), "1.3M");
});

test("normalizeDir follows platform rules", () => {
  assert.equal(normalizeDir("C:\\Users\\Um/Proje/", "win32"), "c:\\users\\um\\proje");
  assert.equal(normalizeDir("C:\\Users\\Um\\", "win32"), "c:\\users\\um");
  assert.equal(normalizeDir("/home/um/proj/", "linux"), "/home/um/proj");
});

test("live rate uses the 2s sliding window and settles to zero when idle", () => {
  const meter = createMeter();
  const t0 = 1_000_000;
  meter.handleEvent(started("s1", "m1", t0), t0);
  // 100 chars * 0.25 default ratio = 25 tokens
  meter.handleEvent(delta("s1", "m1", t0 + 100, "x".repeat(100)), t0 + 100);

  const during = meter.view({ sessionId: "s1", now: t0 + 600 });
  assert.equal(during.live, true);
  assert.equal(during.rateText, "50");
  assert.equal(during.rate, 50);

  const idle = meter.view({ sessionId: "s1", now: t0 + 100 + 2600 });
  assert.equal(idle.live, false);
  assert.equal(idle.rateText, "0");
});

test("step end calibrates the session character-to-token ratio", () => {
  const meter = createMeter();
  const t0 = 2_000_000;
  meter.handleEvent(started("s1", "m1", t0), t0);
  meter.handleEvent(delta("s1", "m1", t0 + 10, "a".repeat(400)), t0 + 10);
  // observed = 120 / 400 = 0.3, blended from 0.25 => 0.28
  meter.handleEvent(ended("s1", "m1", t0 + 900, 100, 20), t0 + 900);

  meter.handleEvent(started("s1", "m2", t0 + 1000), t0 + 1000);
  meter.handleEvent(delta("s1", "m2", t0 + 1010, "b".repeat(100)), t0 + 1010);
  const view = meter.view({ sessionId: "s1", now: t0 + 2010 });
  // the model ratio keeps the observed 0.3: 100 * 0.3 = 30 tokens; the first
  // message's tokens fall out of the 2s window, leaving 30 tokens / 2s = 15 tok/s
  assert.equal(view.rateText, "15");
});

test("minute average divides by the session's own span when younger than 60s", () => {
  const meter = createMeter();
  const t0 = 3_000_000;
  meter.handleEvent(started("s1", "m1", t0), t0);
  meter.handleEvent(delta("s1", "m1", t0 + 10, "a".repeat(400)), t0 + 10); // 100 tokens in second 3000
  // 2.5s later the 100 tokens sit in a 3-second session span: 100 / 3 = 33.3 -> 33
  const view = meter.view({ sessionId: "s1", now: t0 + 2500 });
  assert.equal(view.avgText, "33");
  const chart = view.chart;
  assert.equal(chart.values.length, 30);
  assert.ok(chart.max >= 10);
});

test("chart is empty when idle and all-session mode aggregates live sessions", () => {
  const meter = createMeter();
  const t0 = 4_000_000;
  meter.handleEvent(started("a", "ma", t0), t0);
  meter.handleEvent(delta("a", "ma", t0 + 10, "x".repeat(40)), t0 + 10); // 10 tokens
  meter.handleEvent(started("b", "mb", t0), t0);
  meter.handleEvent(delta("b", "mb", t0 + 20, "y".repeat(80)), t0 + 20); // 20 tokens

  const all = meter.view({ sessionId: "", now: t0 + 510 });
  assert.equal(all.live, true);
  assert.ok(all.rate > 0);
  // each session is aged from its own first delta: 10/0.5 + 20/0.49 = 60.8 -> 61
  assert.equal(all.rateText, "61");

  const later = meter.view({ sessionId: "", now: t0 + 6000 });
  assert.equal(later.live, false);
  assert.equal(later.chart.values[later.chart.values.length - 1], 0);
  // the 30s chart still carries the previous seconds' history
  assert.ok(later.chart.values.reduce((a, b) => a + b, 0) > 0);
});

test("summarizeProject matches by projectID or normalized directory and dedupes", () => {
  const rows = [
    { id: "1", projectID: "p1", location: { directory: "C:/Work/proj" }, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 1 } } },
    { id: "2", projectID: "p1", location: { directory: "C:/Work/other" }, tokens: { input: 200, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } },
    { id: "2", projectID: "p1", location: { directory: "C:/Work/other" }, tokens: { input: 200, output: 30, reasoning: 0, cache: { read: 0, write: 0 } } },
    { id: "3", projectID: "p2", location: { directory: "C:/Work/other" }, tokens: { input: 50, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
  ];
  const stats = summarizeProject(rows, "p1", "", "win32");
  assert.equal(stats.count, 2);
  assert.equal(stats.input, 300);
  assert.equal(stats.output, 50);
  assert.equal(stats.reasoning, 5);
  assert.equal(stats.cache, 11);
  assert.equal(stats.total, 366);
  assert.equal(tokenTotal(rows[0].tokens), 136);

  const byDir = summarizeProject(rows, null, "c:/work/other/", "win32");
  assert.equal(byDir.count, 2);
  assert.equal(byDir.input, 250);
});

test("view attaches project totals and ignores missing context", () => {
  const meter = createMeter();
  const t0 = 5_000_000;
  meter.handleEvent(started("s1", "m1", t0), t0);
  const rows = [
    { id: "s1", projectID: "p1", location: { directory: "C:/proj" }, tokens: { input: 1000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } } },
  ];
  const view = meter.view({ sessionId: "s1", directory: "C:/proj", projectID: "p1", sessions: rows, now: t0 + 100 });
  assert.equal(view.project.total, 1500);
  assert.equal(view.project.count, 1);
  assert.equal(view.project.value, "1.5K tok");
  assert.match(view.project.tip, /1 session/);
  assert.match(view.project.tip, /in 1K/);

  const noRows = meter.view({ sessionId: "s1", directory: "C:/proj", sessions: null, now: t0 + 100 });
  assert.equal(noRows.project, null);
});

test("usage updates patch the cached session rows", () => {
  const rows = [
    { id: "s1", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
    { id: "s2", tokens: { input: 2, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
  ];
  const next = applyUsageUpdate(rows, {
    sessionID: "s2",
    tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 1, write: 2 } },
    cost: 0.5,
  });
  assert.notEqual(next, rows);
  assert.equal(next[0], rows[0]);
  assert.equal(next[1].tokens.output, 20);
  assert.equal(next[1].cost, 0.5);
  assert.equal(applyUsageUpdate(rows, { sessionID: "nope", tokens: {} }), rows);
  assert.equal(applyUsageUpdate(null, { sessionID: "x", tokens: {} }), null);
});
