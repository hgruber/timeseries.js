# Configuration

Everything is passed to the constructor. Only `canvas` is required; every other key falls
back to the default shown.

```js
const ts = new TimeSeries({
  canvas:         'chart',       // REQUIRED — id of the target <canvas>
  sources:        [],            // source / plot objects — see doc/data-formats.md
  group:          undefined,     // viewport-sync group; instances sharing it move together
  initialView:    'last24',      // navigation method name, [tmin, tmax] window, or null
  follow:         undefined,     // true | false | 0–100; absent = whatever initialView implies
  zoomDuration:   500,           // ms — zoom transition length
  zoomFactor:     0.1,           // wheel-zoom sensitivity (smaller = finer steps)
  autoFollow:     false,         // enter follow mode when "now" reaches the right edge
  keyboard:       true,          // focusable canvas + arrow-key paging and zooming
  panSnap:        'grid',        // 'grid' | 'off' — snap keyboard navigation to the axis grid
  historyDepth:   50,            // how many visited windows b/B step back through; 0 = off
  fadeHi:         2,             // resolution-tier switch point, px of bar width
  fadeLo:         1,             // dissolve band lower edge, px of bar width
  partialBins:    'full',        // 'full' | 'clip' | 'scale' — how an incomplete bin is drawn
  hoverLine:      true,          // dashed hover guide + multiline crosshair (off = single-series proximity tooltip)
  yAxisFormat:    null,          // (value) => string; defaults to SI prefixes
  yAxisLabel:     '',            // unit text above the y-axis, e.g. 'txn/s'
  clampOutliers:  false,         // clamp a few extreme values so the bulk stays legible
  clampOutliersFactor: 3,        // F: the top value must exceed F × bulk
  clampOutliersShare:  0.05,     // the candidate group is the top share of samples
  clampBulkFrac:  0.8,           // bulk max at this fraction of the plot height
  colors:         { … },         // full palette object — see below
  holidays:       { … },         // holiday map — see below
  watermark:      null,          // URL string or HTMLImageElement, drawn behind the chart
  watermarkWidth: 0.63,          // watermark width as a fraction of plot width
  watermarkAlpha: 0.2,           // watermark opacity, 0 … 1
  versionMark:    false,         // draw the "timeseries.js <version>" text watermark
});
```

## Every option

