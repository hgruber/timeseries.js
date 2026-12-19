// Renderer plugin registry and built-in renderers for timeseries.js
//
// Each renderer plugin is:
//   { type: string, draw(plot, rctx), highlight?(plot, n, item, rctx),
//     coalesce?(plot) -> key, values?: 'scalar' | 'array', stacked?: boolean }
// rctx shape: { c, X, Y, ppms, ppv, margin, plotWidth, plotHeight }

const registry = new Map();

// Types whose per-slot, per-series value is an *array* (a percentile ladder)
// rather than a stackable scalar. The core has to know this: three places in
// timeseries.js branch on it (the pushData concat allow-list, the extent
// recompute there, and the y-extent scan in prepare_grid), and a type missing
// from all three fails *silently* — `array * number` is NaN, `NaN >= 0` is
// false, so the slot contributes nothing and the axis quietly falls back to
// plot.max. Declaring it once on the plugin is what keeps a fourth (or a
// third-party) ladder renderer from rediscovering that the hard way.
const bandedTypes = new Set();

// Types that *sum* their series per slot rather than drawing each independently.
// The y-extent scan in prepare_grid needs this: a stacked type's tallest point is
// the sum of a slot's series, an unstacked one's is its largest single series, and
// measuring a stack the unstacked way clips the top of every bar off the chart.
//
// This used to be the literal `plot.type === 'multibar'` in timeseries.js, which
// made "is this stacked" a fact only the core knew — so a second stacked renderer
// had to edit the core to be measured correctly. Declaring it on the plugin is the
// same move `values: 'array'` makes above, for the same reason.
const stackedTypes = new Set();

// Types whose bars are a *running total*: each starts where the previous ended,
// so a slot's drawn extent is not its own value but the pair of levels around
// it. The y-extent scan has to ask waterfallLevels() for those levels instead of
// reading plot.data — measuring a waterfall like an ordinary binned block gives
// the largest single step, which is almost never the height of the chart.
const cumulativeTypes = new Set();

// Types whose y-axis is *categorical*: each series (or lane) owns a horizontal
// band, and the value is shown some other way — by colour for a heatmap, by a
// band-local scale for a horizon chart, by a bar's start and end for a gantt.
// Such a plot occupies the fixed value space 0…laneCount no matter what its
// numbers are, and the axis is labelled with names rather than quantities.
//
// This used to be `plot.category === 'span'` in prepare_grid, which welded the
// idea to the one data shape that first needed it. A binned block can want a
// lane axis just as much — heatmap and horizon are both binned — so the question
// is now asked of the renderer, not of the data shape.
const lanedTypes = new Set();

/**
 * Register a renderer plugin for a given plot type.
 * @param {{ type: string, draw: function, highlight?: function,
 *          coalesce?: function, values?: 'scalar'|'array',
 *          stacked?: boolean }} plugin
 */
export function registerRenderer(plugin) {
  registry.set(plugin.type, plugin);
  if (plugin.values === 'array') bandedTypes.add(plugin.type);
  else bandedTypes.delete(plugin.type);
  if (plugin.stacked) stackedTypes.add(plugin.type);
  else stackedTypes.delete(plugin.type);
  if (plugin.cumulative) cumulativeTypes.add(plugin.type);
  else cumulativeTypes.delete(plugin.type);
  if (plugin.lanes) lanedTypes.add(plugin.type);
  else lanedTypes.delete(plugin.type);
}

/**
 * Does this plot type store an array of values per series per slot?
 * See `bandedTypes` above for why the core cares.
 */
export function isBandedType(type) {
  return bandedTypes.has(type);
}

/**
 * Does this plot type stack its series per slot? See `stackedTypes` above.
 */
export function isStackedType(type) {
  return stackedTypes.has(type);
}

/**
 * Does this plot type draw a running total? See `cumulativeTypes` above.
 */
export function isCumulativeType(type) {
  return cumulativeTypes.has(type);
}

/**
 * Does this plot type put its series on a categorical y-axis? See `lanedTypes`.
 */
export function isLanedType(type) {
  return lanedTypes.has(type);
}

/**
 * Let a renderer compute whatever the axis needs before it is drawn — for a
 * laned type, `laneCount` and `yticks`.
 *
 * The y-axis has to know how many lanes there are *before* draw time, and only
 * the renderer knows how its lanes are derived: gantt packs events into rows
 * (layoutSpans), while heatmap and horizon simply give each series a lane.
 * prepare_grid used to call layoutSpans directly, which is why the lane axis was
 * available to exactly one renderer.
 *
 * Implementations must be idempotent — this runs every frame.
 */
export function layoutPlot(plot) {
  if (!plot) return;
  const plugin = registry.get(plot.type);
  if (plugin && plugin.layout) plugin.layout(plot);
}

/**
 * Merge several binned plot blocks that share the global slot grid into one
 * synthetic plot. Each block keys its slots relative to its own
 * `interval_start` (a multiple of `interval`); rebasing every slot onto the
 * group's earliest `interval_start` yields a single continuous `data` map so a
 * line/area renderer draws across fetch-block margins instead of leaving a
 * one-slot hole at each boundary. Color/label metadata is taken from the
 * blocks (series_colors merged, first non-empty name/percentiles win).
 *
 * `_partial` *is* carried, rebased onto this slot numbering along with the data
 * — quantile-steps is the case the note here used to only anticipate. Only one
 * record survives, the one at the highest rebased slot: `_partial` names a
 * single bin, and in practice only the newest block of a group carries a
 * `data_until` at all. `connect`, `step` and `fill` ride along for the same
 * reason as each other: every one of them changes what the merged block draws
 * *between* bins, so dropping them would make a coalesced block draw differently
 * from the blocks it was built out of.
 */
function coalesceBlocks(group, data, rctx) {
  if (group.length === 1) return data[group[0]];
  var base = data[group[0]];
  var interval = base.interval;
  var baseStart = Infinity;
  for (const i of group) if (data[i].interval_start < baseStart) baseStart = data[i].interval_start;
  var merged = {
    type: base.type,
    category: base.category,
    interval: interval,
    interval_start: baseStart,
    percentiles: base.percentiles,
    data: {},
  };
  var colors = null;
  var name = base.name;
  var partial = null;
  // Block-level metadata that changes what is drawn: how the bins are joined,
  // and — for the laned types — which lanes exist and what scale colours them.
  // First non-null wins, the same rule `name` follows.
  //
  // The laned entries matter more than they look: two fetch blocks that each
  // derived their own lane order or their own colour range would draw the same
  // series in a different row and a different colour on either side of the
  // block margin.
  var flags = {
    connect: base.connect, step: base.step, fill: base.fill,
    lanes: base.lanes, colorScale: base.colorScale,
    vmin: base.vmin, vmax: base.vmax, horizonBands: base.horizonBands,
    totals: base.totals, waterfallColors: base.waterfallColors,
    roles: base.roles, candleColors: base.candleColors,
    // The per-plot toggle must survive the merge, or a merged block would draw
    // unclamped where its blocks drew clamped.
    clampOutliers: base.clampOutliers,
  };
  for (const i of group) {
    var blk = data[i];
    if (blk.percentiles && !merged.percentiles) merged.percentiles = blk.percentiles;
    if (blk.series_colors) colors = Object.assign(colors || {}, blk.series_colors);
    if (name == null) name = blk.name;
    for (var fk in flags) if (flags[fk] == null) flags[fk] = blk[fk];
    var shift = Math.round((blk.interval_start - baseStart) / interval);
    if (blk._partial && (!partial || blk._partial.slot + shift > partial.slot))
      partial = Object.assign({}, blk._partial, { slot: blk._partial.slot + shift });
    for (var s in blk.data) merged.data[+s + shift] = blk.data[s];
  }
  if (colors) merged.series_colors = colors;
  if (name != null) merged.name = name;
  for (var fk2 in flags) if (flags[fk2] != null) merged[fk2] = flags[fk2];
  if (partial) merged._partial = partial;
  // Outlier clamping: the merged block inherits its members' record rather
  // than re-deriving one from the merged data. Detection ran per block, and
  // it is the per-block result that the axis was built from — a merged
  // re-derivation reads a different sample set (each block covers only its
  // own stretch of the window, so `K = share × n` lands elsewhere) and would
  // clamp the ink at a limit the axis never adopted: arrowheads over values
  // still inside the box.
  //
  // Carrying a member's `limit` over is exact rather than a compromise now
  // that prepare_grid re-stamps it with the axis edge: every block on the
  // same axis shares that edge, and a coalesced group shares an interval (the
  // coalesce key carries it) and so a `_vscale` too. The group is clamped
  // when any member is — which is what a member holding a record means, since
  // a block only gets one when clamping was on for it and detection fired.
  // A sibling whose own detection declined is then drawn clamped at the same
  // edge, which is the honest rendering: past the edge is off-canvas either
  // way, and the two halves of one drawn line cannot follow two policies.
  var mUp = null, mDown = null;
  for (const ci of group) {
    var mc = data[ci] && data[ci]._clamped;
    if (!mc) continue;
    if (mc.up && !mUp) mUp = mc.up;
    if (mc.down && !mDown) mDown = mc.down;
  }
  if (mUp || mDown) merged._clamped = { up: mUp, down: mDown };
  return merged;
}

/**
 * Cross-fade factor a block is currently drawn at. prepare_grid stamps `_fade`
 * on both blocks involved in a resolution switch (outgoing 1 → 0, incoming
 * 0 → 1, summing to 1 across the band); everywhere else it is 1.
 */
function fadeOf(plot) {
  return (plot && plot._fade != null) ? plot._fade : 1;
}

/**
 * Value multiplier a block is currently drawn at. prepare_grid stamps `_vscale`
 * on every block from the rate unit set with setRateUnit() (1 everywhere else).
 */
function vscaleOf(plot) {
  return (plot && plot._vscale != null) ? plot._vscale : 1;
}

/**
 * Geometry override for the bin holding a block's `data_until`, stamped as
 * `plot._partial` by prepare_grid — null on every other slot, and null
 * everywhere while `partialBins` is 'full'. See partialOf() in timeseries.js.
 *
 * Unlike `_fade` and `_vscale`, this is NOT applied centrally in plotData().
 * Those are properties of a whole block and so ride on globalAlpha and on a
 * scaled render context; this one touches a single slot out of thousands, and a
 * per-slot context would mean an allocation per slot per frame. Since `Y(v)` is
 * affine in `v`, multiplying the value is the very same arithmetic at no cost.
 * It is not the double-application the block-wide factors warn about, because
 * `scale` lives in value space and `_vscale` in axis space.
 */
function partialAt(plot, n) {
  var p = plot && plot._partial;
  return (p && p.slot === n) ? p : null;
}

// ── Outlier clamping ("Kappung") ─────────────────────────────────────────────
//
// One or a few values can own almost the whole y-axis and squash the rest of
// the data against the zero line. When the feature is on, prepare_grid stamps
// `plot._clamped = { up: {bulk, limit} | null, down: {…} | null }` (in drawn
// value space, pre-`_vscale`, like `_partial.scale`), and three consumers read
// it: the extent scan (the axis entry becomes bulk × stretch instead of the
// true max), the renderer (ink clamped at `limit`) and the hit test. `limit`
// is the value AT the plot edge — detection proposes `bulk / bulkFrac` and
// prepare_grid re-stamps it with the edge the axis actually settled on, which
// differs as soon as a second block shares that axis — so "past `limit`" and
// "outside the plot box" are the same statement here. No slot
// map is needed: every drawn value past `limit` is a member of the top-K
// outlier group (there are at most K samples above `bulk`, and `limit > bulk`),
// everything at or under `bulk` is not. Between the two may sit up to K
// samples — a dense tail under a dominant spike — which `clampValue` lets
// through: they draw just under the edge and the hit test answers them
// unclamped.

// Arrowhead geometry, in px. Drawing style, not axis math, so these stay
// module constants; promote them to settings only if the tuning page shows
// they must scale with plot height.
const CLAMP_HEAD = 9;   // the arrowhead's height; the shaft tops out here
const CLAMP_MARK = 6;   // the arrowhead's half-width at its base
// The line/area family's clamp marks never overlap: two arrowheads of the same
// series and direction sit at least head-width-plus-a-hairline apart.
const MIN_GAP = 2 * CLAMP_MARK + 2;
export const CLAMP_HEAD_PX = CLAMP_HEAD;

