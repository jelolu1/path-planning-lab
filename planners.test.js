// Run with: node --test
const test = require('node:test'), assert = require('node:assert');
const P = require('./planners.js');
const run = (id, w, o = {}) => P.list.find(a => a.id === id).run(w, { ...P.defaults, ...o });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test('every planner finds a wall-free route on every map', () => {
  for (const m of P.maps) for (let seed = 1; seed <= 5; seed++) {
    const w = P.makeWorld(m, seed);
    for (const a of P.list) {
      const r = run(a.id, w, { samples: 8000 });
      // Sampling planners may run out of samples in the narrow corridors of a maze or scatter.
      if (!r.path && a.kind === 'tree' && (m === 'maze' || m === 'scatter')) continue;
      assert.ok(r.path, `${a.id} on ${m} #${seed}`);
      assert.ok(Number.isFinite(r.cost), `${a.id} crosses a wall on ${m} #${seed}`);
      assert.deepStrictEqual(r.path[0], P.centre(w, w.start));
      assert.deepStrictEqual(r.path[r.path.length - 1], P.centre(w, w.goal));
    }
  }
});

test('A* matches Dijkstra with admissible heuristics, and expands no more', () => {
  for (const m of P.maps) for (let seed = 1; seed <= 8; seed++) for (const diagonal of [true, false]) {
    const w = P.makeWorld(m, seed), d = run('dijkstra', w, { diagonal });
    for (const heuristic of ['octile', 'euclidean', 'chebyshev', ...(diagonal ? [] : ['manhattan'])]) {
      const a = run('astar', w, { diagonal, heuristic });
      if (!d.path) { assert.strictEqual(a.path, null); continue; }
      close(a.cost, d.cost);
      assert.ok(a.steps.length <= d.steps.length);
    }
  }
});

test('weighted A* stays within its weight of the optimum', () => {
  for (const m of P.maps) for (let seed = 1; seed <= 8; seed++) {
    const w = P.makeWorld(m, seed);
    assert.ok(run('astar', w, { weight: 3 }).cost <= 3 * run('dijkstra', w).cost + 1e-6);
  }
});

test('breadth-first finds the fewest moves', () => {
  const w = P.makeWorld('swamp', 2);
  assert.ok(run('bfs', w).path.length <= run('dijkstra', w).path.length);
});

test('an enclosed goal is reported as unreachable', () => {
  const w = P.makeWorld('empty');
  for (const d of [-1, 1, -w.cols, w.cols]) w.cell[w.goal + d] = P.WALL; // corners stay open: no squeezing through
  for (const a of P.list) assert.strictEqual(run(a.id, w, { samples: 500 }).path, null, a.id);
});

test('RRT* only ever improves, and its recorded route matches its cost', () => {
  const w = P.makeWorld('rooms', 1), r = run('rrtstar', w);
  let last = Infinity;
  for (const s of r.steps) if (s.path) {
    let c = 0;
    for (let i = 1; i < s.path.length; i++) c += P.lineCost(w, s.path[i - 1], s.path[i]);
    assert.ok(c < last + 1e-6);
    last = c;
  }
  close(last, r.cost);
});

test('line cost is symmetric and charges for slow ground', () => {
  const w = P.makeWorld('empty');
  w.cell[12 * w.cols + 10] = P.SLOW;
  close(P.lineCost(w, [8.5, 12.5, 0.5], [12.5, 12.5, 0.5]), 3 + 5);
  close(P.lineCost(w, [3.2, 4.1, 0.5], [20.7, 18.3, 0.5]), P.lineCost(w, [20.7, 18.3, 0.5], [3.2, 4.1, 0.5]));
});

// ---- 3D ----------------------------------------------------------------------
test('3D: every planner finds a wall-free route', () => {
  for (const m of P.spaces) for (let seed = 1; seed <= 3; seed++) {
    const w = P.makeSpace(m, seed);
    for (const a of P.list) {
      const r = run(a.id, w, { samples: 4000 });
      // Small openings are hard to hit at random, so sampling planners may run out there.
      if (!r.path && a.kind === 'tree' && ['building', 'cave', 'windows'].includes(m)) continue;
      assert.ok(r.path, `${a.id} on ${m} #${seed}`);
      assert.ok(Number.isFinite(r.cost), `${a.id} crosses a wall on ${m} #${seed}`);
      assert.deepStrictEqual(r.path[0], P.centre(w, w.start));
      assert.deepStrictEqual(r.path[r.path.length - 1], P.centre(w, w.goal));
    }
  }
});

test('3D: A* matches Dijkstra with admissible heuristics', () => {
  for (const m of P.spaces) for (const diagonal of [true, false]) {
    const w = P.makeSpace(m, 2), d = run('dijkstra', w, { diagonal });
    for (const heuristic of ['octile', 'euclidean', 'chebyshev', ...(diagonal ? [] : ['manhattan'])]) {
      const a = run('astar', w, { diagonal, heuristic });
      close(a.cost, d.cost);
      assert.ok(a.steps.length <= d.steps.length);
    }
  }
});

test('3D: moves agree with line cost, including at wall edges and corners', () => {
  for (const m of ['city', 'cave']) {
    const w = P.makeSpace(m, 1);
    for (let c = 0; c < w.cell.length; c += 7) {
      if (w.cell[c] === P.WALL) continue;
      const moves = new Map(P.neighbours(w, c, true)), [x, y, z] = P.centre(w, c);
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy && !dz) continue;
        const line = P.lineCost(w, [x, y, z], [x + dx, y + dy, z + dz]), move = moves.get(c + (dz * w.rows + dy) * w.cols + dx);
        const inside = x + dx > 0 && y + dy > 0 && z + dz > 0 && x + dx < w.cols && y + dy < w.rows && z + dz < w.layers;
        if (!inside || line === Infinity) { if (inside) assert.strictEqual(move, undefined); } else close(move, line);
      }
    }
  }
});

test('3D: a goal sealed on all six faces is unreachable', () => {
  const w = P.makeSpace('open');
  for (const d of [1, w.cols, w.cols * w.rows]) w.cell[w.goal + d] = w.cell[w.goal - d] = P.WALL;
  for (const a of P.list) assert.strictEqual(run(a.id, w, { samples: 500 }).path, null, a.id);
});
