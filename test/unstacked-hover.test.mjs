// Hover on the un-stacked scalar renderers — multiline (and its multistep
// spelling) and multipoint. These draw each series at its own value, so the
// stacked-bar hit arithmetic used to misattribute the pointer to the wrong
// series (or miss the line completely). The tooltip also lists every visible
// series at the hovered slot for a multiline block.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM, makeCanvas, setView, sleep } from './helpers/dom.mjs';

installDOM();

const { default: TimeSeries } = await import('../src/timeseries.js');

const START = Math.floor(Date.UTC(2026, 0, 5, 8) / 1000);
const INTERVAL = 3600;
const COUNT = 6;

function source(type, extra) {
  const data = {};
  for (let i = 0; i < COUNT; i++) data[i] = { a: 40, b: 20, c: 60 };
  return Object.assign({
    'source-type': 'artificial', name: 'hover', type,
    interval_start: START, interval: INTERVAL, count: COUNT,
    interval_end: START + COUNT * INTERVAL,
    min: 0, max: 60, data,
  }, extra);
}

let nextId = 0;
async function build(sources, opts) {
  const id = 'unstacked-' + (nextId++);
  makeCanvas(id);
  const ts = new TimeSeries(Object.assign(
    { canvas: id, sources, initialView: null }, opts || {}));
  await setView(ts, START * 1000, (START + COUNT * INTERVAL) * 1000);
  return ts;
}

function probe(ts) {
  const area = ts.getPlotArea(), vp = ts.getViewport(), vr = ts.getValueRange();
  return {
    area, vp, vr,
    xMs: ms => ((ms - vp.tmin) / (vp.tmax - vp.tmin)) * area.plotWidth + area.margin.left,
    y: v => area.margin.top + area.plotHeight * (vr.ymax - v) / (vr.ymax - vr.ymin),
  };
}

function hit(ts) {
  let got = null;
  ts.onHoverDataCallback((plot, n, key, value, clamped) => {
    got = plot ? { plot, n, key, value, clamped } : null;
  });
  return {
    probe: (x, y) => {
      got = 'unset';
      ts.getCanvas().onmousemove({ clientX: x, clientY: y });
      return got === 'unset' ? null : got;
    },
    get: () => got,
  };
}

test('multiline hit-tests each series at its own line, not as a stack', async () => {
  const ts = await build([source('multiline')], { hoverLine: false });
  const p = probe(ts), h = hit(ts);
  // Hover in the middle of slot 2 at the height of each line.
  const ms = (START + 2 * INTERVAL + INTERVAL / 2) * 1000;
  const x = p.xMs(ms);

  let got = h.probe(x, p.y(20));
  assert.ok(got && got.plot, 'line b must be hittable');
  assert.equal(got.key, 'b');
  assert.equal(got.value, 20);
  assert.equal(got.n, 2);

  got = h.probe(x, p.y(40));
  assert.ok(got && got.plot, 'line a must be hittable');
  assert.equal(got.key, 'a');
  assert.equal(got.value, 40);

  // Far away from both lines is a miss (the old stack arithmetic hit a from
  // the zero line all the way up to 40).
  assert.equal(h.probe(x, p.y(30)), null);
});

test('multiline hit-tests the interpolated segment between two slots', async () => {
  const data = {};
  for (let i = 0; i < COUNT; i++) data[i] = { a: 20 + i * 10 };
  const ts = await build([source('multiline', { data, min: 20, max: 70 })],
    { hoverLine: false });
  const p = probe(ts), h = hit(ts);
  // Midpoint of slot 2: the line runs from a=40 at x2 to a=50 at x3 → 45.
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);
  const got = h.probe(x, p.y(45));
  assert.ok(got && got.plot, 'interpolated line must be hittable');
  assert.equal(got.key, 'a');
  assert.equal(got.value, 40, 'slot 2 is the section under the pointer');
  assert.equal(got.n, 2);

  // The old height of slot 2's left vertex is not the line's height there.
  assert.equal(h.probe(x, p.y(36)), null);
});

