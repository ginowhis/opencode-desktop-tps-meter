# OpenCode Desktop TPS Meter

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenCode Desktop contract](https://img.shields.io/badge/OpenCode%20Desktop-1.22-orange)](https://opencode.ai/docs/build/plugins/gui)
[![Tests](https://img.shields.io/badge/tests-10%20passing-brightgreen)](#testing)

A lightweight OpenCode Desktop GUI plugin that shows live token speed on the
composer itself. It sits as a small protrusion on the composer's top-right
edge, uses the composer's own surface and elevation, and expands into a clean
detail panel when clicked. No chevron, no arrow, no separate status window.

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/panel-open-idle.png" alt="Expanded TPS panel attached to the composer while idle" width="100%">
      <br><sub><b>Panel open · idle</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/panel-open-streaming.png" alt="Expanded TPS panel while streaming, with the 30-second sparkline" width="100%">
      <br><sub><b>Panel open · streaming</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/collapsed-idle.png" alt="Collapsed TPS tab attached to the composer while idle" width="100%">
      <br><sub><b>Collapsed · idle</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/collapsed-streaming.png" alt="Collapsed TPS tab attached to the composer while streaming" width="100%">
      <br><sub><b>Collapsed · streaming</b></sub>
    </td>
  </tr>
</table>

## Features

- **Live tokens/s** — output token rate over the last 2 seconds.
- **Average 1m** — rolling 60-second average that stays meaningful during short streams.
- **Last 30s chart** — one-second buckets with peak rate.
- **Project tokens** — total usage across every session in the current project,
  with a hover breakdown of input, output, reasoning and cache tokens.
- **Composer-native UI** — same background, corner radius and raised elevation
  as the chat composer, with hairline dividers between sections and a compact
  header-only state when collapsed.
- **Zero runtime dependencies** — one window-half script, no local service, no
  native binaries, no capabilities requested.
- **Click to toggle** — clicking the compact tab expands the detail panel;
  clicking the header collapses it.
- **Drag to hide / restore** — drag the protrusion downward: the box follows
  the pointer and fades as it moves, then hides completely with a short
  slide+fade. An invisible drag area stays in the same spot; drag it upward to
  bring the meter back in the same compact or expanded state it had before
  hiding.
- **Empty chats stay clean** — no meter in a draft or a session with no
  messages. It slides in with the first message or token.
- **Idle auto-hide** — after 30 seconds at 0 tok/s with no live tokens, the
  meter slides away and returns with the same slide+fade when tokens resume.
  Manual drag-hide always wins and only dragging upward restores it.
- **Neutral accents** — the rate, chart line and project total use the theme's
  strong text color (white in the dark theme) instead of blue.
- **Saved state** — expanded/collapsed state is stored per app in the plugin's
  `open` store. The hidden state is session-only and clears on reload.

## Requirements

- OpenCode Desktop with the GUI plugin API, contract `1.22` (see
  [OpenCode GUI plugins](https://opencode.ai/docs/build/plugins/gui)).
- A running OpenCode server exposed through Desktop's active window.
- Node.js 18+ only for running the test suite. The plugin itself does not need
  Node.js, a bundler or any npm dependencies.

## Installation

### Local plugin directory (recommended)

1. Clone this repository:

   ```bash
   git clone https://github.com/ginowhis/opencode-desktop-tps-meter.git
   ```

2. Put the folder wherever you keep local plugins, for example
   `~/.config/opencode/local-plugins/tps-meter`.

3. Add it to `~/.config/opencode/opencode.jsonc` under `plugins`:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": [
       { "package": "./local-plugins/tps-meter" }
     ]
   }
   ```

   Or register the absolute path:

   ```jsonc
   {
     "package": "C:/Users/you/plugins/opencode-desktop-tps-meter"
   }
   ```

   The root `plugin.toml` is discovered automatically for a local plugin
   directory without `exports`.

4. OpenCode Desktop asks to enable the package the first time it sees it.
   Select **Enable**. The approval is tied to the SHA-256 hash of the plugin
   files, so editing them asks again.

5. Open a chat. The TPS tab appears on the composer's top-right edge.

## Usage

- **Collapsed** — a compact `tok/s` tab is attached to the composer's top-right
  edge.
- **Click the tab** — it expands upward into the detail panel. Click the header
  again to collapse it.
- **Drag the tab or panel down** — the box follows the pointer and fades, then
  closes and hides completely (no text, box or shadow remains). The empty area
  at the same spot is an invisible drag target; drag it upward to restore the
  meter in the same compact or expanded state it had before hiding.
- **Empty chat** — the meter stays hidden until the chat has a message or live
  tokens; drafting text does not show it.
- **30 seconds idle** — after 30 seconds at 0 tok/s the meter slides away; the
  next live token brings it back with the same slide+fade and the previous
  compact/expanded state. Manual hide is not undone by tokens.
- **Expanded panel rows**
  - `avg 1m` — average output token rate over the last 60 seconds.
  - `last 30s` — one-second token history rendered as a sparkline, plus its peak.
  - `project tokens` — total tokens for all sessions in the current project.
    Hover the row for session count and the input/output/reasoning/cache
    breakdown.
- The panel follows the active theme (`surface-1` fill on dark, `bg-base` on
  light) and has no live-status dot, pill chrome, chevron or arrow.

## How it works

### Composer slot integration

The plugin registers one `composer.before` slot through the OpenCode Desktop
GUI API (`ctx.AddSlot`). The slot wrapper renders directly above the composer
and already has the composer's width.

To make the meter read as part of the composer:

- the surface uses the composer's fill (`surface-1` in dark mode, `bg-base` in
  light mode), the same 10 pt corner radius on the top corners only, and the
  same `raised` elevation shadow;
- the box is inset 10 pt from the composer's right edge so its bottom edge
  meets the straight part of the composer's top edge, not the rounded corner;
- the slot renders a zero-height row and pins the box out of flow over the
  composer's top seam, so expanding or collapsing the meter never grows the
  composer dock or lifts the timeline's bottom overlay (the built-in subagent
  capsule) away from the composer;
- the header itself is the toggle. There is no chevron or arrow; clicking the
  closed tab opens the panel, clicking the expanded header closes it.

The expanded layout is one column: header, divider, average row, divider,
30-second chart section, divider, project row. Dividers use `border-weak`.

### Live event stream

`gui/init.js` subscribes with `Server.OnEvent("session.", { allServers: true })`
and forwards the relevant events to the pure logic in `gui/meter.js`:

- `session.step.started`, `session.step.first-token`, `session.step.ended`,
  `session.step.failed`
- `session.text.delta`, `session.reasoning.delta`, `session.tool.input.delta`
- `session.usage.updated`

Streaming deltas carry text fragments, not token counts. The meter converts
each fragment's character length with a character-to-token ratio that starts at
`0.25` and is calibrated at every step end against the real
`output + reasoning` token counts. Ratios are blended with clamping to
`0.15–0.5` and kept per session, per model and globally.

- **Live rate** (`tokens/s`): tokens from the last 2 seconds divided by the
  current burst span (minimum 250 ms). After 2.5 seconds without a delta the
  rate settles to zero.
- **Average 1m**: the 60 most recent one-second buckets. A session younger than
  60 seconds divides by its own age instead of a full minute.
- **Last 30s chart**: 30 one-second buckets; the current second is scaled by
  elapsed time while the stream is live.
- **Project total**: `GET /api/session?limit=1000`, paginated by cursor up to
  20 pages, cached for 4 seconds. Rows are matched by `projectID` first and by
  normalized directory path as a fallback; totals sum
  `input + output + reasoning + cache read + cache write`. A step end marks the
  list dirty for a refetch after 1.5 seconds, and `session.usage.updated`
  patches cached session tokens immediately so the total moves live.

The UI refresh clock runs every 500 ms and only fires the host signal when the
formatted snapshot changes, so an idle meter does not redraw the window.

### Project structure

```text
opencode-desktop-tps-meter/
├── plugin.toml         # GUI manifest: contract 1.22, entry gui/init.js, open store
├── package.json
├── gui/
│   ├── init.js         # window half: slot, event subscription, timers, UI
│   └── meter.js        # pure rate/avg/chart/project math and formatters
├── meter.test.mjs      # node:test suite for the math
├── assets/
│   ├── panel-open-idle.png
│   ├── panel-open-streaming.png
│   ├── collapsed-idle.png
│   └── collapsed-streaming.png
├── README.md
└── LICENSE
```

## Testing

```bash
node --test meter.test.mjs
```

The 10 tests cover rate window and idle decay, character-to-token calibration,
minute average, chart bucket behavior, all-session aggregation, project
matching and deduplication, usage patching, path normalization and number
formatting.

## Limitations

- Token speed while streaming is an estimate until a step ends and calibrates
  the ratio.
- Project totals cover up to 20 pages of 1,000 sessions. Very large projects
  beyond that cap will not include older sessions.
- The meter is a GUI plugin for OpenCode Desktop; it does not load in the
  terminal UI or in OpenChamber.

## Credits and inspiration

This project is **inspired by and adapted from**
[satriyaa67/OpenCode-TPS-Meter](https://github.com/satriyaa67/OpenCode-TPS-Meter)
by Ersin EROL (MIT), an extension for OpenChamber that implemented the same
metrics as a local service plus a status-section frame.

This repository is an independent OpenCode Desktop port: the rate / average /
chart / calibration math was carried over, while the service process and HTTP
`/view` frame were replaced with the native OpenCode Desktop GUI plugin API
(`composer.before` slot + `Server.OnEvent` + `GET /api/session`). The UI was
rebuilt for the composer with a collapsible protrusion, divider-separated
sections and a compact header-only state.

## License

[MIT](LICENSE) © 2026 ginowhis. Portions © 2026 Ersin EROL.