| Option | Type | Default | Notes |
|---|---|---|---|
| `canvas` | string | `'timeseries'` | `id` of the `<canvas>`. Must be in the DOM with a non-zero CSS size. |
| `sources` | array | `[]` | Source / plot objects; each needs a `source-type`. |
| `group` | string | — | Shared viewport-sync group. Same as calling `ts.joinGroup(name)`. |
| `initialView` | string \| [number, number] \| null | `'last24'` | Any navigation method name (`today`, `thisWeek`, `lastMonth`, …). A `[tmin, tmax]` window in ms (Date objects also accepted) is applied synchronously, before the first paint. `null` keeps the default window. |
| `follow` | boolean \| number (0–100) | — | Explicit follow state, independent of the window. `true` rolls while keeping "now" where it sits in the start window; `false` stops; a number sets the fraction directly. Applied after `initialView`, so `onStop` / `onFollow` fire for the start state too. Absent = whatever `initialView` implies (named `last24`/`next24` start rolling; everything else starts stopped). |
| `zoomDuration` | number (ms) | `500` | Click / `zoom()` transition length. |
| `zoomFactor` | number | `0.1` | Mouse-wheel zoom step. |
| `autoFollow` | boolean | `false` | Start rolling once the right edge reaches the present. `follow` is the explicit "roll now"; `autoFollow` is the trigger that starts it later. |
| `keyboard` | boolean | `true` | Focusable canvas and arrow-key navigation — see [below](#keyboard). |
| `panSnap` | string | `'grid'` | `'grid'` snaps keyboard navigation to the labelled axis grid, `'off'` moves continuously — see [below](#keyboard). |
| `historyDepth` | number | `50` | How many visited windows the history keeps, and therefore how far `b` / `ts.back()` reach. `0` switches the history off; `back()` and `forward()` then always report `false` — see [below](#keyboard). |
| `fadeHi` / `fadeLo` | number (px) | `2` / `1` | Resolution-tier switch point and dissolve band — see [Resolution tiers](tiers.md). |
| `partialBins` | string | `'full'` | How the bin holding a block's `data_until` is drawn — see [Partial bins](api.md#partial-bins). |
| `hoverLine` | boolean | `true` | Draw a subtle dashed vertical guide where the hovered value sits (vertex for plain `multiline`/`multipoint`, bin centre for stepped/bar plots, point x for point plots). With it on, `multiline`/`multistep` is a crosshair over the whole plot and the tooltip lists every visible series at the slot; with it off, each plot gets a single-series proximity tooltip only. See [Appearance](api.md#appearance). |
| `yAxisFormat` | function | SI format | `(value) => string` for y-axis tick labels. |
| `yAxisLabel` | string | `''` | Unit caption above the axis. |
| `clampOutliers` | boolean | `false` | Clamp a few extreme values so the bulk stays legible — see [below](#outlier-clamping). Off by default: with it off nothing about the chart changes at all. |
| `clampOutliersFactor` | number | `3` | The factor rule: the top value must exceed this × bulk. |
| `clampOutliersShare` | number | `0.05` | The candidate outlier group is the top share of the visible samples; must be `0 < share < 0.5`. |
| `clampBulkFrac` | number | `0.8` | Where the bulk max sits, as a fraction of the plot height. The clamp scale is `bulk / clampBulkFrac` — the value that lands at the plot edge. |
| `colors` | object | light theme | A **full palette object**, not a name — see below. |
| `holidays` | object | German set | Fixed and Easter-relative holidays — see below. |
| `watermark` | string \| Image | `null` | Background image, behind all chart content. |
| `watermarkWidth` | number | `0.63` | Fraction of the plot width. |
| `watermarkAlpha` | number | `0.2` | `0`–`1` opacity. |
| `versionMark` | boolean | `false` | Draw `timeseries.js <version>` bottom-right inside the plot — see [below](#version-watermark). Independent of `watermark`. |

### How options merge

`colors` is merged **key by key** with the defaults, so a partial override keeps the rest of
the palette. Everything else — **including `holidays`** — replaces the default wholesale.
That asymmetry is deliberate: an undefined colour would reach the canvas as an invalid
`fillStyle`, whereas replacing the holiday map wholesale is exactly how you swap the German
set for another country's.

---

## Outlier clamping

One or a few extreme values can own almost the whole y-axis and squash the rest of the data
against the zero line. With `clampOutliers: true` the chart detects that top group per
visible window and rescales the axis from the bulk alone: the bulk keeps `clampBulkFrac`
(80 % by default) of the plot height, the axis edge lands on `bulk / clampBulkFrac`, and the
truncated ink is marked so it visibly continues beyond — an arrowhead whose apex touches
the plot edge. [Which renderers mark it how](data-formats.md#outlier-clamping).

```js
new TimeSeries({ canvas: 'chart', clampOutliers: true });   // everything else defaults
```

The detection is one rule: the **top `clampOutliersShare` (5 %) of the visible samples**
are the candidate group, `bulk` is the largest value that does not belong to it, and the
group clamps when the top value exceeds `clampOutliersFactor` × bulk. At the defaults
(factor 3, share 5 %) a bin past 3× the bulk clamps and one at 2× does not. Detection runs
per window, so panning an outlier out of view releases the axis again.

Worth knowing:

- **It flips at runtime.** `ts.setClampOutliers(on)` / `ts.getClampOutliers()` /
  `ts.toggleClampOutliers()` switch it after construction, and the `c` key
  ([Keyboard](#keyboard)) is bound to the toggle. The chart redraws on the spot; nothing
  about the data is touched, so switching back restores the axis exactly.
- **Per plot it is a property of the signal, not of the chart.** A block may carry
  `clampOutliers: true` or `false` itself and overrides the global setting in both
  directions — see [Data formats](data-formats.md#binned-series). That precedence holds for
  the runtime toggle too: `c` moves the global setting, and a block that decided for itself
  keeps its answer.
- **The ink policy is per family.** Bars truncate at the plot edge — the shaft tops out a
  few pixels below it and an arrowhead whose apex touches the edge completes the arrow;
  point and glyph renderers draw their marker or whisker just below the same arrowhead.
  The line and area family does not clamp its ink: it draws through the **true** values,
  so the line visibly leaves the plot box toward the real point — connecting to a
  flattened vertex would falsify the slope and lie about where the data went. Because the
  slope alone hides the cut on a near-vertical riser or a staircase, each clamped value
  also carries the same arrowhead at the x where its ink leaves the box, one per series
  and direction at least 14 px apart. The full table is in
  [Data formats](data-formats.md#outlier-clamping).
- **`bulk / clampBulkFrac` is what a block *proposes* for the axis.** One block on the
  chart gets exactly that. Several blocks share one y-axis, though, and the axis that comes
  out is derived from all of them — including the second resolution tier of the same signal
  while a zoom cross-fades between the two — so a clamped block may end up with more or
  less headroom than its own 80 %. The clamp always follows the axis the chart actually
  drew: the arrowheads mark exactly the values that left the plot box, no more and no less.
- **`waterfall` and the laned family do not take part at all.** Clamping a waterfall's
  deltas would detach every later bar from the running total, and a laned block has no
  magnitude axis to squash.
- **The tooltip keeps the real value** and appends a muted `▲ clamped to axis` hint — see
  [Overlays](overlays.md#tooltip).
- **Invalid combinations do not half-apply.** A `clampBulkFrac` outside `0 < bulkFrac < 1`,
  a factor ≤ 1 or a share outside `0 < share < 0.5` warn and fall back to the defaults —
  which means the feature is off, exactly as if the option had been absent.

The defaults are **visual-tuned starting values, not derived constants**.
`demo/clamp-tuning.html` (needs a server: `npm run serve`) puts sliders on the factor, the
share and the bulk fraction next to twelve chart cards — one viewport-sync group, so a pan
on any card moves all of them — and reports each card's bulk, limit and axis, so a tuning
pass is interactive rather than a rebuild-and-squint loop.

---

## Colours and themes

`colors` takes a full palette object, not a preset name. Four ready-made palettes ship on
`TimeSeries.themes`: `light` (the default), `dark`, `highContrast` and `warm`.

```js
const ts = new TimeSeries({ canvas: 'chart', colors: TimeSeries.themes.dark });

// later — e.g. reacting to a prefers-color-scheme change:
ts.setColors(TimeSeries.themes.light);
```

To customise, spread a theme and override only what you care about:

```js
const ts = new TimeSeries({
  canvas: 'chart',
  colors: { ...TimeSeries.themes.light, nowLine: 'rgba(0,140,255,0.8)' },
});
```

`ts.setColors()` merges too, so this restyles one key and leaves the rest:

```js
ts.setColors({ nowLine: 'red' });
```

> `TimeSeries.themes.light` **is** the built-in default palette object, not a copy. Do not
> mutate it in place.

### Every palette key

| Key | Paints |
|---|---|
| `frameBg` | Margin / axis-area background |
| `text` | All text and the plot border |
| `plotBg` | Plot area background |
| `gridLine` | Vertical time grid lines |
| `gridLineY` | Horizontal y-axis lines |
| `weekNumber` | Calendar-week labels |
| `versionMark` | The `.js` and the version in the [version watermark](#version-watermark) |
| `nowLine` | The "now" indicator |
| `future` | Fog-of-future overlay |
| `selection` | The persistent [selection](api.md#selection) outline |
| `hoverLine` | The dashed vertical guide at the hovered x-axis section |
| `stripMs` / `stripSecond` / `stripMinute` / `stripHour` | `[odd, even]` alternating stripes per time unit |
| `dayDefault` / `dayWeekend` / `dayOdd` | Weekday / weekend + holiday / alternate-day stripes |
| `monthOdd` / `monthEven` | Alternating month stripes |
| `yearOdd` / `yearEven` | Alternating year stripes |
| `tooltipBg` / `tooltipBorder` / `tooltipShadow` | Tooltip card background, border, shadow |
| `tooltipText` / `tooltipTitle` / `tooltipMuted` | Tooltip value, title row, timestamp |
| `legendBg` / `legendBorder` / `legendShadow` | Legend panel background, border, shadow |
| `legendText` / `legendTitle` / `legendMuted` / `legendHover` | Legend row text, header, extra text, row hover |

The `tooltip*` and `legend*` keys are the only ones the canvas never reads — they style the
optional [overlays](overlays.md), and live in the palette precisely so that one
`setColors()` re-themes the chart and its overlays together.

### Following the OS colour scheme

```js
const mq = matchMedia('(prefers-color-scheme: dark)');
const apply = () => ts.setColors(mq.matches ? TimeSeries.themes.dark : TimeSeries.themes.light);
mq.addEventListener('change', apply);
apply();
```

### Series colours

Series get colours from an automatic palette, keyed by **series id**. Override per block:

```js
{ …, series_colors: { cpu: '#2d6a9f', mem: '#c0392b' } }
```

`ts.getSeries()` reports the colour each series was actually painted in, override included,
so a hand-built legend always matches.

---

## Version watermark

`versionMark: true` draws the library name and the build it was cut from — `timeseries.js
0.10.2` — bottom-right **inside** the plot area, in two colours: `timeseries` in
`colors.text`, `.js` and the version in `colors.versionMark`. It is low-alpha and sits over
the data, so it stays legible on a chart whose bars fill the bottom of the plot without
competing with them.

```js
new TimeSeries({ canvas: 'chart', versionMark: true });
```

Three things worth knowing:

- **It is off by default.** An embedded chart labels itself only when its host asks it to.
  Every demo page in `demo/` turns it on, which is why they name their exact build.
- **The version comes from the build**, never from a string you pass: it is
  `TimeSeries.VERSION` plus `TimeSeries.BUILD` when that is set — `timeseries.js 0.10.2`
  from an npm install, `timeseries.js 0.10.2+g1a2b3c4` from a Pages deploy. See
  [Version and build](development.md#version-and-build).
- **It skips itself when it would not fit.** The type scales with the plot, and below
  roughly a third of the plot width — or a plot too short to spare the room — nothing is
  drawn at all, rather than a label lying across the data.

This is unrelated to `watermark`, which draws an *image* behind the chart. The two are
separate options with separate code paths and can be on at the same time.

## Holidays

The time axis paints holidays with the weekend stripe colour and shows the name when there
is room. `holidays` is a flat map of **date key → display name**, in one of two forms:

- **Fixed dates** — `"day.month"`, day first (the German convention).
  **Always quote the key.** An unquoted `3.10` is the *number* `3.1`, which reads back as
  3 January — the October date is lost silently, with no error. The same applies to any
  month ending in a zero.
- **Easter-relative** — a string day offset from Easter Sunday, prefixed `+` or `-`. Easter
  itself is `"+0"`. Computed per displayed year (Gauss/Butcher computus), so these track the
  moving feast automatically.

```js
const ts = new TimeSeries({
  canvas: 'chart',
  holidays: {
    // fixed (day.month) — quote every key
    '1.1':   "New Year's Day",
    '4.7':   'Independence Day',
    '25.12': 'Christmas Day',
    '1.10':  'Quoted — October needs quotes',   // NOT 1.10 the number (= 1.1)

    // Easter-relative (days from Easter Sunday)
    '-2':  'Good Friday',
    '+0':  'Easter Sunday',
    '+1':  'Easter Monday',
    '+39': 'Ascension',
    '+49': 'Pentecost',
  },
});
```

Pass `holidays: {}` to switch holiday highlighting off. Weekends are always striped via
`dayWeekend`, independently of this map.

The default is the German set (`Neujahr`, `Karfreitag`, `Tag der Einheit`, …). Since
`holidays` replaces rather than merges, naming the key at all means you own the whole list.

---

## Keyboard

With `keyboard: true` (the default) the canvas joins the tab order (`tabindex=0`,
`role="application"`, and an `aria-label` unless the page set one) and binds the arrows for
navigation, two letters for the viewport history, six for the calendar, five for follow mode
and three switches.

**Navigation**

| Key | Movement | API equivalent |
|---|---|---|
| ←/→ | one page back/forward | `ts.pan(∓1)` |
| Shift+←/→ | one grid cell back/forward | `ts.pan(∓1, { cells: 1 })` |
| ↑/↓ | zoom in/out, halving or doubling the window | `ts.zoomStep(±1)` |
| Shift+↑/↓ | one cell narrower/wider | `ts.zoomStep(±1, { cells: 1 })` |
| b | back to the previous window | `ts.back()` |
| B | forward again into what `b` left | `ts.forward()` |

**Calendar** — the unit the middle of the window falls in

| Key | Jumps to | API equivalent |
|---|---|---|
| t | today, 00:00–24:00 | `ts.today()` |
| d | that day | `ts.zoomDayAt(t)` |
| w | that ISO week, Monday to Monday | `ts.zoomWeekAt(t)` |
| m | that month | `ts.zoomMonthAt(t)` |
| y | that year | `ts.zoomYearAt(t)` |

**Follow**

| Key | Anchors "now" at | API equivalent |
|---|---|---|
| f | the right edge | `ts.followNow()` |
| p | the left edge | `ts.previewNow()` |
| n | the middle | `ts.centerNow()` |
| F | the right edge, stretching there | `ts.followNowStretch()` |
| P | the left edge, stretching there | `ts.previewNowStretch()` |

**Display**

| Key | Toggles | API equivalent |
|---|---|---|
| l | the legend overlay | `ts.toggleLegend()` |
| g | grid snapping for the arrows | `ts.togglePanSnap()` |
| c | [outlier clamping](#outlier-clamping) on the y-axis | `ts.toggleClampOutliers()` |

### The two switches

`l` needs a legend to flip: `attachLegend()` registers its controller with the chart, so the
key works from the moment you attach one and does nothing at all on a page without one. A
host that built its own panel can register that instead — `ts.setLegend(ctrl)` takes any
object with a `toggle()` — see [Overlays](overlays.md#controller-1).

`g` switches `panSnap` between `'grid'` and `'off'`. Nothing happens on screen when you
press it: it changes what the **next** arrow press does, and deliberately does not move the
window onto the grid on its own.

### The viewport history

`b` steps back to the window you were looking at before, `B` forward again into the one `b`
left. The history is kept the way a browser keeps it, and the same two rules apply: stepping
somewhere **new** after a `b` discards the forward branch, and at either end the key simply
does nothing (`ts.back()` / `ts.forward()` report `false`, so a host can grey out its own
buttons from `ts.getHistory()`).

What counts as one step is the part worth knowing:

- **One call, one entry.** Every named view, every arrow, every axis click, `zoom()`,
  `pan()`, `zoomStep()` and the follow keys file the window they leave.
- **One gesture, one entry.** A drag, a pinch and a wheel flick file the window they started
  from — once, no matter how many frames they take. A click that never moves the window
  files nothing.
- **A rolling window comes back rolling.** An entry carries the follow anchor as well, so
  `b` into a window you were following restores the roll at the same anchor and width, not a
  frozen copy of it. `ts.stop()` is undoable for the same reason.
- **Starting up is not navigating**, so `initialView` never lands on the stack, and a
  viewport pushed in by a [sync-group](api.md#viewport-sync-groups) peer is not recorded
  either: the gesture is already in the history of the chart it happened on.

`historyDepth` (default 50) sets how far back the stack reaches; `0` switches recording off
entirely, and the two keys stay bound but have nowhere to go.

### The calendar keys

`d`, `w`, `m` and `y` are read relative to **the middle of the window you are looking at**,
not to the present: from a window over last March, `m` gives you last March. `t` is the one
exception — today is today whatever the window shows. All five land on exact calendar
boundaries in local time, so a day across a daylight-saving change is 23 or 25 hours long
rather than a wrong 24.

Like every other navigation they leave follow mode. There are no shifted variants: unlike
the follow keys, there is no second span a capital could sensibly pick.

### The follow keys

All five end in the **same** rolling state: the window keeps its width and slides so that
"now" stays at the anchor the letter names — right edge for `f`/`F`, left for `p`/`P`,
centre for `n`. Each animates there over `zoomDuration`.

Case picks the **span left on screen**, and nothing else. `f` slides the current window onto
now, keeping its width. `F` instead pins the left edge and runs the right one out to now, so
the window stretches (or shrinks) to cover "from where I was looking, up to the present" —
and *then* rolls exactly as `f` does, left edge travelling along. `P` is the mirror image:
the right edge stays, the left runs forward onto now. The held edge is the target of that one
animation, not a lasting constraint.

If the window sits entirely on the wrong side of now — `F` while looking at the future,
`P` while looking at the past — there is no span to stretch to, and the key falls back to
its lowercase behaviour: same anchor, width unchanged.

A modifier hands the key straight back to the browser, so `Ctrl+F` still opens Find and
`Ctrl+P` still prints while the chart has focus.

### The snap grid

Keyboard navigation moves in whole cells of the **coarsest x-axis level that is currently
labelled and fits the window**. That one rule covers every zoom level: a window of 18:55–20:04
is one hour cell, so → pages to 20:00–21:00; a six-hour window is six hour cells, so it pages
to the next six full hours without changing width; a window over a day lands on midnight, and
one over a month on the first. When a level stops being labelled because the canvas is too
narrow for it, the grid moves up to the next coarser one — you can only snap to something you
can read.

Attaching a grid rounds the window onto whole cells once, by at most 20 % of its width. From
then on the grid is *held*: every key press is exact, so paging out and back returns to the
same window and the width never drifts. Analogue gestures — wheel, drag, pinch — are never
snapped and release the grid; the next key press attaches a fresh one.

`panSnap: 'off'` turns this off: ←/→ then move by the exact current width and ↑/↓ zoom by a
factor of two, with no rounding anywhere. It can also be switched at runtime with
`ts.setPanSnap(mode)` or flipped with `ts.togglePanSnap()` — which is what the `g` key does —
and `ts.getSnapGrid()` reports the grid currently in force.

Handlers are bound to the canvas, not the document, so on a page with several charts only
the focused one moves. `keyboard: false` leaves the element untouched.

Two mouse gestures round the model out: the wheel zooms at the cursor, and **Shift+wheel pans**
— both continuous, both unsnapped.

## Mobile

Touch is supported out of the box: drag to pan, pinch to zoom. In follow mode touch is
locked so the rolling window is not fought by a stray drag.

## Hidden containers

A chart whose container is `display: none` measures 0×0. That case is handled — the chart
keeps its last good geometry, stops repainting, and picks up real dimensions when the
container is shown. Constructing a chart inside a hidden tab panel is therefore safe,
including attaching a legend to it.
