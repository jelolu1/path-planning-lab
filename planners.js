/* Path planners. No DOM here, so this file also runs under Node (see planners.test.js).
 *
 * A world is { cols, rows, layers, cell, start, goal, slow }:
 *   layers 1 for a flat map, more for a 3D space (z is height)
 *   cell   Uint8Array of FREE / WALL / SLOW, indexed (z * rows + y) * cols + x
 *   slow   cost of crossing one unit of slow space (free space costs 1)
 * Points are always [x, y, z]. On a flat map z stays at 0.5.
 *   wrap   optional: which of x, y, z are angles that go all the way round, such as [true, true, false].
 *          Their opposite edges join, and the short way round is used
 *   goals  optional: several goal cells, any of which will do (otherwise just goal)
 *   exact  optional: a finer cost function (a, b) => cost, used by the sampling planners instead of the cells
 *   aims   optional: exact goal points for the sampling planners, instead of the centres of the goal cells
 *
 * Every planner returns { kind, steps, path, cost, length }. `steps` is a full recording,
 * one entry per iteration, so the page can play, pause and scrub without rerunning anything.
 *   grid step: { at, opens: [[cell, parent, g, h], ...] }
 *   tree step: { sample: point, adds: [[id, point, parent, tree], ...], rewires: [[id, parent], ...], path? }
 *
 * Cost is the integral of ground cost along the route. Grid and sampling planners share
 * that one definition (lineCost), which is what makes their numbers comparable.
 */
