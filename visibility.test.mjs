import test from "node:test";
import assert from "node:assert/strict";
import visibility from "./gui/visibility.js";

const { IDLE_HIDE_MS, chatHasContent, stepIdle } = visibility;

test("empty chats and drafts never have content", () => {
  assert.equal(chatHasContent({ hasSession: false, draft: false, messages: 5, sawActivity: true, live: true }), false);
  assert.equal(chatHasContent({ hasSession: true, draft: true, messages: 5, sawActivity: true, live: true }), false);
  assert.equal(chatHasContent({ hasSession: true, draft: false, messages: 0, sawActivity: false, live: false }), false);
  assert.equal(chatHasContent({ hasSession: true, draft: false, messages: null, sawActivity: false, live: false }), false);
});

test("a chat with messages, live tokens or seen activity has content", () => {
  assert.equal(chatHasContent({ hasSession: true, draft: false, messages: 1, sawActivity: false, live: false }), true);
  assert.equal(chatHasContent({ hasSession: true, draft: false, messages: 0, sawActivity: false, live: true }), true);
  assert.equal(chatHasContent({ hasSession: true, draft: false, messages: null, sawActivity: true, live: false }), true);
});

test("idle auto-hides after 30 seconds without live tokens", () => {
  const t0 = 100000;
  let state = stepIdle({ lastTokenAt: t0, autoHidden: false }, { now: t0, empty: false, live: false, manualHidden: false });
  assert.equal(state.autoHidden, false);
  state = stepIdle(state, { now: t0 + IDLE_HIDE_MS - 1, empty: false, live: false, manualHidden: false });
  assert.equal(state.autoHidden, false);
  state = stepIdle(state, { now: t0 + IDLE_HIDE_MS, empty: false, live: false, manualHidden: false });
  assert.equal(state.autoHidden, true);
});

test("a live token resets the idle timer and brings an auto-hidden meter back", () => {
  const t0 = 100000;
  let state = { lastTokenAt: t0, autoHidden: true };
  state = stepIdle(state, { now: t0 + 50000, empty: false, live: true, manualHidden: false });
  assert.equal(state.autoHidden, false);
  assert.equal(state.lastTokenAt, t0 + 50000);
  state = stepIdle(state, { now: t0 + 50000 + IDLE_HIDE_MS - 1, empty: false, live: false, manualHidden: false });
  assert.equal(state.autoHidden, false);
});

test("manual hide is not auto-restored or auto-flagged by tokens", () => {
  const t0 = 100000;
  let state = stepIdle({ lastTokenAt: t0, autoHidden: false }, { now: t0 + 90000, empty: false, live: false, manualHidden: true });
  assert.equal(state.autoHidden, false);
  state = stepIdle(state, { now: t0 + 95000, empty: false, live: true, manualHidden: true });
  assert.equal(state.autoHidden, false);
  assert.equal(state.lastTokenAt, t0 + 95000);
});

test("empty chats reset idle state and start fresh when content arrives", () => {
  const t0 = 100000;
  let state = { lastTokenAt: t0, autoHidden: true };
  state = stepIdle(state, { now: t0 + 50000, empty: true, live: false, manualHidden: false });
  assert.deepEqual(state, { lastTokenAt: t0 + 50000, autoHidden: false });
  state = stepIdle(state, { now: t0 + 50500, empty: false, live: false, manualHidden: false });
  assert.equal(state.autoHidden, false);
});
