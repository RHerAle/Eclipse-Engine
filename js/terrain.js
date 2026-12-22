/*
 * Eclipse-Engine — terrain horizon
 * © 2026 eclipseradar.com
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Whether an eclipse can be seen from a place is not only a question of
 * geometry. Every other number on this page assumes sea level and an
 * astronomical horizon, and near sunrise or sunset that assumption is the
 * dominant error: a Sun at 3 degrees is behind the ridge, and the page used to
 * say it was up.
 *
 * So this module builds the real horizon: the elevation of the skyline as seen
 * from the marked point, azimuth by azimuth, from a public elevation model.
 * Two things fall out of it. The observer's own elevation, which the eclipse
 * geometry takes as a parameter and was being given as zero. And the terrain
 * horizon, which decides whether the Sun is actually in view at each contact.
 *
 * It runs in the browser. The only thing that leaves the machine is a request
 * for the elevation tiles that cover the area, which pins the visitor to a
 * tile some tens of kilometres across; nothing is computed anywhere else and
 * no coordinate is sent as a coordinate. That is still more than the rest of
 * this page does, which is why it happens on request and never on its own.
 */
const Terrain = (() => {
  'use strict';

  // Terrarium tiles: elevation in metres packed into RGB, from the Mapzen /
  // Amazon open elevation build. Public and keyless. The unpacking below is
  // their documented format.
  const TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';

  // How long any one request here is waited for: an elevation tile, or the
  // buildings, all their tiles together. One that never answered used to leave
  // the query pending for the rest of the visit, under a label saying it was
  // downloading; now it fails after this, and the caller can say so and offer
  // to ask again.
  const WAIT_MS = 30000;

  // The attribution document IS the licence: the AWS Open Data registry entry
  // for this bucket names
  // github.com/tilezen/joerd/blob/master/docs/attribution.md as the licence,
  // and that document opens with a block headed "Required attribution"
  // listing eleven statements. Four of the datasets behind it are CC BY, where
  // attribution is a condition and breach terminates the licence
  // automatically; others are OGL-UK and OGL-Canada, which also fix the words.
  //
  // So the eleven are reproduced verbatim rather than summarised. The summary
  // this file used to print named ASTER, which is not one of the sources, and
  // omitted ArcticDEM, which is -- and ArcticDEM is what serves the latitudes
  // where this project's own eclipse begins.
  const CREDIT = [
    'ArcticDEM terrain data DEM(s) were created from DigitalGlobe, Inc., imagery and funded under National Science Foundation awards 1043681, 1559691, and 1542736',
    'Australia terrain data © Commonwealth of Australia (Geoscience Australia) 2017',
    'Austria terrain data © offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich',
    'Canada terrain data contains information licensed under the Open Government Licence – Canada',
    'Europe terrain data produced using Copernicus data and information funded by the European Union - EU-DEM layers',
    'Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration',
    'Mexico terrain data source: INEGI, Continental relief, 2016',
    'New Zealand terrain data Copyright 2011 Crown copyright (c) Land Information New Zealand and the New Zealand Government (All rights reserved)',
    'Norway terrain data © Kartverket',
    'United Kingdom terrain data © Environment Agency copyright and/or database right 2015. All rights reserved',
    'United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data courtesy of the U.S. Geological Survey'
  ];

  // Curvature plus standard refraction. Light bends towards the ground, so a
  // distant ridge looks higher than plain geometry says; the classical
  // surveyor's dodge is to inflate the Earth's radius by 1/(1-k) with k = 0.13
  // and then treat the ray as straight. It is a mean value: near the ground at
  // sunset the real k swings enough to move a far skyline by a few arcminutes,
  // and that is the honest error bar on everything below.
  const R_EFF = 6371008.8 / (1 - 0.13);
  const D2R = Math.PI / 180;

  // The model carries bathymetry, not a land mask: over the sea it returns the
  // depth of the sea floor, and a point in the Arctic Ocean came back at
  // -3721 m. For a skyline the surface of the water is at zero, so anything
  // below the lowest dry land on Earth -- the Dead Sea shore, -430 m -- is
  // read as sea level. Real depressions above that keep their value.
  const SEA_FLOOR = -450;

  const tiles = new Map();
  let footprint = 0;                     // bytes fetched this session

  /* A tile that fails to load, or has not arrived after WAIT_MS, fails the
     query, and the cache forgets it so that the next query asks for it again.
     It used to resolve to nothing, which the sampler read as sea level: under
     the ridge at Bulnes, 923 m up, the page answered "0 m, in view", and went
     on answering it for the rest of the visit, because what the cache kept
     was the failure. */
  const load = (z, x, y) => {
    const key = z + '/' + x + '/' + y;
    let hit = tiles.get(key);
    if (hit) return hit;
    hit = new Promise((resolve, reject) => {
      const img = new Image();
      const timer = setTimeout(() => {
        img.onload = img.onerror = null;
        img.src = '';                      // and stop the download
        reject(new Error('elevation tile ' + key + ': no answer'));
      }, WAIT_MS);
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        clearTimeout(timer);
        try {
          const cv = document.createElement('canvas');
          cv.width = cv.height = 256;
          const g = cv.getContext('2d', { willReadFrequently: true });
          g.drawImage(img, 0, 0);
          const px = g.getImageData(0, 0, 256, 256).data;
          const out = new Float32Array(256 * 256);
          for (let i = 0, j = 0; i < out.length; i++, j += 4)
            out[i] = px[j] * 256 + px[j + 1] + px[j + 2] / 256 - 32768;
          footprint += 256 * 256 * 4;
          resolve(out);
        } catch (e) { reject(e); }
      };
      img.onerror = () => { clearTimeout(timer); reject(new Error('elevation tile ' + key + ': failed')); };
      img.src = `${TILES}/${z}/${x}/${y}.png`;
    });
    tiles.set(key, hit);
    hit.catch(() => { if (tiles.get(key) === hit) tiles.delete(key); });
    return hit;
  };

  const xOf = (lon, n) => (lon + 180) / 360 * n;
  const yOf = (lat, n) => {
    const s = Math.sin(Math.max(-85, Math.min(85, lat)) * D2R);
    return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
  };

  // One zoom level, chosen so that three tiles across cover the radius asked
  // for. Mercator tiles shrink with the cosine of the latitude, so a fixed
  // zoom would fetch nine tiles at the equator and thirty-six in Lapland.
  function zoomFor(lat, radiusM) {
    // One tile at least as wide as the radius, which makes the fetch a three
    // by three block whatever the latitude: nine tiles, about 1.3 MB. Asking
    // for a tile half that size doubles the resolution and quadruples the
    // download, and the skyline is a ridge line, not a texture.
    const want = radiusM;
    const z = Math.floor(Math.log2(40075016.7 * Math.cos(lat * D2R) / want));
    return Math.max(7, Math.min(12, z));
  }

  // Elevation sampler over a rectangle of tiles, bilinear between posts.
  // Every tile of the block has to arrive, or the query fails with it: the
  // service covers the whole Earth, sea floor included, so a tile that did not
  // load is a failure and not an ocean. Only rows past the Mercator limit,
  // which the service does not have, read as sea level.
  async function sampler(lat, lon, radiusM) {
    const z = zoomFor(lat, radiusM), n = 2 ** z;
    const mPerPx = 40075016.7 * Math.cos(lat * D2R) / (n * 256);
    // Mercator is conformal, so one tile is the same ground distance across
    // and down; erring wide only costs a fetch.
    //
    // And it has to be capped. A Mercator tile shrinks with the cosine of the
    // latitude and the zoom cannot go below the shallowest level the service
    // publishes, so near a pole one tile is a few hundred metres of ground and
    // a 25 km radius asks for ninety-five tiles across -- nine thousand
    // requests for one click. Beyond the cap the radius is what got fetched,
    // and the answer says so rather than pretending otherwise.
    const SPAN = 2;
    const rx = Math.min(radiusM / (mPerPx * 256), SPAN);
    const cx = xOf(lon, n), cy = yOf(lat, n);
    const x0 = Math.floor(cx - rx), x1 = Math.floor(cx + rx);
    const y0 = Math.floor(cy - rx), y1 = Math.floor(cy + rx);
    // How far the fetched rectangle actually reaches from the point, which is
    // the smallest distance to any of its four edges.
    const covered = 256 * mPerPx * Math.min(cx - x0, x1 + 1 - cx, cy - y0, y1 + 1 - cy);
    const grid = new Map();
    const jobs = [];
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++)
        if (y >= 0 && y < n)
          jobs.push(load(z, ((x % n) + n) % n, y).then(d => grid.set(x + ',' + y, d)));
    await Promise.all(jobs);

    const at = (la, lo) => {
      const fx = xOf(lo, n) * 256, fy = yOf(la, n) * 256;
      const ix = Math.floor(fx), iy = Math.floor(fy);
      const dx = fx - ix, dy = fy - iy;
      const px = (X, Y) => {
        const tx = Math.floor(X / 256), ty = Math.floor(Y / 256);
        const d = grid.get(tx + ',' + ty);
        return d ? d[(Y - ty * 256) * 256 + (X - tx * 256)] : 0;
      };
      const v = px(ix, iy) * (1 - dx) * (1 - dy) + px(ix + 1, iy) * dx * (1 - dy)
              + px(ix, iy + 1) * (1 - dx) * dy + px(ix + 1, iy + 1) * dx * dy;
      return v < SEA_FLOOR ? 0 : v;
    };
    return { at, z, mPerPx, tiles: jobs.length, covered };
  }

  // Walk one azimuth outwards and keep the highest apparent elevation angle.
  // The step is the ground resolution of the model, because a finer step only
  // resamples the same posts and a coarser one steps over ridges.
  function ridge(sam, lat, lon, h0, az, radiusM) {
    const step = Math.max(60, sam.mPerPx);
    const s = Math.sin(az * D2R), c = Math.cos(az * D2R);
    const mPerDegLat = 111132.9, mPerDegLon = 111319.5 * Math.cos(lat * D2R);
    // Starts below anything, not at zero. From a summit the skyline is BELOW
    // the horizontal -- the dip of the horizon -- and clamping at zero would
    // throw that away and call a Sun at -1 degree hidden when it is in plain
    // view. The dip this can report is capped by the search radius: on flat
    // ground at 1000 m the true dip is 1.03 degrees at 121 km, and 40 km of
    // model gives 1.59. Which is why the radius is stated with the answer.
    let best = -90, at = 0;
    for (let d = step; d <= radiusM; d += step) {
      const la = lat + c * d / mPerDegLat;
      const lo = lon + s * d / Math.max(1e-6, mPerDegLon);
      const ang = Math.atan2(sam.at(la, lo) - h0 - d * d / (2 * R_EFF), d) / D2R;
      if (ang > best) { best = ang; at = d; }
    }
    return { alt: best, distM: at };
  }

  /* The skyline over a range of azimuths, plus the observer's own elevation.
     Returns degrees of altitude on a fixed azimuth step; negative where the
     ground falls away, which is the dip of the horizon and is real. */
  async function horizon(lat, lon, opts) {
    opts = opts || {};
    const radiusM = (opts.radiusKm || 25) * 1000;
    const step = opts.stepDeg || 1;
    const sam = await sampler(lat, lon, radiusM);
    // Never walk further than the model that was fetched: past its edge every
    // sample reads as sea level and invents a horizon that is not there.
    const reach = Math.max(1000, Math.min(radiusM, sam.covered));
    const h0 = sam.at(lat, lon) + (opts.eyeM || 0);
    const from = opts.azFrom === undefined ? 0 : opts.azFrom;
    const to = opts.azTo === undefined ? 360 : opts.azTo;
    const prof = [];
    for (let a = from; a <= to + 1e-9; a += step)
      prof.push(Object.assign({ az: ((a % 360) + 360) % 360 },
                              ridge(sam, lat, lon, h0, a, reach)));
    prof.forEach(p => { if (p.alt < -89) { p.alt = 0; p.distM = 0; } });
    return { elevM: sam.at(lat, lon), h0, prof, step, from, to,
             radiusKm: reach / 1000, zoom: sam.z, mPerPx: sam.mPerPx,
             tiles: sam.tiles, credit: CREDIT };
  }

  /* The ground itself along one azimuth, instead of the single angle `ridge`
     keeps out of the same walk. Same model, same step, same cache: after
     `horizon` has run the tiles are already in memory, so this downloads
     nothing and costs a few hundred bilinear reads.
     Distances are ground distances from the point; elevations are metres above
     the ellipsoid, uncorrected -- whoever draws them adds the curvature drop
     to the line of sight rather than bending the ground, which keeps the
     terrain on the chart readable as real altitudes. */
  async function slice(lat, lon, az, radiusM) {
    const sam = await sampler(lat, lon, radiusM);
    const reach = Math.max(1000, Math.min(radiusM, sam.covered));
    const step = Math.max(60, sam.mPerPx);
    const s = Math.sin(az * D2R), c = Math.cos(az * D2R);
    const mLat = 111132.9, mLon = 111319.5 * Math.cos(lat * D2R);
    const pts = [];
    for (let d = 0; d <= reach; d += step)
      pts.push({ d, elev: sam.at(lat + c * d / mLat, lon + s * d / Math.max(1e-6, mLon)) });
    return { pts, h0: sam.at(lat, lon), reachM: reach, stepM: step, rEff: R_EFF };
  }

  // The skyline at one azimuth, by linear interpolation of the profile. The
  // profile is sampled every degree and a ridge line is smooth at that scale,
  // so interpolating is closer than picking the nearest sample.
  function altAt(hz, az) {
    if (!hz || !hz.prof.length) return 0;
    const a = ((az - hz.from) % 360 + 360) % 360 / hz.step;
    const i = Math.floor(a);
    if (i < 0 || i >= hz.prof.length - 1) return hz.prof[Math.min(hz.prof.length - 1,
                                                                 Math.max(0, Math.round(a)))].alt;
    const f = a - i;
    return hz.prof[i].alt * (1 - f) + hz.prof[i + 1].alt * f;
  }

  // OpenStreetMap's buildings, in the vector tiles OpenFreeMap serves without
  // a key, in the OpenMapTiles schema. This address answers with the one the
  // tiles of the current build are at.
  const BUILDINGS = 'https://tiles.openfreemap.org/planet';
  const BUILDING_ZOOM = 14;                // the only one with the heights
  const NO_HEIGHT = 5;                     // what a building without one is given

  /* The `building` layer of a Mapbox Vector Tile, version 2.1 of the
     specification: its extent, and per feature the height, whether the
     building is drawn by its parts instead, and the rings, closed, as [x, y]
     in tile units with y down. Bytes that are not a tile throw: an error page
     read as a tile would say that no building is mapped there. */
  function buildingLayer(bytes) {
    const utf8 = b => new TextDecoder().decode(b);
    const varint = r => {
      let v = 0, s = 1, c;
      do { c = r.b[r.p++]; v += (c & 127) * s; s *= 128; } while (c & 128);
      return v;
    };
    const packed = b => {
      const r = { b, p: 0 }, out = [];
      while (r.p < b.length) out.push(varint(r));
      return out;
    };
    // A message, as [field number, value]: a number, or the bytes of anything
    // that is not a varint.
    const fields = b => {
      const r = { b, p: 0 }, out = [];
      while (r.p < b.length) {
        const key = varint(r), wire = key & 7;
        if (![0, 1, 2, 5].includes(wire)) throw new Error('buildings: not a vector tile');
        const v = wire === 1 ? 8 : wire === 5 ? 4 : varint(r);   // the value, or how long it is
        out.push([key >>> 3, wire ? b.subarray(r.p, r.p += v) : v]);
      }
      if (r.p > b.length) throw new Error('buildings: the tile is cut short');
      return out;
    };
    const all = (f, n) => f.filter(q => q[0] === n).map(q => q[1]);
    const zigzag = n => (n >>> 1) ^ -(n & 1);

    const layer = all(fields(bytes), 3).map(fields).find(l => utf8(all(l, 1)[0]) === 'building');
    if (!layer) return { extent: 1, features: [] };
    const keys = all(layer, 3).map(utf8);
    const values = all(layer, 4).map(b => {
      const [n, v] = fields(b)[0];
      return n === 6 ? zigzag(v) : v;
    });
    const features = all(layer, 2).map(b => {
      const f = fields(b), tags = {}, rings = [];
      const t = packed(all(f, 2)[0]), g = packed(all(f, 4)[0]);
      for (let i = 0; i < t.length; i += 2) tags[keys[t[i]]] = values[t[i + 1]];
      let x = 0, y = 0;
      for (let i = 0; i < g.length;) {
        const cmd = g[i] & 7, n = g[i++] >>> 3;
        if (cmd === 1) rings.push([]);
        const ring = rings[rings.length - 1];
        if (cmd === 7) ring.push(ring[0]);
        else for (let j = 0; j < n; j++)
          ring.push([x += zigzag(g[i++]), y += zigzag(g[i++])]);
      }
      return { height: tags.render_height, byParts: !!tags.hide_3d, rings };
    });
    return { extent: all(layer, 5)[0] || 4096, features };
  }

  // Twice the area a ring encloses, positive for an outer ring and negative
  // for a courtyard: the specification fixes the winding.
  const area2 = g => {
    let s = 0;
    for (let i = 0; i + 1 < g.length; i++) s += g[i][0] * g[i + 1][1] - g[i + 1][0] * g[i][1];
    return s;
  };
  const inside = (g, [x, y]) => {
    let c = false;
    for (let i = 0; i + 1 < g.length; i++) {
      const [ax, ay] = g[i], [bx, by] = g[i + 1];
      if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) c = !c;
    }
    return c;
  };

  // The part of the segment a-b inside the tile's own square, or null. A tile
  // carries a margin of its neighbours, and a building across the edge comes
  // in both, cut at the margin: taking from each tile its own square gives
  // every wall once, and leaves the cut, which is no wall, out.
  function ownPart(a, b, extent) {
    let t0 = 0, t1 = 1;
    for (const i of [0, 1]) {
      const d = b[i] - a[i];
      if (!d) { if (a[i] < 0 || a[i] >= extent) return null; continue; }
      const u = -a[i] / d, v = (extent - a[i]) / d;
      t0 = Math.max(t0, Math.min(u, v)); t1 = Math.min(t1, Math.max(u, v));
    }
    return t0 < t1 ? [t0, t1].map(t => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]) : null;
  }

  /* Buildings, where anyone has bothered to say how tall they are.
   *
   * The coverage is the whole story. The tiles give a building its `height`,
   * or its storeys at 3.66 m each, or 5 when OpenStreetMap has neither, always
   * rounded up to a whole metre, and do not say which of the three it was. So
   * a 5 is read as nobody having said, which also leaves out whatever is
   * declared between 4 and 5 m; storeys cannot be told from metres. This can answer the
   * question where the data happens to exist and cannot answer it anywhere
   * else, and the only decent thing to do is say how many had a height.
   *
   * It goes out to a shared public service, so it is asked for explicitly and
   * never as part of anything else. What it says of the visitor is which
   * tiles come within 400 m of the point. That places it in a box of 0.4 to
   * 1.6 km a side, smaller past 60 degrees of latitude, and never gives the
   * coordinate.
   */
  async function buildings(lat, lon, radiusM) {
    radiusM = radiusM || 400;
    // Tiles stop at the Mercator limit, and just short of it they are so small
    // that the radius would ask for dozens.
    if (Math.abs(lat) > 85) throw new Error('buildings: no tiles past 85 degrees');
    const n = 2 ** BUILDING_ZOOM;
    // Metres of ground per tile, across and down.
    const deg = 360 / n * Math.cos(lat * D2R), mx = 111319.5 * deg, my = 111132.9 * deg;
    const cx = xOf(lon, n), cy = yOf(lat, n), r = radiusM / my;

    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), WAIT_MS);
    const get = async url => {
      const a = await fetch(url, { signal: ac.signal });
      if (!a.ok) throw new Error('buildings: ' + a.status);
      return a;
    };
    let tiles;
    try {
      const jobs = [];
      const url = (await (await get(BUILDINGS)).json()).tiles[0];
      for (let x = Math.floor(cx - r); x <= cx + r; x++)
        for (let y = Math.floor(cy - r); y <= cy + r; y++)
          jobs.push(get(url.replace('{z}', BUILDING_ZOOM).replace('{x}', ((x % n) + n) % n).replace('{y}', y))
            .then(a => a.arrayBuffer())
            .then(b => Object.assign(buildingLayer(new Uint8Array(b)), { x, y })));
      tiles = await Promise.all(jobs);
    } finally { clearTimeout(timer); }

    const walls = [];
    let total = 0, withHeight = 0;
    for (const { x, y, extent, features } of tiles) {
      // From tile units to metres east and north of the point.
      const east = q => (x + q[0] / extent - cx) * mx, north = q => (cy - y - q[1] / extent) * my;
      const rings = features.flatMap(f => f.rings.map(g =>
        ({ g, h: f.height, said: f.height > 0 && f.height !== NO_HEIGHT, byParts: f.byParts })));
      const parts = rings.filter(o => o.said && !o.byParts && area2(o.g) > 0)
        .map(({ g, h }) => ({ h, mid: [0, 1].map(i => g.reduce((s, q) => s + q[i], 0) / g.length) }));
      let gone = false;
      for (const { g, h, said, byParts } of rings) {
        // An outline its parts stand in for is left to them, unless none of
        // them reaches its height: then the part that does has not declared
        // it, and without the outline a block of 19 m vanished. A courtyard
        // comes after its outline and goes with it.
        const outer = area2(g) > 0;
        if (outer) gone = byParts && (!said || parts.some(p => p.h >= h - 1 && inside(g, p.mid)));
        if (gone) continue;
        // The nearest point of the ring to the observer, in tile units.
        let near = Infinity, at;
        for (let i = 0; i + 1 < g.length; i++) {
          const a = g[i], b = g[i + 1];
          const ax = east(a), ay = north(a), dx = east(b) - ax, dy = north(b) - ay;
          const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d < near) { near = d; at = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]; }
        }
        if (near > radiusM) continue;
        // Counted where its nearest point is, so that one across the edge of
        // two tiles counts once. A courtyard is not a building, but its walls
        // are the ones in front of whoever stands in it.
        if (outer && at.every(v => v >= 0 && v < extent)) { total++; if (said) withHeight++; }
        if (!said) continue;
        // Wall by wall, not corner by corner. A block seen broadside covers the
        // whole slice of sky between its two ends, and marking only the corners
        // leaves the middle of the wall as a hole to see the Sun through.
        // shortcut: a part that starts above the ground is drawn down to it,
        // since the skyline keeps one angle per azimuth; most stand on an
        // arcade or a podium. Matters for a Sun seen under a bridge.
        for (let i = 0; i + 1 < g.length; i++) {
          const own = ownPart(g[i], g[i + 1], extent);
          if (!own) continue;
          const [p, q] = own.map(c => ({ az: (Math.atan2(east(c), north(c)) / D2R + 360) % 360,
                                         dist: Math.hypot(east(c), north(c)) }));
          walls.push({ az0: p.az, az1: q.az, dist0: p.dist, dist1: q.dist,
                       distM: Math.max(3, Math.min(p.dist, q.dist)), heightM: h });
        }
      }
    }
    return { walls, total, withHeight };
  }

  // An angle the short way round. Two comparisons: `%` on doubles is a library
  // call, and withBuildings asks this for every wall at every azimuth.
  const turn = d => (d > 180 ? d - 360 : d < -180 ? d + 360 : d);

  /* How far a wall is along one azimuth, in metres, or null where it is not.
     A wall is straight between its ends: seen broadside its middle is nearer
     than either of them, and seen at a slant one end can be hundreds of metres
     behind the other. The nearer end's distance used to stand for the whole
     wall, with a full step of margin: at 46 % of the azimuths around a point in
     Manhattan the skyline was over two degrees too high, and in front of a long
     facade it was too low. Up to `slack` degrees past an end, the end counts. */
  function wallDist(q, az, slack) {
    const span = turn(q.az1 - q.az0), off = turn(az - q.az0 - span / 2);   // from its middle
    const half = Math.abs(span) / 2;
    if (Math.abs(off) > half + slack) return null;
    const s = span * D2R, a = Math.max(-half, Math.min(half, off)) * D2R + s / 2;
    // The ray against the line through both ends. A wall seen end on has no
    // width, and is as near as its nearer end.
    const d = q.dist0 * q.dist1 * Math.sin(s) / (q.dist0 * Math.sin(a) + q.dist1 * Math.sin(s - a));
    return Math.max(3, d || Math.min(q.dist0, q.dist1));
  }

  // Fold the buildings into a skyline, taking whichever is higher at each
  // azimuth, each wall at the distance it has there.
  function withBuildings(hz, b) {
    if (!b || !b.walls.length) return hz;
    const prof = hz.prof.map(p => Object.assign({}, p));
    for (const q of b.walls) {
      for (const p of prof) {
        // Half a step to either side is all it takes for a wall thinner than
        // the sampling not to fall between two samples.
        const d = wallDist(q, p.az, hz.step / 2);
        if (d === null) continue;
        const alt = Math.atan2(q.heightM - d * d / (2 * R_EFF), d) / D2R;
        if (alt > p.alt) { p.alt = alt; p.distM = d; p.building = true; }
      }
    }
    return Object.assign({}, hz, { prof, buildings: b });
  }

  return { horizon, altAt, slice, buildings, wallDist, withBuildings, zoomFor,
           credit: CREDIT, bytes: () => footprint };
})();

if (typeof module !== 'undefined') module.exports = Terrain;