/**
 * Normalised read of the clamp record: null when the block has none.
 */
export function clampOf(plot) {
  return (plot && plot._clamped) ? plot._clamped : null;
}

/**
 * Clamp a single drawn value in both directions. Value space, exactly the
 * space the extent scan sampled in — a renderer's `Y` already carries the
 * block's `_vscale`, so nothing here may multiply it again.
 */
export function clampValue(cl, v) {
  if (cl) {
    if (cl.up && v > cl.up.limit) return cl.up.limit;
    if (cl.down && v < -cl.down.limit) return -cl.down.limit;
  }
  return v;
}

/**
 * The DRAWN pixel of a glyph value under clamping: `Y(v)` normally, but a
 * value the clamp actually cut sits at the shaft line — CLAMP_HEAD px below
 * the top edge (or above the bottom edge) — so the arrowhead, whose apex
 * touches the edge, has room and the shaft never reaches into the head.
 * Values the clamp did not touch pass through Y unchanged.
 */
export function clampY(rctx, cl, raw) {
  var cv = clampValue(cl, raw);
  if (cv === raw || !cl) return Y_of(rctx, cv);
  return raw > 0 ? rctx.margin.top + CLAMP_HEAD
                 : rctx.margin.top + rctx.plotHeight - CLAMP_HEAD;
}
function Y_of(rctx, v) { return rctx.Y(v); }

/**
 * The outlier group of one direction's samples: the top `K = max(1, floor(n ×
 * share))` samples are the candidate group, `bulk` is the largest value that
 * does NOT belong to it — `arr[K]` after a descending sort — and when the top
 * value exceeds factor × bulk, the axis falls to the bulk: the group clamps,
 * returning `{ bulk, limit }` with `limit = bulk / bulkFrac` — the value this
 * block *proposes* for the plot edge, which prepare_grid re-stamps with the
 * edge the axis settles on (see doc/internals/core.md). Otherwise null.
 *
 * By construction up to K samples may then sit between the bulk and the limit —
 * a dense tail under a dominant spike. That is harmless: `clampValue` lets
 * them through, so they draw just under the edge and the hit test reports them
 * unclamped.
 *
 * `K = max(1, floor(n × share))` softens the strict "< 5 %" reading below 20
 * samples, where the floor would be 0 and the feature permanently inert on
 * small windows; `n < 4` declines to mean anything at all, and when K would
 * leave the bulk fewer than two samples the whole detection declines rather
 * than clamping against a degenerate bulk. `bulk <= 0` (everything else at
 * zero) has no meaningful scale to clamp against either.
 */
export function clampOne(arr, cp) {
  var n = arr.length;
  if (n < 4) return null;
  arr.sort(function (a, b) { return b - a; });
  var K = Math.max(1, Math.floor(n * cp.share));
  if (K > n - 2) return null; // the bulk always keeps at least two samples
  var bulk = arr[K];
  if (!(bulk > 0)) return null; // no scale to clamp against
  return arr[0] > cp.factor * bulk
    ? { bulk: bulk, limit: bulk / cp.bulkFrac }
    : null;
}

/**
 * Detect both directions at once. Null when neither side has an outlier group.
 */
export function deriveClamp(ups, downs, cp) {
  var u = clampOne(ups, cp);
  var d = clampOne(downs, cp);
  return (u || d) ? { up: u, down: d } : null;
}

/**
 * The per-slot drawn extents of one block across the pixel window [xLo, xHi],
 * in drawn value space — the same numbers the y-extent scan measures, collected
 * so detection and extent can never disagree about what the block draws.
 *
 * Samples: the stack total for a stacked type, every array entry for a banded
 * type, every series value otherwise; point blocks contribute per series
 * value per point. Hidden series are skipped, `part.skip` bins contribute
 * nothing and a partial bin contributes `val × part.scale` — the value the
 * renderer paints. Cumulative (waterfall) and laned/span blocks contribute
 * nothing at all: clamping a running total shifts the base of every later bar,
 * and a laned block has no magnitude axis to clamp against (both exclusions
 * are pinned by test).
 *
 * Culling is by pixels, not timestamps, on purpose: the window is expressible
 * from inside plotData too, where the timestamps are not reachable but rctx
 * is. `X(tmin)` === margin.left and `X(tmax)` === margin.left + plotWidth, so
 * a pixel window and a timestamp window agree by construction. `rctx` here is
 * minimal: { X, ppms, hidden }.
 */
export function collectClampSamples(plot, xLo, xHi, rctx) {
  var ups = [], downs = [];
  if (!plot || !plot.data) return { ups: ups, downs: downs };
  var type = plot.type;
  if (isCumulativeType(type) || isLanedType(type) || plot.category === 'span') return { ups: ups, downs: downs };
  var hidden = rctx && rctx.hidden;
  var X = rctx.X;
  var dirs = plot.series_directions;
  var stacked = isStackedType(type);
  var banded = isBandedType(type);
  if (plot.category === 'point') {
    for (const pt of plot.data) {
      var x = X(pt.t);
      if (x < xLo || x > xHi) continue;
      for (var pk in pt.values) {
        if (hidden && hidden.has(pk)) continue;
        var pv = pt.values[pk];
        if (pv == null) continue;
        if (pv >= 0) ups.push(pv); else downs.push(-pv);
      }
    }
    return { ups: ups, downs: downs };
  }
  for (var sk in plot.data) {
    var part = partialAt(plot, +sk);
    if (part && part.skip) continue;
    var g = binGeom(plot, +sk, rctx);
    if (!g) continue;
    // `>=` on the right edge: the extent scan measures a slot only while
    // `slotTime < tmax`, and xHi === X(tmax), so an exactly-on-tmax slot must
    // not be sampled either — a clamp on an unmeasured bin would disagree with
    // the axis.
    if (g.x0 + g.w < xLo || g.x0 >= xHi) continue;
    var ks = g.k;
    var slot = plot.data[sk];
    if (stacked) {
      var upSum = 0, downSum = 0;
      for (var key in slot) {
        if (hidden && hidden.has(key)) continue;
        var val = slot[key];
        if (val == null) continue;
        if (banded) {
          for (var qi = 0; qi < val.length; qi++) {
            var qv = val[qi] * ks;
            if (dirs && dirs[key] === 'down') { if (-qv > downSum) downSum = -qv; }
            else if (qv > upSum) upSum = qv;
          }
        } else if (dirs && dirs[key] === 'down') downSum += val * ks;
        else upSum += val * ks;
      }
      if (upSum > 0) ups.push(upSum);
      if (downSum > 0) downs.push(downSum);
    } else {
      for (var key2 in slot) {
        if (hidden && hidden.has(key2)) continue;
        var val2 = slot[key2];
        if (val2 == null) continue;
        if (banded) {
          for (var qj = 0; qj < val2.length; qj++) {
            var qv2 = val2[qj] * ks;
            if (qv2 >= 0) ups.push(qv2); else downs.push(-qv2);
          }
        } else {
          var v2 = val2 * ks;
          if (v2 >= 0) ups.push(v2); else downs.push(-v2);
        }
      }
    }
  }
  return { ups: ups, downs: downs };
}

/**
 * The arrowhead that completes a clamped bar/glyph/marker into an arrow: a
 * filled triangle whose APEX sits exactly at the y passed in (the plot edge,
 * so the tip touches the edge), with the base CLAMP_HEAD px inward — the ink
 * (the shaft) tops out at the base line and never reaches into the head.
 */
export function clampMark(c, x, y, dir, fillStyle) {
  c.fillStyle = fillStyle;
  c.beginPath();
  if (dir === 'down') {
    c.moveTo(x, y);                       // apex at the edge, pointing down
    c.lineTo(x - CLAMP_MARK, y - CLAMP_HEAD);
    c.lineTo(x + CLAMP_MARK, y - CLAMP_HEAD);
  } else {
    c.moveTo(x, y);                       // apex at the edge, pointing up
    c.lineTo(x - CLAMP_MARK, y + CLAMP_HEAD);
    c.lineTo(x + CLAMP_MARK, y + CLAMP_HEAD);
  }
  c.closePath();
  c.fill();
}

/**
 * The direction a value leaves the plot box in under clamping — 'up' | 'down'
 * — or null when the clamp does not cut it. Value space, pre-_vscale (a
 * renderer's Y already carries it), so a renderer may test its raw drawn value
 * directly. The split mirrors clampValue: a cut value > 0 was cut by the up
 * record, a cut value < 0 by the down record.
 */
function clampDir(cl, v) {
  var cv = clampValue(cl, v);
  if (cv === v) return null;
  return v > 0 ? 'up' : 'down';
}

/**
 * The line/area family's clamp marks: one arrowhead per clamped value, at the
 * x where its ink leaves the plot box, in the series' colour — on top of ink
 * that stays TRUE (the per-renderer policy comments carry the reasoning).
 * Drawn once at the END of the draw call so no band fill or later series can
 * paint over them.
 *
 * Greedy overlap guard: a mark is drawn only when it sits at least MIN_GAP px
 * from the last one drawn for the same series and direction — sporadic cuts
 * each get their arrow, a dense run collapses to one at its entry (and one
 * every MIN_GAP px along a long run). Candidates for one series arrive in
 * ascending x by construction (slots, columns and runs are walked
 * chronologically), so the last drawn x per (series, direction) is the only
 * state needed — no global x-sorting. Arrowheads of different series cut at
 * the same x overlap by design: the mark says "a value here was cut", the
 * colour is a bonus.
 */
function drawClampMarks(c, plot, rctx, cands) {
  if (!cands.length) return;
  var last = Object.create(null);
  var xLo = rctx.margin.left, xHi = xLo + rctx.plotWidth;
  var yTop = rctx.margin.top, yBot = rctx.margin.top + rctx.plotHeight;
  for (var i = 0; i < cands.length; i++) {
    var m = cands[i];
    if (m.x < xLo || m.x > xHi) continue;   // same cull the point family uses
    var key = m.id + '|' + m.dir;
    var lx = last[key];
    if (lx !== undefined && m.x - lx < MIN_GAP) continue;
    last[key] = m.x;
    clampMark(c, m.x, m.dir === 'up' ? yTop : yBot, m.dir,
              resolveColor(plot, m.id, 0.9));
  }
}

/**
 * Render context with the value axis rescaled by `s`. Both the value→pixel map
 * and the pixels-per-value factor have to move together: a renderer draws a
 * stacked bar as a rect from `Y(base)` of height `-ppv * v`, and scaling only
 * one of the two would detach the bar from its own baseline.
 */
function scaledCtx(rctx, s) {
  if (s === 1) return rctx;
  var Y0 = rctx.Y;
  return Object.assign({}, rctx, {
    Y: function (v) { return Y0(v * s); },
    ppv: rctx.ppv * s,
  });
}

/**
 * Draw all active plots using their registered renderers. A renderer may set
 * `coalesce(plot) -> key`; active blocks of the same type sharing that key are
 * merged (see coalesceBlocks) and drawn once, so connected renderers stay
 * continuous across the separate fetch blocks stored in `data`.
 *
 * The cross-fade is applied here rather than inside each renderer: `globalAlpha`
 * multiplies the source alpha of every drawing op, which is exactly what a
 * renderer would otherwise do by hand to each of its own colours — so every
 * renderer, including third-party ones, gets the resolution dissolve for free
 * and none of them has to know `_fade` exists.
 */
export function plotData(activePlot, data, rctx) {
  var c = rctx.c;
  var done = null;
  // Faintest first: a block at _fade 0.1 painted *over* its 0.9 counterpart
  // would wash the dominant one out. Without an explicit order this would be
  // decided by push order, i.e. by which fetch happened to land first.
  var order = activePlot.slice().sort(function (a, b) {
    return fadeOf(data[a]) - fadeOf(data[b]);
  });
  for (const i of order) {
    if (done && done.has(i)) continue;
    const plugin = registry.get(data[i].type);
    if (!plugin) { console.warn('TimeSeries: unknown plot type', data[i].type); continue; }
    var fade = fadeOf(data[i]);
    if (fade <= 0) continue;
    if (fade < 1) c.globalAlpha = fade;
    // The rate scale rides on the render context for the same reason the fade
    // rides on globalAlpha: it is a property of the block, not of the renderer,
    // and every renderer would otherwise have to multiply it into each of its
    // own value→pixel calls by hand. Blocks that coalesce share an interval
    // (the coalesce key carries it), so they share a scale too.
    var vctx = scaledCtx(rctx, vscaleOf(data[i]));
    if (plugin.coalesce) {
      var key = plugin.coalesce(data[i]);
      var group = [];
      for (const j of order)
        if (data[j].type === data[i].type && plugin.coalesce(data[j]) === key) {
          group.push(j);
          (done || (done = new Set())).add(j);
        }
      plugin.draw(coalesceBlocks(group, data, rctx), vctx);
    } else {
      plugin.draw(data[i], vctx);
    }
    if (fade < 1) c.globalAlpha = 1;
  }
}

