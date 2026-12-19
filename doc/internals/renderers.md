# Internals — renderers

Why the renderer layer is shaped the way it is. The *how to use it* side lives in
[Data formats](../data-formats.md) and [Plugins](../plugins.md); this page is the
reasoning behind those, and the record of what breaks when a rule is dropped.

Source: `src/renderers.js`, `src/gantt.js`.

## Plugin interfaces

**Renderer plugin** (`src/renderers.js`):
```js
TimeSeries.registerRenderer({
  type: 'my-type',
  draw(plot, rctx) { /* rctx: { c, X, Y, ppms, ppv, margin, plotWidth, plotHeight } */ },
  highlight(plot, n, item, rctx) { /* optional */ },
  coalesce(plot) { /* optional — key; blocks sharing it are merged before draw */ },
  values: 'array', /* optional — declares a ladder renderer, see below */
  stacked: true,   /* optional — declares that series sum per slot, see below */
  cumulative: true,/* optional — values are deltas; see `waterfall` below */
  lanes: true,     /* optional — categorical y-axis; see The lane axis below */
  layout(plot) { /* required with `lanes` — stamps laneCount/yticks; idempotent */ },
});
```

**`values: 'array'` is load-bearing, not decoration.** The core branches on "does this
type store an array per slot" at three sites in `src/timeseries.js` (the `pushData`
concat allow-list, the extent recompute beside it, and the y-extent scan in
`prepare_grid`). Those used to test the literal string `'quantile-bands'`; they now call
`isBandedType()` from `src/renderers.js`, which `registerRenderer` populates from this
field. A type that fails to declare it does **not** error — `array * number` is `NaN`,
`NaN >= 0` is false, so the extent scan contributes nothing and the axis silently falls
back to `plot.max`. That silence is the whole reason the flag exists.

**`stacked: true` is the same move for the y-extent.** A stacked type's tallest point in
a slot is the *sum* of that slot's series; an unstacked one's is its largest single
series, and `prepare_grid` has no other way to tell them apart. This was the literal
`plot.type === 'multibar'` until `stackarea` needed the same treatment, i.e. it was a fact
only the core knew and a second stacked renderer could not declare. It now reads
`isStackedType()`, populated by `registerRenderer` from this field, and the same flag also
puts the type on the `pushData` concat allow-list (which likewise tested `'multibar'`).
Omitting it fails as quietly as the banded case, mirror-imaged: the axis is measured from
the tallest single series and the top of every stack is clipped off.

## Plot object shape

Renderers receive a `plot` object with:
```js
{
  type: 'multibar' | 'multiline' | 'multipoint',
  interval_start: number,  // Unix seconds
  interval_end: number,    // Unix seconds
  interval: number,        // seconds per slot
  count: number,
  min: number, max: number,
  data: { [slotIndex]: { [seriesId]: value } }
}
```

`plot.category` selects between three shapes: the binned default (above), `'point'`
(`data` is an array of `{t, values}`, extent from `plot.tmin`/`tmax`), and `'span'`.
Orthogonally to `category`, a binned block's slot values may be **arrays** rather than
numbers — see *Ladder renderers* below.

