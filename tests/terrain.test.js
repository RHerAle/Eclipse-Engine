/*
 * Eclipse-Engine — © 2026 eclipseradar.com — SPDX-License-Identifier: AGPL-3.0-only
 *
 * The terrain module where it meets the network, which is where it failed:
 * the skyline arithmetic is plain, and the answer "0 m, in view" under a
 * ridge 923 m up came from a tile that never arrived being read as sea level,
 * kept in the cache, and read that way again for the rest of the visit. There
 * is no browser here, so the image loader and the clock are stand-ins: every
 * tile answers only when the test says so, and thirty seconds pass when the
 * test fires the timer.
 *
 * Each check was run against the defect it exists for: a failed tile resolved
 * to null again (check 1 fails), the cache left holding the failure (check 2),
 * the tile timer and the buildings timer removed (checks 3 and 4), every tile
 * without buildings taken as an error (check 5), an error page, half a tile
 * or an error status taken as an answer (check 6), and, in checks 7 and 8, a 5 taken as a height,
 * both tiles counting the building they share, the cut at a tile's margin
 * kept as a wall, every outline kept or every outline dropped, north and
 * south swapped, the courtyard dropped, and the distance taken to a corner.
 */
'use strict';
let fails = 0;
const ok = (cond, msg) => { if (!cond) { console.log('FAIL ' + msg); fails++; } };

// Terrarium packs metres as R*256 + G + B/256 - 32768: 923 m is (131, 155, 0).
const PX = new Uint8ClampedArray(256 * 256 * 4);
for (let i = 0; i < PX.length; i += 4) { PX[i] = 131; PX[i + 1] = 155; PX[i + 3] = 255; }
const asked = [];                                   // every image asked for
global.Image = class { set src(u) { if (u) { this.url = u; asked.push(this); } } };
global.document = { createElement: () => ({
  getContext: () => ({ drawImage() {}, getImageData: () => ({ data: PX }) }) }) };
let seq = 0;
const timers = new Map();
global.setTimeout = (f, ms) => { timers.set(++seq, { f, ms }); return seq; };
global.clearTimeout = id => timers.delete(id);
const since = n => [...timers].filter(([id]) => id > n).map(([, v]) => v);
// What a promise has done once everything already queued has run.
const settled = async p => {
  let s = 'pending';
  p.then(() => { s = 'resolved'; }, e => { s = 'rejected: ' + e.message; });
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  return s;
};

const Terrain = require('../js/terrain.js');
const BULNES = [43.238, -4.818], ARC = { azFrom: 260, azTo: 300 };