test("multistep's step: 'after' holds the slot value across the whole bin", async () => {
  const data = {};
  for (let i = 0; i < COUNT; i++) data[i] = { a: 20 + i * 10 };
  const ts = await build([source('multiline', {
    data, min: 20, max: 70, step: 'after',
  })], { hoverLine: false });
  const p = probe(ts), h = hit(ts);
  // Near the right edge of slot 2 the staircase is still at 40, not 49.
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL * 0.9) * 1000);
  let got = h.probe(x, p.y(40));
  assert.ok(got && got.plot, 'staircase segment must be hittable');
  assert.equal(got.key, 'a');
  assert.equal(got.value, 40);
  assert.equal(h.probe(x, p.y(49)), null, 'interpolated height is not drawn');
});

test('multiline honours hidden series in the hit test', async () => {
  const ts = await build([source('multiline')], { hoverLine: false });
  const p = probe(ts), h = hit(ts);
  ts.setSeriesHidden('b', true);
  ts.redraw();
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);
  assert.equal(h.probe(x, p.y(20)), null, 'hidden line must not be hittable');
  assert.equal(h.probe(x, p.y(40)).key, 'a', 'the visible line still hits');
});

test('multiline hit test follows the rate-axis _vscale', async () => {
  // count-like values scaled to a per-minute axis: raw 60 per 1h bin is drawn
  // at 1/min, so the vertical position must carry the block's _vscale too.
  const data = {};
  for (let i = 0; i < COUNT; i++) data[i] = { a: 60, b: 30 };
  const ts = await build([source('multiline', {
    data, min: 0, max: 60, extensive: true,
  })], { hoverLine: false });
  ts.setRateUnit(60);
  await sleep(50);
  const p = probe(ts), h = hit(ts);
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);
  const got = h.probe(x, p.y(0.5));
  assert.ok(got && got.plot, 'scaled line must be hittable at its drawn height');
  assert.equal(got.key, 'b');
  assert.equal(got.value, 30, 'raw value is reported, not the rate');
});

test('binned multipoint hits its markers by proximity, not a whole stack band', async () => {
  const ts = await build([source('multipoint')]);
  const p = probe(ts), h = hit(ts);
  const xMarker = p.xMs((START + 2 * INTERVAL) * 1000);
  const xCentre = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);

  let got = h.probe(xMarker, p.y(40));
  assert.ok(got && got.plot, 'marker a must be hittable');
  assert.equal(got.key, 'a');
  assert.equal(got.value, 40);
  assert.equal(got.n, 2);

  got = h.probe(xMarker, p.y(20));
  assert.ok(got && got.plot, 'marker b must be hittable');
  assert.equal(got.key, 'b');
  assert.equal(got.value, 20);

  assert.equal(h.probe(xMarker, p.y(30)), null, 'between markers is a miss');
  assert.equal(h.probe(xCentre, p.y(40)), null,
    'half a bin away from the marker is a miss');
});

test('stackarea keeps its stacked hit arithmetic', async () => {
  const data = {};
  for (let i = 0; i < COUNT; i++) data[i] = { a: 10, b: 20 };
  const ts = await build([source('stackarea', { data, min: 0, max: 30 })]);
  const p = probe(ts), h = hit(ts);
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);
  assert.equal(h.probe(x, p.y(5)).key, 'a');
  const top = h.probe(x, p.y(15));
  assert.equal(top.key, 'b');
  assert.equal(top.value, 20);
});

