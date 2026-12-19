//////////////////////////////////////////////////////
// timeseries.js                                    //
// yet another visualization library for timeseries //
// but this one is different, see the demo          //
//////////////////////////////////////////////////////
// settings                                         //
//////////////////////////////////////////////////////
// Only getWeek is used here; the interval-arithmetic helpers in intervals.js
// are a standalone utility module, imported by consumers directly.
import { getWeek } from './intervals.js';
import { plotData as _plotData, highlight as _highlight, registerRenderer, seriesColor,
         plotSeriesIds, resolveColor, POINT_RADIUS, isBandedType, isStackedType,
         isCumulativeType, waterfallLevels, isLanedType, layoutPlot,
         collectClampSamples, deriveClamp, clampOf, clampValue, CLAMP_HEAD_PX,
         hitLine, hitMultipointBinned,
         ladderPairs, drawSelection as _drawSelection, resolveSelection } from './renderers.js';
import { initSources, registerSource } from './sources.js';
// Loading the module also registers the `gantt` renderer, which is why this
// import may never be dropped. layoutSpans is no longer called for gantt itself
// — the renderer declares it as its `layout` hook — but prepare_grid still needs
// it for the back-compat path that gives *any* span block a lane axis, whether
// or not its renderer declares one.
import { layoutSpans, FLOAT_ROW, spanHitBand } from './gantt.js';
import { lttb } from './lttb.js';
import { rollupBinned } from './rollup.js';
import { attachTooltip } from './tooltip.js';
import { attachLegend } from './legend.js';
import { VERSION, BUILD } from './version.js';

// ── Viewport group registry ───────────────────────────────────────────────────
// Maps group name → Set of handles, one per instance.
// Each handle: { setViewport, getViewport, stopFollow, startFollowAsTick,
//               startFollowNoTick, getCanvasWidth }
var _groups = new Map();

// Per-group follow state: name → { active, fraction, leader }
var _groupFollowState = new Map();

function _groupJoin(name, handle) {
  if (!_groups.has(name)) _groups.set(name, new Set());
  _groups.get(name).add(handle);
}

function _groupLeave(name, handle) {
  var g = _groups.get(name);
  if (!g) return;
  g.delete(handle);
  if (g.size === 0) { _groups.delete(name); _groupFollowState.delete(name); }
}

function _groupBroadcast(name, t1, t2, sender) {
  var g = _groups.get(name);
  if (!g) return;
  for (var h of g) {
    if (h !== sender) h.setViewport(t1, t2);
  }
}

function _groupStopFollow(name, sender) {
  var fs = _groupFollowState.get(name);
  if (fs) { fs.active = false; fs.leader = null; }
  var g = _groups.get(name);
  if (!g) return;
  for (var h of g) {
    if (h !== sender) h.stopFollow();
  }
}
// ─────────────────────────────────────────────────────────────────────────────

// ── Pure date helpers ─────────────────────────────────────────────────────────
// Neither touches instance state, so they live at module scope (one copy for all
// instances) and are exported to be testable on their own.

// Gauss's Easter algorithm. Returns Easter Sunday as "D.M" (1-based month),
// which is the key format isHoliday() compares against.
export function Easter(Y) {
  var C = Math.floor(Y / 100);
  var N = Y - 19 * Math.floor(Y / 19);
  var K = Math.floor((C - 17) / 25);
  var I = C - Math.floor(C / 4) - Math.floor((C - K) / 3) + 19 * N + 15;
  I = I - 30 * Math.floor(I / 30);
  I =
    I -
    Math.floor(I / 28) *
      (1 -
        Math.floor(I / 28) *
          Math.floor(29 / (I + 1)) *
          Math.floor((21 - N) / 11));
  var J = Y + Math.floor(Y / 4) + I + 2 - C + Math.floor(C / 4);
  J = J - 7 * Math.floor(J / 7);
  var L = I - J;
  var M = 3 + Math.floor((L + 40) / 44);
  var D = L + 28 - 31 * Math.floor(M / 4);
  return D + "." + M;
}

// Local-time Date for the Monday of ISO week `week` in `year`.
export function isoWeekStart(year, week) {
  var jan4 = new Date(year, 0, 4);
  var dayOfWeek = (jan4.getDay() + 6) % 7; // Mon=0 … Sun=6
  return new Date(year, 0, 4 - dayOfWeek + (week - 1) * 7);
}

// ── Default palette ───────────────────────────────────────────────────────────
// Single source of truth: the constructor's `settings.colors` starts as a copy
// of this, and TimeSeries.themes.light *is* this object. Editing either used to
// mean editing both by hand.
var DEFAULT_COLORS = {
  frameBg:     '#f0f6ff',                    // margin / axis area background
  text:        '#1a2e45',                    // all text and plot border
  plotBg:      '#ffffff',                    // plot area background
  gridLine:    'rgba(100,100,100,0.35)',      // vertical time grid lines
  gridLineY:   'rgba(150,150,150,0.55)',      // horizontal y-axis lines
  weekNumber:  '#999999',                    // week-number label
  versionMark: '#5a94c8',                    // accent half of the versionMark watermark
  nowLine:     'rgba(210,0,0,0.65)',          // the now indicator line
  future:      'rgba(150,150,150,0.28)',      // fog-of-future overlay
  selection:   '#2f6fd0',                     // persistent selection outline (drawSelection)
  hoverLine:   'rgba(70,90,120,0.45)',       // dashed vertical guide at the hovered x-section
  stripMs:     ['rgba(235,235,235,0.55)', 'rgba(190,190,190,0.55)'],
  stripSecond: ['rgba(255,255,215,0.55)', 'rgba(255,255,165,0.55)'],
  stripMinute: ['rgba(215,255,215,0.55)', 'rgba(165,240,165,0.55)'],
  stripHour:   ['rgba(215,215,255,0.55)', 'rgba(165,165,240,0.55)'],
  dayDefault:  'rgba(190,190,190,0.45)',      // regular weekday stripe
  dayWeekend:  'rgba(255,155,155,0.50)',      // weekend / holiday stripe
  dayOdd:      'rgba(215,215,215,0.42)',      // alternate weekday stripe
  yearOdd:     'rgba(255,255,255,0.40)',      // alternating year stripes
  yearEven:    'rgba(232,232,232,0.40)',
  monthOdd:    'rgba(85,148,200,0.48)',       // alternating month stripes
  monthEven:   'rgba(232,232,232,0.42)',
  // Consumed only by the optional overlays (src/tooltip.js, src/legend.js), not
  // by the canvas. Kept in the palette so a theme switch restyles chart and
  // overlays through the one existing ts.setColors() call.
  tooltipBg:     'rgba(255,255,255,0.92)',
  tooltipBorder: '#ccc',
  tooltipShadow: 'rgba(0,0,0,0.15)',
  tooltipText:   '#222',
  tooltipTitle:  '#555',
  tooltipMuted:  '#888',
  legendBg:      'rgba(255,255,255,0.92)',
  legendBorder:  '#ccc',
  legendShadow:  'rgba(0,0,0,0.15)',
  legendText:    '#222',
  legendTitle:   '#555',
  legendMuted:   '#888',
  legendHover:   'rgba(128,128,128,0.15)',
};

// Default y-axis formatter: SI prefixes (k/M/G/T).
export function siFormat(v) {
  if (v === 0) return "0";
  var abs = Math.abs(v);
  if (abs >= 1e12)  return (v / 1e12).toFixed(1).replace(/\.0$/, '')  + 'T';
  if (abs >= 1e9)   return (v / 1e9).toFixed(1).replace(/\.0$/, '')   + 'G';
  if (abs >= 1e6)   return (v / 1e6).toFixed(1).replace(/\.0$/, '')   + 'M';
  if (abs >= 1e3)   return (v / 1e3).toFixed(1).replace(/\.0$/, '')   + 'k';
  return String(v);
}

// ── Snap grid ─────────────────────────────────────────────────────────────────
// A viewport is not an arbitrary pair of timestamps but a grid state
// {unit, mult, k, lo}: a level, its cell length, how many cells are visible and
// where the left edge sits. Every keyboard action is an exact operation on that
// state, which is what keeps paging and zooming consistent at any zoom level.
//
// The level is whichever x-axis level is currently *labelled* — see
// labelledLevels() in the instance scope. Only that choice depends on pixels
// (a level nobody can read is no anchor); everything below is pure time
// arithmetic.
//
// panFloor/panAdd use local Date methods and are therefore DST-correct. panDiff
// counts day/week steps from a fixed-ms division, which is off by up to an hour
// across a DST change — Math.round absorbs that, so the step count still comes
// out right (see test/pan.test.mjs).

export function panFloor(ms, unit) {
  var d = new Date(ms);
  if      (unit === 'year')   { d.setMonth(0, 1);  d.setHours(0, 0, 0, 0); }
  else if (unit === 'month')  { d.setDate(1);       d.setHours(0, 0, 0, 0); }
  else if (unit === 'week')   { d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (d.getDay() + 6) % 7); }
  else if (unit === 'day')    { d.setHours(0, 0, 0, 0); }
  else if (unit === 'hour')   { d.setMinutes(0, 0, 0); }
  else if (unit === 'minute') { d.setSeconds(0, 0); }
  else                        { d.setMilliseconds(0); }  // second
  return d.getTime();
}

export function panAdd(ms, unit, n) {
  var d = new Date(ms);
  if      (unit === 'year')   d.setFullYear(d.getFullYear() + n);
  else if (unit === 'month')  d.setMonth(d.getMonth() + n);
  else if (unit === 'week')   d.setDate(d.getDate() + n * 7);
  else if (unit === 'day')    d.setDate(d.getDate() + n);
  else if (unit === 'hour')   d.setHours(d.getHours() + n);
  else if (unit === 'minute') d.setMinutes(d.getMinutes() + n);
  else                        d.setSeconds(d.getSeconds() + n);
  return d.getTime();
}