/**
 * Highlight a specific data point using the registered renderer's highlight handler.
 * Faded the same way plotData fades the block itself, so a highlight mid-dissolve
 * does not sit at full opacity on top of a half-faded bar.
 */
export function highlight(plot, n, item, rctx, mode) {
  const plugin = registry.get(plot.type);
  if (!plugin || !plugin.highlight) return;
  var fade = fadeOf(plot);
  if (fade <= 0) return;
  if (fade < 1) rctx.c.globalAlpha = fade;
  plugin.highlight(plot, n, item, scaledCtx(rctx, vscaleOf(plot)), mode);
  if (fade < 1) rctx.c.globalAlpha = 1;
}

/**
 * Resolve the persistent selection { slotSec, key } against one block, with the
 * same exclusion rules as the multibar branch of the hit test in timeseries.js:
 * only stacked-bar blocks whose renderer has a highlight hook qualify, only the
 * dominant block of a resolution cross-fade, only a strictly aligned slot, only
 * a visible series, and only a drawn (non-skipped) partial bin. Returns the
 * matching slot index, or null when this block does not carry the selection.
 *
 * Exported so getSelection().resolved can answer without a frame having been
 * drawn — same file, same rules, so resolution and painting cannot drift apart.
 */
export function resolveSelection(plot, sel, hidden) {
  if (!plot || !plot.data) return null;
  const plugin = registry.get(plot.type);
  if (!plugin || !plugin.highlight) return null;
  if (plot.category === 'point' || plot.category === 'span') return null;
  if (isBandedType(plot.type) || isCumulativeType(plot.type)
      || isLanedType(plot.type)) return null;
  if (fadeOf(plot) < 0.5) return null;
  if (!plot.interval) return null;
  var n = Math.round((sel.slotSec - plot.interval_start) / plot.interval);
  if (plot.interval_start + n * plot.interval !== sel.slotSec) return null;
  var slot = plot.data[n];
  if (!slot || !(sel.key in slot)) return null;
  if (hidden && hidden.has(sel.key)) return null;
  var part = partialAt(plot, n);
  if (part && part.skip) return null;
  return n;
}

/**
 * Paint the persistent selection. Runs in plotAll() right after plotData —
 * over the bars, under frame and now-line. Walks the active blocks with the
 * same exclusion rules resolveSelection() uses, and strokes the outline with
 * the block's tier-fade alpha, so mid-dissolve the outline follows the same
 * opacity as the ink it marks.
 */
export function drawSelection(activePlot, data, rctx, sel) {
  for (const i of activePlot) {
    var p = data[i];
    if (!p) continue;
    var n = resolveSelection(p, sel, rctx.hidden);
    if (n == null) continue;
    var plugin = registry.get(p.type);
    var fade = fadeOf(p);
    if (fade < 1) rctx.c.globalAlpha = fade;
    plugin.highlight(p, n, sel.key, scaledCtx(rctx, vscaleOf(p)), 'outline');
    if (fade < 1) rctx.c.globalAlpha = 1;
  }
}

export function seriesColor(i, t) {
  // Strip the '_' prefix that the backend adds to integer-like series keys
  // so JS preserves insertion order. The prefix must not affect color.
  var raw = (i[0] === '_') ? i.slice(1) : i;
  // Convert series key to a numeric seed. Numeric strings use their value;
  // non-numeric strings get a deterministic hash.
  var key = Number(raw);
  if (isNaN(key)) {
    key = 0;
    for (var j = 0; j < raw.length; j++)
      key = ((key << 5) - key + raw.charCodeAt(j)) | 0;
    key = Math.abs(key);
  }
  // Golden-angle hue rotation (~137.5°) gives maximally spaced hues
  // for any consecutive series keys. Fixed saturation/lightness keeps
  // colors vivid and readable on both light and dark backgrounds.
  var hue = (key * 137.508) % 360;
  return 'hsla(' + hue.toFixed(1) + ',65%,50%,' + t + ')';
}

/**
 * Half-size in pixels of the marker each point renderer draws. Shared with the
 * hit test in `get_element` (src/timeseries.js) so that what you can hover is
 * what you can see — the gantt renderer keeps `barRect()` in step the same way.
 *
 * multiline draws no marker at all; its entry is the tolerance for grabbing a
 * vertex of the line. Anything not listed falls back to `default`.
 *
 * Only valid while no renderer downsamples internally: the hit test walks
 * plot.data directly, so drawn points must equal stored points. (A source may
 * apply TimeSeries.lttb before pushing — that is fine, the reduced array is
 * then what both draw and hit-test see.)
 */
export const POINT_RADIUS = {
  multipoint: 2,
  scatter: 3,
  multiline: 4,
  default: 3,
};

/**
 * Series ids present in a plot, in a stable order.
 *
 * Every renderer used to work this out for itself, three different ways — and
 * the point renderers disagreed with the binned ones about what a series is
 * even keyed by. One implementation, so the legend, the hit test and the
 * renderers cannot drift apart.
 *
 * - point:  plot.series metadata if present, else the union of `values` keys
 *           across the whole array (later points may introduce a series).
 * - binned: the union of keys across all slots (sparse slots omit series).
 * - span:   lanes, which is what a span plot's "series" means.
 */
export function plotSeriesIds(plot) {
  if (!plot || !plot.data) return [];
  var ids = [];
  var seen = Object.create(null);
  var add = k => { if (!seen[k]) { seen[k] = 1; ids.push(k); } };

  if (plot.category === 'span') {
    for (const lane of plot.lanes || []) add(String(lane.id));
    return ids;
  }
  if (plot.category === 'point') {
    if (plot.series) for (const s of plot.series) add(String(s.id));
    else for (const pt of plot.data) for (const k in pt.values) add(k);
    return ids;
  }
  for (const s in plot.data) for (const k in plot.data[s]) add(k);
  return ids;
}

// Per-plot color override: a `plot.series_colors` map ({ [seriesKey]: cssColor })
// wins over the auto-hashed color. Hex values get an alpha byte appended so
// stacked bars match the auto-color translucency; named/hsla/rgba colors pass
// through untouched.
//
// Exported because the legend has to reproduce exactly what was painted.
export function resolveColor(plot, i, t) {
  var override = plot.series_colors && plot.series_colors[i];
  if (!override) return seriesColor(i, t);
  return withAlpha(override, t);
}

// A CSS colour at alpha `t`. Hex gets an alpha byte appended so it matches the
// translucency of the auto-hashed colours; named/hsla/rgba pass through, since
// they already carry their own alpha and rewriting them would need a parser.
//
// Split out of resolveColor because a renderer sometimes has a colour that is
// not a series colour at all — horizon's negative-direction fill — and needs the
// same alpha ramp on it. Doing that with globalAlpha instead would fight the
// tier cross-fade, which owns globalAlpha for the whole draw call.
function withAlpha(color, t) {
  if (typeof color === 'string' && color[0] === '#' && color.length === 7) {
    var a = Math.round(t * 255).toString(16);
    if (a.length < 2) a = '0' + a;
    return color + a;
  }
  return color;
}

function highlight_multibar(plot, n, item, rctx, mode) {
  var { c, X, Y, ppms, ppv, margin, plotWidth, plotHeight } = rctx;
  var start = plot.interval_start * 1000;
  var step = plot.interval * 1000;
  // The same geometry the draw pass used for this slot. A highlight at full
  // width over a clipped bar is exactly the mismatch this second copy of the
  // arithmetic exists to get wrong, so it has to be carried here too.
  var part = partialAt(plot, +n);
  if (part && part.skip) return;
  var barWidth = ppms * step * (part ? part.frac : 1);
  var k = part ? part.scale : 1;
  var dirs = plot.series_directions;
  // The outline must frame the bar as it was DRAWN, not as it is stored: with
  // outlier clamping on, a clamped segment draws at the clamp line, so the
  // outline applies the very same headroom arithmetic the draw pass does.
  var cl = clampOf(plot);
  var limUp = (cl && cl.up) ? cl.up.limit : Infinity;
  var limDown = (cl && cl.down) ? cl.down.limit : Infinity;
  var heightUp = 0;
  var heightDown = 0;
  var x = X(start + n * step);
  for (const [i, bar] of Object.entries(plot.data[n])) {
    var down = dirs && dirs[i] === 'down';
    var v = bar * k;
    if (i === item) {
      if (!down && limUp < Infinity) {
        var roomU = limUp - heightUp;
        if (roomU <= 0) return;      // no ink drawn → no outline to frame
        if (v > roomU) v = roomU;
      }
      if (down && limDown < Infinity) {
        var roomD = limDown - heightDown;
        if (roomD <= 0) return;
        if (v > roomD) v = roomD;
      }
      if (mode === 'outline') {
        // The same clip the draw pass applies: a selection whose slot is
        // scrolled out of the viewport paints no outline at all, rather than
        // one that reaches into the margins.
        if (x + barWidth < margin.left || x > margin.left + plotWidth) return;
        // 1px outside the bar's own rect: a stroke centred on the edge would
        // eat half of the ink it frames, 1px inside would sit on the fill.
        // save/restore, because the chart chrome (frame, grid, the year/month/
        // day separators) strokes at the ambient lineWidth — leaving 2 here
        // thickens all of it from the next frame on.
        c.save();
        c.lineWidth = 2;
        c.strokeStyle = (rctx.colors && rctx.colors.selection) || '#2f6fd0';
        var top, h;
        if (down) {
          // The outline frames the bar as DRAWN: with the clamp on, the shaft
          // tops out CLAMP_HEAD px above the bottom edge (the head sits above
          // it), so the outline tops there too.
          top = Y(-heightDown);
          var yBot = Math.min(Y(-heightDown) + ppv * v,
                              margin.top + plotHeight - CLAMP_HEAD);
          h = yBot - top;
        } else {
          top = Math.max(Y(heightUp + v), margin.top + CLAMP_HEAD);
          h = Y(heightUp) - top;
        }
        c.strokeRect(x - 1, top - 1, barWidth + 2, h + 2);
        c.restore();
      } else {
        c.fillStyle = resolveColor(plot, i, 0.8);
        if (down) c.fillRect(x, Y(-heightDown), barWidth, ppv * v);
        else      c.fillRect(x, Y(heightUp),    barWidth, -ppv * v);
      }
      return;
    }
    if (down) heightDown += v;
    else      heightUp   += v;
  }
}

