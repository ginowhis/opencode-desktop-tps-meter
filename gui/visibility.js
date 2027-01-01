"use strict";

/**
 * Pure visibility rules for the TPS Meter.
 *
 * The meter only shows in a chat that has at least one message or live
 * activity. A chat that stays at 0 tok/s for 30 seconds hides itself, and
 * comes back as soon as tokens are live again. Manual hiding is handled by
 * the caller and always wins over automatic visibility.
 */

const IDLE_HIDE_MS = 30000;

function chatHasContent({ hasSession, draft, messages, sawActivity, live }) {
  if (!hasSession || draft) return false;
  if (live) return true;
  if (sawActivity) return true;
  return typeof messages === "number" && messages > 0;
}

function stepIdle(state, { now, empty, live, manualHidden }) {
  const time = Number.isFinite(now) ? now : 0;
  let lastTokenAt = state && Number.isFinite(state.lastTokenAt) ? state.lastTokenAt : time;
  let autoHidden = Boolean(state && state.autoHidden);

  if (empty) {
    return { lastTokenAt: time, autoHidden: false };
  }
  if (live) {
    lastTokenAt = time;
    autoHidden = false;
  } else if (!manualHidden && !autoHidden && time - lastTokenAt >= IDLE_HIDE_MS) {
    autoHidden = true;
  }
  return { lastTokenAt, autoHidden };
}

module.exports = {
  IDLE_HIDE_MS,
  chatHasContent,
  stepIdle,
};