const Planners = (() => {
  const FREE = 0, WALL = 1, SLOW = 2, EPS = 1e-9;

  function random(seed) { // mulberry32
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class Heap { // items are [priority, tieBreak, ...]
    constructor() { this.a = []; }
    get size() { return this.a.length; }
    less(i, j) {
      const p = this.a[i], q = this.a[j];
      return p[0] < q[0] - EPS || (p[0] < q[0] + EPS && p[1] < q[1]);
    }
    swap(i, j) { [this.a[i], this.a[j]] = [this.a[j], this.a[i]]; }
    push(v) {
      let i = this.a.push(v) - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!this.less(i, p)) break;
        this.swap(i, p);
        i = p;
      }
    }
    pop() {
      const top = this.a[0], last = this.a.pop();
      if (this.a.length) {
        this.a[0] = last;
        for (let i = 0; ;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < this.a.length && this.less(l, m)) m = l;
          if (r < this.a.length && this.less(r, m)) m = r;
          if (m === i) break;
          this.swap(i, m);
          i = m;
        }
      }
      return top;
    }
  }

  const mod = (v, n) => ((v % n) + n) % n;
  const short = (d, n) => d - n * Math.round(d / n); // a difference between angles, the short way round

  const span = (w, a, b) => { // from a to b, along each axis
    const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2], r = w.wrap;
    return r ? [r[0] ? short(x, w.cols) : x, r[1] ? short(y, w.rows) : y, r[2] ? short(z, w.layers) : z] : [x, y, z];
  };
  const round = w => { // looks up a cell on a map with wrapped axes
    const { cols, rows, layers, cell, wrap: [rx, ry, rz] } = w;
    return (x, y, z) => {
      if (x < 0 || x >= cols) { if (!rx) return WALL; x = mod(x, cols); }
      if (y < 0 || y >= rows) { if (!ry) return WALL; y = mod(y, rows); }
      if (z < 0 || z >= layers) { if (!rz) return WALL; z = mod(z, layers); }
      return cell[(z * rows + y) * cols + x];
    };
  };

  /* Cost of the straight segment from a to b, or Infinity if it hits a wall or leaves the map.
   * Squeezing through the shared edge or corner of a wall counts as a hit. */
  function lineCost(w, a, b) {
    const { cols, rows, layers, cell, wrap } = w;
    const [dx, dy, dz] = wrap ? span(w, a, b) : [b[0] - a[0], b[1] - a[1], b[2] - a[2]], len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const sx = Math.sign(dx), sy = Math.sign(dy), sz = Math.sign(dz);
    const ix = 1 / Math.abs(dx), iy = 1 / Math.abs(dy), iz = 1 / Math.abs(dz); // Infinity when still
    let x = Math.floor(a[0]), y = Math.floor(a[1]), z = Math.floor(a[2]), t = 0, sum = 0;
    let tx = sx ? (sx > 0 ? x + 1 - a[0] : a[0] - x) * ix : Infinity;
    let ty = sy ? (sy > 0 ? y + 1 - a[1] : a[1] - y) * iy : Infinity;
    let tz = sz ? (sz > 0 ? z + 1 - a[2] : a[2] - z) * iz : Infinity;
    const at = wrap ? round(w) : (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= cols || y >= rows || z >= layers ? WALL : cell[(z * rows + y) * cols + x]);
    for (;;) {
      const c = at(x, y, z);
      if (c === WALL) return Infinity;
      const first = Math.min(tx, ty, tz), next = Math.min(first, 1);
      sum += (next - t) * (c === SLOW ? w.slow : 1);
      if (next >= 1 - EPS) return sum * len;
      t = next;
      // Usually one axis crosses here. If several do at once, every cell touching the corner must be open.
      const mx = tx - first < EPS ? sx : 0, my = ty - first < EPS ? sy : 0, mz = tz - first < EPS ? sz : 0;
      if (!cornerOpen(at, x, y, z, mx, my, mz)) return Infinity;
      if (mx) { x += sx; tx += ix; }
      if (my) { y += sy; ty += iy; }
      if (mz) { z += sz; tz += iz; }
    }
  }

  function cornerOpen(at, x, y, z, mx, my, mz) {
    if ((mx !== 0) + (my !== 0) + (mz !== 0) < 2) return true;
    if (mx && at(x + mx, y, z) === WALL) return false;
    if (my && at(x, y + my, z) === WALL) return false;
    if (mz && at(x, y, z + mz) === WALL) return false;
    if (!(mx && my && mz)) return true;
    return at(x + mx, y + my, z) !== WALL && at(x + mx, y, z + mz) !== WALL && at(x, y + my, z + mz) !== WALL;
  }

  const heuristics = {
    octile: (dx, dy, dz) => {
      const hi = Math.max(dx, dy, dz), lo = Math.min(dx, dy, dz), mid = dx + dy + dz - hi - lo;
      return hi + (Math.SQRT2 - 1) * mid + (Math.sqrt(3) - Math.SQRT2) * lo;
    },
    euclidean: (dx, dy, dz) => Math.sqrt(dx * dx + dy * dy + dz * dz),
    manhattan: (dx, dy, dz) => dx + dy + dz,
    chebyshev: (dx, dy, dz) => Math.max(dx, dy, dz),
  };

  const centre = (w, c) => {
    const flat = w.cols * w.rows, z = Math.floor(c / flat), r = c - z * flat;
    return [(r % w.cols) + 0.5, Math.floor(r / w.cols) + 0.5, z + 0.5];
  };
  const distance = (a, b) => Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);

  const gap = (w, a, b) => (w.wrap ? Math.hypot(...span(w, b, a)) : distance(a, b));
  const lineOf = w => (w.exact ? w.exact : (a, b) => lineCost(w, a, b)); // for the sampling planners
  const aimsOf = w => w.aims ?? goalsOf(w).map(c => centre(w, c));
  const goalsOf = w => w.goals ?? [w.goal];

  function finish(w, kind, steps, path) {
    let cost = 0, length = 0;
    const line = kind === 'tree' ? lineOf(w) : (a, b) => lineCost(w, a, b);
    for (let i = 1; path && i < path.length; i++) {
      cost += line(path[i - 1], path[i]);
      length += gap(w, path[i - 1], path[i]);
    }
    return { kind, steps, path, cost: path ? cost : null, length: path ? length : null };
  }

  function chain(w, parent, c) {
    const path = [];
    for (; c >= 0; c = parent[c]) path.push(centre(w, c));
    return path.reverse();
  }

  /* Straight moves first, then diagonals across a face, then across a corner. */
  const FLAT = [[1, 0, 0], [0, 1, 0], [-1, 0, 0], [0, -1, 0], [1, 1, 0], [-1, 1, 0], [-1, -1, 0], [1, -1, 0]];
  const SPACE = [...FLAT.slice(0, 4), [0, 0, 1], [0, 0, -1]];
  for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
    if (Math.abs(x) + Math.abs(y) + Math.abs(z) === 2) SPACE.push([x, y, z]);
  }
  for (const z of [-1, 1]) for (const y of [-1, 1]) for (const x of [-1, 1]) SPACE.push([x, y, z]);
  for (const m of [...FLAT, ...SPACE]) m[3] = Math.hypot(m[0], m[1], m[2]);

  /* [[cell, edge cost], ...]. Same answer as lineCost between the two centres, but much faster. */
  function neighbours(w, c, diagonal) {
    const { cols, rows, layers, cell, wrap } = w, moves = layers > 1 ? SPACE : FLAT, out = [];
    const flat = cols * rows, z = Math.floor(c / flat), y = Math.floor((c - z * flat) / cols), x = c - z * flat - y * cols;
    const at = wrap ? round(w) : (x, y, z) => cell[(z * rows + y) * cols + x], here = cell[c] === SLOW ? w.slow : 1;
    const count = diagonal ? moves.length : layers > 1 ? 6 : 4;
    for (let i = 0; i < count; i++) {
      const [mx, my, mz, len] = moves[i];
      let nx = x + mx, ny = y + my, nz = z + mz;
      if (wrap) { if (wrap[0]) nx = mod(nx, cols); if (wrap[1]) ny = mod(ny, rows); if (wrap[2]) nz = mod(nz, layers); }
      if (nx < 0 || ny < 0 || nz < 0 || nx >= cols || ny >= rows || nz >= layers) continue;
      const n = (nz * rows + ny) * cols + nx;
      if (cell[n] === WALL || !cornerOpen(at, x, y, z, mx, my, mz)) continue;
      out.push([n, len * (here + (cell[n] === SLOW ? w.slow : 1)) / 2]);
    }
    return out;
  }

  /* Breadth-first (queue) and depth-first (stack). Neither looks at cost. */
  function blind(w, opt, stack) {
    const n = w.cell.length, parent = new Int32Array(n).fill(-1), g = new Float64Array(n);
    const seen = new Uint8Array(n), closed = new Uint8Array(n), steps = [], list = [w.start], goals = goalsOf(w);
    seen[w.start] = 1;
    for (let head = 0; stack ? list.length : head < list.length;) {
      const at = stack ? list.pop() : list[head++];
      if (closed[at]) continue;
      closed[at] = 1;
      const opens = [];
      steps.push({ at, opens });
      if (goals.includes(at)) return finish(w, 'grid', steps, chain(w, parent, at));
      for (const [c, cost] of neighbours(w, at, opt.diagonal)) {
        if (closed[c] || (!stack && seen[c])) continue;
        seen[c] = 1;
        parent[c] = at;
        g[c] = g[at] + cost;
        list.push(c);
        opens.push([c, at, g[c], null]);
      }
    }
    return finish(w, 'grid', steps, null);
  }

  /* Dijkstra, greedy, A* and Theta* differ only in priority and in which parents they consider. */
  function bestFirst(w, opt, { useG = true, weight = 1, anyAngle = false }) {
    const n = w.cell.length, parent = new Int32Array(n).fill(-1), g = new Float64Array(n).fill(Infinity);
    const closed = new Uint8Array(n), steps = [], heap = new Heap();
    const goals = goalsOf(w), ends = goals.map(c => centre(w, c)), dist = heuristics[opt.heuristic] || heuristics.octile;
    const away = (p, q) => (w.wrap ? dist(...span(w, q, p).map(Math.abs))
      : dist(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2])));
    const h = c => { // to the nearest goal
      if (!ends.length) return 0; // nowhere to go: 0 x Infinity would break the queue
      const p = centre(w, c);
      let best = Infinity;
      for (const q of ends) best = Math.min(best, away(p, q));
      return best;
    };
    const push = c => heap.push([(useG ? g[c] : 0) + weight * h(c), useG ? -g[c] : 0, c, g[c]]);
    g[w.start] = 0;
    push(w.start);
    while (heap.size) {
      const [, , at, gAt] = heap.pop();
      if (closed[at] || gAt > g[at]) continue; // superseded entry
      closed[at] = 1;
      const opens = [];
      steps.push({ at, opens });
      if (goals.includes(at)) return finish(w, 'grid', steps, chain(w, parent, at));
      for (const [c, cost] of neighbours(w, at, opt.diagonal)) {
        if (!useG && g[c] < Infinity) continue; // greedy keeps the first parent it finds
        let best = g[at] + cost, from = at;
        if (anyAngle && parent[at] >= 0) {
          const p = parent[at], direct = g[p] + lineCost(w, centre(w, p), centre(w, c));
          if (direct <= best + EPS) { best = direct; from = p; }
        }
        if (best >= g[c] - EPS) continue;
        g[c] = best;
        parent[c] = from;
        closed[c] = 0; // an over-estimating heuristic can close a cell too early
        push(c);
        opens.push([c, from, best, h(c)]);
      }
    }
    return finish(w, 'grid', steps, null);
  }

  class Tree {
    constructor(w, roots, id) {
      this.w = w; this.id = id; this.at = [...roots];
      this.parent = roots.map(() => -1); this.cost = roots.map(() => 0); this.kids = roots.map(() => []);
    }
    get size() { return this.at.length; }
    add(point, p, edge) {
      this.at.push(point); this.parent.push(p); this.cost.push(this.cost[p] + edge); this.kids.push([]);
      return this.kids[p].push(this.size - 1), this.size - 1;
    }
    nearest(point) {
      const [x, y, z] = point;
      let best = 0, d = Infinity;
      if (this.w.wrap) {
        for (let i = 0; i < this.size; i++) { const e = gap(this.w, this.at[i], point); if (e < d) { d = e; best = i; } }
        return best;
      }
      for (let i = 0; i < this.size; i++) {
        const q = this.at[i], e = (q[0] - x) ** 2 + (q[1] - y) ** 2 + (q[2] - z) ** 2;
        if (e < d) { d = e; best = i; }
      }
      return best;
    }
    within(point, r) {
      const out = [];
      for (let i = 0; i < this.size; i++) if (gap(this.w, this.at[i], point) <= r) out.push(i);
      return out;
    }
    move(i, p, edge) { // reparent, then pass the saving on to every descendant
      const old = this.kids[this.parent[i]];
      old.splice(old.indexOf(i), 1);
      this.parent[i] = p;
      this.kids[p].push(i);
      const saved = this.cost[p] + edge - this.cost[i], todo = [i];
      while (todo.length) { const j = todo.pop(); this.cost[j] += saved; todo.push(...this.kids[j]); }
    }
    trace(i) { const out = []; for (; i >= 0; i = this.parent[i]) out.push(this.at[i]); return out.reverse(); }
  }

  function steer(w, from, to, step) {
    const d = gap(w, from, to);
    if (d <= step) return to;
    if (w.wrap) {
      const size = [w.cols, w.rows, w.layers], way = span(w, from, to);
      return from.map((v, i) => (w.wrap[i] ? mod(v + (way[i] * step) / d, size[i]) : v + (way[i] * step) / d));
    }
    return from.map((v, i) => v + ((to[i] - v) * step) / d);
  }

  function sampler(w, opt) {
    const rnd = random(opt.seed), ends = aimsOf(w);
    return bias => (rnd() < bias ? ends[ends.length > 1 ? Math.floor(rnd() * ends.length) : 0] : [rnd() * w.cols, rnd() * w.rows, w.layers > 1 ? rnd() * w.layers : 0.5]);
  }

  /* RRT* needs a rewiring radius that shrinks as (log n / n)^(1/d); this is its constant for d dimensions. */
  function shrink(w) {
    const d = w.layers > 1 ? 3 : 2, ball = d === 3 ? (4 / 3) * Math.PI : Math.PI;
    const gamma = 2 * (1 + 1 / d) ** (1 / d) * ((w.cols * w.rows * w.layers) / ball) ** (1 / d);
    return n => gamma * (Math.log(n) / n) ** (1 / d);
  }

  /* RRT stops at the first route. RRT* spends its whole sample budget improving it. */
  function rrt(w, opt, star) {
    const goals = aimsOf(w), line = lineOf(w), tree = new Tree(w, [centre(w, w.start)], 0), draw = sampler(w, opt), radius = shrink(w);
    const steps = [], ends = []; // ends: nodes that see a goal, as [node, edge cost, goal]
    let best = Infinity, path = null;
    for (let k = 0; k < opt.samples; k++) {
      const sample = draw(opt.bias), step = { sample, adds: [], rewires: [] };
      steps.push(step);
      let p = tree.nearest(sample);
      const point = steer(w, tree.at[p], sample, opt.step);
      let edge = line(tree.at[p], point);
      if (edge === Infinity || gap(w, point, tree.at[p]) < EPS) continue;
      let near = [];
      if (star) {
        near = tree.within(point, Math.min(opt.radius, radius(tree.size + 1))).map(i => [i, line(tree.at[i], point)]);
        for (const [i, c] of near) if (tree.cost[i] + c < tree.cost[p] + edge - EPS) { p = i; edge = c; }
      }
      const id = tree.add(point, p, edge);
      step.adds.push([id, point, p, 0]);
      for (const [i, c] of near) {
        if (tree.cost[id] + c < tree.cost[i] - EPS) { tree.move(i, id, c); step.rewires.push([i, id]); }
      }
      for (const goal of goals) if (gap(w, goal, point) <= opt.step) {
        const c = line(point, goal);
        if (c < Infinity) ends.push([id, c, goal]);
      }
      let end = -1, goal;
      for (const [i, c, q] of ends) if (tree.cost[i] + c < best - EPS) { best = tree.cost[i] + c; end = i; goal = q; }
      if (end >= 0) {
        path = tree.trace(end);
        if (gap(w, tree.at[end], goal) > EPS) path.push(goal);
        step.path = path;
        if (!star) break;
      }
    }
    return finish(w, 'tree', steps, path);
  }

  /* Two trees. One grows towards a sample, the other then runs straight at the new node. */
  function rrtConnect(w, opt) {
    const trees = [new Tree(w, [centre(w, w.start)], 0), new Tree(w, aimsOf(w), 1)], draw = sampler(w, opt), steps = [], line = lineOf(w);
    const grow = (t, to, step) => {
      const p = t.nearest(to), point = steer(w, t.at[p], to, opt.step), edge = line(t.at[p], point);
      if (edge === Infinity || gap(w, point, t.at[p]) < EPS) return -1;
      const id = t.add(point, p, edge);
      step.adds.push([id, point, p, t.id]);
      return id;
    };
    for (let k = 0; k < opt.samples; k++) {
      const [a, b] = k % 2 ? [trees[1], trees[0]] : trees;
      const sample = draw(0), step = { sample, adds: [], rewires: [] };
      steps.push(step);
      const i = grow(a, sample, step);
      if (i < 0) continue;
      const target = a.at[i];
      for (;;) {
        const near = b.nearest(target);
        const j = gap(w, b.at[near], target) < EPS ? near : grow(b, target, step);
        if (j < 0) break;
        if (gap(w, b.at[j], target) >= EPS) continue;
        const [s, g] = a.id === 0 ? [a.trace(i), b.trace(j)] : [b.trace(j), a.trace(i)];
        step.path = s.concat(g.reverse().slice(1));
        return finish(w, 'tree', steps, step.path);
      }
    }
    return finish(w, 'tree', steps, null);
  }

  const list = [
    { id: 'astar', name: 'A*', kind: 'grid', run: (w, o) => bestFirst(w, o, { weight: o.weight }),
      about: 'Expands the cell with the lowest cost so far plus estimated cost to go. Finds the cheapest grid route as long as the estimate never overshoots.' },
    { id: 'dijkstra', name: 'Dijkstra', kind: 'grid', run: (w, o) => bestFirst(w, o, { weight: 0 }),
      about: 'Expands in order of cost from the start, in every direction. Always finds the cheapest grid route, and visits the most cells to do it.' },
    { id: 'greedy', name: 'Greedy best-first', kind: 'grid', run: (w, o) => bestFirst(w, o, { useG: false }),
      about: 'Heads for whatever looks closest to the goal and ignores the cost already paid. Often quick, and easily led into dead ends.' },
    { id: 'theta', name: 'Theta*', kind: 'grid', run: (w, o) => bestFirst(w, o, { weight: o.weight, anyAngle: true }),
      about: 'A* that links a cell straight to its grandparent when nothing blocks the view, so routes turn at any angle.' },
    { id: 'bfs', name: 'Breadth-first', kind: 'grid', run: (w, o) => blind(w, o, false),
      about: 'Explores in rings of equal move count. Finds the fewest moves, but does not know that slow areas or diagonals cost more.' },
    { id: 'dfs', name: 'Depth-first', kind: 'grid', run: (w, o) => blind(w, o, true),
      about: 'Follows one branch until it runs out, then backs up. Finds a route if there is one, rarely a good one.' },
    { id: 'rrt', name: 'RRT', kind: 'tree', run: (w, o) => rrt(w, o, false),
      about: 'Throws random points at the map and grows a tree towards each. Stops at the first route, which is usually jagged.' },
    { id: 'connect', name: 'RRT-Connect', kind: 'tree', run: rrtConnect,
      about: 'Grows one tree from each end and drives them together. Very quick to a first route, with no attempt to improve it.' },
    { id: 'rrtstar', name: 'RRT*', kind: 'tree', run: (w, o) => rrt(w, o, true),
      about: 'RRT that rewires nearby nodes whenever a cheaper parent appears. Uses every sample, and the route keeps improving.' },
  ];

  const defaults = { diagonal: true, heuristic: 'octile', weight: 1, step: 2, bias: 0.05, samples: 2000, radius: 4, seed: 7 };

  /* Maps. Each fills world.cell; start and goal are always left open. */
  const maps = {
    rooms(w, rnd) {
      const { cols, rows, cell } = w, xs = [10, 20, 30], ys = [8, 16];
      for (const x of xs) for (let y = 0; y < rows; y++) cell[y * cols + x] = WALL;
      for (const y of ys) for (let x = 0; x < cols; x++) cell[y * cols + x] = WALL;
      const pick = (a, b) => a + 1 + Math.floor(rnd() * (b - a - 2));
      const bx = [-1, ...xs, cols], by = [-1, ...ys, rows];
      for (const x of xs) for (let j = 0; j < 3; j++) { const y = pick(by[j], by[j + 1]); cell[y * cols + x] = cell[(y + 1) * cols + x] = FREE; }
      for (const y of ys) for (let i = 0; i < 4; i++) { const x = pick(bx[i], bx[i + 1]); cell[y * cols + x] = cell[y * cols + x + 1] = FREE; }
    },
    maze(w, rnd) {
      const { cols, rows, cell } = w;
      cell.fill(WALL);
      const stack = [[0, 0]];
      cell[0] = FREE;
      while (stack.length) {
        const [x, y] = stack[stack.length - 1];
        const next = FLAT.slice(0, 4).filter(([a, b]) => {
          const nx = x + 2 * a, ny = y + 2 * b;
          return nx >= 0 && ny >= 0 && nx < cols && ny < rows && cell[ny * cols + nx] === WALL;
        });
        if (!next.length) { stack.pop(); continue; }
        const [a, b] = next[Math.floor(rnd() * next.length)];
        cell[(y + b) * cols + x + a] = cell[(y + 2 * b) * cols + x + 2 * a] = FREE;
        stack.push([x + 2 * a, y + 2 * b]);
      }
      for (let k = 0; k < 14; k++) { // a few loops, so there is a choice of route
        const x = 1 + 2 * Math.floor(rnd() * ((cols - 1) / 2)), y = 2 * Math.floor(rnd() * ((rows + 1) / 2));
        cell[y * cols + x] = FREE;
      }
    },
    scatter(w, rnd) { for (let i = 0; i < w.cell.length; i++) if (rnd() < 0.27) w.cell[i] = WALL; },
    trap(w) {
      for (let y = 5; y <= 19; y++) w.cell[y * w.cols + 27] = WALL;
      for (let x = 13; x <= 27; x++) w.cell[5 * w.cols + x] = w.cell[19 * w.cols + x] = WALL;
    },
    swamp(w, rnd) {
      const { cols, rows, cell } = w, blobs = [[20, 12, 8.5]];
      for (let i = 0; i < 4; i++) blobs.push([8 + rnd() * 25, rnd() * rows, 2 + rnd() * 2.5]);
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        if (blobs.some(([a, b, r]) => Math.hypot(x - a, (y - b) * 1.1) < r)) cell[y * cols + x] = SLOW;
      }
      for (let y = 4; y < 9; y++) cell[y * cols + 11] = WALL;
      for (let y = 16; y < 22; y++) cell[y * cols + 30] = WALL;
    },
    empty() {},
  };

  /* 3D spaces, filled the same way. box() writes a block, with exclusive upper corners. */
  const box = (w, [x0, y0, z0], [x1, y1, z1], kind) => {
    for (let z = Math.max(0, z0); z < Math.min(w.layers, z1); z++) for (let y = Math.max(0, y0); y < Math.min(w.rows, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(w.cols, x1); x++) w.cell[(z * w.rows + y) * w.cols + x] = kind;
    }
  };
  const spaces = {
    city(w, rnd) { // 4 x 4 towers on a street grid, with gusty air between some of them
      for (let k = 0; k < 4; k++) {
        const c = [6 + rnd() * 20, 4 + rnd() * 16, 4 + rnd() * 6], r = 3 + rnd() * 2;
        for (let i = 0; i < w.cell.length; i++) if (distance(centre(w, i), c) < r) w.cell[i] = SLOW;
      }
      for (let y = 2; y < w.rows; y += 6) for (let x = 2; x < w.cols; x += 6) {
        const tall = rnd() < 0.12 ? 0 : rnd() < 0.3 ? w.layers : 3 + Math.floor(rnd() * 7);
        box(w, [x, y, 0], [x + 4, y + 4, tall], WALL);
      }
    },
    building(w, rnd) { // three storeys of rooms, one opening in each floor slab
      const pick = (a, b) => a + Math.floor(rnd() * (b - a)), xs = [0, 11, 22, 32];
      for (const x of [10, 21]) box(w, [x, 0, 0], [x + 1, 24, 10], WALL);
      box(w, [0, 11, 0], [32, 12, 10], WALL);
      for (const z of [0, 4, 8]) {
        for (const x of [10, 21]) for (const y of [0, 12]) { const d = pick(y + 1, y + 8); box(w, [x, d, z], [x + 1, d + 2, z + 2], FREE); }
        for (let i = 0; i < 3; i++) { const d = pick(xs[i] + 1, xs[i + 1] - 3); box(w, [d, 11, z], [d + 2, 12, z + 2], FREE); }
      }
      for (const z of [3, 7]) {
        box(w, [0, 0, z], [32, 24, z + 1], WALL);
        const i = pick(0, 3), x = pick(xs[i] + 1, xs[i + 1] - 4), y = rnd() < 0.5 ? pick(1, 8) : pick(13, 20);
        box(w, [x, y, z], [x + 3, y + 3, z + 1], FREE);
      }
    },
    cave(w, rnd) { // random rock, smoothed until it clumps
      const { cols, rows, layers } = w;
      for (let i = 0; i < w.cell.length; i++) w.cell[i] = rnd() < 0.5 ? WALL : FREE;
      for (let pass = 0; pass < 4; pass++) {
        const old = w.cell.slice();
        for (let z = 0; z < layers; z++) for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
          let rock = 0;
          for (const [a, b, c] of SPACE) {
            const X = x + a, Y = y + b, Z = z + c;
            rock += X < 0 || Y < 0 || Z < 0 || X >= cols || Y >= rows || Z >= layers ? 0.6 : old[(Z * rows + Y) * cols + X];
          }
          w.cell[(z * rows + y) * cols + x] = rock > 13 ? WALL : FREE;
        }
      }
      for (const c of [w.start, w.goal]) { const [x, y, z] = centre(w, c).map(Math.floor); box(w, [x - 1, y - 1, z - 1], [x + 2, y + 2, z + 2], FREE); }
    },
    windows(w, rnd) { // two walls, each with one small way through
      for (const x of [11, 20]) {
        const y = 1 + Math.floor(rnd() * 20), z = 1 + Math.floor(rnd() * 8);
        box(w, [x, 0, 0], [x + 1, w.rows, w.layers], WALL);
        box(w, [x, y, z], [x + 1, y + 3, z + 3], FREE);
      }
    },
    open() {},
  };

  /* Deal a map, and deal again until the goal can be reached. */
  function deal(w, fill, seed) {
    for (let k = 0; k < 50; k++) {
      w.cell.fill(FREE);
      fill(w, random(seed + k * 1009));
      w.cell[w.start] = w.cell[w.goal] = FREE;
      if (blind(w, defaults, false).path) break;
    }
    return w;
  }

  function makeSpace(name = 'city', seed = 1, cols = 32, rows = 24, layers = 12) {
    const at = (x, y, z) => (z * rows + y) * cols + x;
    const w = { cols, rows, layers, cell: new Uint8Array(cols * rows * layers), start: at(1, 1, 1), goal: at(cols - 1, rows - 2, 8), slow: 5 };
    if (name === 'building') { w.start = at(2, 2, 1); w.goal = at(29, 21, 9); }
    if (name === 'cave') { w.start = at(2, 2, 2); w.goal = at(29, 21, 8); }
    if (name === 'windows' || name === 'open') { w.start = at(3, 12, 2); w.goal = at(28, 12, 8); }
    return deal(w, spaces[name], seed);
  }

  function makeWorld(name = 'rooms', seed = 1, cols = 41, rows = 25) {
    const w = { cols, rows, layers: 1, cell: new Uint8Array(cols * rows), start: 12 * cols + 4, goal: 12 * cols + 36, slow: 5 };
    if (name === 'maze') { w.start = 0; w.goal = cols * rows - 1; }
    if (name === 'rooms') { w.start = 3 * cols + 3; w.goal = 21 * cols + 37; }
    return deal(w, maps[name], seed);
  }

  return { FREE, WALL, SLOW, list, defaults, makeWorld, makeSpace, lineCost, neighbours, centre, random, mod, short, span, goalsOf, aimsOf, maps: Object.keys(maps), spaces: Object.keys(spaces) };
})();
if (typeof module !== 'undefined') module.exports = Planners;