test('the tooltip lists every visible multiline series at the hovered slot', async () => {
  const ts = await build([source('multiline')]);
  const p = probe(ts);
  const tip = TimeSeries.attachTooltip(ts);
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);

  // Hover near line a; the hit series is highlighted as the title row and
  // every series row (title included) is ordered descending by value.
  ts.getCanvas().onmousemove({ clientX: x, clientY: p.y(40) });
  let text = tip.el.textContent;
  assert.match(text, /a/, 'hovered series');
  assert.match(text, /40/);
  assert.match(text, /b/);
  assert.match(text, /20/);
  assert.match(text, /c/);
  assert.match(text, /60/);
  const extra = tip.el.children.filter(c => c.className === 'ts-tooltip-series');
  assert.equal(extra.length, 2, 'two non-hovered series rows');
  const rowLabels = tip.el.children
    .filter(c => c.className === 'ts-tooltip-series' || c.className === 'ts-tooltip-title')
    .map(r => r.children[1].textContent);
  const rowValues = tip.el.children
    .filter(c => c.className === 'ts-tooltip-series' || c.className === 'ts-tooltip-title')
    .map(r => r.children[2].textContent);
  assert.deepEqual(rowLabels, ['c', 'a', 'b'], 'rows ordered descending by value');
  assert.deepEqual(rowValues, ['60', '40', '20']);
  assert.equal(tip.el.children[1].className, 'ts-tooltip-title',
    'the hovered series keeps its highlighted title row, sorted in place');
  assert.equal((text.match(/1h/g) || []).length, 1, 'interval printed once');
  const timeRow = tip.el.children[tip.el.children.length - 1];
  assert.match(timeRow.textContent, /1h/);

  // A hidden series is neither drawn nor listed.
  ts.setSeriesHidden('b', true);
  ts.getCanvas().onmousemove({ clientX: x, clientY: p.y(40) });
  const extra2 = tip.el.children.filter(c => c.className === 'ts-tooltip-series');
  assert.equal(extra2.length, 1);
  assert.match(tip.el.textContent, /c/);
  assert.doesNotMatch(tip.el.textContent, /\bb\b/);
  tip.destroy();
});

test('with the hover guide on, multiline hits the x-section anywhere in the plot', async () => {
  const ts = await build([source('multiline')]);
  const p = probe(ts), h = hit(ts);
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);

  // Far from every line: value 45 sits between a=40 and c=60, closer to a.
  // The nearer line still anchors the hit, at the slot under the pointer.
  let got = h.probe(x, p.y(45));
  assert.ok(got && got.plot, 'crosshair must hit anywhere in the plot');
  assert.equal(got.n, 2, 'the x-section under the pointer decides the slot');
  assert.equal(got.key, 'a');
  assert.equal(got.value, 40);

  // Below both lower lines too — the pointer y only picks the title series.
  got = h.probe(x, p.y(5));
  assert.ok(got && got.plot);
  assert.equal(got.key, 'b');
  assert.equal(got.value, 20);

  // Near the top edge, above the lines.
  got = h.probe(x, p.y(55));
  assert.ok(got && got.plot);
  assert.equal(got.key, 'c');
  assert.equal(got.value, 60);
});

test('with the hover guide off, multiline stays proximity-only and single-series', async () => {
  const ts = await build([source('multiline')], { hoverLine: false });
  const p = probe(ts), h = hit(ts);
  const tip = TimeSeries.attachTooltip(ts);
  const x = p.xMs((START + 2 * INTERVAL + INTERVAL / 2) * 1000);

  assert.equal(h.probe(x, p.y(30)), null, 'no crosshair hit between lines');
  const got = h.probe(x, p.y(40));
  assert.ok(got && got.plot, 'near the line still hits');
  assert.equal(got.key, 'a');

  const extra = tip.el.children.filter(c => c.className === 'ts-tooltip-series');
  assert.equal(extra.length, 0, 'single-series tooltip when the guide is off');
  assert.match(tip.el.textContent, /\(40 · 1h\)/,
    'the single-series title keeps its (value · interval) meta');

  // Flipping the guide on at runtime turns the crosshair on without a reload.
  ts.setHoverLine(true);
  assert.ok(h.probe(x, p.y(30)) && h.probe(x, p.y(30)).plot);
  tip.destroy();
});