An optional `extensive: true` marks the values as amounts accumulated over the bin (counts,
sums) rather than already per-unit (averages, percentiles, gauges) — see
[the rate axis](core.md#the-rate-axis--setrateunitseconds-opts).
It is inert unless `setRateUnit()` is in use.

## Span plots (`category: 'span'`) and the gantt renderer

Spans are for data with arbitrary start/end pairs — calendar events, jobs, outages — where bar
width means duration rather than a slot on a shared grid:
```js
{
  type: 'gantt', category: 'span',
  tmin, tmax,                        // ms epoch — window this block covers
  layout: 'calendar' | 'packed',     // one row-block per lane, or greedy-packed into one band
  appearance: 'bar',                 // default glyph; override per event
  lanes: [{ id, label, color }],     // 'calendar' layout
  data: [{ id, lane, start, end, label, color, group, appearance, yPos }],
}
```
`layoutSpans(plot)` (`src/gantt.js`) assigns `_row` to each event — a packed row, or the
`FLOAT_ROW` (-1) sentinel for events pinned with `yPos` — and derives `laneCount`, `yticks`
(lane names for the y-axis) and `laneBounds`. It's idempotent and stamped via
`plot._laidOut`; `prepare_grid` calls it before computing the y-extent, so **mutating `data`
(or the span options) in place requires clearing `plot._laidOut`**. Rows occupy the value
space `0…laneCount`, which is what lets the existing `Y()`/`ppv` transforms and axis
animation carry them unchanged.

**`appearance`** picks the glyph per event: `'bar'` (default), `'arrow'`, `'bracket'` or
`'line'`; any other value falls back to `'bar'`. It is read by `spanStyle()` and resolved
once in `barRect()`, which carries the glyph metrics (`lineY`, `headLen`, `headHalf`,
`tickH`) on the returned rect so draw, highlight and the hit test all read the same
geometry. Line glyphs need no `yPos` — a packed line glyph draws through the centre of its
own row.

**`yPos`** pins an event absolutely in the plot (0 = floor, 1 = ceiling), independent of any
lane: pinned events are excluded from `pack()` **and** from lane discovery (so `lane` may be
omitted, and a pinned event appends no lane), stamped `_row = FLOAT_ROW`, and may overlap
each other. Their vertical extent lives in `spanHitBand(plot, ev, ppv)` — also in
`gantt.js` and also exported — which `get_element` **imports** rather than re-derives: the
yPos clamp is the one piece of the geometry that is easy to get subtly wrong twice, and the
import makes the drift impossible. Packed events deliberately keep the forgiving whole-row
band.

`group` is optional and only affects row *packing*, not drawing: within one lane, `pack()`
prefers to reuse the same row for every event sharing a `group` value, as long as that row is
still free at the event's start (falling back to ordinary first-fit otherwise, so it can never
cause an incorrect overlap). Without it, several short, non-overlapping events that a consumer
considers "the same thing" — e.g. one flapping trigger firing many brief times — can land in
different rows purely because unrelated events on the same lane happened to occupy whichever
row was free at each particular moment. Leave it unset for independent events (the CalDAV source
does; each event is its own thing, nothing to keep together).

Core support for `'span'` lives in four guarded spots in `src/timeseries.js`: extent in `pushData`
and `prepare_grid`, the y-extent shortcut, and the hit test in `get_element` (which mirrors
`barRect()` in `gantt.js` for packed rows and imports `spanHitBand()` for pinned ones —
keep the packed path in step). The hit test's row-range guard moved inside the packed path
when pinned events arrived: a `yPos: 0` event in the topmost lane would otherwise be
silently dropped by the pre-check.

## The area family — `multiline`'s `step`/`fill`, and `stackarea`

`multiline` takes two per-block options (`step: 'after'|'before'`, `fill: true`), and
`stackarea` is the stacked renderer beside it. Both shapes — binned and point — support
all of it. Things worth knowing before touching this family:

- **`lineRuns(plot, sid, rctx)` is the single reading of "where does this series' line
  go".** It replaced two near-identical branches in `multiline` that had already begun to
  drift: the binned one broke a run only on `undefined`, so an explicit `null` was drawn at
  `Y(0)` — a spike to the axis indistinguishable from data. It returns `{runs, binW}`;
  `binW` exists because a `step: 'after'` staircase has to carry its last value *across*
  the bin that value belongs to, which a list of bin-start x-coordinates cannot express.
- **A line bridges a gap in the slot numbering; a filled form breaks on it.** That split is
  deliberate and it is the rule for the whole file: `multiline` and `quantile-bands`
  interpolate by definition, while `stackarea` and `quantile-steps` shade a region, and
  shading across unmeasured time asserts far more than a line through it does. What breaks
  a line is a missing *value* in a slot that exists. Note this page's predecessor in
  `CLAUDE.md`, and the source, both used to claim `multiline` broke on a missing slot; it
  never did.
- **`stackarea` is a type, not a `stack: true` flag on `multiline`** — because
  `prepare_grid` decides how to measure the y-extent from the *type* (`isStackedType`), so
  a per-plot flag would put that decision somewhere the registry cannot see it.
- **`traceRun` traces into the current path; `edgePoints` returns a list.** They look
  redundant and are not: a stacked band is closed by walking its *lower* edge backwards,
  and a path-tracing helper cannot be run in reverse.
