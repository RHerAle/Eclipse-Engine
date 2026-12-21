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
 * the tile timer and the Overpass timer removed (checks 3 and 4), the
 * query's referrer policy removed (check 5), and the remark ignored (check
 * 6) or every answer taken as an error (check 5). Check 7 fails against the
 * walls as they were, all at the distance of their nearer end and a whole
 * step wider on either side.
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

  // 4. Overpass, the same: a query nobody answers is given up on.
  global.fetch = (url, o) => new Promise((res, rej) => {
    if (o && o.signal) o.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  const t4 = seq;
  const q4 = Terrain.buildings(...BULNES, 400);
  const w4 = since(t4);
  ok(w4.length === 1 && w4[0].ms <= 30000, `the Overpass query is on a clock of 30 s or less (${w4.map(w => w.ms)})`);
  w4.forEach(w => w.f());
  ok((await settled(q4)).startsWith('rejected'), 'an Overpass query that never answers fails when its time is up');

  // 5. The query goes out with the site's address as its Referer: without
  //    one the server answers 406, which a browser sees as no answer at all.
  //    An answer with nothing wrong in it is still an answer.
  let sent;
  global.fetch = (url, o) => { sent = o; return Promise.resolve({ ok: true, json: async () => ({ elements: [] }) }); };
  const q5 = Terrain.buildings(...BULNES, 400);
  ok(sent && sent.referrerPolicy === 'origin', `the Overpass query sends the site's address as its Referer (${sent && sent.referrerPolicy})`);
  ok((await settled(q5)) === 'resolved', 'an Overpass answer with no error in it is taken');

  // 6. A query that ran out of time comes back 200 with no buildings and a
  //    remark saying so, and that is a failure, not "none mapped here".
  global.fetch = () => Promise.resolve({ ok: true, json: async () => ({ elements: [],
    remark: 'runtime error: Query timed out in "query" at line 1 after 26 seconds.' }) });
  ok((await settled(Terrain.buildings(...BULNES, 400))).startsWith('rejected'),
     'an Overpass answer that ran out of time fails, instead of reading as no buildings');

  // 7. A wall is as high at each azimuth as it looks there. The reference is
  //    the ray from the observer against the wall's own two ends, in metres
  //    east and north; the walls are 15 m high.
  const M = Math.cos(BULNES[0] * Math.PI / 180) * 111319.5;
  for (const [what, a, b] of [['a facade seen broadside', [-60, 20], [60, 20]],
                              ['a wall running away at a slant', [4, 30], [250, 260]],
                              ['the same wall, listed from its far end', [250, 260], [4, 30]],
                              ['a wall across north', [-30, 40], [90, 45]]]) {
    global.fetch = () => Promise.resolve({ ok: true, json: async () => ({ elements: [{ tags: { height: '15' },
      geometry: [a, b].map(([e, n]) => ({ lat: BULNES[0] + n / 111132.9, lon: BULNES[1] + e / M })) }] }) });
    const flat = { step: 1, prof: Array.from({ length: 360 }, (_, az) => ({ az, alt: 0, distM: 0 })) };
    const { prof } = Terrain.withBuildings(flat, await Terrain.buildings(...BULNES, 400));
    let worst = 0, seen = 0, stray = 0;
    const cross = (p, q) => p[0] * q[1] - p[1] * q[0];
    const run = [b[0] - a[0], b[1] - a[1]];
    const ends = [a, b].map(([e, n]) => Math.atan2(e, n) * 180 / Math.PI);
    for (const p of prof) {
      const dir = [Math.sin(p.az * Math.PI / 180), Math.cos(p.az * Math.PI / 180)];
      const d = cross(a, run) / cross(dir, run), at = cross(a, dir) / cross(dir, run);
      if (d > 0 && at >= 0 && at <= 1) {
        seen++;
        worst = Math.max(worst, Math.abs(p.alt - Math.atan2(15, d) * 180 / Math.PI));
      } else if (p.building && Math.min(...ends.map(e => Math.abs(((p.az - e + 540) % 360) - 180))) > 0.5) stray++;
    }
    ok(seen > 20 && worst < 0.05, `${what} is as high as it looks at each of ${seen} azimuths (off by ${worst.toFixed(2)} degrees at worst)`);
    ok(stray === 0, `${what} hides nothing more than half a step past its ends (${stray} azimuths)`);
  }
  //    One thinner than the sampling still shows, at the nearest sample and at
  //    the distance of its nearer end; so does one seen end on.
  for (const [what, az1] of [['thinner than a step', 10.4], ['seen end on', 10.2]]) {
    const { prof } = Terrain.withBuildings({ step: 1, prof: [9, 10, 11].map(az => ({ az, alt: 0 })) },
      { walls: [{ az0: 10.2, az1, dist0: 50, dist1: 200, heightM: 15 }] });
    ok(prof.map(p => !!p.building).join() === 'false,true,false' && Math.abs(prof[1].distM - 50) < 1e-6,
       `a wall ${what} shows at the nearest sample, 50 m off (${prof.map(p => p.distM)})`);
  }

  console.log(fails ? `terrain.test.js: ${fails} FAILURES`
    : 'terrain.js OK: a tile that fails or never answers fails the query, and is asked for again');
  process.exit(fails ? 1 : 0);
})();
