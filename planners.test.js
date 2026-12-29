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

// ---- Arm ---------------------------------------------------------------------
const Arm = require('./arm.js');

test('Arm: hand positions and poses are inverses', () => {
  for (const p of [[1.3, 0.4], [-0.9, 1.1], [0.2, -0.5], [-1.9, 0]]) for (const pose of Arm.poses(p)) {
    const hand = Arm.joints(pose)[1];
    close(hand[0], p[0]); close(hand[1], p[1]);
    const back = Arm.toPose(Arm.toPoint(pose));
    close(Math.cos((back[0] - pose[0]) * Math.PI / 180), 1); close(back[1], pose[1]);
  }
});

for (const m of Arm.scenes) test(`Arm: no planned movement touches an obstacle, checked every half degree (${m})`, () => {
  for (let seed = 1; seed <= 4; seed++) {
    const w = Arm.make(m, seed);
    assert.strictEqual(w.trouble, '', `${m} #${seed}`);
    for (const a of P.list) {
      const r = run(a.id, w, { step: 3, radius: 6 });
      if (!r.path) { assert.strictEqual(a.kind, 'tree', `${a.id} on ${m} #${seed}`); continue; }
      assert.deepStrictEqual(r.path[0], P.centre(w, w.start));
      assert.ok(w.goals.some(c => String(P.centre(w, c)) === String(r.path[r.path.length - 1])), a.id);
      for (let k = 1; k < r.path.length; k++) {
        const [p, q] = [r.path[k - 1], r.path[k]], dx = P.short(q[0] - p[0], Arm.N), dy = P.short(q[1] - p[1], Arm.N);
        const n = Math.ceil(Math.hypot(dx, dy) * Arm.UNIT * 2);
        for (let i = 0; i <= n; i++) {
          const [room] = Arm.clearance(Arm.toPose([p[0] + (dx * i) / n, p[1] + (dy * i) / n]), w.obstacles);
          assert.ok(room >= 0, `${a.id} on ${m} #${seed} overlaps by ${-room}`);
        }
      }
    }
  }
});

test('Arm: following a route starts and ends where the route does', () => {
  const w = Arm.make('posts'), { path } = run('astar', w);
  assert.deepStrictEqual(Arm.along(path, 0), path[0]);
  Arm.along(path, 1).forEach((v, i) => close(v, path[path.length - 1][i]));
});

test('Arm: A* matches Dijkstra across the wrapped edges and with two goals', () => {
  for (const m of Arm.scenes) for (let seed = 1; seed <= 4; seed++) for (const slow of [1, 4]) {
    const w = Arm.make(m, seed);
    w.slow = slow; Arm.build(w);
    const d = run('dijkstra', w).cost;
    close(run('astar', w).cost, d);
    // Two goals: the answer is the better of planning to each on its own.
    close(Math.min(...w.goals.map(g => run('dijkstra', { ...w, goals: [g] }).cost ?? Infinity)), d);
  }
});

test('Arm: angles take the short way round', () => {
  const w = Arm.make('clear');
  w.start = Arm.cellOf([172, 40]); w.goals = [Arm.cellOf([-172, 40])];
  for (const a of ['astar', 'dijkstra', 'theta', 'bfs']) assert.ok(run(a, w).cost <= 4, a);
  assert.ok(run('rrtstar', w).cost < 6);
  close(P.lineCost(w, [71, 10.5, 0.5], [2, 10.5, 0.5]), 3);
});

// ---- The arm with three joints
const Arm3 = require('./arm3.js');
const opt3 = { step: 2, radius: 4 };

test('Arm3: hand positions and poses are inverses', () => {
  const rnd = P.random(5);
  let found = 0;
  for (let i = 0; i < 3000; i++) {
    const pose = [rnd() * 360 - 180, rnd() * 180, rnd() * 320 - 160], hand = Arm3.joints(pose)[2], all = Arm3.poses(hand);
    for (const q of all) Arm3.joints(q)[2].forEach((v, k) => close(v, hand[k], 1e-6));
    if (all.some(q => Math.abs(P.short(q[0] - pose[0], 360)) + Math.abs(q[1] - pose[1]) + Math.abs(q[2] - pose[2]) < 1e-3)) found++;
  }
  assert.strictEqual(found, 3000);
});

for (const m of Arm3.scenes) test(`Arm3: no planned movement touches anything, checked every half degree (${m})`, () => {
  for (let seed = 1; seed <= 3; seed++) {
    const w = Arm3.make(m, seed), aims = JSON.stringify(w.aims);
    assert.strictEqual(w.gridTrouble, '', `${m} #${seed}`);
    for (const a of P.list) {
      const r = run(a.id, w, opt3);
      assert.strictEqual(JSON.stringify(w.aims), aims, `${a.id} changed the targets`);
      if (!r.path) { assert.strictEqual(a.kind, 'tree', `${a.id} on ${m} #${seed}`); continue; }
      const last = r.path[r.path.length - 1];
      assert.deepStrictEqual(r.path[0], P.centre(w, w.start));
      if (a.kind === 'tree') Arm3.joints(Arm3.toPose(last))[2].forEach((v, k) => close(v, w.target[k], 1e-6)); // exactly on target
      else assert.ok(w.goals.some(c => String(P.centre(w, c)) === String(last)), a.id);
      for (let k = 1; k < r.path.length; k++) {
        const p = r.path[k - 1], way = P.span(w, p, r.path[k]), n = Math.ceil(Math.hypot(...way) * Arm3.UNIT * 2);
        for (let i = 0; i <= n; i++) {
          const [room, what] = Arm3.clearance(Arm3.toPose(p.map((v, j) => v + (way[j] * i) / n)), w.obstacles);
          assert.ok(room >= 0, `${a.id} on ${m} #${seed} overlaps ${what} by ${-room}`);
        }
      }
    }
  }
});

test('Arm3: A* matches Dijkstra, with and without a cost near obstacles', () => {
  for (const m of Arm3.scenes) for (const slow of [1, 4]) {
    const w = Arm3.make(m, 2);
    w.slow = slow; Arm3.build(w);
    close(run('astar', w).cost, run('dijkstra', w).cost);
  }
});