- **`coalesceBlocks` carries `step` and `fill` alongside `connect`.** All three change what
  a block draws *between* bins, so a merged block that dropped them would draw differently
  from the blocks it was built out of. `stackarea` registers `coalesce` for the same reason
  `quantile-steps` does — a stack drawn block by block notches at every fetch margin.
- **`fill` clamps its closing edge to the plot box.** The zero line can sit far outside the
  viewport, and an unclamped fill paints over the axis and the margins on its way there.
  The data vertices themselves are *not* clamped, matching every other renderer.

## The lane axis — a renderer property, not a data shape

A **categorical y-axis**: each series or lane owns a horizontal band, the axis prints names
instead of numbers, and the plot occupies the fixed value space `0…laneCount` whatever its
values are. `gantt`, `heatmap` and `horizon` all use it.

This used to be welded to `category === 'span'` — `prepare_grid` called `layoutSpans()` by
name and keyed the extent shortcut off the category — which is why `gantt` was the only
renderer that could ever have a lane axis. The two concerns are now separate:

- **`lanes: true`** declares the axis; `isLanedType()` reports it. It sits beside
  `values: 'array'`, `stacked` and `cumulative` as the fourth thing a renderer tells the
  core that the core cannot infer.
- **`layout(plot)`** is the hook that stamps `laneCount` and `yticks` before draw time.
  `gantt` hangs its existing `layoutSpans` on it; `heatmap`/`horizon` share `laneLayout`,
  which just gives each series a lane. `layoutPlot(plot)` in `renderers.js` dispatches it
  and is called for *every* block each frame, so implementations must be idempotent.
- **The category still decides the *time* extents** (`ptmin`/`ptmax` from `tmin`/`tmax` for
  span and point, from `interval_start` for binned). Only the *y* axis moved. Keeping those
  two apart is the whole point — `gantt` is a span renderer and `heatmap` a binned one.
- **A span block keeps its lane axis whether or not its renderer declares one.** That
  back-compat path is not decoration: a third-party span renderer written before `lanes`
  existed declares neither `lanes` nor `layout`, and without it falls through to the *binned*
  extent scan — which reads `plot.data` as a slot map, while a span block's `data` is an
  array. So `prepare_grid` still calls `layoutSpans` for an unpacked span block and still
  ORs `category === 'span'` into the laned test. `test/laned-types.test.mjs` registers a
  bare span renderer to pin it (verified to fail without the fallback).
- Lane *k* owns `[laneCount-k-1, laneCount-k)`, and the hit test finds a cell from the row
  and the slot alone — structurally the span branch, not the value branches.
- **Events pinned with `yPos` need no lane and append none.** They sit absolutely in the
  plot band (0 = floor, 1 = ceiling), outside the packing, and never shift `laneCount`,
  `yticks` or `laneBounds`; a lane whose every event is pinned still reserves its one row.
- **A hidden lane is blanked, not closed up.** Removing the row would relabel every lane
  below it, so the axis would shift under the user's pointer.

`test/gantt.test.mjs` and `test/gantt-hittest.test.mjs` passing *unchanged* is the
regression proof for this rework; `test/laned-types.test.mjs` asserts `isLanedType('gantt')`
for the same reason.

## `heatmap` and `horizon`

Both binned, both laned, both sharing `laneLayout` and `laneRange`.

- **The colour/fill range is measured over the whole block, not the viewport** — same call
  as the waterfall total accumulating from the first slot. A scale that rescaled itself on
  every pan would make one value read as two colours a second apart. `vmin`/`vmax` pin it.
- **`heatmap`'s default colour is the *series* colour at a value-dependent alpha**, not a
  sequential palette of the library's own. That re-themes for free across all four themes,
  costs no palette to maintain, and keeps two lanes apart at a glance — which one shared
  ramp does not. `plot.colorScale` (hex stops, interpolated) is the explicit opt-in; non-hex
  stops snap to the nearest rather than blending, since an invalid `fillStyle` would
  silently keep the previous colour for the rest of the frame.