(async () => {
  // 1. One tile of the block fails and the others arrive: the query fails.
  let n = asked.length;
  const q1 = Terrain.horizon(...BULNES, ARC);
  const block = asked.slice(n);
  ok(block.length >= 4, `the query asks for a block of tiles (${block.length})`);
  block.forEach((img, i) => (i ? img.onload() : img.onerror()));
  const s1 = await settled(q1);
  ok(s1.startsWith('rejected'), 'a tile that fails fails the query, instead of reading as sea level: ' + s1);

  // 2. And the failure is not kept. Asked again, the failed tile is fetched
  //    again, and only that one: the tiles that arrived are still in hand.
  n = asked.length;
  const q2 = Terrain.horizon(...BULNES, ARC);
  const again = asked.slice(n);
  ok(again.length === 1 && again[0].url === block[0].url,
     `only the failed tile is asked for again (${again.map(i => i.url).join(' ') || 'none'})`);
  again.forEach(img => img.onload());
  const s2 = await settled(q2);
  ok(s2 === 'resolved', 'with that tile back the query answers: ' + s2);
  if (s2 === 'resolved') {
    const hz = await q2;
    ok(Math.abs(hz.elevM - 923) < 0.5, `and the ground is the model's, not sea level (${hz.elevM} m)`);
  }

  // 3. A tile that never answers ends the query when its time is up, and the
  //    time is the stated one. Somewhere else, so nothing is cached.
  n = asked.length;
  const t3 = seq;
  const q3 = Terrain.horizon(27.99, 86.93, {});
  const out = asked.slice(n);
  out.slice(1).forEach(img => img.onload());          // all but one arrive
  const waits = since(t3);
  ok(waits.length === 1 && waits[0].ms <= 30000,
     `the one tile still out is on a clock of 30 s or less (${waits.map(w => w.ms)})`);
  waits.forEach(w => w.f());
  ok((await settled(q3)).startsWith('rejected'), 'a tile that never answers fails the query when its time is up');

  // 4. The buildings, the same: a service that does not answer is given up on.
  global.fetch = (url, o) => new Promise((res, rej) => {
    if (o && o.signal) o.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  const t4 = seq;
  const q4 = Terrain.buildings(...BULNES, 400);
  const w4 = since(t4);
  ok(w4.length === 1 && w4[0].ms <= 30000, `the buildings are on a clock of 30 s or less (${w4.map(w => w.ms)})`);
  w4.forEach(w => w.f());
  ok((await settled(q4)).startsWith('rejected'), 'a buildings query that never answers fails when its time is up');

  // 5. What leaves the machine is the tile and nothing finer: the address of
  //    the current tiles, then the ones the circle touches. The service
  //    answers a tile with nothing in it with no bytes, and that is an answer.
  let sent = [];
  const serve = tiles => async url => {
    sent.push(url);
    const id = url.split('/').slice(-3).join('/'), b = Uint8Array.from(tiles[id] || []);
    return { ok: true, json: async () => ({ tiles: ['https://tiles.test/build/{z}/{x}/{y}'] }), arrayBuffer: async () => b.buffer };
  };
  // A made-up point near the right-hand edge of tile 8000/6100, at (4000,
  // 2000) of its 4096 units; a unit is some 45 cm of ground there.
  const X = 8000, Y = 6100, N = 2 ** 14;
  const place = (x, y) => [Math.atan(Math.sinh(Math.PI * (1 - 2 * (Y + y / 4096) / N))) * 180 / Math.PI,
                           (X + x / 4096) / N * 360 - 180];
  const HERE = place(4000, 2000), UNIT = 40075016.7 / N / 4096 * Math.cos(HERE[0] * Math.PI / 180);
  const A = `14/${X}/${Y}`, B = `14/${X + 1}/${Y}`;
  global.fetch = serve({});
  const q5 = Terrain.buildings(...HERE, 400);
  ok((await settled(q5)) === 'resolved' && (await q5).total === 0, 'tiles with nothing in them are an answer: no buildings');
  ok(sent.length === 3 && sent.slice(1).every(u => u.endsWith(A) || u.endsWith(B)),
     `only the two tiles within 400 m are asked for, by number (${sent.join(' ')})`);

  // The encoder the checks below need, after the Mapbox Vector Tile 2.1
  // specification. A feature is { h, byParts, rings }.
  const vi = n => (n > 127 ? [n & 127 | 128, ...vi(Math.floor(n / 128))] : [n]);
  const sub = (f, b) => [...vi(f * 8 + 2), ...vi(b.length), ...b];
  const zz = n => vi(n < 0 ? -2 * n - 1 : 2 * n);
  const tile = feats => {
    const values = [];
    const body = feats.flatMap(({ h, byParts, rings }) => {
      const tags = [0, values.push([6 * 8, ...zz(h)]) - 1];
      if (byParts) tags.push(1, values.push([7 * 8, 1]) - 1);
      let x = 0, y = 0;
      const go = ([u, v]) => { const d = [...zz(u - x), ...zz(v - y)]; x = u; y = v; return d; };
      const geom = rings.flatMap(g => [9, ...go(g[0]), ...vi((g.length - 1) * 8 + 2), ...g.slice(1).flatMap(go), 15]);
      return sub(2, [...sub(2, tags.flatMap(vi)), 3 * 8, 3, ...sub(4, geom)]);
    });
    return sub(3, [...sub(1, Buffer.from('building')), ...body,
      ...['render_height', 'hide_3d'].flatMap(k => sub(3, Buffer.from(k))),
      ...values.flatMap(v => sub(4, v)), 5 * 8, ...vi(4096), 15 * 8, 2]);
  };
  // Outer rings go clockwise on the screen, courtyards the other way.
  const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const yard = (...q) => box(...q).reverse();

  // 6. Something that is not a tile, or half of one, is a failure and not
  //    "none mapped here", whatever the status it came with.
  const whole = tile([{ h: 20, rings: [box(3900, 1800, 3950, 1900)] }]);
  for (const [what, bytes] of [['an error page', Buffer.from('<!DOCTYPE html><html><body>502</body></html>')],
                               ['a tile cut short', whole.slice(0, -40)]]) {
    global.fetch = serve({ [A]: bytes });
    ok((await settled(Terrain.buildings(...HERE, 400))).startsWith('rejected'), what + ' fails, instead of reading as no buildings');
  }
  const answer = serve({ [A]: whole });
  global.fetch = async url => Object.assign(await answer(url), { ok: false, status: 502 });
  ok((await settled(Terrain.buildings(...HERE, 400))).startsWith('rejected'), 'and so does an error status');

  // 7. What is counted and what stands in the way.
  const look = async (tiles, at) => { global.fetch = serve(tiles); return Terrain.buildings(...(at || HERE), 400); };
  const heights = b => b.walls.map(w => w.heightM).sort((p, q) => p - q).join();

  let b = await look({ [A]: whole });
  // The box is north-west: x 50 to 100 units west, y 100 to 200 north.
  const wall = b.walls.reduce((p, q) => (q.distM < p.distM ? q : p));
  ok(b.total === 1 && b.withHeight === 1 && b.walls.length === 4, `one building, with a height and four walls (${b.total}, ${b.withHeight}, ${b.walls.length})`);
  ok(Math.abs(wall.distM / UNIT - Math.hypot(50, 100)) < 1, `at its distance (${wall.distM / UNIT} units)`);
  ok(b.walls.every(w => w.az0 > 300 && w.az0 < 360), `and to the north-west (${b.walls.map(w => w.az0.toFixed(0))})`);
  ok(Math.abs(wall.alt - Math.atan2(20, wall.distM) * 180 / Math.PI) < 0.01, 'as high as 20 m look from there');

  b = await look({ [A]: tile([{ h: 5, rings: [box(3900, 1800, 3950, 1900)] }, { h: 4, rings: [box(3800, 1800, 3850, 1900)] },
                              { h: 30, rings: [box(3000, 1800, 3050, 1900)] }]) });
  ok(b.total === 2 && b.withHeight === 1 && heights(b) === '4,4,4,4',
     `5 is the height of a building without one, and 425 m is out of reach (${b.total}, ${b.withHeight}, ${heights(b)})`);

  // 380 m off at the middle of its long wall and 465 m at the corners.
  b = await look({ [A]: tile([{ h: 9, rings: [box(3140, 1400, 3150, 2600)] }]) });
  ok(b.total === 1, `the distance is to the wall, not to its corners (${b.total})`);

  // Across the edge of the two tiles, each with its 64 units of margin: from
  // 3996 to 4296 of the first, which is -100 to 200 of the second.
  b = await look({ [A]: tile([{ h: 12, rings: [box(3996, 1800, 4160, 1900)] }]),
                   [B]: tile([{ h: 12, rings: [box(-64, 1800, 200, 1900)] }]) });
  ok(b.total === 1 && b.withHeight === 1, `a building in two tiles counts once (${b.total})`);
  ok(b.walls.length === 6, `its two long walls are cut at the edge, and nothing else is a wall (${b.walls.length} of 6)`);

  // An outline gives way to its parts when one of them reaches its height,
  // and stands when none does.
  const outline = { h: 30, byParts: true, rings: [box(3800, 1800, 3950, 1900), yard(3850, 1840, 3900, 1860)] };
  b = await look({ [A]: tile([outline, { h: 8, rings: [box(3800, 1800, 3950, 1900)] }, { h: 30, rings: [box(3800, 1800, 3830, 1830)] }]) });
  ok(b.total === 2 && heights(b) === '8,8,8,8,30,30,30,30', `the parts stand in for the outline, courtyard and all (${b.total}, ${heights(b)})`);
  b = await look({ [A]: tile([outline, { h: 5, rings: [box(3800, 1800, 3950, 1900)] }]) });
  ok(heights(b) === Array(8).fill(30).join(), `the outline stands when its parts declare nothing (${heights(b)})`);

  // 8. From inside a courtyard, the walls in front are the courtyard's.
  b = await look({ [A]: tile([{ h: 15, rings: [box(3800, 1800, 4000, 2000), yard(3880, 1880, 3920, 1920)] }]) }, place(3900, 1900));
  ok(b.total === 1 && b.walls.length === 8, `a courtyard is part of its building (${b.total}, ${b.walls.length} walls)`);
  ok(Math.abs(Math.min(...b.walls.map(w => w.distM)) / UNIT - Math.hypot(20, 20)) < 1, 'and its walls are the near ones');

  console.log(fails ? `terrain.test.js: ${fails} FAILURES`
    : 'terrain.js OK: what fails or never answers fails the query, and the buildings are read whole');
  process.exit(fails ? 1 : 0);
})();
