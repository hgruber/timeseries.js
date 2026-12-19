// The optional dashed vertical guide line drawn at the hovered x-axis section.
// It sits at the centre of the hovered bin (or the point's x for point plots),
// is on by default, can be switched off by option or at runtime, and never
// leaks its dash pattern into other canvas strokes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM, makeCanvas, setView } from './helpers/dom.mjs';

installDOM();

const { default: TimeSeries } = await import('../src/timeseries.js');

const start = Math.floor(Date.UTC(2026, 0, 5, 8) / 1000);
const INTERVAL = 3600;
const COUNT = 12;

function freshBars() {
  const data = {};
  for (let i = 0; i < COUNT; i++) data[i] = { s1: 10 + i, s2: 5 };
  return {
    'source-type': 'artificial',
    name: 'test', type: 'multibar',
    interval_start: start, interval: INTERVAL, count: COUNT,
    min: 0, max: 27, data,
  };
}

// A context that records every stroke with the dash pattern and style in force,
// and honours save()/restore() for the dash state like a real canvas.
function recordingContext() {
  const state = {};
  const stack = [];
  const strokes = [];
  let dash = [];
  let path = [];
  const c = new Proxy(state, {
    get(_t, k) {
      if (k === 'measureText')
        return s => ({ width: 8 * String(s).length, actualBoundingBoxAscent: 9 });
      if (k === 'createLinearGradient') return () => ({ addColorStop() {} });
      if (k === 'setLineDash') return arr => { dash = Array.from(arr); };
      if (k === 'beginPath') return () => { path = []; };
      if (k === 'moveTo') return (x, y) => path.push({ op: 'moveTo', x, y });
      if (k === 'lineTo') return (x, y) => path.push({ op: 'lineTo', x, y });
      if (k === 'stroke') return () => strokes.push({
        style: state.strokeStyle, lineWidth: state.lineWidth,
        dash: dash.slice(), path: path.slice(),
      });
      if (k === 'save') return () => stack.push({
        dash: dash.slice(), lineWidth: state.lineWidth,
        strokeStyle: state.strokeStyle,
      });
      if (k === 'restore') return () => {
        const s = stack.pop();
        if (!s) return;
        dash = s.dash; state.lineWidth = s.lineWidth; state.strokeStyle = s.strokeStyle;
      };
      if (k in state) return state[k];
      return () => {};
    },
    set(_t, k, v) { state[k] = v; return true; },
  });
  return { c, strokes, get dash() { return dash; } };
}

function freshLines(step) {
  const data = {};
  for (let i = 0; i < COUNT; i++) data[i] = { s1: 40, s2: 20 };
  const p = {
    'source-type': 'artificial',
    name: 'test', type: 'multiline',
    interval_start: start, interval: INTERVAL, count: COUNT,
    min: 0, max: 40, data,
  };
  if (step) p.step = step;
  return p;
}

let nextId = 0;
async function build(opts, sources) {
  const id = 'hoverline-' + (nextId++);
  const canvas = makeCanvas(id);
  const rec = recordingContext();
  canvas.getContext = () => rec.c;
  const ts = new TimeSeries(Object.assign(
    { canvas: id, sources: sources || [freshBars()], initialView: null },
    opts || {}));
  await setView(ts, start * 1000, (start + COUNT * INTERVAL) * 1000);
  return { ts, canvas, rec };
}

function xOf(ts) {
  const area = ts.getPlotArea(), vp = ts.getViewport();
  return ms => ((ms - vp.tmin) / (vp.tmax - vp.tmin)) * area.plotWidth + area.margin.left;
}

function hoverBar(ts, canvas) {
  const area = ts.getPlotArea();
  canvas.onmousemove({
    clientX: xOf(ts)((start + 5 * INTERVAL + 1800) * 1000),
    clientY: area.margin.top + area.plotHeight - 5,
  });
}

const guides = (rec, ts) => rec.strokes.filter(
  s => s.style === ts.getColors().hoverLine);