- **`horizon` puts its alpha ramp on the colour, never on `globalAlpha`** — that belongs to
  the tier cross-fade, and writing it inside a renderer cancels the dissolve. `withAlpha()`
  was split out of `resolveColor` precisely so the negative-direction colour, which is not a
  series colour, can take the same ramp.
- **`coalesceBlocks` carries `lanes`/`colorScale`/`vmin`/`vmax`/`horizonBands`.** Two fetch
  blocks that each derived their own lane order or colour range would draw the same series
  in a different row and a different colour on either side of the block margin.
  Note the y-extent is still computed per block, *before* the merge — so blocks whose series
  sets differ can still disagree on `laneCount`. Pass `plot.lanes` explicitly if a source
  pushes blocks that do not all carry every series.

## `waterfall` — the one cumulative type

A binned block of **deltas**: each bar is drawn between the running total before its value
and after it. `plot.totals` (slot numbers) marks bars that restate the sum from zero,
`plot.waterfallColors = {up, down, total}` colours the three roles, `connect: false` drops
the leader lines.

- **`waterfallLevels(plot)` is the one place the levels are derived**, and the renderer,
  the y-extent scan in `prepare_grid` and the hit test in `get_element` all call it. Three
  consumers agreeing on where a bar is, by construction — the same arrangement `barRect()`
  in `gantt.js` has to maintain by hand.
- **It is recomputed every frame, deliberately not cached** the way `layoutSpans` stamps
  `_laidOut`. A cache would need invalidating on every path that edits a block, and
  `pushData` edits blocks in place when a polling source supersedes slots. This is the same
  call `partialOf` makes for `data_until`: reading the truth each frame beats maintaining a
  horizon.
- **The total accumulates from the block's first slot, never from the viewport edge.** A
  zero point that moved as you panned would make every bar jump on every drag.
  `test/waterfall.test.mjs` pins this by panning and re-reading the extent.
- **`cumulative: true` is why the y-extent is right.** Measuring a waterfall like an
  ordinary binned block gives the largest single step, which is almost never the height of
  the chart. Third of the same family as `values: 'array'` and `stacked: true`.
- **It has no `coalesce`**, unlike the other bin-local renderers: the running total is
  accumulated from the block's own first slot, so merging two fetch blocks would restart it
  somewhere else and move every bar.
- **`binGeom`'s `k` (the partial bin's area-true factor) is deliberately not applied**, in
  the renderer *and* in the extent scan. That factor means "this amount was accumulated
  over part of a bin", and a waterfall bar's value is a difference between two levels, not
  an amount with an area. Only `skip` and the narrowing apply. The two must skip it
  together or the paint and the axis disagree.

## Ladder renderers — one block, five ways to draw it

Five renderers share one shape: a **binned** block whose every slot holds, per series, an
*array* aligned to `plot.percentiles`. They all declare `values: 'array'`.

| Type | Draws | Interpolates? |
|---|---|---|
| `quantile-bands` | lines through slot **centres**, shaded between | yes |
| `quantile-steps` | a flat segment across each **bin**, shaded between | no |
| `error-bars` | marker on the centre rung, whiskers over the pairs | no |
| `ohlc` | high–low line, open ticked left, close ticked right | no |
| `candlestick` | wick / body / median tick, or true OHLC via `plot.roles` | no |

`quantile-steps`, `error-bars` and `candlestick` exist because the bands draw a value for
every instant between two measurements, and nothing was measured there. They are a
presentation choice, not a data one — the same block feeds all four.

Things worth knowing before touching this family:

- **`ladderPairs(npct)` (`src/renderers.js`, exported) is the single reading of
  `plot.percentiles`.** It returns `{ centre, pairs }`, pairs outermost-first. Three
  renderers need the same decomposition and each deriving it by hand is how they would
  drift. An **even** ladder has `centre: null` and therefore no marker and no median tick —
  rounding to a neighbour would label a value the data never claimed. Note
  `quantile-bands` predates it and keeps its own `Math.floor((npct-1)/2)`; that is
  deliberate, its bold-median index must not move.
- **`binGeom(plot, slot, rctx)`** is the left-edge/width/partial-scale arithmetic the three
  bin-local renderers share; `multibar` predates it and keeps an inlined copy.