function multibar(plot, rctx) {
  var { c, X, Y, ppms, ppv, margin, plotWidth, plotHeight, hidden } = rctx;
  var start = plot.interval_start * 1000;
  var step = plot.interval * 1000;
  var fullWidth = ppms * step;
  var dirs = plot.series_directions;
  // Outlier clamping: null-safe read; with the feature off these stay Infinity
  // and the loop below runs exactly the arithmetic it ran before the feature.
  var cl = clampOf(plot);
  var limUp = (cl && cl.up) ? cl.up.limit : Infinity;
  var limDown = (cl && cl.down) ? cl.down.limit : Infinity;
  for (const [t, bars] of Object.entries(plot.data)) {
    var heightUp = 0;
    var heightDown = 0;
    // Object.entries hands back string keys; the stamped slot is a number.
    var part = partialAt(plot, +t);
    if (part && part.skip) continue;
    // A bin only partly covered by data is drawn `frac` as wide, so its right
    // edge sits on data_until rather than reaching into a future that holds no
    // data, and `1/frac` as tall, so the area it covers is still the value it
    // holds — same ink and same visual density as the full bin beside it,
    // instead of a full-width bar that is both too low and too long.
    var barWidth = part ? fullWidth * part.frac : fullWidth;
    var k = part ? part.scale : 1;
    var x = X(start + t * step);
    if (x + barWidth >= margin.left && x <= margin.left + plotWidth) {
      // The stack total is the detection sample, so the clamp is on the stack:
      // each segment gets only the headroom left under the clamp line, the
      // series that straddles it provides the clamped ink and carries the
      // hatch overlay. A segment past the limit is skipped entirely (a
      // zero-height rect would still paint a hairline).
      var crossingUp = null, crossingDown = null;
      for (const [i, bar] of Object.entries(bars)) {
        // Skipped entirely, not drawn transparent: a hidden series must not
        // occupy stack height either, or the visible bars float off the axis.
        if (hidden && hidden.has(i)) continue;
        var down = dirs && dirs[i] === 'down';
        var v = bar * k;
        if (down) {
          if (limDown < Infinity) {
            var roomD = limDown - heightDown;
            if (roomD <= 0) continue;
            if (v > roomD) { v = roomD; crossingDown = i; }
          }
          c.fillStyle = resolveColor(plot, i, 0.8);
          if (limDown < Infinity) {
            // Shaft rule: the bar tops out CLAMP_HEAD px above the bottom edge
            // — the arrowhead fills the rest, apex at the edge, and the shaft
            // never reaches into the head.
            var yBotD = Math.min(Y(-heightDown) + ppv * v,
                                 margin.top + plotHeight - CLAMP_HEAD);
            c.fillRect(x, Y(-heightDown), barWidth, yBotD - Y(-heightDown));
          } else {
            c.fillRect(x, Y(-heightDown), barWidth, ppv * v);
          }
          heightDown += v;
        } else {
          if (limUp < Infinity) {
            var roomU = limUp - heightUp;
            if (roomU <= 0) continue;
            if (v > roomU) { v = roomU; crossingUp = i; }
          }
          c.fillStyle = resolveColor(plot, i, 0.8);
          if (limUp < Infinity) {
            // Shaft rule: the bar tops out CLAMP_HEAD px below the top edge —
            // the arrowhead fills the last CLAMP_HEAD px (apex at the edge)
            // and the shaft never reaches into the head.
            var yTopU = Math.max(Y(heightUp) - ppv * v, margin.top + CLAMP_HEAD);
            c.fillRect(x, yTopU, barWidth, Y(heightUp) - yTopU);
          } else {
            c.fillRect(x, Y(heightUp), barWidth, -ppv * v);
          }
          heightUp += v;
        }
      }
      if (crossingUp) clampMark(c, x + barWidth / 2, margin.top, 'up',
                                resolveColor(plot, crossingUp, 0.9));
      if (crossingDown) clampMark(c, x + barWidth / 2, margin.top + plotHeight, 'down',
                                  resolveColor(plot, crossingDown, 0.9));
    }
  }
}

function multipoint(plot, rctx) {
  var { c, X, Y, margin, plotHeight, plotWidth, hidden } = rctx;
  var r = POINT_RADIUS.multipoint;
  // Outlier clamping: the marker is the arrow's shaft — it sits just below the
  // arrowhead (whose apex touches the plot edge) and never reaches into it.
  // The colour, radius and culling are untouched — and with the feature off,
  // nothing here changes at all.
  var cl = clampOf(plot);
  if (plot.category === 'point') {
    for (const pt of plot.data) {
      var x = X(pt.t);
      if (x >= margin.left && x <= margin.left + plotWidth) {
        for (const [i, v] of Object.entries(pt.values)) {
          if (v == null || (hidden && hidden.has(i))) continue;
          var cv = clampValue(cl, v);
          var clampedUp = cv !== v && v > 0;
          var clampedDown = cv !== v && v <= 0;
          var py = clampedUp ? margin.top + CLAMP_HEAD + r
                 : clampedDown ? margin.top + plotHeight - CLAMP_HEAD - r
                 : Y(cv);
          c.fillStyle = resolveColor(plot, i, 0.8);
          c.fillRect(x - r, py - r, 2 * r, 2 * r);
          if (clampedUp) clampMark(c, x, margin.top, 'up', resolveColor(plot, i, 0.9));
          if (clampedDown) clampMark(c, x, margin.top + plotHeight, 'down',
                                     resolveColor(plot, i, 0.9));
        }
      }
    }
  } else {
    var start = plot.interval_start * 1000;
    var step = plot.interval * 1000;
    for (const [t, value] of Object.entries(plot.data)) {
      x = X(start + t * step);
      if (x >= margin.left && x <= margin.left + plotWidth) {
        for (const [i, v] of Object.entries(value)) {
          if (hidden && hidden.has(i)) continue;
          var cv2 = clampValue(cl, v);
          var clampedUp2 = cv2 !== v && v > 0;
          var clampedDown2 = clampedUp2 ? false : (cv2 !== v);
          var py2 = clampedUp2 ? margin.top + CLAMP_HEAD + r
                  : clampedDown2 ? margin.top + plotHeight - CLAMP_HEAD - r
                  : Y(cv2);
          c.fillStyle = resolveColor(plot, i, 0.8);
          c.fillRect(x - r, py2 - r, 2 * r, 2 * r);
          if (clampedUp2) clampMark(c, x, margin.top, 'up', resolveColor(plot, i, 0.9));
          if (clampedDown2) clampMark(c, x, margin.top + plotHeight, 'down',
                                      resolveColor(plot, i, 0.9));
        }
      }
    }
  }
}
/**
 * Runs of drawable points for one series, chronologically — one run per unbroken
 * stretch of data, so a caller can stroke or fill each without bridging a gap.
 * The point shape ({t, values}) and the binned shape (a slot grid) reduce to the
 * same {x, v} list here.
 *
 * This is the single reading of "where does this series' line go". multiline,
 * its fill, and stackarea all need it, and each deriving it by hand is how they
 * would drift apart on the gap rule — which is exactly what the two near-identical
 * branches this replaces had already started to do (the binned one broke only on
 * `undefined`, so an explicit `null` was drawn as a dive to zero).
 *
 * What breaks a run is a missing *value* in a slot that exists. An absent slot
 * is bridged, which is deliberate and unchanged: multiline is the interpolating
 * renderer, and quantile-bands reads its slots the same way. The filled forms
 * break on an absent slot instead (stackarea below, quantile-steps already) —
 * shading across unmeasured time asserts much more than a line through it does.
 *
 * `binW` is the pixel width of one bin, 0 for a point plot: a step line has to
 * carry its last value across the bin that value belongs to, and a list of
 * bin-start x-coordinates alone cannot express that.
 */
function lineRuns(plot, sid, rctx) {
  var X = rctx.X;
  var runs = [];
  var run = null;
  var push = function (x, v, n) {
    if (!run) { run = []; runs.push(run); }
    run.push({ x: x, v: v, n: n });
  };
  if (plot.category === 'point') {
    for (var pi = 0; pi < plot.data.length; pi++) {
      var pt = plot.data[pi];
      var pv = pt.values[sid];
      if (pv == null) { run = null; continue; }
      push(X(pt.t), pv, pi);
    }
    return { runs: runs, binW: 0 };
  }
  var start = plot.interval_start * 1000;
  var step = plot.interval * 1000;
  // Slots in chronological order — do not assume slot 0 exists (a block covers
  // an arbitrary window).
  for (const s of sortedSlots(plot)) {
    var v = plot.data[s][sid];
    if (v == null) { run = null; continue; }
    push(X(start + s * step), v, s);
  }
  return { runs: runs, binW: rctx.ppms * step };
}

/**
 * Squared pixel distance from (px, py) to the segment (ax, ay) → (bx, by).
 */
function segmentDist2(px, py, ax, ay, bx, by) {
  var dx = bx - ax, dy = by - ay;
  var len2 = dx * dx + dy * dy;
  var u = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  if (u < 0) u = 0;
  else if (u > 1) u = 1;
  var ex = ax + u * dx - px, ey = ay + u * dy - py;
  return ex * ex + ey * ey;
}

/**
 * Hit-test a binned, un-stacked scalar line block (`multiline`, and
 * `multistep` which is `multiline` with `step: 'after'`).
 *
 * `lineRuns` is the one reading of the drawn path, so this walks exactly the
 * segments `traceRun` paints: interpolating straight lines, or the horizontal
 * and vertical pieces of a staircase, plus the trailing bin an `'after'`
 * staircase extends past its last vertex. Distance is measured in pixel space
 * against the renderer's own scaled Y, and the nearest visible series within
 * `POINT_RADIUS[type] + 2` wins.
 *
 * `anyY` drops the proximity tolerance and returns the series whose drawn
 * line is nearest the pointer at `x` — used for the multiline crosshair, where
 * the whole plot selects the time section rather than only the ink near it.
 *
 * Returns `{ n, key, value, d2 }` or null. `value` is the raw value of the
 * slot named by `n` — the same contract the other hit branches deliver.
 */
export function hitLine(plot, x, y, rctx, anyY) {
  var step = (plot.step === 'after' || plot.step === 'before') ? plot.step : null;
  var grab = anyY ? Infinity : (POINT_RADIUS[plot.type] || POINT_RADIUS.default) + 2;
  var grab2 = grab * grab;
  var hidden = rctx.hidden;
  var best = null;
  function consider(d2, n, key, value) {
    if (d2 > grab2) return;
    if (best && (d2 > best.d2 || (d2 === best.d2 && n <= best.n))) return;
    best = { n: n, key: key, value: value, d2: d2 };
  }
  for (const sid of plotSeriesIds(plot)) {
    if (hidden && hidden.has(sid)) continue;
    var lr = lineRuns(plot, sid, rctx);
    for (const run of lr.runs) {
      for (var i = 0; i < run.length; i++) {
        var p = run[i];
        var py = rctx.Y(p.v);
        consider((p.x - x) * (p.x - x) + (py - y) * (py - y), p.n, sid, p.v);
        if (i === 0) continue;
        var a = run[i - 1], b = p;
        var ay = rctx.Y(a.v), by = py;
        if (step === 'after') {
          // Horizontal at a.v across [a.x, b.x], then a vertical riser at b.x.
          consider(segmentDist2(x, y, a.x, ay, b.x, ay), a.n, sid, a.v);
          var nearA = Math.abs(y - by) < Math.abs(y - ay) ? b : a;
          consider(segmentDist2(x, y, b.x, ay, b.x, by), nearA.n, sid, nearA.v);
        } else if (step === 'before') {
          // Vertical riser at a.x, then horizontal at b.v across [a.x, b.x].
          var nearB = Math.abs(y - by) < Math.abs(y - ay) ? b : a;
          consider(segmentDist2(x, y, a.x, ay, a.x, by), nearB.n, sid, nearB.v);
          consider(segmentDist2(x, y, a.x, by, b.x, by), b.n, sid, b.v);
        } else {
          consider(segmentDist2(x, y, a.x, ay, b.x, by), a.n, sid, a.v);
        }
      }
      // An 'after' staircase carries the last value across its own bin.
      if (step === 'after' && lr.binW && run.length) {
        var last = run[run.length - 1];
        var ly = rctx.Y(last.v);
        consider(segmentDist2(x, y, last.x, ly, last.x + lr.binW, ly),
                 last.n, sid, last.v);
      }
    }
  }
  return best;
}

/**
 * Hit-test a binned `multipoint` block: its markers sit at each slot's left
 * edge, unlike the sparse PointSeries (`category: 'point'`) that the point
 * branch in `get_element` handles. Nearest visible marker within
 * `POINT_RADIUS.multipoint + 2` pixels wins; a clamped marker sits at the
 * shaft position the renderer draws, like the point branch.
 *
 * Returns `{ n, key, value, d2, clamped }` or null.
 */
export function hitMultipointBinned(plot, x, y, rctx) {
  var r = POINT_RADIUS.multipoint;
  var grab = r + 2;
  var grab2 = grab * grab;
  var hidden = rctx.hidden;
  var cl = clampOf(plot);
  var start = plot.interval_start * 1000;
  var step = plot.interval * 1000;
  var best = null;
  for (const key of Object.keys(plot.data)) {
    var n = +key;
    var dx = rctx.X(start + n * step) - x;
    if (dx * dx > grab2) continue;
    var slot = plot.data[key];
    if (!slot) continue;
    for (const sid of Object.keys(slot)) {
      if (hidden && hidden.has(sid)) continue;
      var v = slot[sid];
      if (v == null) continue;
      var cv = clampValue(cl, v);
      var py;
      if (cv !== v) {
        py = v > 0
          ? rctx.margin.top + CLAMP_HEAD + r
          : rctx.margin.top + rctx.plotHeight - CLAMP_HEAD - r;
      } else {
        py = rctx.Y(cv);
      }
      var dy = py - y;
      var d2 = dx * dx + dy * dy;
      if (d2 > grab2) continue;
      if (best && (d2 > best.d2 || (d2 === best.d2 && n <= best.n))) continue;
      best = { n: n, key: sid, value: v, d2: d2, clamped: cv !== v };
    }
  }
  return best;
}