export function panDiff(lo, hi, unit) {
  if (unit === 'second') return Math.round((hi - lo) / 1000);
  if (unit === 'minute') return Math.round((hi - lo) / 60000);
  if (unit === 'hour')   return Math.round((hi - lo) / 3600000);
  if (unit === 'day')    return Math.round((hi - lo) / 86400000);
  if (unit === 'week')   return Math.round((hi - lo) / 604800000);
  var a = new Date(lo), b = new Date(hi);
  if (unit === 'month')
    return (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  return b.getFullYear() - a.getFullYear();
}

// How far rounding the viewport onto whole cells may stretch or shrink it.
// Rounding happens once per grid attach, so this is also the hard bound on how
// much a window can change when it snaps.
export var GRID_TOLERANCE = 0.2;

// Floor to a boundary of `mult` units. Sub-multiples are anchored inside their
// parent unit exactly the way the drawn axis anchors its lines (grid[1..3] test
// `s % part`, `m % part`, `h % part`), so a snapped edge always lands on a line
// that is actually drawn.
export function floorToGrid(ms, unit, mult) {
  if (unit === 'ms') return Math.floor(ms / mult) * mult;
  if (mult === 1) return panFloor(ms, unit);
  var d = new Date(panFloor(ms, unit));
  if      (unit === 'second') d.setSeconds(d.getSeconds() - d.getSeconds() % mult);
  else if (unit === 'minute') d.setMinutes(d.getMinutes() - d.getMinutes() % mult);
  else if (unit === 'hour')   d.setHours(d.getHours() - d.getHours() % mult);
  else if (unit === 'month')  d.setMonth(d.getMonth() - d.getMonth() % mult);
  else if (unit === 'year')   d.setFullYear(d.getFullYear() - ((d.getFullYear() % mult) + mult) % mult);
  return d.getTime();
}

export function addGrid(ms, unit, mult, n) {
  return unit === 'ms' ? ms + mult * n : panAdd(ms, unit, mult * n);
}

// Length of one cell, measured on the calendar at `ms` — a month cell is 28..31
// days and a day cell is 23..25 hours, so this must never be a constant.
export function gridCell(ms, unit, mult) {
  var lo = floorToGrid(ms, unit, mult);
  return addGrid(lo, unit, mult, 1) - lo;
}

// Nearest cell boundary, not floor: 18:55 belongs to the 19:00 hour cell far
// more than to the 18:00 one, and paging from the nearer edge is what makes
// 18:55-20:04 page to 20:00-21:00 rather than to 20:04-21:13.
export function nearestGrid(ms, unit, mult) {
  var lo = floorToGrid(ms, unit, mult);
  if (lo === ms) return lo;
  var hi = addGrid(lo, unit, mult, 1);
  return (ms - lo) <= (hi - ms) ? lo : hi;
}

// Pick the level for a window of `span` ms anchored at `tmin`, out of `levels`
// (coarsest first, as labelledLevels() returns them). The coarsest level that
// fits at least once wins, unless rounding onto its cells would distort the
// window by more than `tol` — that guard is what keeps a 10-day window from
// collapsing onto one calendar week.
//
// Pure on purpose: the level list is the only thing that knows about pixels, so
// this can be tested without a canvas.
export function pickGridLevel(levels, tmin, span, tol) {
  if (tol == null) tol = GRID_TOLERANCE;
  for (var i = 0; i < levels.length; i++) {
    var unit = levels[i][0], mult = levels[i][1];
    var cell = gridCell(tmin, unit, mult);
    var k = Math.round(span / cell);
    if (k < 1) continue;
    var lo = nearestGrid(tmin, unit, mult);
    var hi = addGrid(lo, unit, mult, k);
    if (Math.abs((hi - lo) - span) < tol * span)
      return { unit: unit, mult: mult, k: k, lo: lo, hi: hi };
  }
  // Nothing labelled fits (a canvas too narrow to label anything at all).
  // Fall back to raw milliseconds so callers always get a usable state.
  var ms = Math.round(tmin);
  var n = Math.max(1, Math.round(span));
  return { unit: 'ms', mult: 1, k: n, lo: ms, hi: ms + n };
}

export default function TimeSeries(options) {
  var settings = {
    canvas: "timeseries",
    sources: [], // array of data sources
    initialView: 'last24', // navigation method name, [tmin, tmax] in ms, or null
    follow: undefined,     // true | false | 0–100; absent = whatever initialView implies
    zoomDuration: 500,     // animation duration in ms for zoom transitions
    zoomFactor: 0.1,       // wheel-zoom sensitivity (smaller = smoother)
    autoFollow: false,     // automatically enter follow mode when now reaches right edge
    keyboard: true,        // arrow-key navigation; also makes the canvas focusable
    // Snap policy for the keyboard: 'grid' pages and zooms in whole cells of the
    // labelled x-axis level, 'off' moves the viewport continuously instead.
    panSnap: 'grid',
    // How many visited windows b/B step back through. 0 switches the history
    // off; back()/forward() then always report false.
    historyDepth: 50,
    // Resolution-tier switch point and cross-fade band, in px of bar width.
    // A tier is primary while its bars are at least fadeHi wide; as it shrinks
    // past that the coarser tier takes over, dissolving across fadeHi → fadeLo.
    // A host that owns a switch threshold of its own (because it decides what
    // to fetch) must set these to the same number, or it fetches one tier while
    // the canvas still draws another.
    fadeHi: 2,
    fadeLo: 1,
    // How the bin holding a block's `data_until` is drawn — the bin the data
    // only partly covers, because that is as far as the source has loaded.
    //   'full'  — ignore data_until entirely; the bin is drawn full width
    //   'clip'  — right edge on data_until, height unchanged
    //   'scale' — right edge on data_until *and* height / f, so the bar's AREA
    //             still equals the value it holds. Only for `extensive` blocks;
    //             an average or a percentile clips but never scales.
    // See partialOf() and doc/data-formats.md.
    partialBins: 'full',
    // Subtle dashed vertical line at the x-axis section the hovered hit belongs
    // to (bin centre for binned plots, the point's x for point plots). On by
    // default; set false to switch it off for this instance.
    hoverLine: true,
    yAxisFormat: null,     // (value) → string; defaults to SI-prefixed (k/M/G/T)
    yAxisLabel: '',        // unit text shown above y-axis, e.g. "txn/s"
    // Outlier clamping ("Kappung"): when on, the per-window detection
    // (clampOne/deriveClamp, src/renderers.js) asks whether the top
    // `clampOutliersShare` (5 %) of the visible samples are outliers: `bulk`
    // is the largest value that does NOT belong to that top group, and the
    // group clamps when the top value exceeds `clampOutliersFactor` × bulk.
    // The axis is then derived from the bulk alone (bulk at clampBulkFrac of
    // the plot height); bar- and glyph-family ink fills to the plot edge,
    // topped by the "continues beyond" arrow whose tip touches the edge, while
    // the line and area family draws through the TRUE values — the line
    // visibly leaves the plot box instead of being flattened onto a fake
    // point. A per-plot `plot.clampOutliers` (true/false) overrides in both
    // directions. Waterfall and laned types are excluded by design — see
    // doc/internals/core.md. Default OFF: with it off, no detection runs and
    // nothing about the extent, the paint or the hit test changes at all.
    clampOutliers: false,      // global toggle
    clampOutliersFactor: 3,    // F: the top value must exceed F × bulk
    clampOutliersShare: 0.05,  // the candidate group is the top share of samples
    clampBulkFrac: 0.8,        // bulk max at 80 % of the plot height
    // Copied so that a per-instance override never writes through to the shared
    // DEFAULT_COLORS object.
    colors: Object.assign({}, DEFAULT_COLORS),
    // Keys are strings, always quoted. Two forms:
    //   "D.M"  — fixed date, 1-based month, no leading zeros ("3.10" = 3 October)
    //   "+N"/"-N" — N days relative to Easter Sunday ("-2" = Good Friday)
    // Quoting matters: an unquoted 1.10 is the *number* 1.1 and would silently
    // become New Year's Day. Replace this object wholesale to use another
    // country's holidays — unlike `colors`, it is not merged with the defaults.
    holidays: {
      "1.1":  "Neujahr",
      "1.5":  "Maifeiertag",
      "-2":   "Karfreitag",
      "+0":   "Ostersonntag",
      "+1":   "Ostermontag",
      "+39":  "Himmelfahrt",
      "+49":  "Pfingstsonntag",
      "+50":  "Pfingstmontag",
      "+60":  "Fronleichnam",
      "3.10": "Tag der Einheit",
      "24.12": "Heilig Abend",
      "25.12": "1. Weihnachtstag",
      "26.12": "2. Weihnachtstag",
      "31.12": "Silvester",
    },
    watermark: null,          // URL string or HTMLImageElement drawn behind all chart content
    watermarkWidth: 0.63,    // fraction of plot width
    watermarkAlpha: 0.2,     // opacity (0 = invisible, 1 = opaque)
    // Text watermark naming the library and the build it was cut from, drawn
    // bottom-right inside the plot. Off by default: an embedded chart labels
    // itself only when its host asks it to. Independent of `watermark` above —
    // both may be on at once, and they never share a code path.
    versionMark: false,
  };
  if (options) {
    for (const [key, value] of Object.entries(options)) {
      // `colors` is a palette where every key must stay defined — a partial
      // override would leave the rest undefined and reach the canvas as an
      // invalid fillStyle, so merge it key-by-key (same as setColors() does).
      // `holidays` is deliberately NOT merged: it is a list, and replacing it
      // wholesale is how a caller swaps the German defaults for another set.
      if (key === 'colors' && value && typeof value === 'object')
        Object.assign(settings.colors, value);
      else
        settings[key] = value;
    }
  }
  // Normalise the clamping constants once, here: the params object is what
  // every detection pass is handed (and what rctx.clamp exposes to the
  // renderer module, which has no access to the settings object), and an
  // invalid combination would otherwise put a NaN or an inverted fraction on
  // the axis. Same spirit as setFadeBand()'s `0 < lo < hi` rejection — warn
  // and fall back to the defaults.
  var _clampParams = null;
  if (settings.clampBulkFrac <= 0 || settings.clampBulkFrac >= 1
      || !(settings.clampOutliersFactor > 1)
      || !(settings.clampOutliersShare > 0) || settings.clampOutliersShare >= 0.5) {
    console.warn('TimeSeries: invalid clampOutliers params — falling back to the defaults');
    settings.clampOutliersFactor = 3;
    settings.clampOutliersShare = 0.05;
    settings.clampBulkFrac = 0.8;
    settings.clampOutliers = false;
  }
  _clampParams = {
    on: settings.clampOutliers,
    factor: settings.clampOutliersFactor,
    share: settings.clampOutliersShare,
    bulkFrac: settings.clampBulkFrac,
  };
  var canvas = document.getElementById(settings.canvas);
  if (canvas._tsInstance) {
    console.warn('TimeSeries: canvas "' + settings.canvas + '" already has an instance');
    return;
  }
  canvas._tsInstance = this;
  var c = canvas.getContext("2d");
  var holidays = settings.holidays;

  canvas.width = canvas.clientWidth;
  canvas.height = canvas.clientHeight;
  // clientX/clientY are viewport-relative, so mapping them to canvas
  // coordinates needs the canvas's *current* position. Scrolling moves the
  // canvas without resizing it, so the ResizeObserver never fires — refresh
  // this at the start of every pointer handler instead of trusting a cache.
  var offset = { x: 0, y: 0 };
  function refreshOffset() {
    var r = canvas.getBoundingClientRect();
    offset.x = r.left;
    offset.y = r.top;
  }
  refreshOffset();
  var style = window.getComputedStyle(canvas);
  var _baseFontSize = parseFloat(style.fontSize) || 13;
  var _fontL = style.font;
  var _fontM = style.font.replace(/[\d.]+px/, Math.round(_baseFontSize * 0.80) + 'px');
  var _fontS = style.font.replace(/[\d.]+px/, Math.round(_baseFontSize * 0.65) + 'px');
  // x-axis font driven by canvas height; y-axis font driven by canvas width
  function xFont() { return canvas.height >= 300 ? _fontL : canvas.height >= 150 ? _fontM : _fontS; }
  function yFont() { return canvas.width  >= 600 ? _fontL : canvas.width  >= 300 ? _fontM : _fontS; }
  c.font = xFont();
  var fm = c.measureText("22:22");
  var font_height = 1.4 * fm.actualBoundingBoxAscent + 4;
  var font_width  = fm.width;
  // The rotated time labels are drawn 4px *below* the plot edge (see drawAxis) and run
  // downwards from there, so margin.bottom must reserve font_width plus that offset —
  // keep this in sync with the literal 4 in drawAxis; the extra 2px is breathing room.
  var LABEL_GAP = 6;

  // Read the canvas container's CSS padding to use as the outer whitespace.
  // Set padding on .canvas-wrap in CSS to control the space around the chart.
  function readContainerPad() {
    var cs = window.getComputedStyle(canvas.parentElement || canvas);
    return {
      top:    parseFloat(cs.paddingTop)    || 0,
      right:  parseFloat(cs.paddingRight)  || 0,
      bottom: parseFloat(cs.paddingBottom) || 0,
      left:   parseFloat(cs.paddingLeft)   || 0,
    };
  }
  var basePad = readContainerPad();

  var margin = {
    top:    2 * font_height + basePad.top,    // 2 label rows + css padding
    right:  basePad.right,                    // css padding only
    bottom: font_width + LABEL_GAP + basePad.bottom,  // time labels + css padding (animated)
    left:   basePad.left,                    // y-axis + css padding (set by prepare_grid)
  };

  var startDragX = 0,
    startTmin,
    startTmax,
    pendingClickItem = null;
  var nls = "default";
  // A canvas inside a display:none container (a hidden tab panel, say) measures
  // 0×0 — but readContainerPad() still reports the container's *real* CSS
  // padding, and margin.top is 2 label rows regardless, so
  // "canvas.width - margin.left - margin.right" comes out NEGATIVE rather than
  // zero. Everything downstream divides by that: ppms goes negative, so
  // mspp = 1/ppms goes large-negative, and setTimeout(fn, -5400000) is clamped
  // to 0 by the browser and fires on the next tick — which plotAll() then
  // re-arms unconditionally (scheduleNowLine), spinning at ~250 fps and, via
  // _groupBroadcast, dragging every visible group peer into the same loop and
  // its data sources into an endless refetch. Clamping to one pixel keeps every
  // derived scale finite and positive. The geometry is meaningless while hidden
  // anyway; the ResizeObserver recomputes it from a real rect on unhide.
  function clampPlot(px) { return px > 1 ? px : 1; }
  var plotWidth = clampPlot(canvas.width - margin.left - margin.right);
  var plotHeight = clampPlot(canvas.height - margin.top - margin.bottom);
  var now = Date.now();
  var follow_timers = 0;
  var follow_stopped = false;
  var follow_fraction = 1.0;   // 0 = now at left edge, 1 = now at right edge
  var follow_stop_cb = null;
  var follow_start_cb = null;
  var nowline_timer = null;    // periodic redraw to keep now-line moving when not following
  var _legend = null;          // attachLegend()'s controller, so the keyboard can reach it
  // initialView may be a [tmin, tmax] window (synchronous, before first paint), a named
  // navigation method (dispatched from setTimeout at the end of the constructor), or
  // null/'last24'. Only the array form is consumed here; named methods are dispatched
  // from the constructor tail alongside follow.
  var tmax, tmin;
  var ivWindow = settings.initialView;
  if (Array.isArray(ivWindow)) {
    // `+` coerces Date and number alike; zoom() accepts both.
    var ivA = +ivWindow[0], ivB = +ivWindow[1];
    if (ivWindow.length === 2 && isFinite(ivA) && isFinite(ivB) && ivB > ivA) {
      tmin = ivA; tmax = ivB;
    } else {
      console.warn('TimeSeries: initialView must be [tmin, tmax] with tmax > tmin', ivWindow);
    }
  }
  if (tmin === undefined) { tmax = now; tmin = tmax - 86400000; }
  var ymin = 0;
  var ymax = 1;
  var zf = settings.zoomFactor;
  var ppms = plotWidth / (tmax - tmin); // pixels per millisecond
  var mspp = 1 / ppms; // milliseconds per pixels
  var ppv = plotHeight / (ymax - ymin); // pixels per value
  var vpp = 1 / ppv; // values per pixel
  var data = [];
  var viewportChangeHandlers = [];
  var viewportChangePending = null;
  // Assigned by prepare_grid() on every frame, but initialised here because
  // getActiveData()/getSeries() are public and may be called before the first
  // paint — which is now reachable, since plotAll() skips a zero-area frame and
  // an instance constructed inside a hidden container therefore never runs
  // prepare_grid until it is shown. attachLegend() calls getSeries() at attach
  // time, so leaving this undefined made attaching a legend to a chart in a
  // hidden tab panel throw.
  var activePlot = [];
  // Series ids the user has switched off, e.g. via a legend. Instance-wide
  // rather than per-plot: an id identifies the same measurement in every block
  // a source pushes, and hiding it in one block but not the next would flicker
  // as blocks scroll in and out. Handed to renderers through rctx.hidden and
  // honoured by the y-axis extent, so hiding a tall series rescales the axis.
  var hiddenSeries = new Set();
  // The one persistent selection, if any: { slotSec, key } — seconds-epoch of the
  // bin start plus the series id exactly as a click handed it back (underscore
  // prefix included). Both are stable identities across refetches and polls,
  // unlike the plot index and slot index a click also carries. Stale on purpose:
  // drawSelection() decides per frame whether the referenced bar still exists
  // and is visible, so a selection whose data scrolled out simply paints
  // nothing and comes back when the data does.
  var _selection = null;
  // Time (ms) of the x-axis section under the pointer while a hover hit is
  // active; null hides the vertical guide. Stored as a timestamp rather than
  // in pixels so a zoom or resize moves the line with the section it names.
  var hoverLineTm = null;
  var seriesChangeHandlers = [];
  function notifySeriesChange() {
    for (const f of seriesChangeHandlers) f();
  }
  var colorsChangeHandlers = [];
  function notifyColorsChange() {
    for (const f of colorsChangeHandlers) f();
  }
  // Indices in data[] whose plot has been dropped and can be handed out again.
  // Plot ids are array indices and sources hold on to them (replaceData/
  // removeData), so slots are recycled, never compacted — compacting would
  // silently repoint every id a source still holds.
  var freeSlots = [];
  function releaseSlot(i) {
    if (!data[i]) return;          // already free — don't list it twice
    data[i] = null;
    freeSlots.push(i);
  }
  var rctx = null; // render context, updated on each plotAll() call
  var renderInterval = null; // when set via setRenderInterval(), prepare_grid renders only blocks at this interval
  // Snap grid: the held {unit, mult, k, lo} the keyboard operates on, or null
  // while the viewport is wherever an analogue gesture left it. See ensureGrid().
  var snapState = null;
  // ── Viewport history ───────────────────────────────────────────────────────
  // Two stacks, exactly as a browser keeps them: every *new* navigation records
  // the window it leaves on backStack and discards the forward branch; back()
  // and forward() move one entry between the two. See recordNav() below.
  var backStack = [];
  var fwdStack = [];
  var history_depth = Math.max(0, settings.historyDepth | 0);
  // A drag or pinch is one navigation, not one per frame: the entry is taken at
  // the gesture's start (before doStop() eats the follow anchor) and filed on the
  // first movement, so a click that never moves leaves nothing behind.
  var gestureEntry = null;
  // The same for a wheel flick — see wheelNav().
  var wheelBurst = null;
  // Set around the jump in back()/forward(): without it zoom() would file the
  // jump as a new navigation and wipe the stack the jump just filled.
  var _restoring = false;
  // Rate axis (setRateUnit): seconds the y-axis is "per". While set, a block the
  // host marked `extensive` is drawn as value * rateUnit / plot.interval, so
  // resolution tiers holding accumulated amounts land on one common scale.
  var rateUnit = null;
  // Outgoing tick set during a rate-unit swap: { grid, label, factor, startT,
  // dur, alpha }. See setRateUnit().
  var yPrev = null;
  var _currentGroup = null;  // name of the viewport-sync group this instance belongs to
  var _syncing = false;      // true while applying a viewport broadcast from a peer
  var _suppressTick = false; // true when this instance is a non-leader in a group follow session
  var _handle = null;        // handle object registered in _groups
  var _watermarkImg = null;  // preloaded HTMLImageElement for watermark drawing

  var f = {
    s: 1000,
    m: 60000,
    h: 3600000,
    d: 86400000,
    mon: 2678400000,
  };

  // grid holds all information about the timeaxis
  // 0 - milliseconds, 1 -
  var grid = [];
  var ygrid = [];

  var dvtl = 10; // the minimal pixel distance for vertical time lines
  var dtl = 3 * font_height; // the minimal pixel distance for time labels

  var part1000 = [1, 5, 10, 50, 100, 500];
  var part60 = [1, 5, 15, 30];
  var part24 = [1, 2, 4, 12];

  var animation = {};

  //
  // create possible labels to create array with maximum length
  // stored in labels.day_pixels
  // this can vary with font-size as well as with language settings
  //
  var labels = {};

  // month in top row, day in second row: 0
  // year in top row, month in second row: 1
  // decade in top row, year in second row: 2 (not used..)
  // century in top row, decade in second row: 3 (not used..)
  var label_level = 0;
  var label_level_prev = 0;
  var label_level_alpha = 1.0;   // 0 = showing prev, 1 = fully at label_level
  var label_anim_startT = 0;
  var label_anim_dur = 280;      // ms for horizontal-label crossfade
  var ygrid_alpha = 1.0;         // opacity for y-axis lines + labels
  var ygrid_anim_startT = 0;
  var ygrid_had_data = false;
  var ygrid_initialized = false;
  var margin_left_anim   = { from: basePad.left,           to: basePad.left,           startT: 0, dur: 300 };
  var margin_bottom_anim = { from: font_width + basePad.bottom, to: font_width + basePad.bottom, startT: 0, dur: 250 };
  var margin_left_initialized   = false;
  var margin_bottom_initialized = false;
  var axis_anim_pending = false;
  var grid_level_label = [
    [5, 6, 7],
    [4, 5, 6],
  ];
  var zoom_onclick_time = settings.zoomDuration;

  labels.day = [
    {
      weekday: "long",
      day: "numeric",
      month: "numeric",
    },
    {
      weekday: "short",
      day: "numeric",
    },
    {
      day: "numeric",
    },
  ];

  labels.month = [
    {
      month: "long",
      year: "numeric",
    },
    {
      month: "long",
      year: "2-digit",
    },
    {
      month: "long",
    },
    {
      month: "short",
    },
    {
      month: "narrow",
    },
  ];

  labels.year = [
    {
      year: "numeric",
    },
    {
      year: "2-digit",
    },
  ];

  var onClickData = function (plot, n, item) {
    _highlight(plot, n, item, rctx);
  };
  // Multi-subscriber, like seriesChangeHandlers: the shipped tooltip overlay
  // registers here, and an app that also wants its own hover logic must not
  // have to choose between the two. onHoverDataCallback returns an unsubscribe.
  var hoverDataHandlers = [];
  // The 5th argument `clamped` is additive: existing subscribers taking four
  // arguments keep their exact contract (pinned by test/hover.test.mjs).
  function notifyHoverData(plot, n, key, value, clamped) {
    for (const h of hoverDataHandlers) h(plot, n, key, value, clamped);
  }

  ////////////////////////////////////
  // helper functions and variables //
  ////////////////////////////////////

  // SI prefix formatter: 1500 → "1.5k", 1200000 → "1.2M", 0.5 → "0.5"
  var _yFmt = settings.yAxisFormat || siFormat;
  var _yLabel = settings.yAxisLabel || '';

  // calculate the width of labels — wrapped in recomputeFonts() so resize can update them
  var holiday_pixels = {};

  function recomputeFonts() {
    c.font = xFont();
    var _fm = c.measureText("22:22");
    font_height = 1.4 * _fm.actualBoundingBoxAscent + 4;
    font_width  = _fm.width;
    dtl = 3 * font_height;

    for (const holiday of Object.values(holidays)) {
      holiday_pixels[holiday] = c.measureText(holiday).width;
    }

    labels.day_pixels = new Array(labels.day.length).fill(0);
    for (var i = 0; i < 7; i++) {
      labels.day.forEach((format, j) => {
        var l = c.measureText(
          new Date((i + 355) * f.d).toLocaleString(nls, format),
        ).width;
        if (l > labels.day_pixels[j]) labels.day_pixels[j] = l;
      });
    }

    labels.month_pixels = new Array(labels.month.length).fill(0);
    for (i = 0; i < 12; i++) {
      labels.month.forEach((format, j) => {
        var l = c.measureText(
          new Date((i * 30 + 5) * f.d).toLocaleString(nls, format),
        ).width;
        if (l > labels.month_pixels[j]) labels.month_pixels[j] = l;
      });
    }

    labels.year_pixels = [c.measureText("2000").width, c.measureText("20").width];
  }

  recomputeFonts();

  // Memoised Easter dates ("D.M" per year) and holiday lookups
  // ("D.M.YYYY" → name | false, negative hits included).
  //
  // Both are bounded. They key on the dates actually asked for, so panning
  // across centuries at day resolution would otherwise accumulate an entry per
  // day for the whole journey and never release any. The visible window is at
  // most a few hundred days, so dropping the whole cache on overflow costs one
  // frame's worth of recomputation — far cheaper than tracking LRU order.
  var HL_MAX = 4000;          // ≫ any single viewport
  var EASTER_MAX = 500;
  var easterYears = {};
  var easterCount = 0;
  var hL = {};
  var hLCount = 0;

  function cacheHoliday(key, value) {
    if (hLCount >= HL_MAX) { hL = {}; hLCount = 0; }
    hL[key] = value;
    hLCount++;
    return value;
  }

  function isHoliday(date) {
    var year = date.getFullYear();
    var d = date.getDate() + "." + (date.getMonth() + 1);
    var di = d + "." + year;
    if (Object.prototype.hasOwnProperty.call(hL, di)) return hL[di];
    if (!Object.prototype.hasOwnProperty.call(easterYears, year.toString())) {
      if (easterCount >= EASTER_MAX) { easterYears = {}; easterCount = 0; }
      easterYears[year] = Easter(year);
      easterCount++;
    }
    var a = easterYears[year].split(".");
    for (var day in holidays) {
      if (d === day) {
        return cacheHoliday(di, holidays[day]);
      } else if (day[0] === "-" || day[0] === "+") {
        var checkDay = new Date(year, a[1] - 1, a[0]);
        checkDay.setDate(checkDay.getDate() + Number(day));
        checkDay = checkDay.getDate() + "." + (checkDay.getMonth() + 1);
        if (d === checkDay) {
          return cacheHoliday(di, holidays[day]);
        }
      }
    }
    return cacheHoliday(di, false);
  }

  // NOTE: currently unused. Formats a duration as "2d 3h" / "5m 30s"; kept
  // because it is finished and useful (e.g. for a span tooltip), but nothing
  // calls it today. Delete it or wire it up.
  // eslint-disable-next-line no-unused-vars
  function period(delta) {
    var days = Math.floor(delta / 86400000);
    delta -= days * 86400000;
    var hours = Math.floor(delta / 3600000) % 24;
    if (days) return days.toString() + "d " + hours.toString() + "h";
    delta -= hours * 3600000;
    var minutes = Math.floor(delta / 60000) % 60;
    if (hours) return hours.toString() + "h " + minutes.toString() + "m";
    delta -= minutes * 60000;
    var seconds = Math.floor(delta / 1000);
    if (minutes) return minutes.toString() + "m " + seconds.toString() + "s";
    delta -= seconds * 1000;
    var ms = Math.floor(delta);
    if (seconds) return seconds.toString() + "s " + ms.toString() + "ms";
    delta -= ms;
    var us = Math.floor(delta * 1000);
    if (us) return ms.toString() + "ms " + us.toString() + "µs";
    return us.toString() + "µs";
  }

  //////////////////////////
  // data retrieval stuff //
  //////////////////////////

  function scheduleViewportChange() {
    // Throttle, not debounce: fire once per 300 ms with the latest
    // tmin/tmax/ppms.  A pure trailing-edge debounce would starve under fast
    // tick rates — follower_tick at high zoom fires every mspp ms (could be
    // <300 ms), and resetting the timer on each call means it never elapses.
    if (viewportChangePending !== null) return;
    viewportChangePending = setTimeout(function () {
      viewportChangePending = null;
      for (var fn of viewportChangeHandlers) fn(tmin, tmax, ppms);
    }, 300);
  }

  initSources(settings.sources, {
    pushData(plot) {
      var newStart, newEnd;
      if (plot.category === 'point' || plot.category === 'span') {
        newStart = plot.tmin;
        newEnd = plot.tmax;
      } else {
        newStart = plot.interval_start * 1000;
        // Prefer the server-provided interval_end so an empty or sparse
        // plot correctly covers the full requested window — otherwise
        // empty results (e.g. a brand-new filter that excludes everything)
        // would only trim one interval of stale data and leave the rest
        // visible. Fall back to the slot-derived extent when interval_end
        // is missing.
        if (typeof plot.interval_end === 'number') {
          newEnd = plot.interval_end * 1000;
        } else {
          var ms = 0;
          for (var k in plot.data) { var n = +k; if (n > ms) ms = n; }
          newEnd = (plot.interval_start + plot.interval * (ms + 1)) * 1000;
        }
      }
      // Store new data first so there's never a gap between old and new.
      // Reuse a freed slot rather than always appending: a polling source
      // pushes on every fetch and the superseded blocks are nulled out, so
      // appending unconditionally would grow data[] — and the per-frame scan
      // over it in prepare_grid — without bound across a long session.
      var id = freeSlots.length ? freeSlots.pop() : data.length;
      data[id] = plot;
      var absorbed = false;
      // Then trim or remove old overlapping blocks. Scans every slot, not just
      // those below `id`, because a recycled id is not the highest index.
      for (var i = 0; i < data.length; i++) {
        if (i === id || !data[i] || data[i].type !== plot.type) continue;
        // Different interval: keep both — rendering selects the best
        // interval for the current zoom level in prepare_grid.
        if (data[i].interval !== undefined && plot.interval !== undefined
            && data[i].interval !== plot.interval) {
          continue;
        }
        var es, ee;
        if (data[i].category === 'point' || data[i].category === 'span') {
          es = data[i].tmin;
          ee = data[i].tmax;
        } else {
          var dms = 0;
          for (k in data[i].data) { n = +k; if (n > dms) dms = n; }
          es = data[i].interval_start * 1000;
          ee = (data[i].interval_start + data[i].interval * (dms + 1)) * 1000;
        }
        if (newStart < ee && newEnd > es) {
          // Was the literal 'multibar'; multibar declares `stacked: true`, so
          // this is the same set plus any other stacked type (stackarea).
          var concatable = (isStackedType(data[i].type)
                            || isBandedType(data[i].type));
          if (concatable && data[i].interval === plot.interval
              && data[i].category !== 'point' && plot.category !== 'point') {
            // Concatenate: trim old block's slots inside the new block's
            // range only. Slots past newEnd belong to a different plot
            // (e.g. a back-extended live block that overlaps the new
            // plot's left edge but extends well past its right edge) —
            // deleting them wipes data the new plot doesn't replace.
            for (var s in data[i].data) {
              var slotTime = data[i].interval_start + +s * data[i].interval;
              var slotMs = slotTime * 1000;
              if (slotMs >= newStart && slotMs < newEnd) delete data[i].data[s];
            }
            // Recalculate old block's metadata. A ladder type stores an array
            // of percentile values per series (extent = min/max array entry);
            // multibar stacks series (extent = per-slot stacked total).
            data[i].count = Object.keys(data[i].data).length;
            if (data[i].count === 0) {
              // Every slot this block held was inside the new block's range,
              // so it is now an empty husk. Release it instead of leaving it
              // in data[] forever — this is the case a polling source hits on
              // every single fetch.
              releaseSlot(i);
              continue;
            } else {
              var mn = Infinity, mx = -Infinity;
              var banded = isBandedType(data[i].type);
              for (s in data[i].data) {
                if (banded) {
                  for (var series in data[i].data[s]) {
                    var arr = data[i].data[s][series];
                    for (var qi = 0; qi < arr.length; qi++) {
                      if (arr[qi] < mn) mn = arr[qi];
                      if (arr[qi] > mx) mx = arr[qi];
                    }
                  }
                } else {
                  var total = 0;
                  for (series in data[i].data[s]) total += data[i].data[s][series];
                  if (total < mn) mn = total;
                  if (total > mx) mx = total;
                }
              }
              data[i].min = mn; data[i].max = mx;
            }
          } else if (data[i].category !== 'point' && data[i].category !== 'span'
                     && plot.category !== 'point' && plot.category !== 'span'
                     && data[i].interval === plot.interval) {
            // A non-stacked, non-banded binned renderer (multiline,
            // multipoint, waterfall) draws each block on its own without
            // coalescing, so a trimmed old block would bridge the slots the
            // new block replaces. Absorb the old block's slots outside the
            // new block's range into the new block instead of dropping the
            // old block whole: a polling source that re-fetches only the
            // tail bin would otherwise delete every earlier slot it already
            // delivered. The new block wins inside [newStart, newEnd).
            var baseStart = Math.min(plot.interval_start, data[i].interval_start);
            if (baseStart !== plot.interval_start) {
              var rebased = {};
              for (var ps in plot.data) {
                var pabs = plot.interval_start + (+ps) * plot.interval;
                rebased[Math.round((pabs - baseStart) / plot.interval)] = plot.data[ps];
              }
              plot.data = rebased;
              plot.interval_start = baseStart;
            }
            for (var os in data[i].data) {
              var oabs = data[i].interval_start + (+os) * plot.interval;
              var oms = oabs * 1000;
              if (oms >= newStart && oms < newEnd) continue;
              var okey = Math.round((oabs - baseStart) / plot.interval);
              if (!(okey in plot.data)) plot.data[okey] = data[i].data[os];
            }
            releaseSlot(i);
            absorbed = true;
          } else {
            releaseSlot(i);
          }
        }
      }
      if (absorbed) {
        // Non-stacked, non-banded types: the extent is the individual series
        // values, not a per-slot stack total (timeseries_multibar's rule).
        var amn = Infinity, amx = -Infinity;
        for (var as in plot.data) {
          for (var aseries in plot.data[as]) {
            var av = plot.data[as][aseries];
            if (av == null) continue;
            if (av < amn) amn = av;
            if (av > amx) amx = av;
          }
        }
        plot.count = Object.keys(plot.data).length;
        plot.min = amn === Infinity ? 0 : amn;
        plot.max = amx === -Infinity ? 0 : amx;
      }
      return id;
    },
    replaceData(id, plot) { data[id] = plot; },
    removeData(id) { releaseSlot(id); },
    requestRedraw() { plotAll(); },
    getViewport() { return { tmin, tmax, ppms }; },
    onViewportChange(fn) { viewportChangeHandlers.push(fn); },
  });

  // Clamp t1/tt2 so t1 < t2; swap if inverted, add 1h if equal.
  function clampRange(t1, t2) {
    if (t1 > t2) return [t2, t1];
    if (t1 === t2) return [t1, t1 + 3600000];
    return [t1, t2];
  }

  // Receive a viewport update from a group peer — apply silently (no re-broadcast).
  function setViewport(t1, t2) {
    var r = clampRange(t1, t2);
    _syncing = true;
    tmin = r[0];
    tmax = r[1];
    plotAll();
    _syncing = false;
  }

  // Called by a group peer to stop follow mode on this instance.
  function stopFollowFromPeer() {
    _syncing = true;
    doStop();
    _syncing = false;
  }

  // Called when this instance is elected follow leader: start ticking.
  function startFollowAsTick(fraction) {
    _syncing = true;
    _suppressTick = false;
    doFollow(fraction);
    start_follower();
    _syncing = false;
  }

  // Called when this instance is a non-leader: visual follow state, no tick.
  function startFollowNoTick(fraction) {
    _syncing = true;
    _suppressTick = true;
    doFollow(fraction);
    _syncing = false;
  }

  _handle = {
    setViewport:      setViewport,
    getViewport:      function () { return { tmin: tmin, tmax: tmax }; },
    stopFollow:       stopFollowFromPeer,
    startFollowAsTick: startFollowAsTick,
    startFollowNoTick: startFollowNoTick,
    // Reports 0 while the canvas is in a display:none container, so a hidden
    // instance loses the follow-leader election in start_follower() — the
    // ResizeObserver keeps canvas.width at its last good size, which would
    // otherwise leave it eligible. Electing a hidden chart as the group's time
    // driver still works (plotAll broadcasts before its zero-area bail-out), but
    // a chart nobody can see is the wrong one to pick, and its mspp is stale.
    // Note the election only runs inside start_follower(), so this decides who
    // leads at that moment; it does not re-elect when a leader is later hidden.
    getCanvasWidth:   function () { return canvas.clientWidth ? canvas.width : 0; },
  };

  this.joinGroup = function (name) {
    if (_currentGroup) _groupLeave(_currentGroup, _handle);
    _currentGroup = name;
    _groupJoin(name, _handle);
    // Adopt viewport from an existing peer so this instance snaps to the
    // group's current view — peers must not jump to our stale position.
    var g = _groups.get(name);
    for (var h of g) {
      if (h !== _handle) { var vp = h.getViewport(); setViewport(vp.tmin, vp.tmax); break; }
    }
  };

  this.leaveGroup = function () {
    if (!_currentGroup) return;
    var name = _currentGroup;
    var fs = _groupFollowState.get(name);
    var wasLeader = fs && fs.active && fs.leader === _handle;

    _groupLeave(name, _handle);
    _currentGroup = null;
    _suppressTick = false;

    if (wasLeader) {
      // Elect the next-largest remaining member as the new follow leader.
      var g = _groups.get(name);
      if (g && g.size > 0) {
        var newLeader = null;
        var maxW = -1;
        for (var h of g) { var w = h.getCanvasWidth(); if (w > maxW) { maxW = w; newLeader = h; } }
        if (newLeader) {
          fs.leader = newLeader;
          newLeader.startFollowAsTick(fs.fraction);
          for (h of g) { if (h !== newLeader) h.startFollowNoTick(fs.fraction); }
        }
      }
    }
  };

  if (settings.group) {
    _currentGroup = settings.group;
    _groupJoin(_currentGroup, _handle);
  }

  //////////////////////////
  // timeseries functions //
  //////////////////////////

  function timer(fn, t) {
    follow_timers++;
    setTimeout(fn, t);
    //console.log('Timer ' + follow_timers + ' set for ' + t + ' milliseconds');
  }

  // Every redraw delay derived from mspp goes through here. One redraw per pixel
  // of now-line travel, but never faster than a frame and never in the past: a
  // single non-positive delay is enough to turn these self-rescheduling timers
  // into a spin, because the browser clamps it to 0 and the callback re-arms
  // unconditionally. clampPlot() already keeps mspp positive, so this is the
  // second line of defence — and it catches NaN, which would otherwise reach
  // setTimeout and be treated as 0 the same way.
  function tickDelay(ms) { return ms > 16 ? (ms > 5000 ? 5000 : ms) : 16; }

  function follow_view() {
    follow_timers--;
    if (follow_stopped) return;
    now = Date.now();
    if (tmax - mspp < now && now < tmax + 10 * mspp) {
      tmin = tmin + now - tmax;
      tmax = now;
    } else if (now > tmax) return;
    if (now < rT(0)) {
      // NOTE, flagged rather than fixed: the guard is `now < rT(0)`, so
      // `now - rT(0)` is NEGATIVE, where the intent reads as "wait until now
      // reaches the canvas's left edge", i.e. rT(0) - now. Left alone
      // deliberately — flipping a sign here is a behaviour change that wants
      // its own commit and its own test, and the branch is barely reachable:
      // follow_view() is only ever entered via the `follow_timers < 0` guard in
      // plotAll(), which timer()'s ++/-- bookkeeping should make impossible,
      // which is presumably why nobody has noticed. tickDelay() at least keeps
      // it off the immediate-fire path.
      timer(follow_view, tickDelay(now - rT(0)));
      return;
    } else {
      timer(follow_view, tickDelay(mspp));
    }
    scheduleViewportChange();
    plotAll();
  }

  // Single persistent tick; reads follow_fraction so the slider can update it live.
  function follower_tick() {
    follow_timers--;
    if (follow_stopped) return;
    if (_suppressTick) return; // non-leader in a group: do not drive time
    now = Date.now();
    var range = tmax - tmin;
    tmin = now - follow_fraction * range;
    tmax = tmin + range;
    timer(follower_tick, tickDelay(mspp));
    scheduleViewportChange();
    plotAll();
  }

  function start_follower() {
    if (!_currentGroup) {
      if (follow_timers === 0) timer(follower_tick, 0);
      return;
    }
    // Group follow: elect the largest canvas as leader.
    var g = _groups.get(_currentGroup);
    if (!g) { if (follow_timers === 0) timer(follower_tick, 0); return; }

    var leaderHandle = _handle;
    for (var h of g) {
      if (h.getCanvasWidth() > leaderHandle.getCanvasWidth()) leaderHandle = h;
    }

    _groupFollowState.set(_currentGroup, { active: true, fraction: follow_fraction * 100, leader: leaderHandle });

    // Tell all non-leaders (other than this instance) to follow without ticking.
    // Tell the leader (if it is not this instance) to start its tick.
    for (h of g) {
      if (h === _handle) continue;
      if (h === leaderHandle) h.startFollowAsTick(follow_fraction * 100);
      else h.startFollowNoTick(follow_fraction * 100);
    }

    // This instance: leader starts the tick, non-leader suppresses it.
    if (leaderHandle === _handle) {
      _suppressTick = false;
      if (follow_timers === 0) timer(follower_tick, 0);
    } else {
      _suppressTick = true;
    }
  }

  // Keeps the now-line moving when not in follow mode.
  // Same interval as follower_tick: one redraw per pixel of now-line travel.
  function scheduleNowLine() {
    if (nowline_timer !== null) return;
    var t = tickDelay(mspp);
    nowline_timer = setTimeout(function () {
      nowline_timer = null;
      if (settings.autoFollow && Date.now() >= tmax) {
        doFollow(100);
        start_follower();
      } else {
        plotAll();
      }
    }, t);
  }

  // navigate view to specific day, month or year (center current or go to left or right)
  function navigate(item, level, direction) {
    if (level === 4) {
      if (direction === "center")
        zoom(
          +item.tm,
          +new Date(new Date(+item.tm + f.d + 2 * f.h).toDateString()),
        );
      else if (direction === "left")
        zoom(+new Date(new Date(+item.tm - 2 * f.h).toDateString()), +item.tm);
      else
        zoom(
          +new Date(new Date(+item.tm + f.d + 2 * f.h).toDateString()),
          +new Date(new Date(+item.tm + 2 * f.d + 2 * f.h).toDateString()),
        );
      return;
    }
    if (level === 4.5) {
      zoom(
        +item.tm,
        +new Date(new Date(+item.tm + f.d * 7 + 2 * f.h).toDateString()),
      );
      return;
    }
    if (level === 5) {
      if (direction === "center") {
        var dm = new Date(+item.tm + f.mon + 2 * f.d);
        zoom(
          +item.tm,
          +new Date(
            Date.parse(
              dm.getFullYear() + "-" + (dm.getMonth() + 1) + "-1 00:00",
            ),
          ),
        );
      } else if (direction === "left") {
        dm = new Date(+item.tm + -2 * f.d);
        zoom(
          +new Date(
            Date.parse(
              dm.getFullYear() + "-" + (dm.getMonth() + 1) + "-1 00:00",
            ),
          ),
          +item.tm,
        );
      } else {
        dm = new Date(+item.tm + f.mon + 2 * f.d);
        var dm2 = new Date(+dm + f.mon + 2 * f.d);
        zoom(
          +new Date(
            Date.parse(
              dm.getFullYear() + "-" + (dm.getMonth() + 1) + "-1 00:00",
            ),
          ),
          +new Date(
            Date.parse(
              dm2.getFullYear() + "-" + (dm2.getMonth() + 1) + "-1 00:00",
            ),
          ),
        );
      }
      return;
    }
    if (level === 6) {
      if (direction === "center") {
        zoom(
          +item.tm,
          +new Date(Date.parse(item.tm.getFullYear() + 1 + "-1-1 00:00")),
        );
      } else if (direction === "left") {
        zoom(
          +new Date(Date.parse(item.tm.getFullYear() - 1 + "-1-1 00:00")),
          +item.tm,
        );
      } else {
        zoom(
          +new Date(Date.parse(item.tm.getFullYear() + 1 + "-1-1 00:00")),
          +new Date(Date.parse(item.tm.getFullYear() + 2 + "-1-1 00:00")),
        );
      }
      return;
    }
  }

  // `time` overrides the animation duration in ms for this one transition;
  // omit it for the configured zoomDuration, pass 0 to jump without animating.
  function zoom(target_tmin, target_tmax, time) {
    var r = clampRange(target_tmin, target_tmax);
    if (tmin === r[0] && tmax === r[1]) return;
    // The one chokepoint every discrete navigation passes through: named views,
    // pan(), zoomStep(), snapView(), the axis-click navigate() and the follow
    // entries all end here. pendingView(), not tmin/tmax — a key pressed during
    // an animation leaves the window being animated *to*, not the frame that
    // happens to be on screen. Same rule pan() and zoomStep() already follow.
    var pv = pendingView();
    recordNav(pv.tmin, pv.tmax);
    var dur = typeof time === 'number' && time >= 0 ? time : zoom_onclick_time;
    animation.startT = +Date.now() - 20;
    animation.endT = animation.startT + dur;
    animation.start = {
      tmin: tmin,
      tmax: tmax,
    };
    animation.end = {
      tmin: r[0],
      tmax: r[1],
    };
    animate();
  }

  // today midnight
  function last_midnight() {
    var today = new Date(Date.now());
    return new Date(today.toDateString());
  }
  this.zoom = zoom;
  this.today = function () {
    doStop();
    var today = last_midnight();
    var tomorrow = new Date(today);
    tomorrow = new Date(tomorrow.setDate(tomorrow.getDate() + 1));
    zoom(today, tomorrow);
  };
  this.yesterday = function () {
    doStop();
    var today = last_midnight();
    var yesterday = new Date(today);
    yesterday = new Date(yesterday.setDate(yesterday.getDate() - 1));
    zoom(yesterday, today);
  };
  this.tomorrow = function () {
    doStop();
    var tomorrow = new Date(last_midnight());
    tomorrow = new Date(tomorrow.setDate(tomorrow.getDate() + 1));
    var dayafter = new Date(tomorrow);
    dayafter = new Date(dayafter.setDate(dayafter.getDate() + 1));
    zoom(tomorrow, dayafter);
  };
  this.last24 = function () {
    doFollow(100);
    zoom(Date.now() - 86400000, Date.now());
    setTimeout(start_follower, zoom_onclick_time);
  };
  this.next24 = function () {
    doFollow(0);
    zoom(Date.now(), Date.now() + 86400000);
    setTimeout(start_follower, zoom_onclick_time);
  };
  this.lastWeek = function () {
    doStop();
    var lastweek = new Date(last_midnight());
    lastweek = new Date(
      lastweek.setDate(lastweek.getDate() - 6 - (lastweek.getDay() || 7)),
    );
    var thisweek = new Date(lastweek);
    thisweek = new Date(thisweek.setDate(thisweek.getDate() + 7));
    zoom(lastweek, thisweek);
  };
  this.thisWeek = function () {
    doStop();
    var thisweek = new Date(last_midnight());
    thisweek = new Date(
      thisweek.setDate(thisweek.getDate() + 1 - (thisweek.getDay() || 7)),
    );
    var nextweek = new Date(thisweek);
    nextweek = new Date(nextweek.setDate(nextweek.getDate() + 7));
    zoom(thisweek, nextweek);
  };
  this.nextWeek = function () {
    doStop();
    var nextweek = new Date(last_midnight());
    nextweek = new Date(
      nextweek.setDate(nextweek.getDate() + 8 - (nextweek.getDay() || 7)),
    );
    var weekafter = new Date(nextweek);
    weekafter = new Date(weekafter.setDate(weekafter.getDate() + 7));
    zoom(nextweek, weekafter);
  };

  // ── Month navigation ──────────────────────────────────────────────────────
  this.thisMonth = function () {
    doStop();
    var d = new Date();
    zoom(new Date(d.getFullYear(), d.getMonth(), 1),
         new Date(d.getFullYear(), d.getMonth() + 1, 1));
  };
  this.lastMonth = function () {
    doStop();
    var d = new Date();
    zoom(new Date(d.getFullYear(), d.getMonth() - 1, 1),
         new Date(d.getFullYear(), d.getMonth(), 1));
  };
  this.nextMonth = function () {
    doStop();
    var d = new Date();
    zoom(new Date(d.getFullYear(), d.getMonth() + 1, 1),
         new Date(d.getFullYear(), d.getMonth() + 2, 1));
  };
  this.zoomMonth = function (year, month) {
    doStop();
    zoom(new Date(year, month, 1), new Date(year, month + 1, 1));
  };

  // ── Year navigation ───────────────────────────────────────────────────────
  this.thisYear = function () {
    doStop();
    var y = new Date().getFullYear();
    zoom(new Date(y, 0, 1), new Date(y + 1, 0, 1));
  };
  this.lastYear = function () {
    doStop();
    var y = new Date().getFullYear() - 1;
    zoom(new Date(y, 0, 1), new Date(y + 1, 0, 1));
  };
  this.nextYear = function () {
    doStop();
    var y = new Date().getFullYear() + 1;
    zoom(new Date(y, 0, 1), new Date(y + 1, 0, 1));
  };
  this.zoomYear = function (year) {
    doStop();
    zoom(new Date(year, 0, 1), new Date(year + 1, 0, 1));
  };

  // ── Calendar-week navigation (ISO 8601, Monday start) ────────────────────
  // isoWeekStart() lives at module scope — see top of file.
  this.zoomWeek = function (year, week) {
    doStop();
    var start = isoWeekStart(year, week);
    var end = new Date(start);
    end.setDate(start.getDate() + 7);
    zoom(start, end);
  };

  // ── The calendar unit containing a given time ─────────────────────────────
  // Timestamp counterparts to zoomWeek/zoomMonth/zoomYear, for a caller holding
  // a moment rather than calendar numbers. That is exactly the keyboard's
  // position: every calendar key reads the middle of the plotted window.
  //
  // Local midnight throughout, never UTC: the whole library plots local time, so
  // a day has to start where the axis says it does — and across a DST boundary
  // that day is 23 or 25 hours long, which Date's own arithmetic gets right and
  // adding 86400000 would not.
  function dayStart(t) {
    var d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }
  this.zoomDayAt = function (t) {
    doStop();
    var start = dayStart(t);
    var end = new Date(start);
    end.setDate(start.getDate() + 1);
    zoom(start, end);
  };
  // Deliberately not routed through zoomWeek(year, week): getWeek() returns the
  // ISO week number without the ISO week-numbering year, and the two disagree
  // around new year — 31 Dec 2025 is week 1 of *2026*, while getFullYear() says
  // 2025, so zoomWeek(2025, 1) would land a year early. Walking back to the
  // Monday never has to name the year at all. Same step thisWeek() uses.
  this.zoomWeekAt = function (t) {
    doStop();
    var start = dayStart(t);
    start.setDate(start.getDate() + 1 - (start.getDay() || 7));
    var end = new Date(start);
    end.setDate(start.getDate() + 7);
    zoom(start, end);
  };
  // These two delegate, so they inherit the doStop() of what they call.
  this.zoomMonthAt = function (t) {
    var d = new Date(t);
    self.zoomMonth(d.getFullYear(), d.getMonth());
  };
  this.zoomYearAt = function (t) {
    self.zoomYear(new Date(t).getFullYear());
  };

  // ── Viewport pan / zoom on the snap grid ──────────────────────────────────
  // floorToGrid/addGrid/pickGridLevel live at module scope, labelledLevels() and
  // ensureGrid() further down in this closure — see the comments there for why
  // the grid is held state rather than a function of the viewport.

  // A pan or zoom that is in flight has already committed to its target, so
  // steps taken during the animation must build on that, not on the frame the
  // viewport happens to be showing right now.
  function pendingView() {
    var inFlight = animation.endT && Date.now() < animation.endT;
    return inFlight
      ? { tmin: animation.end.tmin, tmax: animation.end.tmax }
      : { tmin: tmin, tmax: tmax };
  }

  // The middle of the plotted window, which every calendar key navigates
  // relative to. pendingView() for the same reason it is used above: a key
  // pressed mid-animation must read the window being animated to.
  function midTime() { var v = pendingView(); return (v.tmin + v.tmax) / 2; }

  // ── Viewport history ──────────────────────────────────────────────────────
  // One entry is one window the user was looking at, plus the follow anchor it
  // was rolling at — a rolling window that came back frozen would be a different
  // window, not the one they left. Taking the snapshot is separate from filing
  // it because the pointer handlers have to snapshot *before* their doStop(),
  // while the entry is only filed once the gesture actually moves something.
  function viewEntry(t1, t2) {
    return {
      tmin: t1,
      tmax: t2,
      follow: (follow_timers > 0 && !follow_stopped) ? follow_fraction * 100 : null,
    };
  }

  function pushStack(stack, e) {
    stack.push(e);
    while (stack.length > history_depth) stack.shift();
  }

  // What every *new* navigation files through. Two jobs beyond the push: discard
  // the forward branch — stepping somewhere new after b is what ends it, the
  // same rule a browser follows — and drop a window already on top.
  //
  // That duplicate check is load-bearing, and it deliberately ignores `follow`.
  // One navigation reaches here twice: doStop()/doFollow() file the window while
  // the follow anchor is still live (see there), and the zoom() that follows
  // files the same window with the anchor already gone. Comparing the anchor too
  // would leave two entries for one key press, the second indistinguishable from
  // the first on screen.
  function fileEntry(e) {
    if (history_depth === 0 || _restoring) return;
    var top = backStack[backStack.length - 1];
    if (top && top.tmin === e.tmin && top.tmax === e.tmax) return;
    pushStack(backStack, e);
    fwdStack.length = 0;
  }

  function recordNav(t1, t2) { fileEntry(viewEntry(t1, t2)); }

  // File the entry a pointer gesture snapshotted at its start. Separate from
  // recordNav() only because the entry is older than this moment.
  function recordGesture() {
    if (!gestureEntry) return;
    fileEntry(gestureEntry);
    gestureEntry = null;
  }

  function restoreEntry(e) {
    _restoring = true;
    if (e.follow === null) {
      doStop();
      zoom(e.tmin, e.tmax);
    } else {
      // Re-anchor on the current now rather than replaying the recorded edges:
      // for a rolling window the width and the anchor are what the user chose,
      // the edges were only where now happened to be. follower_tick would snap
      // them onto now at its first tick anyway — last24() staggers for the same
      // reason.
      var frac = followFraction(e.follow);
      var range = e.tmax - e.tmin;
      var t0 = Date.now();
      follow_animated_to(e.follow, t0 - frac * range, t0 + (1 - frac) * range);
    }
    _restoring = false;
  }

  // The two are mirror images: take where we are now onto the other stack, then
  // restore the top of this one. pendingView() so that a jump pressed during an
  // animation files the window being animated to, not the frame on screen — and
  // the snapshot is taken before restoreEntry()'s doStop() so the anchor of a
  // rolling window survives the round trip.
  function historyStep(from, to) {
    if (!from.length) return false;
    var here = pendingView();
    pushStack(to, viewEntry(here.tmin, here.tmax));
    restoreEntry(from.pop());
    return true;
  }

  // Step back to the previous window, or forward again into one back() left.
  // Both report whether they moved, so a host can grey out its own buttons.
  this.back = function () { return historyStep(backStack, fwdStack); };
  this.forward = function () { return historyStep(fwdStack, backStack); };
  this.getHistory = function () {
    return { back: backStack.length, forward: fwdStack.length, depth: history_depth };
  };
  this.clearHistory = function () { backStack.length = 0; fwdStack.length = 0; };

  // Pan by one page (default) or by `opts.cells` cells. `opts.snap === false`,
  // like panSnap: 'off', moves by the exact current width instead.
  this.pan = function (dir, opts) {
    doStop();
    var v = pendingView();
    if (!snapEnabled(opts)) {
      var span = v.tmax - v.tmin;
      dropGrid();
      zoom(v.tmin + dir * span, v.tmax + dir * span);
      return;
    }
    var g = ensureGridFor(v);
    var n = opts && opts.cells != null ? opts.cells : g.k;
    snapState = gridWindow(g, addGrid(g.lo, g.unit, g.mult, dir * n));
    zoom(snapState.lo, snapState.hi);
  };

  // Zoom by one step: dir > 0 zooms in. By default the width halves/doubles
  // about the centre and the result re-attaches to the grid; opts.cells steps
  // the cell count by that many instead, which keeps the level and the left
  // edge and is the fine-grained variant on Shift+Up/Down.
  this.zoomStep = function (dir, opts) {
    doStop();
    var v = pendingView();
    var span = v.tmax - v.tmin;
    if (!snapEnabled(opts)) {
      var w = dir > 0 ? span / 2 : span * 2;
      var mid = (v.tmin + v.tmax) / 2;
      dropGrid();
      if (!withinZoomLimits(w)) return;
      zoom(Math.round(mid - w / 2), Math.round(mid + w / 2));
      return;
    }
    var g = ensureGridFor(v);
    if (opts && opts.cells) {
      var k = Math.max(1, g.k - dir * opts.cells);
      var hi = addGrid(g.lo, g.unit, g.mult, k);
      if (!withinZoomLimits(hi - g.lo)) return;
      snapState = { unit: g.unit, mult: g.mult, k: k, lo: g.lo, hi: hi };
    } else {
      var target = dir > 0 ? (g.hi - g.lo) / 2 : (g.hi - g.lo) * 2;
      if (!withinZoomLimits(target)) return;
      var centre = (g.lo + g.hi) / 2;
      // Re-attach rather than step the level: halving may cross into a finer
      // level, and which one that is depends on what is labelled at the new
      // width — the same rule that governs every other attach.
      snapState = null;
      snapState = pickGridLevel(labelledLevels(), Math.round(centre - target / 2), target);
    }
    zoom(snapState.lo, snapState.hi);
  };

  // Snap the current window onto the grid without paging. Attaches a grid state
  // even when panSnap is 'off' — an explicit call is an explicit request.
  this.snapView = function () {
    doStop();
    var v = pendingView();
    snapState = pickGridLevel(labelledLevels(), v.tmin, v.tmax - v.tmin);
    zoom(snapState.lo, snapState.hi);
  };

  this.getSnapGrid = function () {
    var g = ensureGrid();
    return { unit: g.unit, mult: g.mult, k: g.k, tmin: g.lo, tmax: g.hi };
  };

  this.setPanSnap = function (mode) {
    if (mode !== 'grid' && mode !== 'off') {
      console.warn('TimeSeries: panSnap must be "grid" or "off", got', mode);
      return;
    }
    settings.panSnap = mode;
    if (mode === 'off') dropGrid();
  };

  this.getPanSnap = function () { return settings.panSnap; };

  // Returns the mode now in force, so a host's own button can relabel itself.
  // Deliberately does not snapView(): the caller asked to flip the policy, not
  // to have the viewport moved onto the grid under them. The change shows on
  // the next arrow press.
  this.togglePanSnap = function () {
    self.setPanSnap(settings.panSnap === 'off' ? 'grid' : 'off');
    return settings.panSnap;
  };

  function snapEnabled(opts) {
    if (opts && opts.snap === false) return false;
    return settings.panSnap !== 'off';
  }

  // The wheel handler refuses to zoom past these; keyboard zoom obeys the same
  // bounds, or Up/Down could walk somewhere the wheel can never come back from.
  function withinZoomLimits(span) {
    if (span <= 0) return false;
    var p = plotWidth / span;
    return p <= 25 && p >= 6e-9;
  }

  // Attach a grid to a specific window (the pending one, which may differ from
  // the drawn viewport mid-animation).
  function ensureGridFor(v) {
    if (snapState && snapState.lo === v.tmin && snapState.hi === v.tmax &&
        levelStillLabelled(snapState))
      return snapState;
    snapState = pickGridLevel(labelledLevels(), v.tmin, v.tmax - v.tmin);
    return snapState;
  }

  function easeInOutExpo(x) {
    return x === 0
      ? 0
      : x === 1
        ? 1
        : x < 0.5
          ? Math.pow(2, 20 * x - 10) / 2
          : (2 - Math.pow(2, -20 * x + 10)) / 2;
  }

  function scheduleAxisTransition() {
    if (axis_anim_pending) return;
    axis_anim_pending = true;
    setTimeout(function () { axis_anim_pending = false; plotAll(); }, 12);
  }

  function animate() {
    now = Date.now();
    var done = false;
    if (now >= animation.endT) {
      now = animation.endT;
      done = true;
    }
    // `var` matters: without it this is an implicit global, which is silently
    // tolerated in the IIFE bundle but throws in strict mode — i.e. whenever
    // the library is loaded as an ES module, as the demos do.
    // A zero-length animation (zoom(…, 0)) would divide by zero here and put
    // NaN into tmin/tmax — treat it as already finished.
    var span = animation.endT - animation.startT;
    var t = span > 0
      ? easeInOutExpo((now - animation.startT) / span)
      : 1;
    tmin = animation.start.tmin * (1 - t) + animation.end.tmin * t;
    tmax = animation.start.tmax * (1 - t) + animation.end.tmax * t;
    if (!done) setTimeout(animate, 10);
    plotAll();
    if (done) scheduleViewportChange();
  }

  function watermark() {
    if (!_watermarkImg) return;
    var w = plotWidth * settings.watermarkWidth;
    var h = w * _watermarkImg.naturalHeight / _watermarkImg.naturalWidth;
    c.save();
    c.globalAlpha = settings.watermarkAlpha;
    c.drawImage(_watermarkImg, margin.left, margin.top, w, h);
    c.restore();
  }

  // Text watermark, bottom-right inside the plot area: the library name and the
  // build it was cut from, two-tone — "timeseries" in the theme's text colour,
  // ".js" and the version in colors.versionMark, both from the palette, so it
  // re-themes for free with ts.setColors().
  //
  // Drawn from plotAll() *after* the data, unlike the image watermark, which
  // goes behind it. Bottom-right is where bars are tallest and areas are solid;
  // behind them the mark was invisible on exactly the charts it is meant to
  // label. Low alpha is what keeps it out of the way instead.
  //
  // It replaced a version pill that used to sit in the bottom margin, was always
  // on, and opened the repo on click. This one is opt-in and inert: no hit test,
  // no cursor change, nothing for the pointer handlers to know about.
  function versionMark() {
    if (!settings.versionMark) return;
    // Same build identity the old pill drew: BUILD is '' in a released bundle,
    // the short commit SHA on a Pages deploy, and 'dev' in the repo — so this
    // reads "timeseries.js 0.10.2" from npm, "…0.10.2+g1a2b3c4" from Pages.
    var name = 'timeseries', suffix = '.js', ver = ' ' + VERSION + (BUILD ? '+' + BUILD : '');
    // Scales with the plot so a full-width chart and a thumbnail both get a
    // sensible size, but never grows past a size that competes with the data.
    var fs = Math.max(9, Math.min(18, Math.round(plotWidth / 40)));
    c.save();
    c.font = fs + 'px sans-serif';
    var wName = c.measureText(name).width;
    var wSuffix = c.measureText(suffix).width;
    var wVer = c.measureText(ver).width;
    var total = wName + wSuffix + wVer;
    // Too cramped to carry a label without covering the chart it annotates —
    // draw nothing rather than something illegible. Same instinct as the
    // clampPlot() bail-outs: a degenerate box is a reason to stop, not to scale.
    // A third of the width is the empirical line: at half, a 260px-wide chart
    // still ended up with the mark lying across its bars.
    if (total * 3 > plotWidth || plotHeight < fs * 3) { c.restore(); return; }
    var pad = Math.round(fs * 0.6);
    var x = margin.left + plotWidth - pad - total;
    var y = margin.top + plotHeight - pad;
    c.globalAlpha = 0.3;
    c.textAlign = 'left';
    c.textBaseline = 'bottom';
    c.fillStyle = settings.colors.text;
    c.fillText(name, x, y);
    c.fillStyle = settings.colors.versionMark;
    c.fillText(suffix, x + wName, y);
    c.fillText(ver, x + wName + wSuffix, y);
    c.restore();
  }

  function plotAll() {
    // Nothing to draw into: the canvas sits in a display:none container (a
    // hidden tab panel). Note clientWidth, not canvas.width — the
    // ResizeObserver below deliberately leaves the bitmap at its last good
    // size, so canvas.width is non-zero while hidden and would never trip this.
    //
    // The group broadcast happens *above* the bail-out on purpose: a hidden
    // instance must still propagate its viewport. A follow leader that gets
    // hidden keeps ticking (follower_tick re-arms itself before calling us) and
    // is the only thing driving time for the whole group, so swallowing its
    // broadcast froze every visible peer until the user next interacted.
    // Broadcasting from a hidden chart is safe now because the repaint storm is
    // fixed at its source instead: clampPlot()/tickDelay() keep mspp positive,
    // so these ticks stay seconds apart rather than firing on every event-loop
    // turn. tmin/tmax are already final on entry — prepare_grid never moves
    // them — so this reads the same values the trailing call used to.
    if (!_syncing && !_suppressTick && _currentGroup) _groupBroadcast(_currentGroup, tmin, tmax, _handle);
    // Nothing to draw into beyond this point. No state is stranded — setViewport
    // applies tmin/tmax before calling us, and everything prepare_grid derives is
    // recomputed by the ResizeObserver's plotAll on unhide; margin_left_initialized
    // and margin_bottom_initialized stay false, so that first real paint snaps
    // instead of animating from a bogus origin.
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    now = Date.now();
    c.clearRect(0, 0, canvas.width, canvas.height);
    prepare_grid(); // must run before rctx is built: recalculates ppms, ppv, ppv, mspp
    rctx = { c, X, Y, ppms, ppv, margin, plotWidth, plotHeight, hidden: hiddenSeries, colors: settings.colors,
             clamp: _clampParams };
    background();
    watermark();
    yAxis();
    _plotData(activePlot, data, rctx);
    if (_selection) _drawSelection(activePlot, data, rctx, _selection);
    drawHoverLine();
    versionMark();
    weekNumbers();
    frame();
    redLine();
    // console.log('plot finished: ' + follow_timers);
    // console.log(grid);
    if (follow_timers < 0) timer(follow_view, 1000);
    if (follow_stopped || follow_timers === 0) scheduleNowLine();
  }

  var _resizeObserver = new ResizeObserver(function () {
    // A container that is display:none reports 0×0. Recomputing geometry from
    // that trades the last known good numbers for meaningless ones, and there
    // is nothing to gain: the observer fires again with a real rect the moment
    // the container is shown. Keeping the old width also keeps getViewport()
    // reporting a sane ppms, so the instance's sources stay on the resolution
    // tier they were on instead of dropping to the coarsest one
    // (zabbixPrimaryTier, src/sources.js) and having to refetch on unhide.
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    canvas.width = canvas.clientWidth;
    canvas.height = canvas.clientHeight;
    basePad = readContainerPad();
    recomputeFonts();
    margin.top   = 2 * font_height + basePad.top;
    margin.right = basePad.right;
    plotWidth  = clampPlot(canvas.width  - margin.left - margin.right);
    plotHeight = clampPlot(canvas.height - margin.top  - margin.bottom);
    refreshOffset();
    plotAll();
    // Notify viewport-change listeners — plotWidth changed so ppms changed
    // even though tmin/tmax did not. Throttled at 300 ms inside scheduleViewportChange.
    scheduleViewportChange();
  });
  _resizeObserver.observe(canvas.parentElement || canvas);

  canvas.onmousedown = function (e) {
    refreshOffset();
    // Snapshot before doStop(), which would erase the follow anchor this window
    // was rolling at. Filed by recordGesture() on the first movement, so a plain
    // click — and the axis-click navigate() below, which files its own entry
    // through zoom() — leaves nothing behind.
    gestureEntry = viewEntry(tmin, tmax);
    doStop();
    dropGrid();   // dragging is analogue input — see the wheel handler
    var item = mouse_position(e);
    if (item.level) {
      var dir = "center";
      if (item.browse) {
        if (e.clientX - offset.x - margin.left < font_height) dir = "left";
        if (e.clientX - offset.x > plotWidth + margin.left - font_height)
          dir = "right";
      }
      navigate(item, item.level, dir);
    }
    pendingClickItem = item.key ? item : null;
    startDragX = e.clientX;
    startTmin = tmin;
    startTmax = tmax;
  };

  canvas.onmousemove = function (e) {
    refreshOffset();
    if (startDragX !== 0) {
      canvas.style.cursor = 'grabbing';
      recordGesture();   // the whole drag is one navigation, filed at its start
      var move = ((startDragX - e.clientX) / plotWidth) * (tmax - tmin);
      tmin = startTmin + move;
      tmax = startTmax + move;
      hoverLineTm = null;   // plotAll below repaints without a stale guide
      plotAll();
      scheduleViewportChange();
      return;
    }
    var item = mouse_position(e);
    canvas.style.cursor =
      item && item !== 'frame' && (item.level || item.key) ? 'pointer' :
      item && item !== 'frame' ? 'grab' :
      'default';
    if (item && item !== 'frame' && item.key != null) {
      notifyHoverData(data[item.plot], item.n, item.key, item.value, item.clamped === true);
      updateHoverLine(item);
    } else {
      notifyHoverData(null, null, null, null, false);
      updateHoverLine(null);
    }
  };

  canvas.onmouseleave = function () {
    notifyHoverData(null, null, null, null, false);
    updateHoverLine(null);
  };

  canvas.onmouseup = function (e) {
    if (startDragX !== 0) scheduleViewportChange();
    var wasClick = Math.abs(e.clientX - startDragX) < 4;
    if (pendingClickItem && wasClick) {
      onClickData(data[pendingClickItem.plot], pendingClickItem.n, pendingClickItem.key, pendingClickItem.value);
    }
    pendingClickItem = null;
    startDragX = 0;
    gestureEntry = null;   // a click that never moved files nothing
  };

  canvas.onmouseout = function (e) {
    if (startDragX !== 0) scheduleViewportChange();
    startDragX = 0;
    gestureEntry = null;
    canvas.style.cursor = 'default';
    updateHoverLine(null);
  };

  var touchState = null;

  canvas.ontouchstart = function (e) {
    e.preventDefault();
    refreshOffset();
    dropGrid();   // pan and pinch are analogue input — see the wheel handler
    // Before either branch: the pinch one repositions a rolling window and the
    // pan one calls doStop(), and both would cost the follow anchor this entry
    // is meant to carry. Filed on the first movement, like the mouse drag.
    gestureEntry = viewEntry(tmin, tmax);
    if (e.touches.length === 1) {
      if (follow_timers > 0 && !follow_stopped) return; // pan not allowed while following
      doStop();
      touchState = {
        type: 'pan',
        x0: e.touches[0].clientX,
        tmin0: tmin,
        tmax0: tmax,
      };
    } else if (e.touches.length === 2) {
      var cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      var following = follow_timers > 0 && !follow_stopped;
      if (following) {
        now = Date.now();
        var range0 = tmax - tmin;
        tmin = now - follow_fraction * range0;
        tmax = tmin + range0;
      }
      touchState = {
        type: 'pinch',
        dist0: Math.abs(e.touches[1].clientX - e.touches[0].clientX),
        midTime: following ? now : rT(cx - offset.x),
        midFrac: following ? follow_fraction : (cx - offset.x - margin.left) / plotWidth,
        tmin0: tmin,
        tmax0: tmax,
      };
    }
  };

  canvas.ontouchmove = function (e) {
    e.preventDefault();
    refreshOffset();
    if (!touchState) return;
    if (e.touches.length === 1 && touchState.type === 'pan') {
      recordGesture();
      var move = ((touchState.x0 - e.touches[0].clientX) / plotWidth) * (touchState.tmax0 - touchState.tmin0);
      tmin = touchState.tmin0 + move;
      tmax = touchState.tmax0 + move;
      plotAll();
      scheduleViewportChange();
    } else if (e.touches.length === 2 && touchState.type === 'pinch') {
      var dist = Math.abs(e.touches[1].clientX - e.touches[0].clientX);
      if (dist === 0) return;
      recordGesture();
      var scale = touchState.dist0 / dist;
      var newRange = (touchState.tmax0 - touchState.tmin0) * scale;
      tmin = touchState.midTime - touchState.midFrac * newRange;
      tmax = tmin + newRange;
      plotAll();
      scheduleViewportChange();
    }
  };

  canvas.ontouchend = function (e) {
    e.preventDefault();
    if (touchState) scheduleViewportChange();
    touchState = null;
    gestureEntry = null;
  };

  // ── Keyboard navigation ───────────────────────────────────────────────────
  // A <canvas> is not focusable by default, so opt it into the tab order and
  // describe it — without this the chart is unusable without a mouse. Handlers
  // hang off the canvas rather than the document so that a page with several
  // charts (the demo has seven) only moves the focused one.
  if (settings.keyboard) {
    if (!canvas.hasAttribute || !canvas.hasAttribute('tabindex')) canvas.tabIndex = 0;
    if (canvas.setAttribute && !canvas.getAttribute('role')) {
      canvas.setAttribute('role', 'application');
      if (!canvas.getAttribute('aria-label'))
        canvas.setAttribute('aria-label',
          'Time series chart. Left and right arrow keys page through time, up and down zoom; hold shift for a single step. ' +
          'b steps back through the windows you have visited, B forward again. ' +
          'T, D, W, M and Y jump to today, or to the day, week, month or year in the middle of the window. ' +
          'F, P and N follow the present at the right edge, the left edge or the centre. ' +
          'L shows or hides the legend, G turns grid snapping on or off, ' +
          'C clamps extreme values into the axis or releases them.');
    }

    canvas.onkeydown = function (e) {
      // Ctrl+F, Ctrl+P and their Meta twins belong to the browser. Without this
      // the letter bindings below would swallow Find and Print from a focused
      // chart; the arrows never carried a modifier meaning either.
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      // Every arrow moves the viewport in whole cells of the labelled x-axis
      // level, so a keyboard user is never left on a ragged edge. Shift is the
      // fine-grained variant of the same movement, not an escape from it:
      //   ←/→        one page          Shift+←/→  one cell
      //   ↑/↓        halve/double      Shift+↑/↓  one cell more/less
      var cell = e.shiftKey ? { cells: 1 } : undefined;
      if      (e.key === 'ArrowLeft')  self.pan(-1, cell);
      else if (e.key === 'ArrowRight') self.pan(1, cell);
      else if (e.key === 'ArrowUp')    self.zoomStep(1, cell);
      else if (e.key === 'ArrowDown')  self.zoomStep(-1, cell);
      // The history pair. Every window the arrows, the letters, the axis clicks
      // or a gesture leave behind is recorded, and b walks back through them, B
      // forward again into what b left. Case, not e.shiftKey — see the follow
      // keys below. Both stay bound with an empty stack: a chart with nothing to
      // step back to is not a misconfiguration, and swallowing the key there
      // keeps what b does from depending on where the user has been.
      else if (e.key === 'b')          self.back();
      else if (e.key === 'B')          self.forward();
      // The five follow keys. All of them end in the same rolling state, anchored
      // where the letter says: f/F right edge, p/P left, n centre. Shift picks the
      // span that is left on screen — slide the current width onto now, or pin the
      // far edge and stretch to it — and nothing about how the window then moves.
      // Case, not e.shiftKey: the binding is on the character the user typed.
      else if (e.key === 'f')          self.followNow();
      else if (e.key === 'F')          self.followNowStretch();
      else if (e.key === 'p')          self.previewNow();
      else if (e.key === 'P')          self.previewNowStretch();
      else if (e.key === 'n')          self.centerNow();
      // The calendar keys jump to the unit the middle of the window falls in —
      // t is the exception, being today whatever the window shows. Each leaves
      // follow mode, as every named view does. No shifted variants: unlike the
      // follow keys there is no second span a capital could sensibly pick.
      else if (e.key === 't')          self.today();
      else if (e.key === 'd')          self.zoomDayAt(midTime());
      else if (e.key === 'w')          self.zoomWeekAt(midTime());
      else if (e.key === 'm')          self.zoomMonthAt(midTime());
      else if (e.key === 'y')          self.zoomYearAt(midTime());
      // The three switches. None moves the viewport: l flips an overlay, g flips
      // whether the arrows snap — which shows on the next press, not now — and c
      // flips the outlier clamp, which redraws the y-axis on the spot. l is bound
      // whether or not a legend is attached, so what the key does never depends
      // on what the host happened to hang off the chart. c only moves the global
      // setting: a block carrying its own clampOutliers keeps deciding for itself,
      // in both directions, exactly as the option documents. Ctrl+C is Copy and
      // never reaches here — the modifier guard above returns first.
      else if (e.key === 'l')          self.toggleLegend();
      else if (e.key === 'g')          self.togglePanSnap();
      else if (e.key === 'c')          self.toggleClampOutliers();
      else return;                     // leave every other key to the browser
      e.preventDefault();              // ... but don't let the page scroll
    };
  }

  // A wheel flick is one navigation, not forty: the first notch files the window
  // it starts from, and the burst is over once 400 ms pass without another notch.
  // Called past each handler's guards, so a notch the zoom limits refuse — or a
  // shifted wheel carrying no delta — does not file a window it never left.
  function wheelNav() {
    if (wheelBurst) clearTimeout(wheelBurst);
    else recordNav(tmin, tmax);
    wheelBurst = setTimeout(function () { wheelBurst = null; }, 400);
  }

  canvas.onwheel = function (e) {
    e.preventDefault();
    refreshOffset();
    // Analogue input follows the hand: the wheel never snaps, it only drops the
    // held grid so the next key press re-attaches one (see ensureGrid).
    dropGrid();
    // Shift+wheel pans instead of zooming. Some browsers already translate a
    // shifted wheel into deltaX, so take whichever axis carries the movement.
    if (e.shiftKey) {
      var d = e.deltaX || e.deltaY;
      if (!d) return;
      var shift = d * mspp;
      wheelNav();   // before doStop(), which would cost the follow anchor
      doStop();
      tmin += shift;
      tmax += shift;
      plotAll();
      scheduleViewportChange();
      return;
    }
    if (ppms > 25 && e.deltaY < 0) return;
    if (ppms < 6e-9 && e.deltaY > 0) return;
    wheelNav();
    // When following, reposition to the actual current now before zooming.
    // Without this the pivot maps to the now from the last tick, and the next
    // tick repositioning to real Date.now() causes a visible jump.
    if (follow_timers > 0 && !follow_stopped) {
      now = Date.now();
      var range0 = tmax - tmin;
      tmin = now - follow_fraction * range0;
      tmax = tmin + range0;
    }
    var r = tmax - tmin;
    var lr = (follow_timers > 0 && !follow_stopped)
      ? follow_fraction
      : (e.clientX - offset.x - margin.left) / plotWidth;
    var rr = 1 - lr;
    if (e.deltaY > 0) {
      tmin -= zf * lr * r;
      tmax += zf * rr * r;
    } else {
      tmin += zf * lr * r;
      tmax -= zf * rr * r;
    }
    plotAll();
    scheduleViewportChange();
  };

  // how many tic to use for a given interval
  // p is defined array part10, part24 or part60
  // t is timeinterval in ms
  // d is minimum pixel distance allowed between tics
  function time_part(p, t, d) {
    for (var pp in p) if (ppms * t * p[pp] > d) return p[pp];
  }

  // ── Snap grid ──────────────────────────────────────────────────────────────
  // The x-axis levels that are currently *labelled*, coarsest first. This is the
  // candidate list pickGridLevel() chooses from, and the only place where the
  // snap grid touches pixels: a level nobody can read is no anchor to snap to.
  // The moment the hour labels no longer fit, the grid moves up to day
  // boundaries — the same threshold `dtl` that prepare_grid draws them by, so
  // grid and labelling can never disagree.
  function labelledLevels() {
    var out = [];
    var t = (tmin + tmax) / 2;
    // Coarse levels have one fixed step each; "labelled" means a cell is at
    // least dtl wide, exactly as for the sub-day levels below.
    var coarse = [['year', 1], ['month', 1], ['week', 1], ['day', 1]];
    for (var i = 0; i < coarse.length; i++)
      if (ppms * gridCell(t, coarse[i][0], coarse[i][1]) > dtl) out.push(coarse[i]);
    // Sub-day levels come in steps (part24/part60/part1000); time_part returns
    // the finest step that is still legible, i.e. the one actually printed.
    var ph = time_part(part24,   f.h, dtl); if (ph) out.push(['hour',   ph]);
    var pm = time_part(part60,   f.m, dtl); if (pm) out.push(['minute', pm]);
    var ps = time_part(part60,   f.s, dtl); if (ps) out.push(['second', ps]);
    var pl = time_part(part1000, 1,   dtl); if (pl) out.push(['ms',     pl]);
    return out;
  }

  // True while `g` is still a level the axis labels — the one condition under
  // which a held grid state stays valid (see ensureGrid).
  function levelStillLabelled(g) {
    var lv = labelledLevels();
    for (var i = 0; i < lv.length; i++)
      if (lv[i][0] === g.unit && lv[i][1] === g.mult) return true;
    return false;
  }

  // Return the current grid state, attaching one if there is none or if its
  // level stopped being labelled. Deliberately *not* recomputed from the
  // viewport on every call: rounding changes the width, and the width picks the
  // level, so re-deriving it each time feeds back on itself (100s → 105s →
  // 120s). Holding the state means a rounding happens once per attach, bounded
  // by GRID_TOLERANCE, and every key press after that is exact.
  function ensureGrid() {
    if (snapState && levelStillLabelled(snapState)) return snapState;
    snapState = pickGridLevel(labelledLevels(), tmin, tmax - tmin);
    return snapState;
  }

  // Any analogue gesture (wheel, drag, pinch) hands the viewport back to the
  // user's hand; the grid is re-attached on the next key press.
  function dropGrid() { snapState = null; }

  // Move the left edge by n cells and rebuild the window from it. The floorToGrid
  // is not redundant: across the spring-forward transition panAdd on a mult > 1
  // hour grid can land on an odd hour, which would leave the edge off-grid.
  function gridWindow(g, lo) {
    lo = floorToGrid(lo, g.unit, g.mult);
    return { unit: g.unit, mult: g.mult, k: g.k, lo: lo, hi: addGrid(lo, g.unit, g.mult, g.k) };
  }

  function mouse_position(e) {
    var x = e.clientX - offset.x;
    var y = e.clientY - offset.y;
    if (margin.left < x && x < plotWidth + margin.left) {
      if (margin.top < y && y < plotHeight + margin.top) {
        for (var wr of weekLabelRects) {
          if (x > wr.x && x < wr.x + wr.w && y > wr.y && y < wr.y + wr.h)
            return { cw: wr.cw, level: 4.5, tm: wr.tm };
        }
        // plot area
        return get_element(x, y);
      } else if (
        margin.top - 2 * font_height < y &&
        y < margin.top - font_height
      ) {
        // first label row
        var item = get_grid(x, grid_level_label[0][label_level]);
        item.y = margin.top - font_height;
        return item;
      }
      if (margin.top - font_height < y && y < margin.top) {
        // second label row
        item = get_grid(x, grid_level_label[1][label_level]);
        item.y = margin.top;
        return item;
      }
    }
    // frame
    return "frame";
  }

  // return grid element of given canvas coordinates
  function get_grid(x, grid_level) {
    for (var j = 0; j < grid[grid_level].length; j++) {
      var item = grid[grid_level][j];
      if (item.x < x && x < item.x + item.len) {
        item.level = grid_level;
        return item;
      }
    }
  }

  // return data element of given canvas coordinates
  function get_element(x, y) {
    var t = new Date(rT(x));
    var py = rY(y);
    // span identification — mirrors barRect() in gantt.js: row r covers the
    // value band [laneCount - r - 1, laneCount - r). Later events win, matching
    // the draw order (last painted is on top). Events pinned with `yPos`
    // instead carry `_row === FLOAT_ROW` and are hit-tested through
    // spanHitBand(), which mirrors their drawn vertical extent exactly;
    // packed events keep today's forgiving whole-row band. A pinned event's
    // band comes back in canvas pixels — it is placed against the plot box,
    // not the value axis — so it is compared against the raw `y`, while the
    // packed path stays in lane values.
    var spanGeom = { margin: margin, plotHeight: plotHeight, ppv: ppv };
    for (const i of activePlot) {
      if (!data[i] || data[i].category !== 'span') continue;
      var sp = data[i];
      if (!sp.data || !sp.laneCount) continue;
      var row = Math.floor(sp.laneCount - py);
      var inRange = row >= 0 && row < sp.laneCount;   // packed path only
      for (var e = sp.data.length - 1; e >= 0; e--) {
        var ev = sp.data[e];
        if (ev._row === FLOAT_ROW) {
          var band = spanHitBand(sp, ev, spanGeom);
          if (!band || y < band.lo || y > band.hi) continue;
        } else {
          if (!inRange || ev._row !== row) continue;
        }
        // Widen zero-length events to the 2px minimum the renderer draws.
        var evEnd = Math.max(ev.end, ev.start + 2 * mspp);
        if (ev.start <= +t && +t <= evEnd)
          // key must be non-null for the hover/click path to fire; events
          // without an explicit id fall back to their index.
          return { plot: i, n: e, key: ev.id != null ? ev.id : String(e), value: ev };
      }
    }
    // laned binned identification (heatmap, horizon) — structurally the span
    // branch above rather than the value branches below: y names the *lane*, not
    // a value, so the cell under the pointer is found by row and slot alone.
    // The span case is excluded because it has its own branch and its own
    // per-event geometry.
    for (const i of activePlot) {
      if (!data[i] || !isLanedType(data[i].type)) continue;
      if (data[i].category === 'span' || data[i].category === 'point') continue;
      var lp = data[i];
      if (!lp.laneCount || !lp._laneIds) continue;
      if (data[i]._fade != null && data[i]._fade < 0.5) continue;
      var lrow = Math.floor(lp.laneCount - py);
      if (lrow < 0 || lrow >= lp._laneIds.length) continue;
      var lid = lp._laneIds[lrow];
      if (hiddenSeries.has(lid)) continue;        // not drawn → not hittable
      if (!(lp.interval_start * 1000 <= t && t <= lp.interval_end * 1000)) continue;
      var ln = Math.floor((+t / 1000 - lp.interval_start) / lp.interval);
      if (!lp.data || !lp.data[ln]) continue;
      if (lp._partial && lp._partial.slot === ln) {
        if (lp._partial.skip) continue;
        var lStart = (lp.interval_start + ln * lp.interval) * 1000;
        if (+t > lStart + lp.interval * 1000 * lp._partial.frac) continue;
      }
      var lval = lp.data[ln][lid];
      if (lval == null) continue;                 // a blank cell is not a hit
      return { plot: i, n: ln, key: lid, value: lval };
    }
    // ladder identification — blocks whose per-series value is an *array*
    // (quantile-bands, quantile-steps, error-bars, candlestick). There is no
    // stack to walk here: the whole ladder is the value and the bin is the hit
    // target, so this is its own branch rather than a case in the one below.
    var bestHit = null, bestDist = Infinity;
    for (const i of activePlot) {
      if (!data[i] || !isBandedType(data[i].type)) continue;
      if (data[i].category === 'point' || data[i].category === 'span') continue;
      // Mid-cross-fade, only the visually dominant tier is hittable — same rule
      // the stacked branch below follows, for the same reason.
      if (data[i]._fade != null && data[i]._fade < 0.5) continue;
      var bp = data[i];
      if (!(bp.interval_start * 1000 <= t && t <= bp.interval_end * 1000)) continue;
      var bn = Math.floor((+t / 1000 - bp.interval_start) / bp.interval);
      var bslot = bp.data && bp.data[bn];
      if (!bslot) continue;
      var bpk = 1;
      if (bp._partial && bp._partial.slot === bn) {
        if (bp._partial.skip) continue;                 // not drawn → not hittable
        var bStart = (bp.interval_start + bn * bp.interval) * 1000;
        if (+t > bStart + bp.interval * 1000 * bp._partial.frac) continue;
        bpk = bp._partial.scale;
      }
      var bvs = (bp._vscale != null ? bp._vscale : 1) * bpk;
      // A min=avg=max ladder collapses to a hairline and would be unhittable
      // without a tolerance — the idea POINT_RADIUS.multiline encodes, in value
      // space rather than pixels.
      var btol = ppv > 0 ? 4 / ppv : 0;
      for (const bk in bslot) {
        // Unlike the stacked branch below, this one honours hidden series: what
        // is not drawn must not be hoverable either.
        if (hiddenSeries.has(bk)) continue;
        var barr = bslot[bk];
        if (!Array.isArray(barr) || !barr.length) continue;
        var blo = Infinity, bhi = -Infinity;
        for (var bq = 0; bq < barr.length; bq++) {
          var bv = barr[bq] * bvs;
          if (bv < blo) blo = bv;
          if (bv > bhi) bhi = bv;
        }
        if (py < blo - btol || py > bhi + btol) continue;
        // Several ladders overlapping: the one whose middle is nearest the
        // pointer, so a narrow band inside a wide one stays reachable.
        var bd = Math.abs(py - (blo + bhi) / 2);
        if (bd < bestDist) {
          bestDist = bd;
          // The raw ladder goes back, unscaled: a tooltip reports the values in
          // the bin, not whatever unit the axis happens to be showing.
          bestHit = { plot: i, n: bn, key: bk, value: barr };
        }
      }
    }
    if (bestHit) return bestHit;
    // waterfall identification — its own branch for the same reason the ladder
    // has one: there is no stack to walk up from zero here. A bar floats between
    // the running total before its value and after it, so the hit test asks
    // waterfallLevels() for exactly the pair the renderer drew between.
    for (const i of activePlot) {
      if (!data[i] || !isCumulativeType(data[i].type)) continue;
      if (data[i].category === 'point' || data[i].category === 'span') continue;
      if (data[i]._fade != null && data[i]._fade < 0.5) continue;
      var wp = data[i];
      if (!(wp.interval_start * 1000 <= t && t <= wp.interval_end * 1000)) continue;
      var wn = Math.floor((+t / 1000 - wp.interval_start) / wp.interval);
      if (!wp.data || !wp.data[wn]) continue;
      if (wp._partial && wp._partial.slot === wn) {
        if (wp._partial.skip) continue;             // not drawn → not hittable
        var wStart = (wp.interval_start + wn * wp.interval) * 1000;
        if (+t > wStart + wp.interval * 1000 * wp._partial.frac) continue;
      }
      var wlv = waterfallLevels(wp)[wn];
      if (!wlv) continue;
      var wvs = wp._vscale != null ? wp._vscale : 1;
      for (const wkey in wlv) {
        // Honours hidden series, like the ladder branch and unlike the stacked
        // one below: what is not drawn must not be hoverable.
        if (hiddenSeries.has(wkey)) continue;
        var wlo = Math.min(wlv[wkey].base, wlv[wkey].top) * wvs;
        var whi = Math.max(wlv[wkey].base, wlv[wkey].top) * wvs;
        // A zero-value step is drawn as a 1px line and would be unhittable on
        // its value range alone — the tolerance POINT_RADIUS.multiline encodes,
        // in value space.
        var wtol = ppv > 0 ? 2 / ppv : 0;
        if (py < wlo - wtol || py > whi + wtol) continue;
        // The raw step goes back, not the level it accumulated to: a tooltip
        // reports the contribution this bar represents.
        return { plot: i, n: wn, key: wkey, value: wp.data[wn][wkey] };
      }
    }
    // un-stacked scalar identification — multiline (including multistep) and
    // multipoint. Each series is drawn at its own value rather than stacked
    // from zero, so the stacked-bar arithmetic below would invent hit regions:
    // a pointer near one line could report another series whose stacked band
    // happened to cover that height. Hit-test the drawn geometry in pixel space
    // via the renderers' own line/marker helpers instead.
    //
    // With the dashed hover guide on, a multiline block is a crosshair: the
    // pointer anywhere in the plot selects the x-section under it, not only the
    // ink within grabbing distance. The returned series is the drawn line
    // nearest the pointer (for the tooltip's title row); the tooltip lists the
    // rest of the section from plot.data[n]. With the guide off, the original
    // proximity-only hit below applies and the tooltip stays single-series.
    if (settings.hoverLine) {
      for (const i of activePlot) {
        var cp = data[i];
        if (!cp || cp.type !== 'multiline'
            || cp.category === 'point' || cp.category === 'span') continue;
        if (cp._fade != null && cp._fade < 0.5) continue;
        if (!(cp.interval_start * 1000 <= t && t <= cp.interval_end * 1000)) continue;
        var cn = Math.floor((+t / 1000 - cp.interval_start) / cp.interval);
        var cslot = cp.data && cp.data[cn];
        if (!cslot) continue;
        var chctx = plotHitCtx(cp);
        var near = hitLine(cp, x, y, chctx, true);
        var ckey = null;
        if (near && !hiddenSeries.has(near.key)
            && Object.prototype.hasOwnProperty.call(cslot, near.key)
            && typeof cslot[near.key] === 'number'
            && isFinite(cslot[near.key])) {
          ckey = near.key;
        } else {
          for (const ck in cslot) {
            if (hiddenSeries.has(ck)) continue;
            if (typeof cslot[ck] !== 'number' || !isFinite(cslot[ck])) continue;
            ckey = ck;
            break;
          }
        }
        if (ckey == null) continue;
        return { plot: i, n: cn, key: ckey, value: cslot[ckey] };
      }
    }
    var scalarHit = null;
    for (const i of activePlot) {
      var up = data[i];
      if (!up || up.category === 'point' || up.category === 'span') continue;
      if (isStackedType(up.type) || isBandedType(up.type)
          || isCumulativeType(up.type) || isLanedType(up.type)) continue;
      if (up.type !== 'multiline' && up.type !== 'multipoint') continue;
      // The crosshair branch above owns multiline while the guide is on; a
      // missing slot there must not fall back to a proximity hit in the gap.
      if (up.type === 'multiline' && settings.hoverLine) continue;
      if (up._fade != null && up._fade < 0.5) continue;
      var hctx = plotHitCtx(up);
      var uh = up.type === 'multiline'
        ? hitLine(up, x, y, hctx)
        : hitMultipointBinned(up, x, y, hctx);
      if (!uh) continue;
      if (scalarHit && uh.d2 >= scalarHit.d2) continue;
      uh.plot = i;
      scalarHit = uh;
    }
    if (scalarHit) {
      var sh = { plot: scalarHit.plot, n: scalarHit.n,
                 key: scalarHit.key, value: scalarHit.value };
      if (scalarHit.clamped) sh.clamped = true;
      return sh;
    }
    // stacked bar identification (multibar, stackarea)
    for (const i of activePlot) {
      if (!data[i] || data[i].category === 'point' || data[i].category === 'span') continue;
      // A ladder block stores an array per series, not a stackable scalar, and a
      // cumulative one floats between two running totals rather than stacking up
      // from zero. Both have their own branch above; letting either fall through
      // to this arithmetic would report a hit on a bar that is not there.
      // A laned block is excluded for a third reason: its y is a row index, so
      // this branch would compare a value against a category. Only a type that
      // declared itself stacked is drawn from zero — anything else (multiline,
      // multipoint) has its own branch above and must not inherit this one.
      if (!isStackedType(data[i].type) || isBandedType(data[i].type)
          || isCumulativeType(data[i].type) || isLanedType(data[i].type)) continue;
      // Mid-cross-fade both resolutions are active and overlap. Only the
      // dominant one is hittable, so the tooltip follows what is actually
      // visible instead of whichever tier happens to sit first in activePlot.
      if (data[i]._fade != null && data[i]._fade < 0.5) continue;
      if (
        data[i].interval_start * 1000 <= t &&
        t <= data[i].interval_end * 1000
      ) {
        var n = Math.floor(
          (+t / 1000 - data[i].interval_start) / data[i].interval,
        );
        var slot = data[i].data[n];
        if (!slot) continue;
        // The bar holding data_until does NOT tile its bin: right of the
        // high-water mark nothing is drawn, so nothing may be hit either. Every
        // other bin does tile, which is what lets this whole loop get away with
        // arithmetic — a slot index alone is enough to name a bar.
        var part = data[i]._partial;
        var pk = 1;
        if (part && part.slot === n) {
          if (part.skip) continue;               // not drawn → not hittable
          var binStart = (data[i].interval_start + n * data[i].interval) * 1000;
          if (+t > binStart + data[i].interval * 1000 * part.frac) continue;
          pk = part.scale;
        }
        var dirs = data[i].series_directions;
        // Stack arithmetic happens in drawn value space, so it carries the
        // block's rate scale and, on a partial bin, its area-true factor — but
        // the value handed back is the raw one, so a tooltip or drill-down
        // still reports the amount in the bin rather than whatever unit or
        // extrapolation the axis happens to be showing.
        var vs = (data[i]._vscale != null ? data[i]._vscale : 1) * pk;
        // Outlier clamping: the drawn stack is capped at the clamp line, so a
        // segment past the limit is not drawn — and not hittable in its own
        // right. Within the clamped band the series that straddles the limit
        // carries the hatch, so it is the one the pointer finds there; it
        // returns its RAW value plus `clamped: true`. The limit is already
        // post-`ks`, so it carries `_vscale` only — not pk again.
        var cl = clampOf(data[i]);
        var limUpD = (cl && cl.up) ? cl.up.limit * (data[i]._vscale != null ? data[i]._vscale : 1) : Infinity;
        var limDownD = (cl && cl.down) ? cl.down.limit * (data[i]._vscale != null ? data[i]._vscale : 1) : Infinity;
        var hUp = 0, hDown = 0;
        for (const [k, v] of Object.entries(slot)) {
          if (dirs && dirs[k] === 'down') {
            var dvD = v * vs;
            var roomD = limDownD - hDown;
            if (limDownD < Infinity && roomD <= 0) continue;   // no ink → unhittable
            var dvDc = (dvD > roomD) ? roomD : dvD;
            if (py < -hDown && py >= -(hDown + dvDc)) {
              var hd = { plot: i, n: n, key: k, value: v };
              if (dvDc < dvD) hd.clamped = true;
              return hd;
            }
            hDown += dvDc;
          } else {
            var dvU = v * vs;
            var roomU = limUpD - hUp;
            if (limUpD < Infinity && roomU <= 0) continue;
            var dvUc = (dvU > roomU) ? roomU : dvU;
            if (py >= hUp && py < hUp + dvUc) {
              var hu = { plot: i, n: n, key: k, value: v };
              if (dvUc < dvU) hu.clamped = true;
              return hu;
            }
            hUp += dvUc;
          }
        }
      }
    }
    // point identification — unlike bars, which tile the plot area and can be
    // hit by arithmetic alone, point markers are sparse, so this works in
    // pixel space and picks the nearest one within the marker's own radius.
    // POINT_RADIUS is the same table the renderers draw from (renderers.js),
    // so what is hoverable is what is visible.
    for (const i of activePlot) {
      if (!data[i] || data[i].category !== 'point' || !data[i].data) continue;
      var pplot = data[i];
      var pr = POINT_RADIUS[pplot.type] || POINT_RADIUS.default;
      var grab = pr + 2;               // a little forgiveness for the mouse
      var bestD2 = grab * grab, best = null;
      for (var pi = 0; pi < pplot.data.length; pi++) {
        var ppt = pplot.data[pi];
        var dx = X(ppt.t) - x;
        if (dx * dx > bestD2) continue;
        for (var psid in ppt.values) {
          if (hiddenSeries.has(psid)) continue;   // hidden means unhittable
          var pval = ppt.values[psid];
          if (pval == null) continue;
          // Outlier clamping: a clamped marker is drawn just below the
          // arrowhead (which touches the plot edge), so it is hittable where
          // it is drawn — the distance is measured against the drawn y, and
          // the RAW value plus `clamped: true` comes back from the hit.
          var pcv = clampValue(clampOf(data[i]), pval);
          var dy;
          if (pcv !== pval) {
            var pr2 = POINT_RADIUS[data[i].type] || POINT_RADIUS.default;
            dy = (pval > 0)
              ? (margin.top + CLAMP_HEAD_PX + pr2) - y
              : (margin.top + plotHeight - CLAMP_HEAD_PX - pr2) - y;
          } else {
            dy = Y(pcv) - y;
          }
          var d2 = dx * dx + dy * dy;
          if (d2 <= bestD2) {
            bestD2 = d2;
            var hb = { plot: i, n: pi, key: psid, value: pval };
            if (pcv !== pval) hb.clamped = true;
            best = hb;
          }
        }
      }
      if (best) return best;
    }
    return { t: t, y: py };
  }

  function plotpercentage(min, max) {
    if (min > tmax) min = tmax;
    if (min < tmin) min = tmin;
    if (max > tmax) max = tmax;
    if (max < tmin) max = tmin;
    return (max - min) / (tmax - tmin);
  }

  // Render-time value multiplier for a block, stamped onto it as `_vscale` by
  // prepare_grid the same way `_fade` is, and applied centrally by plotData()
  // (src/renderers.js) so no renderer has to know about it.
  //
  // With a rate unit set, a block whose values are amounts accumulated over the
  // bin (`plot.extensive`) is drawn per rateUnit seconds instead of per bin. Two
  // resolution tiers of one signal then draw at the same height — without it the
  // coarser tier's bars are `interval ratio` times taller (60× on a 60s→3600s
  // ladder) and the cross-fade has to travel the axis between them.
  //
  // Only meaningful for binned blocks: point/span plots have no bin length, and
  // an intensive value (an average, a percentile) is already per-unit.
  function vscaleOf(plot) {
    if (rateUnit === null || !plot || !plot.extensive) return 1;
    if (plot.category === 'point' || plot.category === 'span') return 1;
    if (!plot.interval) return 1;
    return rateUnit / plot.interval;
  }

  // Smallest filled fraction of a bin that still gets drawn. Below this the
  // extrapolation is noise rather than data: at f = 0.01 the area-true height is
  // 100× the value, so thirty seconds of a full hour would own the whole y-axis.
  // A property of the data, not of the view, so the same bin behaves the same at
  // every zoom — unlike a pixel-width rule, which would make the bar flip
  // representation (and the axis jump) while the user merely zooms.
  //
  // The bin reappearing at this threshold does not pop vertically: a bin filling
  // at a steady rate arrives at its area-true height, which is roughly the rate
  // of its neighbours. The step is in width (0 → 10%), not in height.
  var PARTIAL_MIN_FRAC = 0.1;

  // Geometry override for the bin holding `plot.data_until` — the point past
  // which this block simply has no data yet (a source's high-water mark).
  // Stamped as `plot._partial` by prepare_grid and read by the renderer, by the
  // y-extent scan and by the hit test, so all three agree on one number.
  //
  // `frac` is how much of the bin is filled: the bar is drawn that much narrower
  // so its right edge lands on the high-water mark instead of in a future that
  // holds no data. `scale` is what its values are multiplied by — 1/frac for a
  // block whose values are amounts accumulated over the bin, so the bar's *area*
  // still equals the value and its visual density matches its neighbours.
  //
  // That factor is also exactly the rate-correct one: a value accumulated over
  // interval*f seconds is a rate of value/(interval*f), which is `_vscale / f`.
  // The two coincide, so nothing special happens under setRateUnit.
  //
  // Only an extensive value (a count, a sum) grows with the length of the window
  // it was accumulated over, so only it may be extrapolated. An average or a
  // percentile over a short window is already the right number for what the axis
  // shows; dividing it by f would invent a spike. Those clip but never scale.
  // Outlier clamping: policy half. Returns null when the feature is off for
  // this block — the per-plot flag wins over the global setting, in both
  // directions. When on, returns the validated constants built once in the
  // constructor, so prepare_grid can drive the detection (collectClampSamples,
  // deriveClamp — src/renderers.js). This is the `_partial` split: the policy
  // half lives in timeseries.js where the instance state (settings) is, the
  // reading half (clampOf, collectClampSamples, deriveClamp) in renderers.js.
  function clampModeOf(plot) {
    var on = (plot && plot.clampOutliers != null) ? plot.clampOutliers : settings.clampOutliers;
    if (!on) return null;
    return _clampParams;
  }

  function partialOf(plot, maxSlot) {
    if (settings.partialBins === 'full') return null;
    if (!plot || typeof plot.data_until !== 'number') return null;
    if (!(plot.interval > 0) || !plot.data) return null;
    var rel = plot.data_until - plot.interval_start;
    var slot = Math.floor(rel / plot.interval);
    // Only a block's LAST populated bin can be the incomplete one. This guard is
    // what makes a stale data_until inert: pushData trims a block in place and
    // may leave its high-water mark pointing at a slot that has since been
    // deleted, or far behind slots the block still holds. Reading the truth
    // every frame beats bookkeeping it across every path that edits a block.
    if (slot !== maxSlot || !plot.data[slot]) return null;
    var frac = (rel - slot * plot.interval) / plot.interval;
    if (!(frac > 0) || frac >= 1) return null;   // exactly on a boundary: not partial
    if (frac < PARTIAL_MIN_FRAC)
      return { slot: slot, frac: frac, scale: 0, skip: true };
    var scale = (settings.partialBins === 'scale' && plot.extensive) ? 1 / frac : 1;
    return { slot: slot, frac: frac, scale: scale, skip: false };
  }

  // create grid array containing all time labels
  function prepare_grid() {
    ppms = plotWidth / (tmax - tmin);
    mspp = 1 / ppms;
    var dtm = new Date(tmax);

    // find data that can be displayed and assign it to activePlot
    activePlot = [];
    var ymax_array = [];
    var ymin_array = [];
    if (data.length)
      data.forEach((plot, i) => {
        if (!plot) return;
        plot._vscale = vscaleOf(plot);
        // Reset unconditionally, for every block: a record left over from an
        // earlier frame would otherwise survive setPartialBins('full') and keep
        // clipping a bar nobody asked to clip.
        plot._partial = null;
        // Outlier clamping: a stale `_clamped` record must not outlive a
        // runtime toggle of the per-plot flag, the way `_partial`'s reset
        // guards setPartialBins('full'). Only a block that ever had one is
        // touched, so a chart that never clamps sees no write at all.
        if (plot._clamped) delete plot._clamped;
        // Resolved once per block per frame: the per-plot flag wins over the
        // global setting, in both directions. Null when the feature is off for
        // this block — that is the guard every clamp-related cost sits behind.
        var cp = clampModeOf(plot);
        // Whatever the renderer needs the axis to know before draw time — for a
        // laned type, laneCount and yticks. gantt derives them by packing events
        // into rows, heatmap and horizon by giving each series a lane; the core
        // does not need to know which. Idempotent, so it is safe every frame.
        layoutPlot(plot);
        // Back-compat: a span block has always had a lane axis, and used to get
        // it from its *category* rather than from its renderer. A third-party
        // span renderer registered before `lanes`/`layout` existed declares
        // neither, so pack its rows here or it would fall through to the binned
        // extent scan — which reads plot.data as a slot map, and a span block's
        // data is an array.
        if (plot.category === 'span' && !plot._laidOut) layoutSpans(plot);
        var ptmin, ptmax;
        if (plot.category === 'span') {
          ptmin = plot.tmin;
          ptmax = plot.tmax;
        } else if (plot.category === 'point') {
          ptmin = plot.tmin;
          ptmax = plot.tmax;
        } else {
          var maxSlot = 0;
          for (var k in plot.data) { var n = +k; if (n > maxSlot) maxSlot = n; }
          plot.intervals = maxSlot + 1;
          plot.interval_end =
            plot.interval_start + plot.interval * plot.intervals;
          plot._partial = partialOf(plot, maxSlot);
          // ptmin/ptmax deliberately keep the full bin: the difference is
          // sub-bin, but plotpercentage() feeds the tier pick and the
          // blendExtents weights, and moving those would change the cross-fade.
          ptmin = plot.interval_start * 1000;
          ptmax = plot.interval_end * 1000;
        }
        var pp = plotpercentage(ptmin, ptmax);
        if (pp > 0) {
          activePlot.push(i);
          // `|| category === 'span'` is the back-compat half: see layoutSpans
          // above. A span block gets the lane axis whether or not its renderer
          // declares one, which is what it did before `lanes` existed.
          if (isLanedType(plot.type) || plot.category === 'span') {
            // A laned plot occupies the fixed row space 0…laneCount regardless
            // of what its values are or what is on screen, so the viewport scan
            // below does not apply. Keyed on the renderer rather than on
            // `category === 'span'`, so a binned laned type (heatmap, horizon)
            // gets the same axis.
            ymax_array.push([i, plot.laneCount || 0, pp]);
            ymin_array.push([i, 0, pp]);
            return;
          }
          // Compute ymax from slots visible in the current viewport,
          // not from the data block's precomputed max (which covers
          // the entire block including off-screen bars).
          // When plot.series_directions marks some keys as 'down', sum
          // those into vpDownMax separately so the y-axis can extend
          // below zero for butterfly plots.
          var vpUpMax = 0, vpDownMax = 0;
          var dirs = plot.series_directions;
          // Stacked plots (multibar, stackarea) sum series per slot for the
          // y-extent; un-stacked plots (multiline, multipoint) plot each series
          // independently, so each slot contributes its largest single series
          // value (and most-negative) instead. A ladder type (values: 'array')
          // stores an array of percentile values per series; the extent is the
          // largest / most-negative array entry across the slot's series.
          // Asked of the registry rather than compared against 'multibar', so a
          // renderer declaring `stacked: true` is measured right without the
          // core having to learn its name.
          var stacked = isStackedType(plot.type);
          var banded  = isBandedType(plot.type);
          // A cumulative type's drawn height is the pair of levels around a
          // slot, not the slot's own value, so the levels are derived once for
          // the whole block here. They must be accumulated from the block's
          // first slot rather than from the viewport edge, or the zero point —
          // and with it every bar — would move as the user pans.
          var cumulative = isCumulativeType(plot.type);
          var wfLevels = cumulative ? waterfallLevels(plot) : null;
          if (plot.category === 'point') {
            // Point series carry {t, values} and no slot grid, so the binned
            // scan below cannot address them (it would compute NaN slot times
            // from an undefined interval_start and silently fall through to
            // plot.max). Scan the points in the viewport directly — which also
            // lets a hidden series drop out of the extent.
            for (const pt of plot.data) {
              if (pt.t < tmin || pt.t > tmax) continue;
              for (var pk in pt.values) {
                if (hiddenSeries.has(pk)) continue;
                var pv = pt.values[pk];
                if (pv == null) continue;
                if (pv >= 0) { if (pv > vpUpMax) vpUpMax = pv; }
                else if (-pv > vpDownMax) vpDownMax = -pv;
              }
            }
          } else if (plot.data) {
            for (var sk in plot.data) {
              var slotTime = (plot.interval_start + +sk * plot.interval) * 1000;
              // The partial bin ends at data_until, not at the bin boundary, and
              // is drawn scaled — measure the bar the renderer actually paints.
              // `+sk`: object keys are strings, the stamped slot is a number.
              var part = (plot._partial && +sk === plot._partial.slot)
                ? plot._partial : null;
              if (part && part.skip) continue;   // not drawn → not measured
              var slotEnd = slotTime + plot.interval * 1000 * (part ? part.frac : 1);
              if (slotEnd > tmin && slotTime < tmax) {
                var upSum = 0, downSum = 0;
                // `_partial.scale` lives in value space and is applied to `val`
                // here; `_vscale` lives in axis space and is applied exactly
                // once, below. Neither is applied twice.
                var ks = part ? part.scale : 1;
                var slot = plot.data[sk];
                if (cumulative) {
                  // Measured between the two levels the bar is drawn between.
                  // `ks` is deliberately not applied: the area-true scaling of a
                  // partial bin means "accumulated over part of a bin", and a
                  // waterfall bar's value is a difference of levels, not an
                  // amount with an area — the renderer skips it for the same
                  // reason, so measuring it here would disagree with the paint.
                  var lvs = wfLevels[sk];
                  for (var wk in lvs) {
                    if (hiddenSeries.has(wk)) continue;
                    var hiV = Math.max(lvs[wk].base, lvs[wk].top);
                    var loV = Math.min(lvs[wk].base, lvs[wk].top);
                    if (hiV > upSum) upSum = hiV;
                    if (-loV > downSum) downSum = -loV;
                  }
                  if (upSum   > vpUpMax)   vpUpMax   = upSum;
                  if (downSum > vpDownMax) vpDownMax = downSum;
                  continue;
                }
                for (var key in slot) {
                  // A hidden series is not drawn, so it must not stretch the
                  // axis either — otherwise hiding the tallest series leaves
                  // the rest squashed against the bottom.
                  if (hiddenSeries.has(key)) continue;
                  var val = slot[key];
                  if (banded) {
                    // val is an *array* of percentile values here, so `ks` has
                    // to go on each entry — `array * number` would be NaN.
                    for (var qi = 0; qi < val.length; qi++) {
                      var qv = val[qi] * ks;
                      if (qv >= 0) { if (qv > upSum) upSum = qv; }
                      else if (-qv > downSum) downSum = -qv;
                    }
                    continue;
                  }
                  val = val * ks;
                  if (stacked) {
                    if (dirs && dirs[key] === 'down') downSum += val;
                    else                              upSum   += val;
                  } else if (val >= 0) {
                    if (val > upSum)   upSum   = val;
                  } else if (-val > downSum) downSum = -val;
                }
                if (upSum   > vpUpMax)   vpUpMax   = upSum;
                if (downSum > vpDownMax) vpDownMax = downSum;
              }
            }
          }
          // The extent goes onto the axis in *drawn* value space, so it carries
          // the block's rate scale — otherwise a rate-scaled block would be
          // drawn at one size and measured at another.
          var _up = vpUpMax || plot.max;
          ymax_array.push([i, plot._vscale === 1 ? _up : _up * plot._vscale, pp]);
          ymin_array.push([i, vpDownMax * plot._vscale, pp]);
          // Outlier clamping: detection runs only when the feature is on for
          // this block. With it off the two pushes above are the exact code
          // path they were before the feature, and the two guards below never
          // fire — no sort, no extra arithmetic, nothing stamped.
          if (cp) {
            var s = collectClampSamples(plot, margin.left, margin.left + plotWidth,
                                        { X: X, ppms: ppms, hidden: hiddenSeries });
            var cl = deriveClamp(s.ups, s.downs, cp);
            if (cl) {
              plot._clamped = cl;
              // The clamped scale in axis space: `limit` = bulk / bulkFrac is
              // the value AT the plot edge, so the entry carries `_vscale`
              // exactly once and the bulk lands at clampBulkFrac of the plot
              // height; the shaft tops out `CLAMP_HEAD` px below the edge,
              // the arrowhead completes it to the edge.
              if (cl.up)   ymax_array[ymax_array.length - 1][1] = cl.up.limit   * plot._vscale;
              if (cl.down) ymin_array[ymin_array.length - 1][1] = cl.down.limit * plot._vscale;
            }
          }
        }
      });
    // For each plot type, keep only blocks at the best interval for the
    // current zoom. This prevents rendering bars at wildly different widths
    // simultaneously (e.g. 60s bars on top of 3600s bars).
    (function() {
      var byType = {};
      for (var j = 0; j < activePlot.length; j++) {
        var p = data[activePlot[j]];
        if (!p || p.category === 'point' || p.interval === undefined) continue;
        var t = p.type;
        if (!byType[t]) byType[t] = {};
        if (!byType[t][p.interval]) byType[t][p.interval] = [];
        byType[t][p.interval].push(j);
      }
      // Cross-fade band, in px of bar width: as a resolution's bars shrink
      // past FADE_HI while zooming out it stops being `best`, but we keep
      // drawing it (fading out) until FADE_LO so the swap to the coarser tier
      // is a dissolve, not a pop. Published as plot._fade and applied centrally
      // by plotData() via globalAlpha, so every renderer dissolves alike and
      // none of them has to know about it. Configurable (settings.fadeHi/fadeLo,
      // setFadeBand()) so a host that decides for itself which tier to fetch can
      // put the canvas's switch point on the same number as its own.
      var FADE_HI = settings.fadeHi, FADE_LO = settings.fadeLo;
      var m;
      // Replace the y-extents of the two tiers taking part in a cross-fade with
      // a single value interpolated by the same progress that drives their
      // alphas. Without this the ratio-weighted blend further down picks the
      // taller tier outright as soon as both cover the viewport — so a coarse
      // tier holding sums (60× the fine values) would snap the axis at the very
      // *start* of the dissolve and squash the outgoing bars to a sliver.
      // Writing the same number to both entries makes that downstream blend a
      // no-op, whichever of the two it ends up choosing.
      function blendExtents(arr, incoming, outgoing, prog) {
        var eIn = 0, eOut = 0, e;
        for (e = 0; e < arr.length; e++) {
          if (incoming.indexOf(arr[e][0]) !== -1) {
            if (arr[e][1] > eIn) eIn = arr[e][1];
          } else if (outgoing.indexOf(arr[e][0]) !== -1) {
            if (arr[e][1] > eOut) eOut = arr[e][1];
          }
        }
        var v = prog * eIn + (1 - prog) * eOut;
        for (e = 0; e < arr.length; e++)
          if (incoming.indexOf(arr[e][0]) !== -1 || outgoing.indexOf(arr[e][0]) !== -1)
            arr[e][1] = v;
      }
      for (t in byType) {
        var ivs = byType[t];
        var keys = Object.keys(ivs).map(Number).sort(function (a, b) { return a - b; });
        // Reset stale fade first: a block that ends up the sole resolution
        // must paint at full alpha even if it faded on a previous frame.
        for (var ri = 0; ri < keys.length; ri++)
          for (var rj = 0; rj < ivs[keys[ri]].length; rj++)
            data[activePlot[ivs[keys[ri]][rj]]]._fade = 1;
        if (keys.length <= 1) continue;
        var best = null;
        var fadeIv = null, fadeProg = 0;   // finer tier to fade out, progress 0..1
        // If the caller has set an explicit render interval and we have
        // blocks at that interval, use it — the GUI owns the transition
        // policy via setRenderInterval(), so no cross-fade there.
        if (renderInterval !== null && ivs[renderInterval]) {
          best = +renderInterval;
        } else {
          // Fallback: finest interval whose bar width is at least FADE_HI px;
          // if none qualify, the coarsest available — better wide-but-
          // readable bars than invisible sub-pixel ones.
          var coarsest = null;
          for (var k = 0; k < keys.length; k++) {
            var iv = keys[k];
            var w = iv * 1000 * ppms;
            if (coarsest === null || iv > coarsest) coarsest = iv;
            if (w >= FADE_HI && (best === null || iv < best)) best = iv;
          }
          if (best === null) best = coarsest;
          // The tier one step finer than `best` has just dropped below the
          // switch threshold. While its bars are still within the fade band,
          // keep it and cross-fade against `best`.
          for (k = 0; k < keys.length; k++)
            if (keys[k] < best && (fadeIv === null || keys[k] > fadeIv)) fadeIv = keys[k];
          if (fadeIv !== null) {
            var wf = fadeIv * 1000 * ppms;
            if (wf > FADE_LO && wf < FADE_HI) fadeProg = (FADE_HI - wf) / (FADE_HI - FADE_LO);
            else fadeIv = null;   // outside the band: drop it normally, no fade
          }
        }
        for (k = 0; k < keys.length; k++) {
          if (keys[k] === best) {
            // Coarser tier fades in as the finer one fades out (else stays 1).
            if (fadeIv !== null)
              for (m = 0; m < ivs[keys[k]].length; m++)
                data[activePlot[ivs[keys[k]][m]]]._fade = fadeProg;
          } else if (keys[k] === fadeIv) {
            for (m = 0; m < ivs[keys[k]].length; m++)
              data[activePlot[ivs[keys[k]][m]]]._fade = 1 - fadeProg;
          } else {
            for (m = 0; m < ivs[keys[k]].length; m++)
              activePlot[ivs[keys[k]][m]] = -1;
          }
        }
        if (fadeIv !== null) {
          var inIdx = [], outIdx = [];
          for (m = 0; m < ivs[best].length; m++) inIdx.push(activePlot[ivs[best][m]]);
          for (m = 0; m < ivs[fadeIv].length; m++) outIdx.push(activePlot[ivs[fadeIv][m]]);
          blendExtents(ymax_array, inIdx, outIdx, fadeProg);
          blendExtents(ymin_array, inIdx, outIdx, fadeProg);
        }
      }
      if (activePlot.indexOf(-1) !== -1) {
        var kept = [];
        for (j = 0; j < activePlot.length; j++)
          if (activePlot[j] !== -1) kept.push(activePlot[j]);
        activePlot = kept;
        ymax_array = ymax_array.filter(function(a) { return activePlot.indexOf(a[0]) !== -1; });
        ymin_array = ymin_array.filter(function(a) { return activePlot.indexOf(a[0]) !== -1; });
      }
    })();
    ymax_array.sort(function (first, second) {
      return second[1] - first[1];
    });
    if (ymax_array.length > 1) {
      var s = easeInOutExpo((ymax_array[0][2] / ymax_array[1][2]) * 4);
      ymax = s * ymax_array[0][1] + (1 - s) * ymax_array[1][1];
    } else if (ymax_array.length === 1) ymax = ymax_array[0][1];
    else ymax = 0;
    // Mirror the ymax blend for downward-stack magnitudes; ymin = -blend.
    ymin_array.sort(function (first, second) {
      return second[1] - first[1];
    });
    var _downMax = 0;
    if (ymin_array.length > 1) {
      var sd = easeInOutExpo((ymin_array[0][2] / ymin_array[1][2]) * 4);
      _downMax = sd * ymin_array[0][1] + (1 - sd) * ymin_array[1][1];
    } else if (ymin_array.length === 1) _downMax = ymin_array[0][1];
    ymin = -_downMax;

    // Outlier clamping: the axis has the last word. Detection stamps
    // `limit = bulk / bulkFrac` and pushes it as this block's axis entry, but
    // the number that comes out above is a *blend* — of the two tiers taking
    // part in a cross-fade (blendExtents), and of the two tallest entries by
    // coverage — so a clamped block's own limit is not where the plot edge
    // ends up, and it is the edge that every consumer means: the renderer
    // clamps its ink there, `clampMark` puts the arrowhead's apex there, and
    // the hit test calls a value clamped when it passed it. Re-stamp each
    // surviving record with the value AT the edge — `ymax / _vscale` upward,
    // `-ymin / _vscale` downward, the exact inverse of the `× _vscale` the
    // entry was pushed with — so the three agree again by construction.
    //
    // Left un-stamped, both directions of the disagreement are visible:
    // a limit *above* the blended edge lets ink leave the box unmarked (and
    // then marks a later, higher value at an x its ink had long left), one
    // *below* it grows arrowheads over values that are still comfortably
    // inside the box and were never cut at all.
    if (ymax > 0 || ymin < 0)
      for (var _ci = 0; _ci < activePlot.length; _ci++) {
        var _cplot = data[activePlot[_ci]];
        var _ccl = _cplot && _cplot._clamped;
        if (!_ccl) continue;
        var _cvs = _cplot._vscale || 1;
        if (_ccl.up)   _ccl.up.limit   = ymax / _cvs;
        if (_ccl.down) _ccl.down.limit = -ymin / _cvs;
      }

    ygrid = [];
    // A laned plot labels its axis with lane names at row centres, not numeric
    // ticks — row indices carry no quantity worth printing. Only honoured when
    // it is the sole active plot, since the shared axis cannot mean two things
    // at once.
    var _spanTicks = null;
    if (activePlot.length === 1 && data[activePlot[0]]
        && isLanedType(data[activePlot[0]].type))
      _spanTicks = data[activePlot[0]].yticks || [];

    if (ymax > ymin) {
      ppv = plotHeight / (ymax - ymin);
      vpp = 1 / ppv;
      if (_spanTicks) {
        // Lane blocks vary in height, so thin the labels by actual pixel
        // spacing rather than by index; the lane separators drawn by the
        // renderer still delimit the ones left unlabelled.
        var _lastY = -Infinity;
        for (var ti = 0; ti < _spanTicks.length; ti++) {
          var _ty = Y(_spanTicks[ti].y);
          var _fits = _ty - _lastY >= font_height;
          if (_fits) _lastY = _ty;
          ygrid.push({
            label: _fits ? _spanTicks[ti].label : "",
            y: _spanTicks[ti].y,
            noline: true,
          });
        }
      } else {
        s = vpp * font_height;
        var step = Math.pow(10, Math.ceil(Math.log10(s)));
        //if (s / step <= 0.2) step = 0.2 * step;
        if (s / step <= 0.5) step = 0.5 * step;
        // Iterate by integer count, not `i += step`, to avoid accumulated FP
        // error producing labels like "0.15000000000000002" for step=0.05.
        // parseFloat(toFixed(d)) trims any single-multiplication residue too.
        var decimals = Math.max(0, -Math.floor(Math.log10(step)));
        var labelEvery = step > vpp * 2 * font_height ? 1 : 2;
        var n = Math.round(ymax / step);
        for (var k = 0; k <= n; k++) {
          var v = parseFloat((k * step).toFixed(decimals));
          ygrid.push({
            label: k % labelEvery === 0 ? _yFmt(v) : "",
            y: v,
          });
        }
        // Negative ticks for butterfly plots; ymin < 0 only when at least
        // one active plot has down-stacked series.
        if (ymin < 0) {
          var nmin = Math.round(-ymin / step);
          for (k = 1; k <= nmin; k++) {
            v = parseFloat((-k * step).toFixed(decimals));
            ygrid.push({
              label: k % labelEvery === 0 ? _yFmt(v) : "",
              y: v,
            });
          }
        }
      }
    }

    // Advance the rate-unit swap before the margin is measured below: while it
    // runs, both tick sets are on screen and the axis has to be wide enough for
    // the wider of the two, or it twitches halfway through the dissolve.
    if (yPrev) {
      yPrev.alpha = 1 - Math.min(1, (Date.now() - yPrev.startT) / yPrev.dur);
      if (yPrev.alpha <= 0) yPrev = null;
      else scheduleAxisTransition();
    }

    // Animate margin.left — width from actual ygrid label text so longest label touches canvas left
    var _yLabelW = 0;
    c.font = yFont();
    var _measureTicks = function (items) {
      items.forEach(function (item) {
        var w = c.measureText(String(item.label)).width;
        if (w > _yLabelW) _yLabelW = w;
      });
    };
    if (ygrid.length > 0) _measureTicks(ygrid);
    if (yPrev) _measureTicks(yPrev.grid);
    // If a yAxisLabel is set, it sits above the top grid line; include its width
    var _measureLabel = function (lbl) {
      if (!lbl) return;
      var _yw = c.measureText(lbl).width;
      if (_yw > _yLabelW) _yLabelW = _yw;
    };
    _measureLabel(_yLabel);
    if (yPrev) _measureLabel(yPrev.label);
    // +4 preserves the existing 4px gap between label right-edge and axis line
    var margin_left_new = ygrid.length > 0 ? Math.ceil(_yLabelW) + 4 + basePad.left : basePad.left;
    if (!margin_left_initialized) {
      margin.left = margin_left_new;
      margin_left_anim = { from: margin_left_new, to: margin_left_new, startT: 0, dur: 0 };
      margin_left_initialized = true;
    } else if (margin_left_new !== margin_left_anim.to) {
      margin_left_anim = { from: margin.left, to: margin_left_new, startT: Date.now(), dur: 300 };
    }
    var mlt = margin_left_anim.dur > 0
      ? Math.min(1, (Date.now() - margin_left_anim.startT) / margin_left_anim.dur)
      : 1;
    margin.left = Math.round(margin_left_anim.from + (margin_left_anim.to - margin_left_anim.from) * easeInOutExpo(mlt));
    if (mlt < 1) scheduleAxisTransition();
    plotWidth = clampPlot(canvas.width - margin.left - margin.right);

    // Fade in y-axis labels / lines when data enters the viewport
    var has_ygrid = ygrid.length > 0;
    if (!ygrid_initialized) {
      ygrid_alpha = has_ygrid ? 1.0 : 0.0;
      ygrid_had_data = has_ygrid;
      ygrid_initialized = true;
    } else if (has_ygrid !== ygrid_had_data) {
      ygrid_had_data = has_ygrid;
      if (has_ygrid) { ygrid_alpha = 0; ygrid_anim_startT = Date.now(); }
    }
    if (has_ygrid && ygrid_alpha < 1) {
      ygrid_alpha = Math.min(1, (Date.now() - ygrid_anim_startT) / 300);
      if (ygrid_alpha < 1) scheduleAxisTransition();
    }

    // milliseconds
    var part = time_part(part1000, 1, dvtl);
    var partl = time_part(part1000, 1, dtl);
    grid[0] = [];
    if (part)
      for (var t = Math.floor(tmin); t <= Math.ceil(tmax); t++) {
        if (t % part === 0) {
          var d = new Date(t);
          grid[0].push({
            tm: d,
            label:
              t % partl === 0 && t % 1000 > 0
                ? ":" +
                  String(d.getSeconds()).padStart(2, "0") +
                  "." +
                  String(d.getMilliseconds()).padStart(3, "0")
                : false,
            x: X(t),
            len: part * ppms,
            fill:
              part === 1
                ? t % 2
                  ? settings.colors.stripMs[0]
                  : settings.colors.stripMs[1]
                : false,
          });
        }
      }

    // seconds
    part = time_part(part60, f.s, dvtl);
    partl = time_part(part60, f.s, dtl);
    grid[1] = [];
    if (part)
      for (t = Math.floor(tmin / f.s) * f.s; t <= tmax; t += f.s) {
        d = new Date(t);
        s = d / 1000;
        if (s % part === 0)
          grid[1].push({
            tm: d,
            label: s % partl === 0,
            x: X(t),
            len: part * ppms * f.s,
            fill:
              part === 1
                ? s % 2
                  ? settings.colors.stripSecond[0]
                  : settings.colors.stripSecond[1]
                : false,
          });
      }

    // minutes
    part = time_part(part60, f.m, dvtl);
    partl = time_part(part60, f.m, dtl);
    grid[2] = [];
    if (part)
      for (t = Math.floor(tmin / f.m) * f.m; t <= tmax; t += f.m) {
        d = new Date(t);
        var m = d.getMinutes();
        if (m % part === 0)
          grid[2].push({
            tm: d,
            label: m % partl === 0,
            x: X(t),
            len: part * ppms * f.m,
            fill:
              part === 1
                ? m % 2
                  ? settings.colors.stripMinute[0]
                  : settings.colors.stripMinute[1]
                : false,
          });
      }

    // hours
    grid[3] = [];
    part = time_part(part24, f.h, dvtl);
    partl = time_part(part24, f.h, dtl);
    if (part)
      for (t = Math.floor(tmin / f.h) * f.h; t <= tmax; t += f.h) {
        d = new Date(t);
        var h = d.getHours();
        if (h % part === 0)
          grid[3].push({
            tm: d,
            label: h % partl === 0,
            x: X(t),
            len: part * ppms * f.h,
            fill:
              part === 1
                ? h % 2
                  ? settings.colors.stripHour[0]
                  : settings.colors.stripHour[1]
                : false,
          });
      }

    // days
    grid[4] = [];
    var space = ppms * f.d;
    if (space > dvtl)
      for (
        t = new Date(new Date(tmax).toDateString());
        t >= tmin - f.d;
        t = new Date(new Date(t - 12 * f.h).toDateString())
      ) {
        var x;
        if (t < tmin) x = margin.left;
        else x = X(t);
        var l = grid[4].length;
        var len;
        if (l) len = grid[4][l - 1].x - x;
        else len = canvas.width - margin.right - x;
        h = isHoliday(t);
        var bh = h !== false;
        if (h) {
          if (holiday_pixels[h] > len) h = label(t, "day", len);
          else
            h = (label(t, "day", len - holiday_pixels[h] - 5) + " " + h).trim();
        }
        var wd = t.getDay();
        var fill = settings.colors.dayDefault;
        if (wd === 0 || wd === 6 || bh) fill = settings.colors.dayWeekend;
        else if (wd % 2) fill = settings.colors.dayOdd;
        grid[4].push({
          tm: t,
          label: h ? h : label(t, "day", len),
          x: x,
          len: len,
          fill: fill,
          browse: t <= tmin && len + x >= canvas.width - margin.right,
        });
      }

    // months
    grid[5] = [];
    space = ppms * f.d * 31;
    var dm = dtm;
    if (space > dvtl) {
      while (true) {
        t = new Date(
          Date.parse(dm.getFullYear() + "-" + (dm.getMonth() + 1) + "-1 00:00"),
        );
        if (t < tmin) x = margin.left;
        else x = X(t);
        l = grid[5].length;
        if (l) len = grid[5][l - 1].x - x;
        else len = canvas.width - margin.right - x;
        grid[5].push({
          tm: t,
          label: label(t, "month", len),
          x: x,
          len: len,
          fill:
            t.getMonth() % 2 ? settings.colors.monthOdd : settings.colors.monthEven,
          browse: t <= tmin && len + x >= canvas.width - margin.right,
        });
        dm = new Date(t - 1);
        if (dm < tmin) break;
      }
    }

    // years
    dm = dtm;
    grid[6] = [];
    space = ppms * f.d * 365;
    if (space > dvtl) {
      for (
        t = new Date(Date.parse(dm.getFullYear() + "-1-1 00:00"));
        t >= tmin - 366 * f.d;
        t = new Date(
          Date.parse(new Date(t - 70 * f.d).getFullYear() + "-1-1 00:00"),
        )
      ) {
        if (t < tmin) x = margin.left;
        else x = X(t);
        l = grid[6].length;
        if (l) len = grid[6][l - 1].x - x;
        else len = canvas.width - margin.right - x;
        grid[6].push({
          tm: t,
          label: label(t, "year", len),
          x: x,
          len: len,
          fill:
            t.getFullYear() % 2 ? settings.colors.yearOdd : settings.colors.yearEven,
          browse: t <= tmin && len + x >= canvas.width - margin.right,
        });
      }
    }

    var new_level = labels.day_pixels[labels.day_pixels.length - 1] > ppms * f.d ? 1 : 0;
    if (new_level !== label_level) {
      label_level_prev = label_level;
      label_level = new_level;
      label_level_alpha = 0;
      label_anim_startT = Date.now();
    }
    if (label_level_alpha < 1) {
      label_level_alpha = Math.min(1, (Date.now() - label_anim_startT) / label_anim_dur);
      if (label_level_alpha < 1) scheduleAxisTransition();
    }

    // Animate margin.bottom when vertical time labels (10:00, 11:00 …) appear / disappear
    var has_time_labels = false;
    for (var tli = 0; tli < 4 && !has_time_labels; tli++)
      if (grid[tli]) for (var tlj = 0; tlj < grid[tli].length && !has_time_labels; tlj++)
        if (grid[tli][tlj].label) has_time_labels = true;
    var margin_bottom_new = (has_time_labels ? font_width + LABEL_GAP : 0) + basePad.bottom;
    if (!margin_bottom_initialized) {
      margin.bottom = margin_bottom_new;
      margin_bottom_anim = { from: margin_bottom_new, to: margin_bottom_new, startT: 0, dur: 0 };
      margin_bottom_initialized = true;
    } else if (margin_bottom_new !== margin_bottom_anim.to) {
      margin_bottom_anim = { from: margin.bottom, to: margin_bottom_new, startT: Date.now(), dur: 250 };
    }
    var mbt = margin_bottom_anim.dur > 0
      ? Math.min(1, (Date.now() - margin_bottom_anim.startT) / margin_bottom_anim.dur)
      : 1;
    margin.bottom = Math.round(margin_bottom_anim.from + (margin_bottom_anim.to - margin_bottom_anim.from) * easeInOutExpo(mbt));
    if (mbt < 1) scheduleAxisTransition();
    plotHeight = clampPlot(canvas.height - margin.top - margin.bottom);
  }

  function X(t) {
    return ((t - tmin) / (tmax - tmin)) * plotWidth + margin.left;
  }

  function rT(x) {
    return ((x - margin.left) / plotWidth) * (tmax - tmin) + tmin;
  }

  function Y(y) {
    return ((ymax - y) / (ymax - ymin)) * plotHeight + margin.top;
  }

  function rY(py) {
    return ymax - ((py - margin.top) / plotHeight) * (ymax - ymin);
  }

  // Render context for the hit helpers in renderers.js: same X/Y/ppms the
  // renderer saw, with the block's `_vscale` applied to Y exactly as plotData's
  // scaledCtx does, so hit geometry and ink agree under setRateUnit().
  function plotHitCtx(plot) {
    var s = plot._vscale != null ? plot._vscale : 1;
    return {
      X: X,
      Y: function (v) { return Y(v * s); },
      ppms: ppms,
      ppv: ppv * s,
      margin: margin,
      plotWidth: plotWidth,
      plotHeight: plotHeight,
      hidden: hiddenSeries,
    };
  }

  // x-axis section of a hover hit: bin centre for binned plots, the point's own
  // time for point plots. Spans have a duration, not a section — no guide line.
  function hoverSectionTime(item) {
    if (!settings.hoverLine || !item || item === 'frame' || item.key == null)
      return null;
    var p = data[item.plot];
    if (!p || p.category === 'span') return null;
    if (p.category === 'point') {
      var pt = p.data && p.data[item.n];
      return pt && typeof pt.t === 'number' ? pt.t : null;
    }
    if (typeof p.interval_start !== 'number' || typeof p.interval !== 'number')
      return null;
    var stepped = p.step === 'after' || p.step === 'before';
    // A plain multiline's measured values are its vertices at the slot's left
    // edge; a staircase's value spans the bin, so the guide marks its middle.
    // Multipoint's binned markers likewise sit at the slot's left edge.
    if ((p.type === 'multiline' && !stepped) || p.type === 'multipoint')
      return (p.interval_start + item.n * p.interval) * 1000;
    return (p.interval_start + (item.n + 0.5) * p.interval) * 1000;
  }

  function updateHoverLine(item) {
    var tm = hoverSectionTime(item);
    if (tm === hoverLineTm) return;
    hoverLineTm = tm;
    if (settings.hoverLine) plotAll();
  }

  function rotateText(text, x, y) {
    c.save();
    c.translate(x, y);
    c.rotate(-Math.PI / 2);
    c.fillText(text, 0, 0);
    c.restore();
  }

  function label(date, format, size) {
    for (var i = 0; i < labels[format].length; i++)
      if (size > labels[format + "_pixels"][i])
        return date.toLocaleString(nls, labels[format][i]);
    return "";
  }

  function vertical_label(t, x, y) {
    var text = String(t.getHours()) + ":" + String(t.getMinutes()).padStart(2, "0");
    if (t % f.m > 0) text = ":" + String(t.getSeconds()).padStart(2, "0");
    if (t % 1000 > 0)
      text += "." + String(t.getMilliseconds()).padStart(3, "0");
    if (x >= margin.left) rotateText(text, x, y);
  }

  function horizontal_label(item, position) {
    c.textAlign = "center";
    c.textBaseline = "bottom";
    c.fillStyle = item.fill;
    c.fillRect(item.x, position - font_height, item.len, font_height);
    c.fillStyle = settings.colors.text;
    c.fillText(item.label, item.x + item.len / 2, position - 1);
    if (item.browse) {
      c.textAlign = "left";
      c.fillText("«", margin.left + 4, position - 1);
      c.textAlign = "right";
      c.fillText("»", canvas.width - margin.right - 4, position - 1);
    }
    c.beginPath();
    c.moveTo(item.x, position);
    c.lineTo(item.x, position - font_height);
    c.lineTo(item.x + item.len, position - font_height);
    c.stroke();
  }

  function vertical_line(t, color) {
    var x = X(+t);
    c.strokeStyle = color;
    c.beginPath();
    c.moveTo(x, margin.top);
    c.lineTo(x, margin.top + plotHeight);
    c.stroke();
  }

  function background() {
    c.fillStyle = settings.colors.plotBg;
    c.fillRect(margin.left, margin.top, plotWidth, plotHeight);
    Object.keys(grid)
      .reverse()
      .forEach(function (layer) {
        grid[layer].forEach(function (item) {
          if (item.fill) {
            c.fillStyle = item.fill;
            c.fillRect(item.x, margin.top, item.len, plotHeight);
          }
          vertical_line(item.tm, settings.colors.gridLine);
        });
      });
  }

  // ISO week numbers, drawn after the data so the plot can't cover them. The
  // leftmost week's label sticks to margin.left and slides out as it scrolls
  // off, so a week stays labelled even when its Monday is off-screen left.
  // weekLabelRects mirrors the drawn boxes for the hit test (see mouse_position).
  function weekNumbers() {
    weekLabelRects = [];
    if (!grid[4].length) return; // only meaningful at day-grain zoom
    c.font = xFont();
    c.fillStyle = settings.colors.weekNumber;
    c.textAlign = "left";
    c.textBaseline = "top";
    var y = margin.top + 2;
    for (
      var m = panFloor(tmin, "week");
      m <= tmax;
      m = panAdd(m, "week", 1)
    ) {
      var cw = "" + getWeek(new Date(m));
      var w = c.measureText(cw).width;
      var mNext = panAdd(m, "week", 1);
      // clamp to the left edge (sticky), but let the next week's boundary push
      // the sticky label out rather than overlap it
      var x = Math.min(Math.max(X(m), margin.left), X(mNext) - w - 4);
      c.fillText(cw, x + 1, y);
      weekLabelRects.push({ x: x + 1, y: y, w: w, h: font_height, cw: cw, tm: new Date(m) });
    }
  }

  // Draw horizontal axis label rows for a given label_level at the given alpha.
  function drawAxisLabels(lvl, alpha) {
    if (alpha <= 0) return;
    c.globalAlpha = alpha;
    if (lvl === 0) grid[4].forEach(function (item) { horizontal_label(item, margin.top); });
    grid[5].forEach(function (item) { horizontal_label(item, margin.top - (1 - lvl) * font_height); });
    if (lvl > 0) grid[6].forEach(function (item) { horizontal_label(item, margin.top - font_height); });
    c.globalAlpha = 1;
  }

  function frame() {
    c.fillStyle = settings.colors.frameBg;
    c.fillRect(0, 0, canvas.width, margin.top);
    c.fillRect(0, margin.top, margin.left, canvas.height - margin.top);
    c.fillRect(
      margin.left,
      canvas.height - margin.bottom,
      canvas.width - margin.left,
      margin.bottom,
    );
    c.fillRect(
      canvas.width - margin.right,
      margin.top,
      margin.right,
      plotHeight,
    );
    c.beginPath();
    c.moveTo(margin.left, margin.top);
    c.lineTo(canvas.width - margin.right, margin.top);
    c.lineTo(canvas.width - margin.right, canvas.height - margin.bottom);
    c.lineTo(margin.left, canvas.height - margin.bottom);
    c.lineTo(margin.left, margin.top);
    c.moveTo(canvas.width - margin.right, margin.top);
    c.lineTo(canvas.width - margin.right, margin.top - 2 * font_height);
    c.strokeStyle = settings.colors.text;
    c.stroke();
    c.fillStyle = settings.colors.text;
    c.font = xFont();
    c.textAlign = "right";
    c.textBaseline = "middle";
    for (var level = 0; level < 4; level++)
      grid[level].forEach((item, i) => {
        if (item.label)
          vertical_label(
            item.tm,
            X(item.tm),
            canvas.height - margin.bottom + 4,   // offset accounted for by LABEL_GAP
          );
      });
    if (label_level_alpha < 1) drawAxisLabels(label_level_prev, 1 - label_level_alpha);
    drawAxisLabels(label_level, label_level_alpha);
    if (ygrid_alpha > 0) {
      // Mid rate-unit swap the outgoing tick set is still on screen; it is drawn
      // first so the incoming numbers sit on top of it.
      if (yPrev)
        drawYLabels(yPrev.grid, yPrev.label, ygrid_alpha * yPrev.alpha, yPrev.factor);
      drawYLabels(ygrid, _yLabel, ygrid_alpha * (yPrev ? 1 - yPrev.alpha : 1), 1);
    }
  }

  // Draws one y-axis tick set plus its unit label.
  //
  // `factor` rescales the tick *values* into the current value space. During a
  // rate-unit swap the outgoing set keeps its printed numbers (they were right
  // for the unit it names) but has to stay at the pixels it was drawn at —
  // ymin/ymax have meanwhile scaled by exactly that factor, so tick value v now
  // lands at Y(v * factor). Everything else passes 1.
  function drawYLabels(items, unit, alpha, factor) {
    if (!items.length) return;
    c.globalAlpha = alpha;
    c.fillStyle = settings.colors.text;
    c.font = yFont();
    c.textAlign = "right";
    c.textBaseline = "middle";
    items.forEach(function (item) {
      // Skip labels whose tick value falls outside the visible y-range
      // (e.g. the topmost tick rounded up past ymax).
      var v = item.y * factor;
      if (v < ymin || v > ymax) return;
      c.fillText(String(item.label), margin.left - 4, Y(v));
    });
    if (unit) {
      // Sit a full font_height above the top grid line so the topmost
      // (center-aligned) tick label has clearance below the y-axis label.
      c.textBaseline = "bottom";
      c.fillText(unit, margin.left - 4, margin.top - font_height);
    }
    c.globalAlpha = 1;
  }

  function yAxis() {
    if (ygrid_alpha <= 0) return;
    if (yPrev) drawYLines(yPrev.grid, ygrid_alpha * yPrev.alpha, yPrev.factor);
    drawYLines(ygrid, ygrid_alpha * (yPrev ? 1 - yPrev.alpha : 1), 1);
  }

  // Grid lines of one y-axis tick set. `factor` as in drawYLabels().
  function drawYLines(items, alpha, factor) {
    if (!items.length) return;
    c.globalAlpha = alpha;
    c.strokeStyle = settings.colors.gridLineY;
    items.forEach(function (item) {
      // Span ticks sit at lane centres, where a grid line would cut straight
      // through the bars it labels.
      if (item.noline) return;
      var y = Y(item.y * factor);
      c.beginPath();
      c.moveTo(margin.left, y);
      c.lineTo(margin.left + plotWidth, y);
      c.stroke();
    });
    c.globalAlpha = 1;
  }

  // Drawn ISO-week-number boxes, filled by weekNumbers(), read by the hit test.
  var weekLabelRects = [];

  function drawHoverLine() {
    if (!settings.hoverLine || hoverLineTm == null) return;
    var x = X(hoverLineTm);
    if (x < margin.left || x > margin.left + plotWidth) return;
    c.save();
    c.beginPath();
    c.setLineDash([4, 4]);
    c.lineWidth = 1;
    c.strokeStyle = settings.colors.hoverLine;
    c.moveTo(x, margin.top);
    c.lineTo(x, margin.top + plotHeight);
    c.stroke();
    c.restore();
  }

  function redLine() {
    var x = X(now);
    c.beginPath();
    c.moveTo(x, margin.top);
    c.lineTo(x, margin.top + plotHeight);
    c.strokeStyle = settings.colors.nowLine;
    c.stroke();
    c.font = xFont();
    c.fillStyle = settings.colors.text;
  }

  // NOTE: currently unused — and the sole consumer of settings.colors.future,
  // which every theme still defines. The "fog of future" overlay is therefore
  // dead: either call this from plotAll() or drop both it and the colour.
  // eslint-disable-next-line no-unused-vars
  function fog_of_future() {
    if (now >= tmax) return;
    var x;
    if (now < tmin) x = margin.left;
    else x = X(now);
    c.fillStyle = settings.colors.future;
    c.fillRect(x, margin.top, plotWidth, plotHeight);
  }

  function doStop() {
    // Where a rolling window ends — and the only place that still sees what it
    // was. Every named view calls doStop() before zoom(), so zoom()'s own
    // recordNav() would find the anchor already cleared and file the window as
    // a frozen one; b would then bring it back frozen. The zoom() that follows
    // files the same window again and fileEntry() drops it, so one navigation
    // still leaves one entry. Not while _syncing: a peer's stop is not this
    // chart's navigation.
    if (follow_timers > 0 && !follow_stopped && !_syncing) recordNav(tmin, tmax);
    follow_stopped = true;
    _suppressTick = false;
    if (follow_stop_cb) follow_stop_cb();
    scheduleNowLine();
    if (!_syncing && _currentGroup) _groupStopFollow(_currentGroup, _handle);
  }

  // The anchor as a 0-1 fraction: 0 puts now at the left edge, 1 at the right.
  function followFraction(p) { return Math.max(0, Math.min(100, p)) / 100; }

  function doFollow(p) {
    // The same reason as doStop(), for the other exit from a rolling state:
    // moving the anchor (f → n, say) overwrites follow_fraction, so the window
    // being left has to be filed before that happens.
    if (follow_timers > 0 && !follow_stopped && !_syncing) recordNav(tmin, tmax);
    if (nowline_timer !== null) { clearTimeout(nowline_timer); nowline_timer = null; }
    follow_stopped = false;
    follow_fraction = followFraction(p);
    if (follow_start_cb) follow_start_cb(Math.round(follow_fraction * 100));
  }

  // Animated entry: zoom to the given window, then start/continue rolling. Every
  // entry point ends in the same rolling state — follower_tick holds the width and
  // shifts the window — so the only thing they differ in is the window they animate
  // to, which is why the caller passes it.
  function follow_animated_to(p, target_tmin, target_tmax) {
    doFollow(p);
    zoom(target_tmin, target_tmax);
    setTimeout(start_follower, zoom_onclick_time);
  }

  // Slide the whole window so now sits at fraction p, keeping the current width.
  function follow_animated(p) {
    var frac = followFraction(p);
    var range = tmax - tmin;
    var t0 = Date.now();
    follow_animated_to(p, t0 - frac * range, t0 + (1 - frac) * range);
  }

  // Immediate snap: update fraction, reposition view at once, start/continue rolling.
  // Named (rather than inline at this.follow) so applyFollow() can call it before
  // `self` is assigned in the constructor tail without tripping no-use-before-define.
  function followAt(p) {
    recordNav(tmin, tmax);
    doFollow(p);
    now = Date.now();
    var range = tmax - tmin;
    tmin = now - follow_fraction * range;
    tmax = tmin + range;
    start_follower();
    plotAll();
  }
  this.follow = followAt;

  // Applied from the constructor's deferred dispatch, never synchronously: onStop /
  // onFollow are registered after the constructor returns, and firing them is half the
  // point of the option — a host's follow toggle syncs itself from them. Running after
  // the initialView dispatch is the other half: every named view but last24/next24
  // calls doStop(), so an earlier follow:true would simply be undone.
  function applyFollow() {
    var followArg = settings.follow;
    if (followArg === undefined || followArg === null) return;
    if (followArg === false) { doStop(); return; }
    // `true` means "roll, keeping now where it already sits in the window", so an
    // explicit initialView window is preserved instead of snapping back onto now.
    if (followArg === true) {
      var range = tmax - tmin;
      followArg = range > 0 ? Math.max(0, Math.min(100, 100 * (Date.now() - tmin) / range)) : 100;
    }
    followAt(followArg);
  }
  this.followNow  = function () { follow_animated(100); };
  this.previewNow = function () { follow_animated(0); };
  this.centerNow  = function () { follow_animated(50); };

  // The stretching pair. Where followNow/previewNow slide the window onto now
  // keeping its width, these pin the far edge and let the width change to reach
  // now — after which they roll exactly like the sliding pair, same anchor, same
  // constant width. The difference is the span left on screen, not the motion.
  //
  // pendingView(), not tmin/tmax: a second press during the animation must build
  // on the window being animated to, the same rule pan() and zoomStep() follow.
  //
  // A window sitting entirely on the wrong side of now would give a zero or
  // negative span, which clampRange() would silently flip into a window anchored
  // the wrong way round; withinZoomLimits() rejects that along with any span the
  // wheel could never zoom back out of, and we fall back to sliding.
  this.followNowStretch = function () {
    var v = pendingView();
    var t0 = Date.now();
    if (!withinZoomLimits(t0 - v.tmin)) { follow_animated(100); return; }
    follow_animated_to(100, v.tmin, t0);
  };
  this.previewNowStretch = function () {
    var v = pendingView();
    var t0 = Date.now();
    if (!withinZoomLimits(v.tmax - t0)) { follow_animated(0); return; }
    follow_animated_to(0, t0, v.tmax);
  };
  this.stop     = function () { doStop(); };
  this.clearAll = function () { data = []; freeSlots = []; plotAll(); };
  // Force a repaint. The same thing sources get as requestRedraw(), exposed
  // for hosts that mutate a plot object they pushed (e.g. re-packing a span
  // plot after a layout change).
  this.redraw = function () { plotAll(); };
  // Remove every plot block for which pred(plot) is true, then redraw.
  // Lets a host app that shows one logical series at a time evict stale
  // blocks of a different type/measure that pushData intentionally keeps
  // (pushData only trims overlapping blocks of the *same* type, so it can
  // overlay e.g. bars + lines).
  this.dropData = function (pred) {
    var changed = false;
    for (var i = 0; i < data.length; i++)
      if (data[i] && pred(data[i])) { releaseSlot(i); changed = true; }
    if (changed) plotAll();
  };
  this.getData = function () { return data; };
  this.getActiveData = function () { return activePlot.map(i => data[i]).filter(Boolean); };
  this.getRenderBounds = function () {
    return { tmin: rT(margin.left), tmax: rT(margin.left + plotWidth) };
  };
  this.getViewport = function () { return { tmin: tmin, tmax: tmax, ppms: ppms }; };
  // Vertical counterpart to getViewport: the value range the y-axis currently
  // spans, after hidden series and any resolution cross-fade are accounted for.
  this.getValueRange = function () { return { ymin: ymin, ymax: ymax }; };
  this.getPlotArea = function () { return { margin: margin, plotWidth: plotWidth, plotHeight: plotHeight }; };
  // Overlays need the element to track the pointer against; the core resolves
  // it from settings.canvas and is the only one that knows which it got.
  this.getCanvas = function () { return canvas; };

  // The legend is an opt-in overlay the host attaches, and the chart keeps a
  // reference for exactly one reason: so the keyboard can reach it. Anything
  // carrying a toggle() is accepted, so a host that built its own panel can
  // register that instead and inherit the same key. attachLegend() registers
  // itself, and its destroy() clears the slot again.
  this.setLegend    = function (ctrl) { _legend = ctrl || null; };
  this.getLegend    = function () { return _legend; };
  // Silently does nothing when no legend is attached: a page without one is not
  // an error, and the key simply has nothing to flip there.
  this.toggleLegend = function () {
    if (_legend && typeof _legend.toggle === 'function') _legend.toggle();
  };

  // ── Outlier clamping, at runtime ─────────────────────────────────────────────
  // The clamp is a display policy, not a property of the data, so it flips like
  // panSnap does: set/get/toggle, and toggle hands back the state now in force
  // so a host's own button can relabel itself without a second read.
  //
  // BOTH fields move together. clampModeOf() reads settings.clampOutliers for
  // the per-plot decision; `on` is the same answer carried on the params
  // object that rctx.clamp hands the renderer module (rctx.clamp *is*
  // _clampParams — see plotAll), so a reader on that side cannot be told the
  // feature is on while the detection pass has it off.
  //
  // Nothing needs clearing beyond that: prepare_grid deletes a stale
  // plot._clamped on every pass before re-deriving it, so one plotAll() is the
  // whole state transition. The constructor already validated (or replaced) the
  // three numbers in _clampParams, so switching on at runtime cannot enable an
  // invalid configuration — there is nothing left to re-check here.
  this.getClampOutliers = function () { return settings.clampOutliers; };

  this.setClampOutliers = function (on) {
    var next = !!on;
    if (next === settings.clampOutliers) return;
    settings.clampOutliers = next;
    _clampParams.on = next;
    plotAll();
  };

  this.toggleClampOutliers = function () {
    self.setClampOutliers(!settings.clampOutliers);
    return settings.clampOutliers;
  };

  this.onStop   = function (fn) { follow_stop_cb = fn; };
  this.onFollow = function (fn) { follow_start_cb = fn; };

  function onClickDataCallback(fn) {
    onClickData = fn;
  }

  // Subscribes (does not replace) and hands back an unsubscribe, so an overlay
  // can detach cleanly. Callback args: (plot, n, key, value), with all four
  // null meaning "nothing hit" — that is the signal to hide.
  function onHoverDataCallback(fn) {
    hoverDataHandlers.push(fn);
    return function () {
      var i = hoverDataHandlers.indexOf(fn);
      if (i !== -1) hoverDataHandlers.splice(i, 1);
    };
  }

  this.setColors = function (obj) {
    Object.assign(settings.colors, obj);
    plotAll();
    notifyColorsChange();
  };

  // Fires after the palette changes. DOM overlays (the tooltip) restyle from
  // here — without it a theme switch would repaint the canvas and leave every
  // overlay on the old colours.
  this.onColorsChange = function (fn) {
    colorsChangeHandlers.push(fn);
    return function () {
      var i = colorsChangeHandlers.indexOf(fn);
      if (i !== -1) colorsChangeHandlers.splice(i, 1);
    };
  };

  // Copies, so callers cannot mutate the live settings behind the chart's back.
  this.getColors = function () { return Object.assign({}, settings.colors); };
  this.getHolidays = function () { return Object.assign({}, settings.holidays); };

  // ── Series visibility ─────────────────────────────────────────────────────
  // Enough for a caller to build a legend: the series currently on screen,
  // each with the colour it was actually painted in and whether it is hidden.
  // The library deliberately does not build any DOM itself.
  //
  // Ids are collected across all active plots, so two blocks sharing a series
  // yield one entry. `label` prefers point-series metadata (plot.series[].name)
  // and falls back to the raw id.
  this.getSeries = function () {
    var out = [];
    var seen = Object.create(null);
    for (const plot of this.getActiveData()) {
      var names = Object.create(null);
      if (plot.series)
        for (const s of plot.series) names[String(s.id)] = s.name || s.label;
      for (const id of plotSeriesIds(plot)) {
        if (seen[id]) continue;
        seen[id] = 1;
        out.push({
          id: id,
          label: names[id] || id,
          color: resolveColor(plot, id, 1),
          hidden: hiddenSeries.has(id),
        });
      }
    }
    return out;
  };

  this.setSeriesHidden = function (id, hide) {
    var key = String(id);
    var was = hiddenSeries.has(key);
    if (hide) hiddenSeries.add(key); else hiddenSeries.delete(key);
    if (was !== hiddenSeries.has(key)) { plotAll(); notifySeriesChange(); }
  };

  this.toggleSeries = function (id) {
    this.setSeriesHidden(id, !hiddenSeries.has(String(id)));
  };

  this.showAllSeries = function () {
    if (!hiddenSeries.size) return;
    hiddenSeries.clear();
    plotAll();
    notifySeriesChange();
  };

  // ── Selection ────────────────────────────────────────────────────────────────
  // One persistent selection, drawn by drawSelection() on every frame. The
  // identity is (slotSec, key) — bin start in epoch seconds plus the series id
  // exactly as onClickDataCallback hands it back — because both survive
  // refetches, polls and zoom, unlike the plot/slot indices a click also
  // carries. The state is deliberately NOT validated away when it cannot be
  // resolved: a bar that scrolled out of the viewport, was hidden via the
  // legend, sits in the underlaid block of a resolution cross-fade, or
  // disappeared after a filter change simply paints no outline; when the data
  // comes back the outline returns with it. getSelection().resolved tells the
  // host whether the last frame actually drew it.
  //
  // Only renderers with a highlight hook honour a selection (today: multibar).
  // Hosts wanting an outline on another type register their own renderer or
  // draw their own marker.
  this.setSelection = function (sel) {
    if (sel == null) return this.clearSelection();
    _selection = {
      slotSec: +sel.slotSec,
      key: String(sel.key),
    };
    plotAll();
  };
  this.getSelection = function () {
    if (!_selection) return null;
    var out = { slotSec: _selection.slotSec, key: _selection.key, resolved: false };
    // interval of the block that last resolved, for host-side display only —
    // not a match criterion (a slot from another tier is almost never exactly
    // aligned, which is exactly how a tier switch hides the selection).
    for (var i = 0; i < activePlot.length; i++) {
      var p = data[activePlot[i]];
      if (p && resolveSelection(p, _selection, hiddenSeries) != null) {
        out.interval = p.interval;
        out.resolved = true;
        break;
      }
    }
    return out;
  };
  this.clearSelection = function () {
    if (!_selection) return;
    _selection = null;
    plotAll();
  };

  // Fires after the hidden set changes. Note it does NOT fire when new data
  // arrives with previously unseen series — poll getSeries() after pushing, or
  // call it from your own source's callback. Returns an unsubscribe closure
  // (the shipped legend overlay uses it to detach on destroy).
  this.onSeriesChange = function (fn) {
    seriesChangeHandlers.push(fn);
    return function () {
      var i = seriesChangeHandlers.indexOf(fn);
      if (i !== -1) seriesChangeHandlers.splice(i, 1);
    };
  };

  this.setRenderInterval = function (iv) {
    renderInterval = (iv == null) ? null : +iv;
    plotAll();
  };

  // Move the resolution-tier switch point and the width of the dissolve band
  // (both in px of bar width) after construction — a host usually learns its
  // own threshold from the server, long after `new TimeSeries(...)`.
  // Rejects anything that would make fadeProg NaN or negative rather than
  // letting it reach globalAlpha, where it would blank the canvas.
  this.setFadeBand = function (hi, lo) {
    hi = +hi; lo = +lo;
    if (!isFinite(hi) || !isFinite(lo) || lo <= 0 || hi <= lo) {
      console.warn('TimeSeries: ignoring setFadeBand(' + hi + ', ' + lo + ') — need 0 < lo < hi');
      return;
    }
    settings.fadeHi = hi;
    settings.fadeLo = lo;
    plotAll();
  };

  /**
   * Choose how the bin holding a block's `data_until` is drawn — the bin the
   * data only partly covers, because that is as far as the source has loaded.
   *
   *   'full'  — the default, and what every version before 0.9.1 did: the bin is
   *             drawn at full width, which makes it both too short (it holds
   *             part of a bin's worth of data) and too long (it reaches into a
   *             future that holds none).
   *   'clip'  — the bar's right edge lands on `data_until`. Honest, and the
   *             height never claims anything: it is still the raw value.
   *   'scale' — clip, and additionally divide the height by the filled fraction,
   *             so the bar's *area* equals the value it holds and its visual
   *             density matches the full bins beside it. Applies only to blocks
   *             marked `extensive`; an average or a percentile is already
   *             per-unit and falls back to 'clip'.
   *
   * A block without a numeric `data_until` is unaffected in every mode.
   */
  this.setPartialBins = function (mode) {
    if (mode !== 'full' && mode !== 'clip' && mode !== 'scale') {
      console.warn('TimeSeries: ignoring setPartialBins(' + mode + ') — expected "full", "clip" or "scale"');
      return;
    }
    settings.partialBins = mode;
    plotAll();
  };

  this.getPartialBins = function () { return settings.partialBins; };

  // Constructor option `hoverLine` (boolean) and runtime toggle. Turning it off
  // clears the current guide and repaints; turning it on shows the guide on the
  // next hover move.
  this.getHoverLine = function () { return !!settings.hoverLine; };
  this.setHoverLine = function (on) {
    var next = !!on;
    if (next === !!settings.hoverLine) return;
    settings.hoverLine = next;
    if (!next) hoverLineTm = null;
    plotAll();
  };
  this.toggleHoverLine = function () {
    self.setHoverLine(!settings.hoverLine);
    return !!settings.hoverLine;
  };

  this.setYAxisLabel = function (lbl) {
    _yLabel = lbl || '';
    plotAll();
  };

  /**
   * Put the y-axis on a rate: blocks marked `plot.extensive` are drawn as
   * `value * seconds / plot.interval`, i.e. per `seconds` rather than per bin.
   * `null` (the default) turns it off and every block draws its raw values.
   *
   * This is what makes a resolution cross-fade hold still when the tiers carry
   * accumulated amounts (counts, sums). Per bin the coarse tier's values are
   * `interval ratio` times the fine tier's — 60× on a 60s→3600s ladder — so the
   * axis has to travel between them across the dissolve and the bars visibly
   * breathe. Per second they are the same number, the bars are the same height,
   * and the switch is left to change only what is *printed* on the axis.
   *
   * `opts.label` sets the unit text over the axis in the same call (see
   * setYAxisLabel), and `opts.transition` (ms) dissolves the old tick set into
   * the new one instead of swapping it outright: the outgoing numbers keep the
   * pixels they were drawn at (ymin/ymax scale by exactly the ratio of the two
   * units) and fade out while the new ones fade in. Only defined between two
   * rate units — switching the rate axis on or off rescales per block, since
   * each block's factor depends on its own interval, so that always snaps.
   */
  this.setRateUnit = function (seconds, opts) {
    var next = (seconds == null) ? null : +seconds;
    if (next !== null && !(next > 0)) {
      console.warn('TimeSeries: ignoring setRateUnit(' + seconds + ') — need a positive number of seconds, or null');
      return;
    }
    opts = opts || {};
    var dur = (opts.transition != null) ? +opts.transition : 0;
    if (dur > 0 && rateUnit !== null && next !== null && next !== rateUnit && ygrid.length)
      yPrev = {
        grid: ygrid.slice(), label: _yLabel, factor: next / rateUnit,
        startT: Date.now(), dur: dur, alpha: 1,
      };
    else yPrev = null;
    rateUnit = next;
    if (opts.label !== undefined) _yLabel = opts.label || '';
    plotAll();
  };

  this.getRateUnit = function () { return rateUnit; };

  this.setWatermark = function (src) {
    if (!src) { _watermarkImg = null; plotAll(); return; }
    if (typeof src === 'string') {
      var img = new Image();
      img.onload = function () { _watermarkImg = img; plotAll(); };
      img.onerror = function () { console.warn('TimeSeries: watermark failed to load', src); };
      img.src = src;
    } else {
      _watermarkImg = src;
      plotAll();
    }
  };

  this.onClickDataCallback = onClickDataCallback;
  this.onHoverDataCallback = onHoverDataCallback;

  if (settings.watermark) this.setWatermark(settings.watermark);
  plotAll();
  var self = this;
  // Window is initialised synchronously above; named views and follow are deferred. The
// setTimeout is needed regardless of initialView's shape for array/null: the test suite
// asserts getViewport() before any wait, and a named view animates over zoomDuration
// (so an applyFollow() scheduled at the same tick would fight animate() for tmin/tmax).
var ivNamed = typeof settings.initialView === 'string';
var hasFollow = settings.follow !== undefined && settings.follow !== null;
if (ivNamed || hasFollow) setTimeout(function () {
  if (ivNamed) {
    if (typeof self[settings.initialView] === 'function') self[settings.initialView]();
    else console.warn('TimeSeries: initialView "' + settings.initialView +
                      '" is not a navigation method');
  }
  // A named view animates over zoomDuration; applying follow inside that window
  // would fight animate() for tmin/tmax. last24() staggers its own start_follower
  // for exactly this reason.
  if (ivNamed && hasFollow) setTimeout(function () { applyFollow(); self.clearHistory(); }, zoom_onclick_time);
  else if (hasFollow) applyFollow();
  // Starting up is not navigating. Both calls above pass through the history —
  // the named view through zoom(), follow through followAt() — and would leave
  // the chart's own default window on the stack as a place the user has been.
  self.clearHistory();
}, 0);
}

// ── Statics ───────────────────────────────────────────────────────────────────
// Module scope, not inside the constructor: consumers of the IIFE build call
// TimeSeries.registerSource(...) *before* creating their first chart, and these
// used to only exist once an instance had been constructed.
TimeSeries.registerRenderer = registerRenderer;
TimeSeries.registerSource = registerSource;
TimeSeries.seriesColor = seriesColor;
// Exposed so an overlay can reproduce exactly what a renderer painted for a
// series, plot.series_colors overrides included.
TimeSeries.resolveColor = resolveColor;
// Exposed for third-party ladder renderers: ladderPairs so they read a
// percentiles array the way the built-in four do, isBandedType so a consumer
// can ask whether a type stores arrays (which the core branches on).
TimeSeries.ladderPairs = ladderPairs;
TimeSeries.isBandedType = isBandedType;
// The same question for the other axis-shaping declaration: does this type sum
// its series per slot? Both are registry facts, so both are askable.
TimeSeries.isStackedType = isStackedType;
// …and the third: does it draw a running total? waterfallLevels is exposed with
// it so a consumer can reproduce the levels the renderer and the axis agree on.
TimeSeries.isCumulativeType = isCumulativeType;
TimeSeries.waterfallLevels = waterfallLevels;
// …and the fourth: does it put its series on a categorical y-axis?
TimeSeries.isLanedType = isLanedType;
TimeSeries.attachTooltip = attachTooltip;
TimeSeries.attachLegend = attachLegend;
TimeSeries.lttb = lttb;
TimeSeries.rollupBinned = rollupBinned;
TimeSeries.siFormat = siFormat;
TimeSeries.VERSION = VERSION;
TimeSeries.BUILD = BUILD;

// ── Named colour themes ───────────────────────────────────────────────────────
// Each theme is a complete colors object suitable for new TimeSeries({ colors: … })
// or ts.setColors(TimeSeries.themes.dark).

TimeSeries.themes = {

  // ── Default (light blue) ─────────────────────────────────────────────────
  // Not a copy of the built-in defaults — literally the same object.
  light: DEFAULT_COLORS,

  // ── Dark ─────────────────────────────────────────────────────────────────
  dark: {
    frameBg:     '#1a1f2e',
    text:        '#c8d8e8',
    plotBg:      '#0f1420',
    gridLine:    'rgba(150,165,190,0.22)',
    gridLineY:   'rgba(150,165,190,0.32)',
    weekNumber:  '#4a5a6a',
    versionMark: '#6aabdf',
    nowLine:     'rgba(255,90,90,0.75)',
    future:      'rgba(0,0,0,0.38)',
    stripMs:     ['rgba(35,42,60,0.60)', 'rgba(50,62,88,0.60)'],
    stripSecond: ['rgba(60,58,25,0.55)', 'rgba(82,78,20,0.55)'],
    stripMinute: ['rgba(22,52,28,0.55)', 'rgba(22,72,32,0.55)'],
    stripHour:   ['rgba(24,28,62,0.55)', 'rgba(24,28,85,0.55)'],
    dayDefault:  'rgba(55,68,92,0.42)',
    dayWeekend:  'rgba(120,38,38,0.48)',
    dayOdd:      'rgba(45,52,70,0.35)',
    yearOdd:     'rgba(255,255,255,0.04)',
    yearEven:    'rgba(90,115,150,0.09)',
    monthOdd:    'rgba(42,88,145,0.48)',
    monthEven:   'rgba(55,68,92,0.38)',
    tooltipBg:     'rgba(30,30,30,0.92)',
    tooltipBorder: '#555',
    tooltipShadow: 'rgba(0,0,0,0.4)',
    tooltipText:   '#ddd',
    tooltipTitle:  '#ccc',
    tooltipMuted:  '#888',
    legendBg:      'rgba(30,30,30,0.92)',
    legendBorder:  '#555',
    legendShadow:  'rgba(0,0,0,0.4)',
    legendText:    '#ddd',
    legendTitle:   '#ccc',
    legendMuted:   '#888',
    legendHover:   'rgba(255,255,255,0.10)',
    selection:   '#7cb8ff',
    hoverLine:   'rgba(180,200,230,0.45)',
  },

  // ── High contrast (WCAG-friendly) ────────────────────────────────────────
  highContrast: {
    frameBg:     '#ffffff',
    text:        '#000000',
    plotBg:      '#ffffff',
    gridLine:    'rgba(0,0,0,0.50)',
    gridLineY:   'rgba(0,0,0,0.62)',
    weekNumber:  '#333333',
    versionMark: '#0050c8',
    nowLine:     'rgba(200,0,0,0.92)',
    future:      'rgba(80,80,80,0.28)',
    stripMs:     ['rgba(215,215,215,0.75)', 'rgba(160,160,160,0.75)'],
    stripSecond: ['rgba(255,255,170,0.85)', 'rgba(255,240,100,0.85)'],
    stripMinute: ['rgba(170,255,170,0.85)', 'rgba(90,230,90,0.85)'],
    stripHour:   ['rgba(170,170,255,0.85)', 'rgba(90,90,230,0.85)'],
    dayDefault:  'rgba(140,140,140,0.52)',
    dayWeekend:  'rgba(255,80,80,0.55)',
    dayOdd:      'rgba(180,180,180,0.45)',
    yearOdd:     'rgba(255,255,255,0.55)',
    yearEven:    'rgba(195,195,195,0.55)',
    monthOdd:    'rgba(0,80,200,0.65)',
    monthEven:   'rgba(195,195,195,0.55)',
    tooltipBg:     '#ffffff',
    tooltipBorder: '#000000',
    tooltipShadow: 'rgba(0,0,0,0.45)',
    tooltipText:   '#000000',
    tooltipTitle:  '#000000',
    tooltipMuted:  '#333333',
    legendBg:      '#ffffff',
    legendBorder:  '#000000',
    legendShadow:  'rgba(0,0,0,0.45)',
    legendText:    '#000000',
    legendTitle:   '#000000',
    legendMuted:   '#333333',
    legendHover:   '#eeeeee',
    selection:   '#0050c8',
    hoverLine:   'rgba(0,0,0,0.65)',
  },

  // ── Warm (amber / sepia) ─────────────────────────────────────────────────
  warm: {
    frameBg:     '#fdf6ec',
    text:        '#3d2200',
    plotBg:      '#fffef8',
    gridLine:    'rgba(140,90,30,0.28)',
    gridLineY:   'rgba(140,90,30,0.42)',
    weekNumber:  '#b08040',
    versionMark: '#a05a10',
    nowLine:     'rgba(200,50,0,0.72)',
    future:      'rgba(180,140,90,0.25)',
    stripMs:     ['rgba(255,242,215,0.58)', 'rgba(242,215,168,0.58)'],
    stripSecond: ['rgba(255,255,195,0.58)', 'rgba(255,242,140,0.58)'],
    stripMinute: ['rgba(215,252,205,0.58)', 'rgba(185,238,168,0.58)'],
    stripHour:   ['rgba(215,210,255,0.58)', 'rgba(188,180,242,0.58)'],
    dayDefault:  'rgba(195,162,118,0.42)',
    dayWeekend:  'rgba(255,148,105,0.52)',
    dayOdd:      'rgba(222,192,148,0.38)',
    yearOdd:     'rgba(255,248,232,0.52)',
    yearEven:    'rgba(238,220,192,0.52)',
    monthOdd:    'rgba(175,105,32,0.48)',
    monthEven:   'rgba(238,218,185,0.48)',
    tooltipBg:     'rgba(253,246,236,0.94)',
    tooltipBorder: '#d8bc93',
    tooltipShadow: 'rgba(120,80,30,0.22)',
    tooltipText:   '#3d2200',
    tooltipTitle:  '#7a4b12',
    tooltipMuted:  '#b08040',
    legendBg:      'rgba(253,246,236,0.94)',
    legendBorder:  '#d8bc93',
    legendShadow:  'rgba(120,80,30,0.22)',
    legendText:    '#3d2200',
    legendTitle:   '#7a4b12',
    legendMuted:   '#b08040',
    legendHover:   'rgba(160,110,60,0.12)',
    selection:   '#a05a10',
    hoverLine:   'rgba(90,55,15,0.45)',
  },
};