- **`dodgeBin()` is only for the glyph renderers.** `error-bars` and `candlestick` draw at a
  single x, so two series would land exactly on top of each other and the upper one would
  erase the lower. Bands and steps must *not* dodge — their translucent fills overlay
  correctly, and the dodge index counts only *visible* series so hiding one closes the row
  up rather than leaving a hole.
- **`coalesceBlocks` now carries a rebased `_partial`.** `quantile-steps` registers
  `coalesce` (to keep risers running across fetch-block margins) *and* reads `_partial`,
  which is exactly the collision the function's docstring used to only anticipate. Only one
  record survives, the one at the highest rebased slot.
- **The hit test is its own branch** in `get_element`, above the multibar loop: a ladder has
  no stack to walk, so the bin is the target and the whole array comes back as `value`,
  raw and unscaled. It grabs within 4px of the ladder's range (the `POINT_RADIUS.multiline`
  idea, in value space) so a min=avg=max hairline stays hittable, picks the ladder whose
  middle is nearest when several overlap, and — unlike the multibar branch, which still
  does not — honours `hiddenSeries`.
- **All tiers of one signal must use the same ladder type**: `_fade` groups by `plot.type`,
  so two types pop rather than dissolve. The `zabbix` source's `render` option therefore
  applies to every tier at once.

## Outlier clamping — the renderer half