/**
 * Trace one run into the current path — a plain polyline, or a staircase when
 * `step` is set: 'after' holds each value until the next point (which is what a
 * binned slot *means*, since the bin covers the whole interval), 'before' holds
 * it from the previous one.
 *
 * Returns the x the run ends at. Under 'after' that is past the last point: the
 * final value still owns its own bin, so the staircase has to cross it rather
 * than stopping on the bin's left edge. The caller needs that x to close a fill.
 */
function traceRun(c, Y, run, step, binW) {
  c.moveTo(run[0].x, Y(run[0].v));
  for (var i = 1; i < run.length; i++) {
    var p = run[i], q = run[i - 1];
    if (step === 'after') c.lineTo(p.x, Y(q.v));
    else if (step === 'before') c.lineTo(q.x, Y(p.v));
    c.lineTo(p.x, Y(p.v));
  }
  var last = run[run.length - 1];
  var endX = last.x;
  if (step === 'after' && binW) {
    endX += binW;
    c.lineTo(endX, Y(last.v));
  }
  return endX;
}

// multiline — one gap-aware polyline per series. `plot.step` ('after'|'before')
// draws it as a staircase instead of interpolating, and `plot.fill` shades the
// area down to the zero line. Both apply to binned and point blocks.
//
// Outlier clamping does not touch the ink — the line is drawn through the TRUE
// values (connecting a clamped vertex would falsify the slope and lie about
// where the data went), but the slope alone does not always tell the story: a
// near-vertical riser leaves the box at essentially the x it entered it, and a
// staircase draws the cut segment horizontally. So each clamped value ALSO
// carries an arrowhead at the x where its ink leaves the box (drawClampMarks),
// the same mark the bar, marker and glyph families draw.
function multiline(plot, rctx) {
  var { c, Y, margin, plotHeight, hidden } = rctx;
  var step = (plot.step === 'after' || plot.step === 'before') ? plot.step : null;
  var cl = clampOf(plot);
  var cands = [];
  c.lineWidth = 1.5;
  for (const sid of plotSeriesIds(plot)) {
    if (hidden && hidden.has(sid)) continue;
    var lr = lineRuns(plot, sid, rctx);
    // The mark sits where the value's ink leaves the box — the riser's x. Under
    // 'after' (and without a step) that is the value's own vertex; under
    // 'before' the riser into v is at the PREVIOUS vertex's x (traceRun), so
    // the mark moves there with it.
    for (const run of lr.runs)
      for (var i = 0; i < run.length; i++) {
        var dir = clampDir(cl, run[i].v);
        if (dir) cands.push({ x: (step === 'before' && i > 0) ? run[i - 1].x : run[i].x,
                              dir: dir, id: sid });
      }
    if (plot.fill) {
      // Clamped to the plot box: the zero line can sit far outside the viewport
      // (a series that never approaches zero), and an unclamped fill would paint
      // over the axis and the margins on its way there.
      var y0 = Math.max(margin.top, Math.min(margin.top + plotHeight, Y(0)));
      c.fillStyle = resolveColor(plot, sid, 0.18);
      for (const frun of lr.runs) {
        c.beginPath();
        var endX = traceRun(c, Y, frun, step, lr.binW);
        c.lineTo(endX, y0);
        c.lineTo(frun[0].x, y0);
        c.closePath();
        c.fill();
      }
    }
    // Stroked after the fill and in one path over all runs: the area is context,
    // the line is the datum, so the line stays the crisper of the two.
    c.strokeStyle = resolveColor(plot, sid, 0.8);
    c.beginPath();
    for (const run of lr.runs) traceRun(c, Y, run, step, lr.binW);
    c.stroke();
  }
  drawClampMarks(c, plot, rctx, cands);
  c.lineWidth = 1;
}

// scatter — PointSeries only: draws a filled circle per data point per series
function scatter(plot, rctx) {
  var { c, X, Y, margin, plotHeight, plotWidth, hidden } = rctx;
  var r = POINT_RADIUS.scatter;
  // Outlier clamping: the marker is the arrow's shaft — it sits just below the
  // arrowhead (whose apex touches the plot edge) and never reaches into it.
  // This is the renderer where a clamped value is otherwise least evident,
  // since a single point leaves no line to cut.
  var cl = clampOf(plot);
  for (const sid of plotSeriesIds(plot)) {
    if (hidden && hidden.has(sid)) continue;
    c.fillStyle = resolveColor(plot, sid, 0.75);
    for (const pt of plot.data) {
      var v = pt.values[sid];
      if (v == null) continue;
      var x = X(pt.t);
      if (x < margin.left || x > margin.left + plotWidth) continue;
      var cv = clampValue(cl, v);
      // Shaft rule: a clamped marker sits CLAMP_HEAD + r px below the edge so
      // the arrowhead (apex at the edge, base at the shaft line) has room and
      // the marker never reaches into the head.
      var clampedUp = cv !== v && v > 0;
      var clampedDown = cv !== v && v <= 0;
      var py = clampedUp ? margin.top + CLAMP_HEAD + r
             : clampedDown ? margin.top + plotHeight - CLAMP_HEAD - r
             : Y(cv);
      c.beginPath();
      c.arc(x, py, r, 0, 2 * Math.PI);
      c.fill();
      if (clampedUp) clampMark(c, x, margin.top, 'up', resolveColor(plot, sid, 0.9));
      if (clampedDown) clampMark(c, x, margin.top + plotHeight, 'down',
                                 resolveColor(plot, sid, 0.9));
    }
  }
}

/**
 * The polyline of one stacked edge, already expanded into its staircase corners
 * when `step` is set.
 *
 * Returned as a list rather than traced straight into the path (the way
 * traceRun does it) because a band is closed by walking its *lower* edge
 * backwards, and a path-tracing helper cannot be run in reverse.
 */
function edgePoints(run, cols, vals, step, binW) {
  var pts = [];
  for (var i = 0; i < run.length; i++) {
    var ci = run[i];
    if (i > 0) {
      if (step === 'after') pts.push({ x: cols[ci].x, v: vals[run[i - 1]] });
      else if (step === 'before') pts.push({ x: cols[run[i - 1]].x, v: vals[ci] });
    }
    pts.push({ x: cols[ci].x, v: vals[ci] });
  }
  if (step === 'after' && binW) {
    var last = run[run.length - 1];
    pts.push({ x: cols[last].x + binW, v: vals[last] });
  }
  return pts;
}

// stackarea — series summed per slot and drawn as bands stacked on one another,
// so the outline is the total and each band's thickness is its own contribution.
//
// A separate type rather than a `stack: true` flag on multiline: prepare_grid
// decides how to measure the y-extent from the *type* (see isStackedType), and a
// per-plot flag would leave that decision somewhere the registry cannot see.
//
// Outlier clamping does not touch the ink — same rule as multiline: the bands
// are drawn through the TRUE cumulative edges (flattening one would tear the
// bands above it off their baselines), but the band the axis edge actually
// CROSSES carries the arrowhead, the same attribution multibar's crossingUp
// makes (a band fully above the limit rides over a crossing one — marking it
// too would paint coincident arrowheads of different colours per column). The
// direction reads off the band's own top edge, so a band pushed below the
// bottom limit is marked for the series that pushed it there (drawClampMarks).
function stackarea(plot, rctx) {
  var { c, X, Y, hidden } = rctx;
  var step = (plot.step === 'after' || plot.step === 'before') ? plot.step : null;
  var cl = clampOf(plot);
  var cands = [];
  // Hidden series are dropped from the stack entirely, not drawn transparent —
  // exactly as multibar does it. Leaving a gap in the stack would float every
  // band above it off its own baseline.
  var ids = visibleIds(plot, hidden);
  if (!ids.length) return;

  // One column per position, carrying its slot number so a gap in the slot
  // numbering can break the run. A point block has no slot grid and so no gaps.
  var cols = [];
  var binW = 0;
  if (plot.category === 'point') {
    for (const pt of plot.data) cols.push({ x: X(pt.t), v: pt.values, slot: null });
  } else {
    var start = plot.interval_start * 1000;
    var istep = plot.interval * 1000;
    binW = rctx.ppms * istep;
    for (const s of sortedSlots(plot))
      cols.push({ x: X(start + s * istep), v: plot.data[s], slot: s });
  }
  if (!cols.length) return;

  // Run boundaries are a property of the columns, not of any one series, so they
  // are found once and shared by every band — that is also what keeps the bands
  // stacked on each other rather than each breaking at a different place.
  var runs = [];
  var cur = null;
  for (var i = 0; i < cols.length; i++) {
    if (cur && cols[i].slot != null && cols[i].slot !== cols[i - 1].slot + 1) cur = null;
    if (!cur) { cur = []; runs.push(cur); }
    cur.push(i);
  }

  var lower = new Array(cols.length).fill(0);
  for (const id of ids) {
    var upper = new Array(cols.length);
    for (var k = 0; k < cols.length; k++) {
      // A series absent from one column contributes nothing there, but must not
      // tear the stack: the columns around it still stack, so the band pinches
      // to zero height instead of starting a new run.
      var raw = cols[k].v ? cols[k].v[id] : undefined;
      upper[k] = lower[k] + (raw == null ? 0 : raw);
    }
    c.fillStyle = resolveColor(plot, id, 0.75);
    // Only the band the axis edge actually crosses carries the mark, the same
    // attribution multibar's crossingUp makes: tested on the band's own top
    // edge upper[k] (the lower edge belongs to the previous band — the first
    // band has lower = 0 and would never be caught over lower[]), with the
    // straddle postcondition lower[k] still inside the clamp, else a band
    // FULLY above the limit would be marked too. Runs are walked
    // chronologically, so candidates per (series, direction) ascend in x.
    for (const run of runs)
      for (var ti = 0; ti < run.length; ti++) {
        var ki = run[ti];
        var dir = clampDir(cl, upper[ki]);
        if (!dir || (dir === 'up'   && lower[ki] > cl.up.limit)
                 || (dir === 'down' && lower[ki] < -cl.down.limit)) continue;
        cands.push({ x: (step === 'before' && ti > 0) ? cols[run[ti - 1]].x : cols[ki].x,
                     dir: dir, id: id });
      }
    for (const run of runs) {
      var top = edgePoints(run, cols, upper, step, binW);
      var bot = edgePoints(run, cols, lower, step, binW);
      c.beginPath();
      c.moveTo(top[0].x, Y(top[0].v));
      for ( var t = 1; t < top.length; t++) c.lineTo(top[t].x, Y(top[t].v));
      for (var b = bot.length - 1; b >= 0; b--) c.lineTo(bot[b].x, Y(bot[b].v));
      c.closePath();
      c.fill();
    }
    lower = upper;
  }
  drawClampMarks(c, plot, rctx, cands);
}

/**
 * Where each waterfall bar starts and ends: the running total before the slot's
 * value, and after it. One entry per slot per series, `{base, top, total}`.
 *
 * Deliberately recomputed from scratch every frame rather than cached on the
 * plot the way layoutSpans stamps `_laidOut`. A cache here would have to be
 * invalidated on every path that edits a block — and pushData edits blocks in
 * place, trimming slots when a polling source supersedes them — so reading the
 * truth each frame is both cheaper to reason about and impossible to get stale.
 * It is the same call partialOf makes for `data_until`.
 *
 * The running total starts at the block's first slot, NOT at the left edge of
 * the viewport: a cumulative chart whose zero point moved as you panned would
 * have every bar jump on every drag.
 *
 * `plot.totals` (a list of slot numbers) marks bars that restate the running sum
 * from zero instead of adding to it — the subtotal/total bars a waterfall ends
 * on. They consume no value of their own, so the running total passes through.
 */
export function waterfallLevels(plot) {
  var levels = {};
  var running = Object.create(null);
  var totals = plot.totals ? new Set(plot.totals.map(Number)) : null;
  for (const s of sortedSlots(plot)) {
    var slot = plot.data[s];
    var out = {};
    var isTotal = totals ? totals.has(s) : false;
    for (var id in slot) {
      var v = slot[id];
      if (v == null) continue;
      var prev = running[id] || 0;
      if (isTotal) {
        out[id] = { base: 0, top: prev, total: true };
      } else {
        out[id] = { base: prev, top: prev + v, total: false };
        running[id] = prev + v;
      }
    }
    levels[s] = out;
  }
  return levels;
}