test('hovering a bar draws a subtle dashed vertical guide at the bin centre', async () => {
  const { ts, canvas, rec } = await build();
  const area = ts.getPlotArea();
  assert.equal(ts.getHoverLine(), true, 'on by default');
  rec.strokes.length = 0;

  hoverBar(ts, canvas);

  const g = guides(rec, ts);
  assert.equal(g.length, 1, 'one guide stroke per hover redraw');
  const expectedX = xOf(ts)((start + 5 * INTERVAL + INTERVAL / 2) * 1000);
  assert.ok(Math.abs(g[0].path[0].x - expectedX) < 0.01,
    `guide at slot centre ${expectedX}, got ${g[0].path[0].x}`);
  assert.equal(g[0].path[0].y, area.margin.top);
  assert.equal(g[0].path[1].y, area.margin.top + area.plotHeight);
  assert.equal(g[0].lineWidth, 1);
  assert.deepEqual(g[0].dash, [4, 4]);
  assert.deepEqual(rec.dash, [], 'dash pattern restored after the guide');
});

test('hoverLine: false suppresses the guide', async () => {
  const { ts, canvas, rec } = await build({ hoverLine: false });
  assert.equal(ts.getHoverLine(), false);
  rec.strokes.length = 0;
  hoverBar(ts, canvas);
  assert.equal(guides(rec, ts).length, 0);
});

test('setHoverLine toggles the guide at runtime', async () => {
  const { ts, canvas, rec } = await build();
  hoverBar(ts, canvas);
  assert.equal(guides(rec, ts).length, 1, 'precondition: guide shown');

  rec.strokes.length = 0;
  ts.setHoverLine(false);
  assert.equal(ts.getHoverLine(), false);
  assert.equal(guides(rec, ts).length, 0, 'off repaints without the guide');

  ts.setHoverLine(true);
  assert.equal(ts.getHoverLine(), true);
  rec.strokes.length = 0;
  hoverBar(ts, canvas);
  assert.equal(guides(rec, ts).length, 1, 'on shows it again on the next hover');
});

test('leaving the canvas clears the guide', async () => {
  const { ts, canvas, rec } = await build();
  hoverBar(ts, canvas);
  assert.equal(guides(rec, ts).length, 1, 'precondition: guide shown');

  rec.strokes.length = 0;
  canvas.onmouseleave();
  assert.equal(guides(rec, ts).length, 0);
});

test('a miss clears the guide', async () => {
  const { ts, canvas, rec } = await build();
  hoverBar(ts, canvas);
  assert.equal(guides(rec, ts).length, 1, 'precondition: guide shown');

  const area = ts.getPlotArea();
  rec.strokes.length = 0;
  canvas.onmousemove({
    clientX: xOf(ts)((start + 5 * INTERVAL + 1800) * 1000),
    clientY: area.margin.top + 2,
  });
  assert.equal(guides(rec, ts).length, 0, 'empty space above the bars hides it');
});

test('the guide sits at the measured vertex for multiline and mid-bin for steps', async () => {
  // Pointer inside slot 5 (80% across) — the guide does not follow the pointer.
  for (const step of [null, 'after']) {
    const { ts, canvas, rec } = await build(undefined, [freshLines(step)]);
    const area = ts.getPlotArea();
    const vp = ts.getViewport();
    const px = ((start + 5 * INTERVAL + INTERVAL * 0.8) * 1000 - vp.tmin)
      / (vp.tmax - vp.tmin) * area.plotWidth + area.margin.left;
    rec.strokes.length = 0;
    canvas.onmousemove({ clientX: px, clientY: area.margin.top + area.plotHeight - 5 });

    const g = guides(rec, ts);
    assert.equal(g.length, 1, `${step || 'plain'}: guide missing`);
    const expected = xOf(ts)(step
      ? (start + 5 * INTERVAL + INTERVAL / 2) * 1000
      : (start + 5 * INTERVAL) * 1000);
    assert.ok(Math.abs(g[0].path[0].x - expected) < 0.01,
      `${step || 'plain'}: guide at ${g[0].path[0].x}, expected ${expected}`);
  }
});