The core half of the feature lives in
[core.md](core.md#outlier-clamping--plot._clamped--clampoutliers): `prepare_grid` detects the
outlier group and stamps `plot._clamped = { up: {bulk, limit} | null, down: {…} | null }`,
where `limit` is the value **at the plot edge** — detection proposes `bulk / bulkFrac` and
`prepare_grid` re-stamps it with the edge the axis actually settled on, so a renderer may
take "past `limit`" and "outside the box" to mean the same thing. The renderer's job differs
per family, and the split is deliberate:

| Family | Treatment |
|---|---|
| `multibar` | Segments clamp at `limit`; the **shaft rule** — the drawn bar tops out `CLAMP_HEAD` (9 px) below the plot edge, the `clampMark` arrowhead completes it with its apex touching the edge and its base exactly on the shaft line, so the shaft never reaches into the head. `highlight_multibar` frames the shaft as drawn, not as stored |
| `multiline`, `stackarea`, `quantile-bands`, `quantile-steps` | **The ink is untouched.** Lines, bands and ribbons draw through the TRUE values — a clamped vertex/band leaves the plot box toward the real point — and each clamped value carries the arrowhead at the x where its ink leaves the box, one per series and direction at least `MIN_GAP` (14 px) apart. No hatch, no `clampY` |
| `multipoint`, `scatter` | The marker is the arrow's shaft: it sits `CLAMP_HEAD + r` below the edge, the `clampMark` arrowhead's apex touches the edge with its base exactly at the marker's top |
| `error-bars`, `candlestick`, `ohlc` | Whisker/wick/body/median tick clamped via `clampY` — a cut value sits at the shaft line, just below the arrowhead whose apex touches the edge. Hatch would make no sense on a hairline whisker, so the glyph families carry the arrow alone |
| `waterfall`, `heatmap`, `horizon`, `gantt` | **Excluded.** Nothing is stamped, nothing drawn, the extent identical with the feature on |

- **Why the line/area family keeps its ink true — and still gets the arrow.** Connecting
  two points is a claim about what happened *between* them — the same judgement that keeps
  `multiline` interpolating and `stackarea` shading. A vertex flattened onto a clamp line
  would draw a connection to a value the data never had, and a slope that says the signal
  *landed* where it was merely cut. So the ink stays true, and the line still runs out of
  the plot box. But the slope alone does not always tell the story: a near-vertical riser
  leaves the box at essentially the x it entered it, and a staircase (`step`,
  `quantile-steps`) draws the cut segment horizontally — neither reads as "cut off" rather
  than "peaked and came back". Hence the same arrowhead the other families draw, apex at
  the plot edge at the x where the ink leaves the box, in the series' colour at 0.9 — on
  top of the true ink, never instead of it. One arrow per clamped value, greedily spaced
  `MIN_GAP` (14 px) apart per series and direction: sporadic cuts each get their arrow, a
  dense run collapses to one at its entry and one every 14 px along a long run. Arrowheads
  of different series clamped at the same x overlap — the mark says "a value here was
  cut", the colour is a bonus. `stackarea` marks only the band the edge actually crosses
  (`upper > limit && lower ≤ limit`), the same attribution as multibar's `crossingUp`; the
  direction reads off the band's own top edge, so a band pushed below the bottom limit is
  marked for the series that pushed it there.
- **`clampOf(plot)` is the null-safe read; `clampValue(cl, v)` the clamp in value space.**
  With the feature off (or no record) both pass everything through unchanged — `Infinity`
  limits, no marks — so the with-feature-off arithmetic is *exactly* the old arithmetic, per
  renderer. `clampValue` clamps in both directions (`v > limit` up, `v < -limit` down
  mirrored); a renderer's `Y` already carries `_vscale`, so nothing here may multiply it
  again.
- **`clampY(rctx, cl, raw)` is the DRAWN pixel of a glyph value** — `Y(v)` normally, but a
  value the clamp actually cut sits at the shaft line (`margin.top + CLAMP_HEAD`, mirrored
  at the bottom edge), so the arrowhead has room and the glyph never reaches into the head.
  Values the clamp did not touch pass through `Y` unchanged. It is what makes the glyph
  families a one-call change: every Y-mapping site routes through it.
- **`clampMark(c, x, y, dir, fill)` draws the arrowhead with its APEX at `y`** — callers
  pass the plot edge, so the tip touches the edge — and its base `CLAMP_HEAD` px inward,
  exactly on the shaft line. `CLAMP_HEAD_PX` is exported because the hit test in
  `timeseries.js` must place a clamped point marker's hit circle at the same drawn position
  (the third "keep these in step" arrangement beside `barRect()` and `POINT_RADIUS`).
  The line/area family calls it through **`drawClampMarks`**, which collects the clamped
  values during the draw and paints the marks once at the END of the draw call (so no
  band fill or later series paints over them) under the greedy `MIN_GAP` overlap guard —
  candidates per (series, direction) ascend in x by construction, so one `lastX` per key
  is the only state. `clampDir(cl, v)` is the shared cut test: `'up'`/`'down'` or null,
  mirroring `clampValue`'s split.
- **`collectClampSamples(plot, xLo, xHi, rctx)` must measure what the extent scan measures**
  — stack totals for a stacked type, every array entry for a banded one, per-series values
  otherwise, hidden series excluded, partial bins contributing their scaled value. Detection
  and extent can never disagree about what the block draws, because they sample the same
  pass. Note a ladder block's **rungs count as individual samples**: a 48-bin five-rung
  window samples 240 values, so the top-5 % group is its top 12, and the bulk below the
  group is usually a neighbouring bin's top rung — a dense ladder clamps only when one bin
  clears the factor × the rest's top rung.
- **Alpha lives on the colour, never on `globalAlpha`** — that belongs to the tier
  cross-fade, and writing it inside a renderer cancels the dissolve (the `horizon` rule,
  now twice over). And **no `ctx.clip()`**: no chart content uses one, and none of this
  is going to be the first.
- **Why `waterfall` and the laned family are excluded, not merely unsupported.** Clamping a
  cumulative block would detach a bar from the running total and shift the base of every
  later bar — the drawn chart would stop being a waterfall. A laned block's axis is
  categorical `0…laneCount` with no magnitude to squash, and its colour scale is pinned by
  `vmin`/`vmax` — clamping there would move nothing but lie anyway. Both are pinned by
  tests (`collectClampSamples` returns nothing for them; the extent is identical on/off).

## Series visibility and legends

The core provides the *data* for a legend and never builds DOM for it (the opt-in
[`attachLegend` helper](core.md#dom-overlays-the-tooltip-and-legend-are-the-shipped-exceptions)
does): `ts.getSeries()` returns `[{ id, label, color, hidden }]`
for the series across all active plots, `color` being exactly what was painted (including
any `plot.series_colors` override).

Hiding is instance-wide by series id, not per plot: an id names the same measurement in
every block a source pushes, and hiding it in one block only would flicker as blocks
scroll past. The hidden set reaches renderers through `rctx.hidden` (a `Set`), and
`prepare_grid` excludes hidden series from the y-extent — otherwise hiding the tallest
series would leave the rest squashed against the axis.

`plotSeriesIds(plot)` in `src/renderers.js` is the one place that knows how to enumerate
a plot's series (point / binned / span). Renderers, `getSeries()` and the hit test all
call it rather than re-deriving it.

**Series colours are keyed by series id everywhere.** `multiline`(point) and `scatter`
used to colour by ordinal index instead, which meant hiding one series recoloured all the
ones after it. If you add a renderer, use `resolveColor(plot, seriesId, alpha)`.

## Point hit testing

`POINT_RADIUS` in `src/renderers.js` is the marker half-size per renderer type, shared
between drawing and the hit test in `get_element` — the same "keep these in step"
arrangement as `barRect()` in `gantt.js`. Point plots are hit-tested in *pixel* space
(nearest marker within its radius), unlike bars, which tile the plot area and can be
found arithmetically. Valid only while no renderer downsamples internally; a source
applying `lttb` before pushing is fine, since both draw and hit test then see the
reduced array.

The one bar that does **not** tile its bin is the partial one (see
[Partial bins](core.md#partial-bins--plotdata_until--setpartialbins)):
right of `data_until` nothing is drawn, so `get_element` has to stop there explicitly
instead of inferring the bar from its slot index alone. That is the whole reason the
feature needed a hit-test change, and why a third consumer of the bar geometry had to be
kept in step with the other two.

## Un-stacked scalar hit testing and the hover guide

The stacked-bar branch in `get_element` assumes every binned scalar type draws series from
zero. `multiline` and binned `multipoint` do not, so they have their own branch above it,
and the stacked branch is gated on `isStackedType()`:

- **`hitLine` / `hitMultipointBinned` live in `src/renderers.js` beside the renderers**, so
  the hit geometry and the ink share one reading. `lineRuns()` now carries the slot index
  (or point index) on each point; `hitLine` walks the same segments `traceRun` paints —
  interpolated lines, a staircase's horizontal and vertical pieces, and the trailing bin an
  `'after'` staircase extends past its last vertex. `hitMultipointBinned` measures pixel
  distance to markers at each slot's left edge, clamped markers at the shaft position, with
  `POINT_RADIUS[type] + 2` as tolerance. Both honour `hiddenSeries`, and `plotHitCtx()` in
  `timeseries.js` applies the block's `_vscale` to Y exactly as `scaledCtx` does.
- **The hover guide turns multiline into a crosshair.** With `hoverLine` on, `get_element`
  resolves a multiline block by the slot under the pointer's x (`hitLine(…, anyY)` only
  picks the nearest line for the title row) and returns that slot's series/value, so the
  tooltip works across the whole plot instead of only near the ink. With the guide off the
  branch falls back to the proximity hit (`hitLine` with the `POINT_RADIUS` tolerance) and
  stays single-series. Other types never take the crosshair path.
- **The hover guide line is a timestamp, not a pixel.** `hoverLineTm` stores the hovered
  value's x as a time — slot start for a plain `multiline` or binned `multipoint`, bin
  centre for a staircase and the bar-like families, the point's own time for point plots —
  and `drawHoverLine()` maps it through `X()` every frame; a zoom or resize therefore moves
  the line with the section it names. Spans have a duration, not a section, so they draw
  none. It is a `hoverLine` setting (default on), `setHoverLine()`/`toggleHoverLine()` flip
  it at runtime, and its dash pattern is applied inside `save()`/`restore()` so it cannot
  leak into another renderer.
- **The multiline crosshair tooltip lists every visible series at the slot**
  (`otherSeries()` in `src/tooltip.js`) only while `ts.getHoverLine()` is on. The hit series
  stays the title row so existing formatter hooks that decorate `nodes[0]` keep working;
  every row prints just the value and the interval appears once in the time row. With the
  guide off the tooltip falls back to the single-series body with `(value · interval)`. The
  extra rows are built from `plot.data[n]` and filtered through `ts.getSeries()`'s hidden
  flags.

`ts.zoom()`'s third argument overrides the animation duration for that one transition;
`0` jumps without animating. Omit it for the configured `zoomDuration`.