// waterfall — each bar starts where the previous one ended, so the chart reads
// as a running total broken into its contributions. `plot.totals` names the
// slots that restate the sum from zero; `plot.connect === false` drops the
// leader lines between bars.
function waterfall(plot, rctx) {
  var { c, Y, margin, plotWidth, hidden } = rctx;
  if (plot.category === 'point') return;          // binned series only
  var ids = visibleIds(plot, hidden);
  if (!ids.length) return;
  var levels = waterfallLevels(plot);
  var wc = plot.waterfallColors;
  var connect = plot.connect !== false;
  var slots = sortedSlots(plot);

  // Leader lines first, so the bars are painted over their own connectors.
  if (connect) {
    for (var ki = 0; ki < ids.length; ki++) {
      var id = ids[ki];
      c.strokeStyle = resolveColor(plot, id, 0.35);
      c.lineWidth = 1;
      c.beginPath();
      for (var si = 0; si + 1 < slots.length; si++) {
        // Only between neighbouring bins: a gap in the slot numbering is a gap
        // in the data, and a connector across it would draw a total that was
        // never accumulated.
        if (slots[si + 1] !== slots[si] + 1) continue;
        var ga = binGeom(plot, slots[si], rctx);
        var gb = binGeom(plot, slots[si + 1], rctx);
        if (!ga || !gb) continue;
        var la = levels[slots[si]][id];
        var lb = levels[slots[si + 1]][id];
        if (!la || !lb) continue;
        var da = dodgeBin(ga.x0, ga.w, ids.length, ki);
        var db = dodgeBin(gb.x0, gb.w, ids.length, ki);
        var yJoin = Y(la.top);
        c.moveTo(da.cx + da.w * 0.35, yJoin);
        c.lineTo(db.cx - db.w * 0.35, yJoin);
      }
      c.stroke();
    }
  }

  for (const s of slots) {
    var g = binGeom(plot, s, rctx);
    if (!g) continue;
    if (g.x0 + g.w < margin.left || g.x0 > margin.left + plotWidth) continue;
    for (var kj = 0; kj < ids.length; kj++) {
      var lv = levels[s][ids[kj]];
      if (!lv) continue;
      var d = dodgeBin(g.x0, g.w, ids.length, kj);
      var bw = Math.max(d.w * 0.7, 1);
      var bx = d.cx - bw / 2;
      // Note `g.k` is deliberately not applied: the area-true scaling of a
      // partial bin means "this value was accumulated over part of a bin", and a
      // waterfall bar's value is the *difference between two levels*, not an
      // amount with an area. Only `skip` and the narrowing apply.
      var yTop = Y(lv.top);
      var yBase = Y(lv.base);
      var top = Math.min(yTop, yBase);
      // A zero-value step still has to be visible as a line on the running total.
      var h = Math.max(Math.abs(yBase - yTop), 1);
      var role = lv.total ? 'total' : (lv.top >= lv.base ? 'up' : 'down');
      c.fillStyle = (wc && wc[role]) || resolveColor(plot, ids[kj], lv.total ? 0.9 : 0.8);
      c.fillRect(bx, top, bw, h);
    }
  }
  c.lineWidth = 1;
}

// ── Laned renderers ──────────────────────────────────────────────────────────
//
// heatmap and horizon put each series on its own horizontal band and show the
// value some other way — by colour, and by a band-local fill. Both are binned,
// and both declare `lanes: true` plus a `layout` hook so the y-axis is labelled
// with series names instead of numbers. The lane machinery itself is shared with
// gantt, which is a *span* renderer: the axis follows the renderer, not the data
// shape.

/**
 * One lane per series, top to bottom. Lane k owns the value band
 * [laneCount-k-1, laneCount-k), matching how gantt lays out its rows, and its
 * label is centred in that band.
 *
 * `plot.lanes` ([{id, label}]) fixes the order and the names; without it the
 * series order from plotSeriesIds is used. Pure and idempotent — it runs every
 * frame, so it must never accumulate.
 */
function laneLayout(plot) {
  var ids = plot.lanes
    ? plot.lanes.map(function (l) { return String(l.id); })
    : plotSeriesIds(plot);
  plot.laneCount = Math.max(1, ids.length);
  plot._laneIds = ids;
  plot.yticks = ids.map(function (id, k) {
    var label = id;
    if (plot.lanes && plot.lanes[k])
      label = plot.lanes[k].label != null ? plot.lanes[k].label : plot.lanes[k].id;
    return { y: plot.laneCount - k - 0.5, label: String(label) };
  });
  return plot;
}

/**
 * The value range a laned block's colours or fills are scaled against.
 *
 * Measured over the **whole block**, not the viewport, and for the same reason
 * the waterfall total accumulates from the first slot: a scale that rescaled
 * itself as you panned would recolour every cell on every drag, so the same
 * value would read as two different colours a second apart.
 *
 * `plot.vmin`/`plot.vmax` pin it explicitly, which is what a consumer wants when
 * two charts have to be comparable.
 */
function laneRange(plot) {
  if (plot.vmin != null && plot.vmax != null) return { lo: plot.vmin, hi: plot.vmax };
  var lo = plot.vmin != null ? plot.vmin : Infinity;
  var hi = plot.vmax != null ? plot.vmax : -Infinity;
  for (var s in plot.data) {
    for (var k in plot.data[s]) {
      var v = plot.data[s][k];
      if (v == null) continue;
      if (plot.vmin == null && v < lo) lo = v;
      if (plot.vmax == null && v > hi) hi = v;
    }
  }
  if (!isFinite(lo) || !isFinite(hi)) return { lo: 0, hi: 1 };
  return { lo: lo, hi: hi };
}

// #rgb / #rrggbb to [r,g,b]; null for anything else (named, hsla, rgba).
function hexRGB(h) {
  if (typeof h !== 'string' || h[0] !== '#') return null;
  if (h.length === 4)
    return [parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), parseInt(h[3] + h[3], 16)];
  if (h.length === 7)
    return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  return null;
}

// Position t (0…1) along a list of colour stops. Non-hex stops cannot be blended,
// so they snap to the nearest one rather than producing an invalid fillStyle —
// an invalid one would silently keep the previous colour for the whole frame.
function lerpScale(stops, t) {
  var n = stops.length - 1;
  if (n <= 0) return stops[0];
  var i = Math.min(n - 1, Math.max(0, Math.floor(t * n)));
  var f = t * n - i;
  var a = hexRGB(stops[i]), b = hexRGB(stops[i + 1]);
  if (!a || !b) return stops[Math.min(n, Math.round(t * n))];
  return 'rgb(' + Math.round(a[0] + (b[0] - a[0]) * f) + ','
                + Math.round(a[1] + (b[1] - a[1]) * f) + ','
                + Math.round(a[2] + (b[2] - a[2]) * f) + ')';
}

/**
 * Colour for one cell. `plot.colorScale` (a list of hex stops) is the explicit
 * sequential palette; without it the cell takes its **own series colour** at an
 * intensity that follows the value.
 *
 * That default is deliberate: it re-themes with everything else for free, needs
 * no palette the library would otherwise have to own and keep readable in four
 * themes, and it keeps two lanes distinguishable at a glance — which a single
 * shared ramp does not.
 */
function laneColor(plot, id, v, lo, hi) {
  var t = hi > lo ? (v - lo) / (hi - lo) : 1;
  t = Math.max(0, Math.min(1, t));
  if (plot.colorScale && plot.colorScale.length) return lerpScale(plot.colorScale, t);
  return resolveColor(plot, id, 0.08 + 0.87 * t);
}

// heatmap — one coloured cell per slot per lane. Time across, category down,
// value in the colour.
function heatmap(plot, rctx) {
  var { c, Y, margin, plotWidth, hidden } = rctx;
  if (plot.category === 'point') return;          // binned series only
  laneLayout(plot);
  var ids = plot._laneIds;
  var rng = laneRange(plot);
  for (const s of sortedSlots(plot)) {
    var g = binGeom(plot, s, rctx);
    if (!g) continue;
    if (g.x0 + g.w < margin.left || g.x0 > margin.left + plotWidth) continue;
    var slot = plot.data[s];
    for (var k = 0; k < ids.length; k++) {
      // A hidden lane is left blank rather than closed up: the lane axis has to
      // stay put, or hiding one series would relabel every row below it.
      if (hidden && hidden.has(ids[k])) continue;
      var v = slot[ids[k]];
      if (v == null) continue;
      var yTop = Y(plot.laneCount - k);
      var yBot = Y(plot.laneCount - k - 1);
      c.fillStyle = laneColor(plot, ids[k], v * g.k, rng.lo, rng.hi);
      c.fillRect(g.x0, yTop, Math.max(g.w, 1), Math.max(yBot - yTop, 1));
    }
  }
}

// horizon — each series folded into its own flat band: the value is cut into
// `horizonBands` slices of equal height, and the slices are drawn on top of one
// another with rising intensity. That is what buys the compression — a band a
// third the height reads as well as the full-height line would.
function horizon(plot, rctx) {
  var { c, Y, margin, plotWidth, hidden } = rctx;
  if (plot.category === 'point') return;          // binned series only
  laneLayout(plot);
  var ids = plot._laneIds;
  var nb = Math.max(1, plot.horizonBands || 3);
  var rng = laneRange(plot);
  // Folded against the largest magnitude either way, so a series crossing zero
  // keeps one scale for both halves and the two are comparable.
  var span = Math.max(Math.abs(rng.hi), Math.abs(rng.lo)) || 1;
  var unit = span / nb;
  var neg = plot.horizonNegative;

  for (const s of sortedSlots(plot)) {
    var g = binGeom(plot, s, rctx);
    if (!g) continue;
    if (g.x0 + g.w < margin.left || g.x0 > margin.left + plotWidth) continue;
    var slot = plot.data[s];
    for (var k = 0; k < ids.length; k++) {
      if (hidden && hidden.has(ids[k])) continue;
      var v = slot[ids[k]];
      if (v == null) continue;
      v = v * g.k;
      var down = v < 0;
      var mag = Math.abs(v);
      var laneTop = Y(plot.laneCount - k);
      var laneBot = Y(plot.laneCount - k - 1);
      var laneH = laneBot - laneTop;
      for (var b = 0; b < nb; b++) {
        // How much of this band's slice the value fills: 1 for every slice it
        // has passed, a fraction for the one it ends in, 0 above that.
        var frac = Math.max(0, Math.min(1, (mag - b * unit) / unit));
        if (frac <= 0) break;
        var h = laneH * frac;
        // Slices stack from the band's baseline, each darker than the last.
        // Alpha goes on the colour, never on globalAlpha — that belongs to the
        // tier cross-fade, and writing it here would cancel the dissolve.
        var alpha = Math.min(0.18 + 0.24 * b, 0.95);
        c.fillStyle = (down && neg) ? withAlpha(neg, alpha)
                                    : resolveColor(plot, ids[k], alpha);
        // Negative values mirror downward from the band's top edge, so the two
        // directions never overprint each other's ink.
        c.fillRect(g.x0, down ? laneTop : laneBot - h, Math.max(g.w, 1), h);
      }
    }
  }
}

// ── Ladder renderers ─────────────────────────────────────────────────────────
//
// Four renderers share one data shape: a binned block whose every slot holds,
// per series, an *array* of values aligned to `plot.percentiles`. They differ
// only in how they draw it.
//
//   quantile-bands   lines through the slot *centres*, shaded between
//   quantile-steps   a horizontal segment across each *bin*, shaded between
//   error-bars       a marker on the ladder's centre, whiskers over its pairs
//   candlestick      wick / body / median tick, or true OHLC via plot.roles
//
// quantile-bands interpolates between measurements; the other three are
// bin-local and claim nothing between bins. All four declare `values: 'array'`
// so the core's three banded branches pick them up (see `bandedTypes`).

