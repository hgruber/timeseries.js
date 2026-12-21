# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

**Versioning.** The project is pre-1.0 and follows the usual 0.x convention: a
**minor** bump (`0.9.0` → `0.10.0`) may break the public API, a **patch** bump
(`0.9.0` → `0.9.1`) never does. Pin a minor range (`^0.9.0`, or `@0.9` on a CDN
URL) to get fixes without breakage. See [Versioning](doc/getting-started.md#versioning).

Each release section is used verbatim as the body of the matching
[GitHub release](https://github.com/hgruber/timeseries.js/releases), so write it
for a reader who has not seen the commits.

## [0.10.12] - 2026-12-21

### Changed

- **The multiline crosshair tooltip orders its series descending by value.** With the
  hover guide on, the tooltip at a multiline slot lists every visible series largest
  value first; the hovered series keeps its highlighted title row, sorted among the
  others rather than pinned on top. `ctx.otherSeries` passed to custom formatters
  carries the other series in the same descending order.

## [0.10.11] - 2026-12-19

### Added

- **Hover guide line and multiline crosshair.** The new `hoverLine` option (default
  `true`) draws a subtle dashed vertical guide where the hovered value actually sits: the
  measured vertex (slot start) for a plain `multiline` or a binned `multipoint`, the
  bin's centre for stepped (`step: 'after'`/`'before'`) and stacked/bar plots, and the
  point's own x for point plots. It is stored by timestamp, so zoom and resize move it
  with the section it names. `ts.setHoverLine(on)` / `ts.getHoverLine()` /
  `ts.toggleHoverLine()` switch it at runtime, and `colors.hoverLine` themes it.
  With the guide on, `multiline`/`multistep` is a crosshair: the pointer anywhere in the
  plot selects the x-section under it, and the shipped tooltip lists every visible series
  at that slot — each row showing the value only, the interval once in the time row.
  With the guide off, the line is hidden and every plot keeps its single-series
  proximity tooltip, one series at a time.

### Fixed

- **Un-stacked scalar plots are hit-tested against their drawn geometry, not as stacked
  bars.** `multiline` (including `multistep`, which is `multiline` with `step: 'after'`)
  and binned `multipoint` fell through to the stacked-bar arithmetic, which stacked later
  series' values on top of earlier ones: hovering near a line or marker could report a
  different series, and empty space under the top line could report the top series. They
  now share pixel-space hit helpers with their renderers (`hitLine` /
  `hitMultipointBinned`): interpolated line segments, both step shapes and the trailing
  `'after'` bin, nearest marker within `POINT_RADIUS`, hidden series excluded, and the
  rate-axis `_vscale` and clamped markers honoured. Only types declaring `stacked: true`
  enter the stacked branch.

## [0.10.10] - 2026-12-18

### Fixed

- **A trailing re-fetch no longer wipes a `multiline`, `multipoint` or `waterfall`
  block.** `pushData` released an overlapping old block whole unless the type was
  stacked or banded. A polling source that re-fetches only the newest bin therefore
  lost every earlier slot of the live block as soon as the response overlapped it.
  The new block now absorbs the old block's slots outside its own range (rebased onto
  the earlier start, with the new values winning inside the range) and the old block
  is released; `count`, `min` and `max` are recomputed for the merged block.

## [0.10.9] - 2026-09-15

### Fixed

- **Pinned span events (`yPos`) keep their place when a neighbour moves the axis.**
  `yPos` promises an event a position that does not move, but it was resolved
  through the shared value axis — whose extent is a weighted blend over every
  active block, so a span block's `laneCount` and a bar block's data maximum
  both vote on it. A pinned bracket drawn over a bar chart therefore wandered
  and resized on every zoom that changed the bars' maximum. Pinned events are
  now placed against the plot's pixel box and their glyph size derived from
  `plotHeight`, so a neighbour's axis no longer reaches them. A span-only
  chart is unchanged — the two expressions are identical when the span block
  owns the axis alone — and the hit band follows into the same frame so hover
  still finds the pinned glyph.

## [0.10.8] - 2026-09-15

### Added

- **Span options `appearance` and `yPos` in the gantt renderer.** A span was drawn as one
  glyph, a solid bar, at whatever row the packer gave it — a Gantt chart that wants
  dependency arrows or reference lines had to fake them as thin bars, and an event that
  must sit at a fixed height (a deadline line, a marker between lanes) could not leave the
  packing at all. `appearance` picks the glyph per plot block or per event: `'bar'` (as
  before), `'arrow'` (thin line, arrowheads both ends), `'bracket'` (arrowheads plus
  vertical end ticks) or `'line'` (end ticks only); any other value falls back to `'bar'`.
  `yPos` (0 = plot floor, 1 = plot ceiling) pins an event **absolutely** in the plot,
  independent of any lane: it takes no part in the row packing, may overlap other pinned
  events, and may omit `lane` entirely. A line glyph on a normally packed event draws
  through the centre of its own row, which is the bars-plus-dependency-arrows case. Colors
  work as always (`data[].color`, `lanes[].color`). Hover works for every glyph — pinned
  events are hit-tested on their drawn extent instead of the packed whole-row band.

## [0.10.7] - 2026-09-12

### Added

- **Viewport history — `b` steps back, `B` forward again.** The chart had twenty ways to
  change the time window and none to undo one: a mis-aimed drag or a stray `d` lost a
  hand-zoomed window for good. Every navigation now files the window it leaves, and the
  history is kept the way a browser keeps it — stepping somewhere new after a `b` discards
  the forward branch, and at either end the key does nothing. One call is one entry, and one
  pointer gesture is one entry however many frames it takes: a drag, a pinch and a wheel
  flick each file the window they started from, while a click that never moves files nothing.
  An entry carries the follow anchor as well, so stepping back into a window you were
  following restores the roll at the same anchor and width rather than a frozen copy — which
  also makes `stop()` undoable. Starting up is not navigating, so `initialView` never lands
  on the stack, and a viewport arriving from a sync-group peer is not recorded either.
  The API is `ts.back()` / `ts.forward()` (each reporting whether it moved),
  `ts.getHistory()` → `{ back, forward, depth }` and `ts.clearHistory()`; the new
  `historyDepth` option (default 50) caps the stack and `0` switches recording off.

### Changed

- **Outlier clamping marks the line and area family too.** `multiline`, `stackarea`,
  `quantile-bands` and `quantile-steps` used to draw through the true values with no mark
  at all — correct about the slope, but on a near-vertical riser or a staircase the slope
  does not reveal that a value was cut. They still draw through the true values (no ink is
  clamped) and now add the same arrowhead the bar, marker and glyph families draw: apex at
  the plot edge, at the x where the ink leaves the box, in the series' colour. One arrow
  per clamped value, at least 14 px apart per series and direction (`MIN_GAP = 2 ×
  CLAMP_MARK + 2`), so a dense run collapses to one arrow at its entry and one every 14 px
  along a long run; `stackarea` marks only the band the axis edge actually crosses. Hit
  test and tooltips are unchanged.

- **The keyboard contract gains `b` and `B`**, which were unbound before. Case, not Shift,
  picks the direction, as with the `f`/`F` and `p`/`P` follow pair. No modifier combination
  was used: `Ctrl`/`Alt`/`Meta` events are still handed to the browser untouched, so `Ctrl+F`
  and `Ctrl+P` keep working from a focused chart. The canvas `aria-label` now names the two
  keys alongside the others (`b` back through the visited windows, `B` forward again).

### Fixed

- **Outlier clamping now detects the group its documentation describes.** The rule
  `clampOutliers` implemented was narrower than the one intended: it looked for a 3× jump
  between **two neighbouring values inside** the top 5 % of the visible samples, so a
  dominant spike over a dense tail — effectively every multi-series chart — was never
  detected, and the clamp toggle visibly did nothing (the button showed active, the axis
  stayed put). The rule is now the one the docs described: the top `clampOutliersShare`
  (5 %) of the visible samples are the candidate group, `bulk` is the largest value that
  does not belong to it, and the group clamps when the top value exceeds
  `clampOutliersFactor` × bulk. Up to K samples may now sit between `bulk` and `limit` —
  a dense tail under a spike — which `clampValue` lets through: they draw just under the
  edge and the tooltip reports them unclamped. The per-plot flag, the ink policy, the
  hit test and the rate-axis composition are unchanged; `demo/clamp-tuning.html`'s
  "just below the threshold" control card moved from 2.9× to 2.8× so it keeps testing
  the no-clamp side of the new threshold.

- **Clamp marks now sit on the axis the chart actually drew.** The clamp line a block
  proposes (`bulk / clampBulkFrac`) is only the *proposed* plot edge: as soon as a second
  block shares the axis — above all the two resolution tiers of a signal mid-cross-fade —
  the edge that comes out is a blend of both, and the ink was still being cut, and the
  arrowheads still placed, at the proposal. On a clamped chart in the fade band that showed
  as arrowheads over spikes that plainly stayed inside the plot box, next to spikes that
  ran out of the box with no arrow at all. The record is now re-stamped with the settled
  axis edge, so "past the limit" and "outside the box" mean the same thing again for the
  renderer, the arrowheads and the hit test. A chart with a single block is unaffected —
  there the proposal *is* the edge. Coalesced fetch blocks inherit their members' record
  instead of re-deriving one from the merged data, which had the same defect: the merged
  sample set is not the one the axis was built from.

## [0.10.6] - 2026-09-12

### Added

- **Outlier clamping ("Kappung").** One or a few extreme values can own almost the whole
  y-axis and squash the rest of the data against the zero line. `clampOutliers: true` makes
  the chart detect that top group per visible window and rescale the axis from the bulk
  alone: the bulk keeps `clampBulkFrac` (default 0.8) of the plot height and the axis edge
  lands on `bulk / clampBulkFrac`, while the truncated ink is marked so it visibly continues
  beyond — an arrowhead whose apex touches the plot edge. The detection rule is
  `clampOutliersFactor` (default 3: an outlier is at least three times the max of the rest)
  and `clampOutliersShare` (default 0.05: at most 5 % of the visible samples may belong to
  the group). The ink follows per family: bars truncate at the edge — shaft topped out a few
  pixels below it, arrowhead completing it, the clamped
  section — point markers and the glyph renderers (error bars, candles, OHLC) draw just
  below the same arrowhead, and the line and area family deliberately draws through the
  TRUE values, so a clamped line visibly leaves the plot box toward the real point instead
  of being flattened onto a value the data never had. Off by default — with it off nothing
  about the extent, the paint or the hit test changes. Per plot, a block's own
  `clampOutliers` overrides the global setting in both directions and rides through
  `rollupBinned` to a derived tier. The `waterfall` and laned renderers (`heatmap`,
  `horizon`, `gantt`) do not take part: clamping a delta would detach the bar from the
  running total, and a lane axis has no magnitude to squash. Tooltips keep reporting the
  real value and append a muted `▲ clamped to axis` hint on a truncated hit;
  `onHoverDataCallback` delivers the hit's `clamped` flag as a new fifth argument (the
  four-argument contract is unchanged). The defaults are visual-tuned starting values —
  `demo/clamp-tuning.html` puts sliders on the factor, share and bulk fraction next to
  twelve chart cards in one viewport-sync group. See
  [Outlier clamping](doc/configuration.md#outlier-clamping).

- **Outlier clamping flips at runtime, and the `c` key flips it.** `ts.setClampOutliers(on)`,
  `ts.getClampOutliers()` and `ts.toggleClampOutliers()` switch the feature after
  construction — the chart redraws on the spot, the data is untouched, and switching back
  restores the axis exactly. `toggleClampOutliers()` returns the state now in force, so a
  host's own button can relabel itself without reading the setting back; that is what the
  new Clamp button on `demo/index.html` does. The toggle moves the **global** setting only:
  a block carrying its own `clampOutliers` keeps deciding for itself, in both directions,
  exactly as before. With `keyboard: true` the `c` key is bound to it (`Ctrl+C` stays Copy —
  any modifier is handed back to the browser).

### Changed

- **The centre-follow key moved from `c` to `n`.** `c` now toggles outlier clamping, so the
  third follow anchor — "now" in the middle of the window — is on `n`. `f`, `p`, `F` and `P`
  are unchanged, and `ts.centerNow()` itself is unchanged; only the key that calls it moved.
  A page that documents the chart's keys to its users has to say `n` from here on. See
  [Keyboard](doc/configuration.md#keyboard).

## [0.10.5] - 2026-09-01

### Fixed

- **The selection outline no longer thickens the chart around it.** Drawing the 2px
  selection frame left the canvas line width at 2, and everything stroked afterwards
  inherited it: the plot frame and the now-line in the same frame, the grid lines and the
  year/month/day separators from the next frame on — most visible on a calendar-style
  gantt chart next to a bar block. The outline now draws inside its own saved state, and a
  regression test pins the line width back to the ambient 1.

## [0.10.4] - 2026-09-01

### Added

- **Persistent selection.** `ts.setSelection({ slotSec, key })` marks one bar with a 2px
  outline in the new `selection` palette colour (defined in all four themes). The marker
  survives refetches, polls, zoom and viewport moves, and repaints only while the
  referenced bar is actually drawn — a visible series, the dominant block of a resolution
  cross-fade, a non-skipped partial bin, inside the viewport. A bar that scrolled out
  paints nothing and returns when the data does, so a host never has to re-validate the
  selection; `ts.getSelection()` reports the current selection with a `resolved` flag,
  and `ts.clearSelection()` drops it. Today honoured by the `multibar` renderer.

## [0.10.3] - 2026-08-31

### Changed

- The version tag on the canvas is now **opt-in and off by default**. Every chart used to
  draw `timeseries.js <version>` in a small clickable pill in the bottom margin, whether
  its host wanted it or not. That pill is gone — along with its hover cursor and the click
  that opened the repository — and an embedded chart now draws nothing about itself unless
  asked.

### Added

- `versionMark: true` draws the library name and the build it was cut from bottom-right
  inside the plot area, in two colours: `timeseries` in `colors.text`, `.js` and the
  version in the new `colors.versionMark` palette key (defined in all four themes). It is
  low-alpha, scales with the plot, and skips itself entirely on a chart too small to carry
  it. Unrelated to the image `watermark` option — both can be on at once. All demo pages
  turn it on. See [Version watermark](doc/configuration.md#version-watermark).
- **Follow mode is reachable from the keyboard**, which until now could pan and zoom but
  never get back to the rolling state. Five letters enter it, anchored where the letter
  says: `f` puts "now" at the right edge, `p` at the left, `c` in the middle. All three
  keep the current window width and slide it onto now, animating over `zoomDuration`.
  `F` and `P` are the same two anchors with the other span: rather than sliding, they pin
  the far edge and stretch the window out to now — `F` holds the left edge, `P` the right —
  so the window comes to cover "from where I was looking, up to the present". Once there
  they roll identically to `f` and `p`; case picks the span left on screen, never how the
  window then moves. A window lying entirely on the wrong side of now falls back to the
  lowercase behaviour. The three new anchors are on the API too, as `centerNow()`,
  `followNowStretch()` and `previewNowStretch()`, next to the existing `followNow()` and
  `previewNow()`. See [Configuration → Keyboard](doc/configuration.md#keyboard).
- **Six keys jump to a calendar unit**, the counterpart to the follow keys: `t` goes to
  today 00:00–24:00, and `d`, `w`, `m` and `y` to the day, ISO week (Monday to Monday),
  month or year that **the middle of the window you are looking at** falls in — from a
  window over last March, `m` gives you last March. Like every navigation they leave follow
  mode. New on the API as `zoomDayAt(t)`, `zoomWeekAt(t)`, `zoomMonthAt(t)` and
  `zoomYearAt(t)`: the timestamp counterparts to `zoomWeek`/`zoomMonth`/`zoomYear`, for a
  caller holding a moment rather than calendar numbers. All four resolve on local
  boundaries, so a day across a daylight-saving change is 23 or 25 hours rather than a
  wrong 24, and `zoomWeekAt()` gets the week right across new year, where the ISO
  week-numbering year and the calendar year disagree.
- **Two more keys are switches rather than movement.** `l` shows or hides the legend, and
  `g` turns grid snapping for the arrow keys on or off (`togglePanSnap()`, new alongside
  `setPanSnap`/`getPanSnap`; it returns the mode now in force). `g` deliberately does not
  move the window onto the grid — it changes what the *next* arrow press does.
- **`attachLegend()` now registers its controller with the chart**, which is what lets `l`
  reach it: the controller used to go to the caller only, leaving the chart with no way to
  know an overlay existed. `destroy()` unregisters again. The slot is public as
  `ts.setLegend(ctrl)` / `ts.getLegend()` / `ts.toggleLegend()` and accepts any object
  carrying a `toggle()`, so a host that built its own panel can register that and inherit
  the same key. `toggleLegend()` with nothing registered does nothing, silently.

### Changed

- **The keyboard handler now ignores keys carrying Ctrl, Alt or Meta** and hands them back
  to the browser, so a focused chart no longer risks swallowing `Ctrl+F` (Find) or `Ctrl+P`
  (Print). The arrow keys never carried a modifier meaning, so nothing that worked before
  changes.

## [0.10.2] - 2026-08-30

### Added

- **Two opt-in data-source adapters: WebSocket and DuckDB-WASM.** Both live in
  `src/adapters/` and register a `source-type` on import, so a page that does not
  use them does not pay for the registration. **WebSocket** keeps a rolling
  `multiline` `PointSeries` of the most recent `windowMs` (default 1 h) of
  messages received from a caller-supplied feed; the wire format is yours, and a
  caller-supplied `transform(msg) → { t, values }` maps it onto the plot shape.
  **DuckDB-WASM** re-runs a SQL query against an in-browser DuckDB on every
  viewport change. The SQL is a template with `:tmin` / `:tmax` / `:mspp`
  placeholders, and the page supplies the `AsyncDuckDB` instance via `db` or a
  `dbFactory`. Connection failures and SQL errors are reported via
  `console.warn` and the previous block is kept on screen.
  See [Data sources → WebSocket](doc/sources.md#websocket-adapter) and
  [Data sources → DuckDB-WASM](doc/sources.md#duckdb-wasm-adapter). New demo
  pages: `demo/websocket.html` and `demo/duckdb-wasm.html`.
- **`initialView` now accepts a `[tmin, tmax]` window** in addition to a named navigation
  method. The window is applied synchronously, before the first paint, so a host that has
  computed its own start window (from data-source metadata or URL parameters) no longer
  sees the default 24 h frame flash before the real window animates in. `Date` objects
  are accepted alongside ms timestamps. Malformed input (wrong length, `NaN`, `tmax <=
  tmin`) falls back to the 24 h default with a `console.warn`.
- **`follow` constructor option** for the explicit rolling start state, independent of
  the start window. `true` rolls while keeping "now" where it sits in the start window
  (so an explicit `initialView: [tmin, tmax]` is preserved instead of snapping back onto
  now); `false` stops; a number `0`–`100` sets the fraction directly. Applied after
  `initialView`, so the `onStop` / `onFollow` callbacks fire for the start state — a
  follow toggle can be wired straight to those and stay in sync without a manual
  `ts.stop()` after construction. `autoFollow` is unchanged: it still means "start
  rolling once the right edge reaches the present", not "start rolling now". The
  direction semantics of `ts.follow(fraction)` and `previewNow` / `followNow` were also
  corrected in the API reference, where the previous description had 0 and 100 swapped.

### Changed

- **`doc/sources.md` is now in step with the code.** The top-of-page summary lists the six
  built-in sources plus the two opt-in adapters (previously the adapters were missing and
  Prometheus / Home Assistant / InfluxDB still appeared under "What is not built in yet").
  Each adapter has a dedicated section with options, behaviour notes and a
  copy-pasteable example.

## [0.10.1] - 2026-08-30

### Added

- **Two new plot types, and two options that turn `multiline` into an area chart.**
  The area family was the largest remaining gap in the built-in set: `multiline`
  could draw a line but not shade under it, and a stacked composition over time —
  arguably the most common time-series chart there is — could not be drawn at all.
  **`stackarea`** sums the visible series per slot and draws each as a band on top
  of the running total, so the outline is the total and each band's thickness is
  that series' share of it. Hiding a series closes the stack up rather than
  leaving a hole, and the y-axis is measured from the stacked total.
  **`ohlc`** is the bar form of `candlestick`: a high–low line with the open
  ticked off to the left and the close to the right. It reads exactly the same
  block and the same `roles` mapping, and draws thinner — which is what keeps it
  readable at bin widths where a filled body turns into a blob.
- **`plot.step` and `plot.fill` on `multiline`** (both also honoured by
  `stackarea`, and both applying to binned and point blocks). `step: 'after'`
  holds each value across its own bin instead of sloping to the next one, which is
  what a binned slot actually claims — nothing was measured part-way through it;
  `'before'` raises the value at the previous point. `fill: true` shades each
  series down to the zero line, under the stroke, clamped to the plot box so a
  far-off zero line cannot paint over the axis. Series are filled independently
  and therefore overlap; use `stackarea` to stack them.
- **`heatmap` and `horizon`, and a lane axis that is no longer gantt's alone.**
  A *categorical* y-axis — each series owning a horizontal band, the axis
  labelled with names rather than numbers — already existed, but it was welded to
  `category: 'span'`, so `gantt` was the only renderer that could ever have one.
  It is now a property of the **renderer** (`lanes: true` plus a `layout` hook
  that stamps `laneCount`/`yticks`), which is what lets a *binned* block have one.
  **`heatmap`** draws one coloured cell per slot per lane. Its default colour is
  each series' own colour at an intensity that follows the value, so it re-themes
  with everything else and two lanes stay distinguishable; `plot.colorScale` takes
  an explicit sequential palette of hex stops instead.
  **`horizon`** folds each series into a short band — the value cut into
  `horizonBands` slices drawn on top of one another with rising intensity, so a
  band a third the height reads as well as the full line would. Negatives mirror
  from the band's top edge, optionally in `horizonNegative`.
  Both take `plot.lanes` to fix the row order and labels, and `vmin`/`vmax` to pin
  the range their colours are scaled against — which is measured over the whole
  block, never the viewport, so panning cannot recolour a cell.
- **`waterfall`** — cumulative bars, where each starts where the previous one
  ended, so the chart reads as a running total broken into its contributions.
  `plot.totals` names the slots that restate the sum from zero (the subtotal and
  total bars), `plot.waterfallColors` colours rising, falling and total apart,
  and `connect: false` drops the leader lines. Two things follow from the total
  being cumulative and both are load-bearing: it accumulates from the block's
  first slot rather than from the left edge of the viewport, so panning cannot
  make every bar jump; and the y-axis follows the running total rather than the
  largest single step, so twelve steps of +10 are drawn on an axis reaching 120.
- **`cumulative: true` in the renderer contract**, with
  `TimeSeries.isCumulativeType(type)` and `TimeSeries.waterfallLevels(plot)`.
  The renderer, the y-extent scan and the hit test all read the same levels from
  that one function, which is the only way three consumers can agree on where a
  floating bar actually is.
- **`stacked: true` in the renderer contract**, with `TimeSeries.isStackedType(type)`
  to read it back. Whether a type sums its series per slot decides how the y-extent
  is measured, and the core previously knew it only as a literal comparison against
  `'multibar'` — so a second stacked renderer had no way to be measured correctly
  without editing the core. This is the same declaration `values: 'array'` already
  makes, and it fails the same way when omitted: the axis is measured from the
  tallest single series and the top of every stack is quietly clipped.

### Fixed

- **`multiline` no longer draws an explicit `null` as a dive to zero.** The binned
  branch broke the line only on `undefined`, so a slot carrying `null` was drawn at
  `Y(0)` — a spike to the axis indistinguishable from real data. Both shapes now
  break on either, which is what the point branch always did. A gap in the *slot
  numbering* is still bridged, unchanged and deliberate: `multiline` is the
  interpolating renderer.
- **A coalesced block no longer loses its draw-affecting metadata.** Blocks merged
  across fetch margins carried `connect` but nothing else, so a coalesced block
  drew differently from the blocks it was built from. `step`, `fill`, `lanes`,
  `colorScale`, `vmin`/`vmax`, `horizonBands`, `totals`, `waterfallColors`,
  `roles` and `candleColors` now ride along too — for the laned types that matters
  most, since two blocks each deriving their own lane order would put the same
  series in a different row on either side of the margin.

## [0.10.0] - 2026-08-28

### Added

- **Three new plot types that draw a distribution without interpolating it.**
  `quantile-bands` connects the percentile values of neighbouring bins with straight
  lines through their centres. That reads as a trend, but it also draws a value for
  every instant between two measurements — instants in which nothing was measured.
  The three new renderers read the very same block and stay inside the bin the
  values belong to.
  **`quantile-steps`** is the direct swap: same ladder, same shading, same bold
  median, except each percentile is a horizontal segment spanning its own interval,
  joined to its neighbour by a vertical riser. `plot.connect = false` drops the
  risers too, leaving the segments free-standing.
  **`error-bars`** draws a marker on the ladder's centre rung with a whisker over
  each symmetric percentile pair — innermost bold, outermost thin and capped.
  **`candlestick`** draws a wick from the outermost pair, a body from the next pair
  in and a median tick: the box plot a percentile ladder actually supports. With
  `plot.roles = { open, high, low, close }` (indices into the value array) it
  instead draws true OHLC candles, rising ones hollow and falling ones filled — the
  classic convention, which needs no second colour and so re-themes with the series.
  `plot.candleColors = { up, down }` overrides that.
  Several series in one bin are dodged apart rather than drawn on top of each other,
  and the row closes up when one is hidden.
- **Ladder blocks are hoverable and clickable**, `quantile-bands` included. A bin is
  the hit target and the whole percentile array arrives as the callback's `value`.
  The shipped tooltip renders one labelled row per rung, highest first (`p95`, `p75`,
  …), retargetable with the new `percentileLabel` option. Hidden series are not
  hittable — unlike the stacked-bar hit test, which still is.
- **`values: 'array'` in the renderer plugin contract**, reported back by
  `TimeSeries.isBandedType(type)`. The core branches on whether a plot type stores an
  array per slot in three places, and a type missing from all three used to fail
  silently: `array * number` is `NaN`, `NaN >= 0` is false, so the y-extent scan
  measured nothing and the axis quietly fell back to the block's declared `max`.
  Declaring it once on the plugin now covers all three. `TimeSeries.ladderPairs(n)`
  is exported alongside it, so a third-party ladder renderer reads `plot.percentiles`
  the way the built-in four do.
- **`render` option on the `zabbix` source** — its `[min, avg, max]` cells suit any of
  the four ladder renderers. It applies to every tier at once, since the resolution
  cross-fade groups blocks by `plot.type`.
- **`↑`/`↓` zoom from the keyboard**, halving and doubling the window on the grid,
  and **`Shift`+arrow** as the single-cell variant of each direction (`←`/`→` step
  one cell instead of a page, `↑`/`↓` change the cell count by one). The chart was
  previously not zoomable without a mouse.
- **`Shift`+mouse wheel pans** horizontally, continuously.
- `panSnap: 'grid' | 'off'` option plus `ts.setPanSnap()` / `ts.getPanSnap()` —
  `'off'` moves by the exact current width and never rounds.
- `ts.zoomStep(dir, opts)`, `ts.snapView()` and `ts.getSnapGrid()`.
- `ts.pan(dir, opts)` takes `{ cells: n }` and `{ snap: false }`.

### Changed

- **Keyboard navigation now snaps to the labelled axis grid at every zoom level.**
  Arrow keys move the viewport in whole cells of the coarsest x-axis level that is
  currently labelled and fits the window, so they land on boundaries you can read:
  a window of 18:55–20:04 pages to 20:00–21:00, a six-hour window pages six full
  hours on *without changing width*, a window over a day lands on midnight and one
  over a month on the first. Previously each edge was snapped independently and the
  step count derived from the result, which drifted (18:55–20:04 → 20:04–21:13),
  grew the window (6 h → 7 h on the first press), never used a finer unit than the
  second (a 40 ms window paged a full second), and ignored steps like 5 or 15
  minutes entirely.
  Attaching the grid rounds the window once, by at most 20 % of its width; from
  then on it is held, so repeated paging is exact and the width never drifts.
  Wheel, drag and pinch are never snapped and release the grid.

- **`quantile-bands` now drops a bin the partial-bin policy dropped.** A block whose
  `data_until` leaves under 10 % of its last bin covered had that bin excluded from
  the y-extent and from hit testing, but still drawn. All four ladder renderers now
  agree.

### Removed

- The module-level exports `panSnapUnit`, `panSnapEdge` and `PAN_TOLERANCE`, which
  implemented the old edge-wise snapping. `panFloor`, `panAdd` and `panDiff` remain;
  the new grid helpers `floorToGrid`, `addGrid`, `gridCell`, `nearestGrid`,
  `pickGridLevel` and `GRID_TOLERANCE` are exported alongside them.

## [0.9.1] - 2026-08-25

### Added

- **Partial bins.** A block can now declare `data_until` — the point past which
  it simply has no data yet, such as an ETL high-water mark. The bin holding
  that point is only partly covered, and drawn at full width it is both too
  short (it holds a fraction of a bin's worth) and too long (it reaches into a
  span that holds nothing). `ts.setPartialBins('clip')` puts the bar's right
  edge on the mark; `'scale'` additionally divides its height by the filled
  fraction, so the bar's *area* still equals the value it holds and its density
  matches the full bins beside it. That factor is also the rate-correct one, so
  it composes cleanly with `setRateUnit`.

  Only blocks marked `extensive` are ever scaled — an average or a percentile is
  already per-unit and falls back to clipping. A bin filled to less than 10 % is
  left out of the drawing, of the y-axis extent and of hit-testing alike, since
  below that the extrapolation is noise rather than data. Tooltips and
  drill-down keep reporting the raw value in the bin.

  The default is `'full'`: without opting in, not a pixel changes.

## [0.9.0] - 2026-07-30

First published release. The library has been developed and deployed from `main`
for some time; what changes here is that a **specific, immutable version can now
be installed and pinned** instead of only the always-latest build on GitHub
Pages.

### Added

- **npm package** — `npm i @hgruber/timeseries.js`, which also makes pinned CDN
  URLs available via jsDelivr and unpkg
  (`…/npm/@hgruber/timeseries.js@0.9.0/dist/timeseries.min.js`). The package is
  scoped because the unscoped name collides with the existing `timeseries-js`,
  which npm's name-similarity check rejects. Both the ES modules under `src/` and
  the IIFE bundles under `dist/` ship in the tarball; `exports` resolves `import`
  to the former and everything else to the latter.
- **GitHub releases** carrying `timeseries.js` and `timeseries.min.js` as
  attachments, for hosting a fixed build yourself.
- `TimeSeries.BUILD` alongside `TimeSeries.VERSION`, identifying the exact build
  when it is not a release (a Pages deploy reports the commit it was built from).

### Changed

- **The version number is now a semver signal, not a build counter.** It
  previously incremented by one on every commit and deliberately carried no
  compatibility meaning, which is incompatible with pinning. It now changes only
  at a release, and the increment reflects what changed. Build identity moved to
  `BUILD` (see above), so the on-canvas version pill still names the exact build.

### Feature set at this release

For anyone arriving at the project with this release, the library covers:

- Fluid navigation (drag to pan, wheel to zoom, animated transitions), a
  calendar-aware time axis with ISO week numbers and holidays, and correct
  daylight-saving handling in the browser's local time zone.
- Rolling "follow" mode, viewport sync across instances, keyboard paging, touch
  gestures, and LTTB downsampling.
- Renderers: stacked bars, lines, points, scatter, percentile bands, and
  calendar/Gantt spans.
- Data sources: Zabbix JSON-RPC (zoom-adaptive, cross-faded history/trends band),
  CalDAV calendars, and static/generated data — plus a plugin interface for both
  renderers and sources.
- Resolution tiers that cross-fade into each other, with an optional rate axis so
  the two tiers of an accumulated signal draw at the same height.
- Opt-in tooltip and series-visibility legend overlays that follow the palette.
- Four built-in themes and a fully overridable colour palette.

[Unreleased]: https://github.com/hgruber/timeseries.js/compare/v0.10.12...HEAD
[0.10.12]: https://github.com/hgruber/timeseries.js/compare/v0.10.11...v0.10.12
[0.10.11]: https://github.com/hgruber/timeseries.js/compare/v0.10.10...v0.10.11
[0.10.8]: https://github.com/hgruber/timeseries.js/compare/v0.10.7...v0.10.8
[0.10.7]: https://github.com/hgruber/timeseries.js/compare/v0.10.6...v0.10.7
[0.10.6]: https://github.com/hgruber/timeseries.js/compare/v0.10.5...v0.10.6
[0.10.5]: https://github.com/hgruber/timeseries.js/compare/v0.10.4...v0.10.5
[0.10.4]: https://github.com/hgruber/timeseries.js/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/hgruber/timeseries.js/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/hgruber/timeseries.js/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/hgruber/timeseries.js/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/hgruber/timeseries.js/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/hgruber/timeseries.js/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/hgruber/timeseries.js/releases/tag/v0.9.0