/**
 * Symmetric decomposition of a percentile ladder into a centre and nested
 * low/high pairs, outermost first. Three renderers need the same reading of
 * `plot.percentiles`, and each working it out by hand is how they would drift.
 *
 *   [min, avg, max]          -> { centre: 1,    pairs: [[0,2]] }
 *   [p5,p25,p50,p75,p95]     -> { centre: 2,    pairs: [[0,4],[1,3]] }
 *   [p25, p75]               -> { centre: null, pairs: [[0,1]] }
 *
 * An even-length ladder has no centre entry, so error-bars draws no marker and
 * candlestick no median tick. Inventing one (rounding to a neighbour) would
 * label a value the data never claimed.
 */
export function ladderPairs(npct) {
  var pairs = [];
  for (var lo = 0, hi = npct - 1; lo < hi; lo++, hi--) pairs.push([lo, hi]);
  return { centre: (npct % 2) ? (npct - 1) / 2 : null, pairs: pairs };
}

/**
 * Pixel geometry of one bin: left edge, width, and the value-space factor of a
 * partial bin. Returns null for a bin that is not drawn at all. This is the
 * left/right-edge arithmetic every bin-local renderer needs, in one place —
 * multibar predates it and keeps its own inlined copy.
 */
function binGeom(plot, slot, rctx) {
  var step = plot.interval * 1000;
  var full = rctx.ppms * step;
  var part = partialAt(plot, slot);
  if (part && part.skip) return null;
  return {
    x0: rctx.X(plot.interval_start * 1000 + slot * step),
    w: part ? full * part.frac : full,
    k: part ? part.scale : 1,
  };
}

/**
 * Sub-slot within a bin for the k-th of `nVisible` series. Whiskers and candles
 * are drawn at a single x, so two series would otherwise land exactly on top of
 * one another and the upper one would simply erase the lower. Bands and steps
 * do not use this: their translucent fills overlay correctly.
 */
function dodgeBin(x0, width, nVisible, k) {
  if (nVisible <= 1) return { cx: x0 + width / 2, w: width };
  var w = width / nVisible;
  return { cx: x0 + w * (k + 0.5), w: w };
}

// Series ids actually drawn. The dodge index has to count only these, or
// hiding a series would leave a gap in the row instead of closing it up.
function visibleIds(plot, hidden) {
  var ids = plotSeriesIds(plot);
  if (!hidden || !hidden.size) return ids;
  return ids.filter(function (id) { return !hidden.has(id); });
}

// Slot numbers of a binned block in chronological order. Do not assume slot 0
// exists — a block covers an arbitrary window.
function sortedSlots(plot) {
  return Object.keys(plot.data).map(Number).sort(function (a, b) { return a - b; });
}

// Half-size in px of the marker error-bars draws on the ladder's centre.
// Deliberately not in POINT_RADIUS: that table is tied to the *point* hit test,
// and a ladder block is hit-tested by its bin, not by marker proximity.
const ERRORBAR_MARKER = 3;

// Fixed alpha tiers by band position: segments adjacent to the median get the
// highest alpha, halving outward. medianIdx is in percentile-index space.
function bandAlpha(j, npct) {
  var medianIdx = (npct - 1) / 2;
  var dist = Math.abs((j + 0.5) - medianIdx);   // 0.5 for innermost segments
  var tier = Math.round(dist - 0.5);            // 0, 1, 2, ... outward
  return Math.max(0.06, 0.25 * Math.pow(0.5, tier));
}

// quantile-bands — lines connect slot centres, the area between adjacent
// percentiles is filled in the series colour at a fixed per-band alpha (most
// opaque around the median, fainter in the tails).
function quantilebands(plot, rctx) {
  var { c, X, Y, hidden } = rctx;
  var pct = plot.percentiles || [];
  var npct = pct.length;
  if (npct < 2) return;
  if (plot.category === 'point') return;        // binned series only
  // The resolution cross-fade (history vs. trends) is applied by plotData via
  // globalAlpha — nothing to do here beyond drawing at the normal alphas.
  var start = plot.interval_start * 1000;
  var step = plot.interval * 1000;
  var half = step / 2;
  var slots = sortedSlots(plot);
  // A bin below PARTIAL_MIN_FRAC is neither measured for the y-extent nor
  // hittable, so it must not be drawn either. The other two partial effects
  // (narrowing, area-true scaling) are bar geometry and mean nothing to a line
  // through a slot centre, so only `skip` applies here.
  var skipPart = plot._partial;
  if (skipPart && skipPart.skip)
    slots = slots.filter(function (s) { return s !== skipPart.slot; });
  var medianIdx = Math.floor((npct - 1) / 2);   // which line to draw bold
  // Outlier clamping does not touch the ink — same rule as multiline: the
  // bands and lines draw through the TRUE entries (a flattened rung would
  // falsify the slope), but each clamped entry ALSO carries an arrowhead at
  // the bin centre, where its ink leaves the box (drawClampMarks). Several
  // rungs of one bin past the limit collapse to one mark there.
  var cl = clampOf(plot);
  var cands = [];
  for (const id of plotSeriesIds(plot)) {
    if (hidden && hidden.has(id)) continue;
    // Fills: one polygon per band segment, broken on slot gaps so disjoint
    // runs don't bridge across missing data.
    for (var j = 0; j < npct - 1; j++) {
      c.fillStyle = resolveColor(plot, id, bandAlpha(j, npct));
      var run = [];
      for (var si = 0; si <= slots.length; si++) {
        var v = si < slots.length ? plot.data[slots[si]][id] : undefined;
        if (v === undefined) {
          if (run.length >= 2) {
            c.beginPath();
            for (var r = 0; r < run.length; r++)
              (r === 0 ? c.moveTo : c.lineTo).call(c, run[r].x, Y(run[r].v[j]));
            for (var r2 = run.length - 1; r2 >= 0; r2--)
              c.lineTo(run[r2].x, Y(run[r2].v[j + 1]));
            c.closePath();
            c.fill();
          }
          run = [];
          continue;
        }
        run.push({ x: X(start + slots[si] * step + half), v: v });
      }
    }
    // Lines: one polyline per percentile, gap-aware. Median bold and opaque.
    for (var jl = 0; jl < npct; jl++) {
      c.lineWidth = (jl === medianIdx) ? 2 : 1;
      c.strokeStyle = resolveColor(plot, id, (jl === medianIdx) ? 0.9 : 0.55);
      var started = false;
      c.beginPath();
      for (var sl = 0; sl < slots.length; sl++) {
        var vv = plot.data[slots[sl]][id];
        if (vv === undefined) { started = false; continue; }
        var x = X(start + slots[sl] * step + half);
        if (!started) { c.moveTo(x, Y(vv[jl])); started = true; }
        else c.lineTo(x, Y(vv[jl]));
        var dir = clampDir(cl, vv[jl]);
        if (dir) cands.push({ x: x, dir: dir, id: id });
      }
      c.stroke();
    }
  }
  drawClampMarks(c, plot, rctx, cands);
  c.lineWidth = 1;
}

// quantile-steps — the same ladder as quantile-bands, drawn bin-locally. Each
// percentile is a horizontal segment spanning its own interval and the shaded
// area between two of them is a staircase ribbon, so nothing is claimed about
// the time between two measurements. `plot.connect === false` drops the
// vertical risers, leaving the segments free-standing.
function quantilesteps(plot, rctx) {
  var { c, Y } = rctx;
  var pct = plot.percentiles || [];
  var npct = pct.length;
  if (npct < 2) return;
  if (plot.category === 'point') return;        // binned series only
  var connect = plot.connect !== false;
  var medianIdx = Math.floor((npct - 1) / 2);   // which line to draw bold
  // Outlier clamping does not touch the ink — same rule as multiline: the
  // ribbons and step lines draw through the TRUE entries (a flattened rung
  // would falsify the staircase), but each clamped entry ALSO carries an
  // arrowhead at the bin's riser (x0) when connect is on, at the bin centre
  // when the segments stand free — where its ink leaves the box
  // (drawClampMarks). The cut test is on the SCALED value vv × k: that is
  // what a partial bin draws and what detection sampled.
  var cl = clampOf(plot);
  var cands = [];
  // Geometry once per slot: the fills and every percentile line read it, and a
  // partial bin has to narrow all of them by the very same amount.
  var bins = [];
  for (const s of sortedSlots(plot)) {
    var g = binGeom(plot, s, rctx);
    if (g) bins.push({ slot: s, x0: g.x0, x1: g.x0 + g.w, k: g.k, v: plot.data[s] });
  }
  if (!bins.length) return;

  for (const id of visibleIds(plot, rctx.hidden)) {
    // Fills: one closed staircase per run of consecutive bins holding a value.
    // Merging a run into a single path rather than filling bin by bin keeps
    // antialiasing from leaving hairline seams between abutting rectangles.
    for (var j = 0; j < npct - 1; j++) {
      c.fillStyle = resolveColor(plot, id, bandAlpha(j, npct));
      var run = [];
      for (var si = 0; si <= bins.length; si++) {
        var b = si < bins.length ? bins[si] : null;
        var v = b ? b.v[id] : undefined;
        // A gap in the slot numbering is a gap in the data: unlike the bands,
        // steps never bridge one — there is no bin there to draw.
        var breaks = v === undefined || (run.length && b.slot !== run[run.length - 1].slot + 1);
        if (breaks) {
          fillRibbon(c, Y, run, j, id);
          run = [];
          if (v === undefined) continue;
        }
        if (b) run.push(b);
      }
    }
    // Lines: one path per percentile over all runs. The riser into a clamped
    // bin rises straight past the plot box edge — the TRUE entry, unflattened.
    for (var jl = 0; jl < npct; jl++) {
      c.lineWidth = (jl === medianIdx) ? 2 : 1;
      c.strokeStyle = resolveColor(plot, id, (jl === medianIdx) ? 0.9 : 0.55);
      c.beginPath();
      var prev = null;
      for (const bin of bins) {
        var vv = bin.v[id];
        if (vv === undefined) { prev = null; continue; }
        var yv = vv[jl] * bin.k;           // what the bin draws and detection sampled
        if (connect && prev && bin.slot === prev.slot + 1) c.lineTo(bin.x0, Y(yv));
        else c.moveTo(bin.x0, Y(yv));
        c.lineTo(bin.x1, Y(yv));
        var dir = clampDir(cl, yv);
        if (dir) cands.push({ x: connect ? bin.x0 : bin.x0 + (bin.x1 - bin.x0) / 2,
                              dir: dir, id: id });
        prev = bin;
      }
      c.stroke();
    }
  }
  drawClampMarks(c, plot, rctx, cands);
  c.lineWidth = 1;
}

// One band segment across a run of consecutive bins: right along the top edge
// as a staircase, then back left along the bottom edge. Takes the series id
// rather than a pre-sliced array so a run costs no allocation per frame.
function fillRibbon(c, Y, run, j, id) {
  if (!run.length) return;
  c.beginPath();
  c.moveTo(run[0].x0, Y(run[0].v[id][j] * run[0].k));
  for (var r = 0; r < run.length; r++) {
    var yTop = Y(run[r].v[id][j] * run[r].k);
    c.lineTo(run[r].x0, yTop);
    c.lineTo(run[r].x1, yTop);
  }
  for (var q = run.length - 1; q >= 0; q--) {
    var yBot = Y(run[q].v[id][j + 1] * run[q].k);
    c.lineTo(run[q].x1, yBot);
    c.lineTo(run[q].x0, yBot);
  }
  c.closePath();
  c.fill();
}

// error-bars — a marker on the ladder's centre with a whisker over each of its
// symmetric pairs, drawn at the bin's centre. Nothing connects two bins, so the
// chart makes no claim at all about the time between them.
function errorbars(plot, rctx) {
  var { c, Y, margin, plotWidth } = rctx;
  var pct = plot.percentiles || [];
  var npct = pct.length;
  if (npct < 2) return;
  if (plot.category === 'point') return;        // binned series only
  var lad = ladderPairs(npct);
  var ids = visibleIds(plot, rctx.hidden);
  if (!ids.length) return;
  // Outlier clamping: the whisker/cap tops (and bottoms) and the centre marker
  // are clamped — the glyph flattens onto the clamp line and carries the
  // "continues beyond" arrow. Hatch would make no sense on a hairline whisker,
  // so this family is marked with the arrow alone.
  var cl = clampOf(plot);

  for (const s of sortedSlots(plot)) {
    var g = binGeom(plot, s, rctx);
    if (!g) continue;
    if (g.x0 + g.w < margin.left || g.x0 > margin.left + plotWidth) continue;
    var slot = plot.data[s];
    for (var ki = 0; ki < ids.length; ki++) {
      var v = slot[ids[ki]];
      if (v === undefined) continue;
      var d = dodgeBin(g.x0, g.w, ids.length, ki);
      // Innermost pair bold and opaque, outward thinner and fainter — the same
      // staffing quantile-bands applies to its fills, on stroke instead.
      for (var p = 0; p < lad.pairs.length; p++) {
        var inner = (p === lad.pairs.length - 1);
        c.lineWidth = 1 + p;
        c.strokeStyle = resolveColor(plot, ids[ki], inner ? 0.9 : 0.55);
        var yLo = clampY(rctx, cl, v[lad.pairs[p][0]] * g.k);
        var yHi = clampY(rctx, cl, v[lad.pairs[p][1]] * g.k);
        c.beginPath();
        c.moveTo(d.cx, yLo);
        c.lineTo(d.cx, yHi);
        // Caps on the outermost pair only; on every pair they read as noise.
        if (p === 0) {
          var cap = Math.max(2, Math.min(d.w * 0.4, 12)) / 2;
          c.moveTo(d.cx - cap, yLo); c.lineTo(d.cx + cap, yLo);
          c.moveTo(d.cx - cap, yHi); c.lineTo(d.cx + cap, yHi);
        }
        c.stroke();
      }
      if (lad.centre != null) {
        c.fillStyle = resolveColor(plot, ids[ki], 0.9);
        var yc = clampY(rctx, cl, v[lad.centre] * g.k);
        c.fillRect(d.cx - ERRORBAR_MARKER, yc - ERRORBAR_MARKER,
                   2 * ERRORBAR_MARKER, 2 * ERRORBAR_MARKER);
      }
      // The clamped outermost rung carries the arrow, at the clamped cap.
      if (cl && cl.up && v[lad.pairs[0][1]] * g.k > cl.up.limit) {
        clampMark(c, d.cx, Y(cl.up.limit), 'up', resolveColor(plot, ids[ki], 0.9));
      }
      if (cl && cl.down && v[lad.pairs[0][0]] * g.k < -cl.down.limit) {
        clampMark(c, d.cx, Y(-cl.down.limit), 'down', resolveColor(plot, ids[ki], 0.9));
      }
    }
  }
  c.lineWidth = 1;
}

/**
 * Which ladder entries are the wick, the body and the median tick.
 *
 * `plot.roles = { open, high, low, close }` (indices into the value array) is
 * the true OHLC case and also the only one with a direction, hence the only one
 * that can colour rising against falling. Without it the roles come out of the
 * ladder itself: the outermost pair is the wick and the next one in the body.
 * A ladder with only one pair ([min,avg,max], [p25,p75]) becomes a plain filled
 * box over that pair instead of a hairline candle with no body at all.
 */
function candleRoles(plot, npct) {
  var r = plot.roles;
  if (r) {
    var ok = ['open', 'high', 'low', 'close'].every(function (k) {
      return typeof r[k] === 'number' && r[k] >= 0 && r[k] < npct;
    });
    // A malformed mapping falls back rather than drawing from undefined values.
    if (ok) return { wick: [r.low, r.high], body: [r.open, r.close], tick: null, ohlc: r };
  }
  var lad = ladderPairs(npct);
  if (lad.pairs.length >= 2)
    return { wick: lad.pairs[0], body: lad.pairs[1], tick: lad.centre, ohlc: null };
  return { wick: null, body: lad.pairs[0], tick: lad.centre, ohlc: null };
}

// candlestick — wick, body and median tick per bin. See candleRoles for how the
// three are read out of the ladder, and for the OHLC opt-in.
function candlestick(plot, rctx) {
  var { c, Y, margin, plotWidth } = rctx;
  var pct = plot.percentiles || [];
  var npct = pct.length;
  if (npct < 2) return;
  if (plot.category === 'point') return;        // binned series only
  var role = candleRoles(plot, npct);
  var cc = plot.candleColors;
  var ids = visibleIds(plot, rctx.hidden);
  if (!ids.length) return;
  // Outlier clamping: wick top, body top and the median tick are clamped —
  // the candle flattens onto the clamp line and carries the arrow. With the
  // feature off, clampValue passes every value through unchanged.
  var cl = clampOf(plot);

  for (const s of sortedSlots(plot)) {
    var g = binGeom(plot, s, rctx);
    if (!g) continue;
    if (g.x0 + g.w < margin.left || g.x0 > margin.left + plotWidth) continue;
    var slot = plot.data[s];
    for (var ki = 0; ki < ids.length; ki++) {
      var v = slot[ids[ki]];
      if (v === undefined) continue;
      var d = dodgeBin(g.x0, g.w, ids.length, ki);
      var bw = Math.max(d.w * 0.7, 1);
      var bx = d.cx - bw / 2;
      c.lineWidth = 1;
      if (role.wick) {
        c.strokeStyle = resolveColor(plot, ids[ki], 0.8);
        c.beginPath();
        c.moveTo(d.cx, clampY(rctx, cl, v[role.wick[0]] * g.k));
        c.lineTo(d.cx, clampY(rctx, cl, v[role.wick[1]] * g.k));
        c.stroke();
      }
      var y0 = clampY(rctx, cl, v[role.body[0]] * g.k);
      var y1 = clampY(rctx, cl, v[role.body[1]] * g.k);
      var top = Math.min(y0, y1);
      // A doji — open equal to close — still has to be visible as a line.
      var h = Math.max(Math.abs(y1 - y0), 1);
      var up = role.ohlc ? v[role.ohlc.close] >= v[role.ohlc.open] : true;
      var override = cc && (up ? cc.up : cc.down);
      if (override) {
        c.fillStyle = override;
        c.fillRect(bx, top, bw, h);
      } else if (role.ohlc && up) {
        // Hollow rising, filled falling: the classic convention, and the one
        // that needs no second colour — so it re-themes with the series and
        // keeps renderers out of settings.colors.
        c.strokeStyle = resolveColor(plot, ids[ki], 0.9);
        c.strokeRect(bx, top, bw, h);
      } else {
        c.fillStyle = resolveColor(plot, ids[ki], 0.8);
        c.fillRect(bx, top, bw, h);
      }
      if (role.tick != null) {
        c.strokeStyle = resolveColor(plot, ids[ki], 0.9);
        c.lineWidth = 2;
        var yt = clampY(rctx, cl, v[role.tick] * g.k);
        c.beginPath();
        c.moveTo(bx, yt);
        c.lineTo(bx + bw, yt);
        c.stroke();
        c.lineWidth = 1;
      }
      // The clamped wick top carries the arrow, at the clamp line.
      if (role.wick && cl && cl.up && v[role.wick[1]] * g.k > cl.up.limit) {
        clampMark(c, d.cx, Y(cl.up.limit), 'up', resolveColor(plot, ids[ki], 0.9));
      }
      if (role.wick && cl && cl.down && v[role.wick[0]] * g.k < -cl.down.limit) {
        clampMark(c, d.cx, Y(-cl.down.limit), 'down', resolveColor(plot, ids[ki], 0.9));
      }
    }
  }
}

// ohlc — the bar form of a candle: a high-low line with the open ticked off to
// the left and the close to the right. Reads exactly the same block and the same
// roles as candlestick (see candleRoles); it draws thinner, which is what keeps
// it readable at bin widths where a filled body turns into a blob.
function ohlc(plot, rctx) {
  var { c, Y, margin, plotWidth } = rctx;
  var pct = plot.percentiles || [];
  var npct = pct.length;
  if (npct < 2) return;
  if (plot.category === 'point') return;        // binned series only
  var role = candleRoles(plot, npct);
  var cc = plot.candleColors;
  var ids = visibleIds(plot, rctx.hidden);
  if (!ids.length) return;
  // Outlier clamping: the wick and the open/close ticks are clamped — the
  // glyph flattens onto the clamp line and carries the arrow.
  var cl = clampOf(plot);

  for (const s of sortedSlots(plot)) {
    var g = binGeom(plot, s, rctx);
    if (!g) continue;
    if (g.x0 + g.w < margin.left || g.x0 > margin.left + plotWidth) continue;
    var slot = plot.data[s];
    for (var ki = 0; ki < ids.length; ki++) {
      var v = slot[ids[ki]];
      if (v === undefined) continue;
      var d = dodgeBin(g.x0, g.w, ids.length, ki);
      var tw = Math.max(d.w * 0.35, 1);
      var up = role.ohlc ? v[role.ohlc.close] >= v[role.ohlc.open] : true;
      var override = cc && (up ? cc.up : cc.down);
      // No hollow/filled convention here — an OHLC bar is all strokes, so the
      // direction shows only where candleColors gives it a second colour.
      c.strokeStyle = override || resolveColor(plot, ids[ki], 0.85);
      c.lineWidth = 1;
      c.beginPath();
      if (role.wick) {
        c.moveTo(d.cx, clampY(rctx, cl, v[role.wick[0]] * g.k));
        c.lineTo(d.cx, clampY(rctx, cl, v[role.wick[1]] * g.k));
      }
      // Open left, close right. These ticks are the whole difference between an
      // OHLC bar and a plain whisker, so they are drawn even when the ladder
      // yielded no separate wick pair to hang them on.
      var yOpen = clampY(rctx, cl, v[role.body[0]] * g.k);
      var yClose = clampY(rctx, cl, v[role.body[1]] * g.k);
      c.moveTo(d.cx - tw, yOpen);
      c.lineTo(d.cx, yOpen);
      c.moveTo(d.cx, yClose);
      c.lineTo(d.cx + tw, yClose);
      c.stroke();
      // The clamped wick top carries the arrow, at the clamp line.
      if (role.wick && cl && cl.up && v[role.wick[1]] * g.k > cl.up.limit) {
        clampMark(c, d.cx, Y(cl.up.limit), 'up', resolveColor(plot, ids[ki], 0.9));
      }
      if (role.wick && cl && cl.down && v[role.wick[0]] * g.k < -cl.down.limit) {
        clampMark(c, d.cx, Y(-cl.down.limit), 'down', resolveColor(plot, ids[ki], 0.9));
      }
    }
  }
  c.lineWidth = 1;
}

// Register built-in renderers
registerRenderer({ type: 'multibar',   draw: multibar,   highlight: highlight_multibar,
                   stacked: true });
registerRenderer({ type: 'multiline',  draw: multiline });
registerRenderer({ type: 'multipoint', draw: multipoint });
registerRenderer({ type: 'scatter',    draw: scatter });
// Areas join across abutting fetch blocks for the same reason the ladder types
// do: a stack drawn block by block leaves a one-slot notch at every margin.
var areaCoalesce = function (plot) { return (plot.name || '') + '|' + plot.interval; };
registerRenderer({
  type: 'stackarea',
  draw: stackarea,
  stacked: true,
  coalesce: areaCoalesce,
});
// Coalesce abutting fetch blocks (same source + interval) so the fan lines,
// shaded bands and step risers run continuously across block margins.
var ladderCoalesce = function (plot) { return (plot.name || '') + '|' + plot.interval; };
registerRenderer({
  type: 'quantile-bands',
  draw: quantilebands,
  values: 'array',
  coalesce: ladderCoalesce,
});
registerRenderer({
  type: 'quantile-steps',
  draw: quantilesteps,
  values: 'array',
  coalesce: ladderCoalesce,
});
// error-bars and candlestick draw nothing between two bins, so they have no
// block margin to bridge and need no coalesce.
registerRenderer({ type: 'error-bars',  draw: errorbars,   values: 'array' });
registerRenderer({ type: 'candlestick', draw: candlestick, values: 'array' });
registerRenderer({ type: 'ohlc',        draw: ohlc,        values: 'array' });
// No coalesce: the running total is accumulated from the block's own first slot,
// so merging two blocks would restart it somewhere else and move every bar.
registerRenderer({ type: 'waterfall',   draw: waterfall,   cumulative: true });
// The laned pair: a categorical y-axis, one band per series. `layout` is what
// gives the axis its laneCount/yticks before draw time — the same hook gantt
// hangs layoutSpans on, which is the whole point of the hook being generic.
registerRenderer({
  type: 'heatmap',
  draw: heatmap,
  lanes: true,
  layout: laneLayout,
  coalesce: areaCoalesce,
});
registerRenderer({
  type: 'horizon',
  draw: horizon,
  lanes: true,
  layout: laneLayout,
  coalesce: areaCoalesce,
});
