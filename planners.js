/* Path planners. No DOM here, so this file also runs under Node (see planners.test.js).
 *
 * A world is { cols, rows, cell, start, goal, slow }:
 *   cell   Uint8Array of FREE / WALL / SLOW, indexed y * cols + x
 *   slow   cost of crossing one unit of slow ground (free ground costs 1)
 *
 * Every planner returns { kind, steps, path, cost, length }. `steps` is a full recording,
 * one entry per iteration, so the page can play, pause and scrub without rerunning anything.
 *   grid step: { at, opens: [[cell, parent, g, h], ...] }
 *   tree step: { sample: [x, y], adds: [[id, x, y, parent, tree], ...], rewires: [[id, parent], ...], path? }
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

  /* Cost of the straight segment, or Infinity if it hits a wall or leaves the map.
   * Squeezing through the shared corner of a wall counts as a hit. */
  function lineCost(w, x0, y0, x1, y1) {
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy);
    const sx = Math.sign(dx), sy = Math.sign(dy);
    let cx = Math.floor(x0), cy = Math.floor(y0), t = 0, sum = 0;
    let tx = sx ? (sx > 0 ? cx + 1 - x0 : x0 - cx) / Math.abs(dx) : Infinity;
    let ty = sy ? (sy > 0 ? cy + 1 - y0 : y0 - cy) / Math.abs(dy) : Infinity;
    const at = (x, y) => (x < 0 || y < 0 || x >= w.cols || y >= w.rows ? WALL : w.cell[y * w.cols + x]);
    for (;;) {
      const c = at(cx, cy);
      if (c === WALL) return Infinity;
      const next = Math.min(tx, ty, 1);
      sum += (next - t) * (c === SLOW ? w.slow : 1);
      if (next >= 1 - EPS) return sum * len;
      t = next;
      if (Math.abs(tx - ty) < EPS) {
        if (at(cx + sx, cy) === WALL || at(cx, cy + sy) === WALL) return Infinity;
        cx += sx; cy += sy; tx += 1 / Math.abs(dx); ty += 1 / Math.abs(dy);
      } else if (tx < ty) { cx += sx; tx += 1 / Math.abs(dx); }
      else { cy += sy; ty += 1 / Math.abs(dy); }
    }
  }

  const heuristics = {
    octile: (dx, dy) => Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy),
    euclidean: (dx, dy) => Math.hypot(dx, dy),
    manhattan: (dx, dy) => dx + dy,
    chebyshev: (dx, dy) => Math.max(dx, dy),
  };

  const centre = (w, c) => [(c % w.cols) + 0.5, Math.floor(c / w.cols) + 0.5];

  function finish(w, kind, steps, path) {
    let cost = 0, length = 0;
    for (let i = 1; path && i < path.length; i++) {
      cost += lineCost(w, ...path[i - 1], ...path[i]);
      length += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    }
    return { kind, steps, path, cost: path ? cost : null, length: path ? length : null };
  }

  function chain(w, parent, c) {
    const path = [];
    for (; c >= 0; c = parent[c]) path.push(centre(w, c));
    return path.reverse();
  }

  const MOVES = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
  function neighbours(w, c, diagonal) { // [[cell, edge cost], ...]
    const [x, y] = centre(w, c), out = [];
    for (let i = 0; i < (diagonal ? 8 : 4); i++) {
      const cost = lineCost(w, x, y, x + MOVES[i][0], y + MOVES[i][1]);
      if (cost < Infinity) out.push([c + MOVES[i][0] + MOVES[i][1] * w.cols, cost]);
    }
    return out;
  }

  /* Breadth-first (queue) and depth-first (stack). Neither looks at cost. */
  function blind(w, opt, stack) {
    const n = w.cols * w.rows, parent = new Int32Array(n).fill(-1), g = new Float64Array(n);
    const seen = new Uint8Array(n), closed = new Uint8Array(n), steps = [], list = [w.start];
    seen[w.start] = 1;
    for (let head = 0; stack ? list.length : head < list.length;) {
      const at = stack ? list.pop() : list[head++];
      if (closed[at]) continue;
      closed[at] = 1;
      const opens = [];
      steps.push({ at, opens });
      if (at === w.goal) return finish(w, 'grid', steps, chain(w, parent, at));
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
    const n = w.cols * w.rows, parent = new Int32Array(n).fill(-1), g = new Float64Array(n).fill(Infinity);
    const closed = new Uint8Array(n), steps = [], heap = new Heap();
    const [gx, gy] = centre(w, w.goal), dist = heuristics[opt.heuristic] || heuristics.octile;
    const h = c => { const [x, y] = centre(w, c); return dist(Math.abs(x - gx), Math.abs(y - gy)); };
    const push = c => heap.push([(useG ? g[c] : 0) + weight * h(c), useG ? -g[c] : 0, c, g[c]]);
    g[w.start] = 0;
    push(w.start);
    while (heap.size) {
      const [, , at, gAt] = heap.pop();
      if (closed[at] || gAt > g[at]) continue; // superseded entry
      closed[at] = 1;
      const opens = [];
      steps.push({ at, opens });
      if (at === w.goal) return finish(w, 'grid', steps, chain(w, parent, at));
      for (const [c, cost] of neighbours(w, at, opt.diagonal)) {
        if (!useG && g[c] < Infinity) continue; // greedy keeps the first parent it finds
        let best = g[at] + cost, from = at;
        if (anyAngle && parent[at] >= 0) {
          const p = parent[at], direct = g[p] + lineCost(w, ...centre(w, p), ...centre(w, c));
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
    constructor(root, id) { this.id = id; this.x = [root[0]]; this.y = [root[1]]; this.parent = [-1]; this.cost = [0]; this.kids = [[]]; }
    get size() { return this.x.length; }
    at(i) { return [this.x[i], this.y[i]]; }
    add(x, y, p, edge) {
      this.x.push(x); this.y.push(y); this.parent.push(p); this.cost.push(this.cost[p] + edge); this.kids.push([]);
      return this.kids[p].push(this.size - 1), this.size - 1;
    }
    nearest(x, y) {
      let best = 0, d = Infinity;
      for (let i = 0; i < this.size; i++) {
        const e = (this.x[i] - x) ** 2 + (this.y[i] - y) ** 2;
        if (e < d) { d = e; best = i; }
      }
      return best;
    }
    within(x, y, r) {
      const out = [];
      for (let i = 0; i < this.size; i++) if ((this.x[i] - x) ** 2 + (this.y[i] - y) ** 2 <= r * r) out.push(i);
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
    trace(i) { const out = []; for (; i >= 0; i = this.parent[i]) out.push(this.at(i)); return out.reverse(); }
  }

  function steer([x0, y0], x, y, step) {
    const d = Math.hypot(x - x0, y - y0);
    return d <= step ? [x, y] : [x0 + ((x - x0) * step) / d, y0 + ((y - y0) * step) / d];
  }

  function sampler(w, opt) {
    const rnd = random(opt.seed), goal = centre(w, w.goal);
    return bias => (rnd() < bias ? goal : [rnd() * w.cols, rnd() * w.rows]);
  }

  /* RRT stops at the first route. RRT* spends its whole sample budget improving it. */
  function rrt(w, opt, star) {
    const goal = centre(w, w.goal), tree = new Tree(centre(w, w.start), 0), draw = sampler(w, opt);
    const steps = [], ends = []; // ends: nodes that see the goal, as [node, edge cost]
    const gamma = 2 * Math.sqrt(1.5) * Math.sqrt((w.cols * w.rows) / Math.PI);
    let best = Infinity, path = null;
    for (let k = 0; k < opt.samples; k++) {
      const sample = draw(opt.bias), step = { sample, adds: [], rewires: [] };
      steps.push(step);
      let p = tree.nearest(...sample);
      const [x, y] = steer(tree.at(p), ...sample, opt.step);
      let edge = lineCost(w, ...tree.at(p), x, y);
      if (edge === Infinity || Math.hypot(x - tree.x[p], y - tree.y[p]) < EPS) continue;
      let near = [];
      if (star) {
        const r = Math.min(opt.radius, gamma * Math.sqrt(Math.log(tree.size + 1) / (tree.size + 1)));
        near = tree.within(x, y, r).map(i => [i, lineCost(w, ...tree.at(i), x, y)]);
        for (const [i, c] of near) if (tree.cost[i] + c < tree.cost[p] + edge - EPS) { p = i; edge = c; }
      }
      const id = tree.add(x, y, p, edge);
      step.adds.push([id, x, y, p, 0]);
      for (const [i, c] of near) {
        if (tree.cost[id] + c < tree.cost[i] - EPS) { tree.move(i, id, c); step.rewires.push([i, id]); }
      }
      if (Math.hypot(goal[0] - x, goal[1] - y) <= opt.step) {
        const c = lineCost(w, x, y, ...goal);
        if (c < Infinity) ends.push([id, c]);
      }
      let end = -1;
      for (const [i, c] of ends) if (tree.cost[i] + c < best - EPS) { best = tree.cost[i] + c; end = i; }
      if (end >= 0) {
        path = tree.trace(end);
        if (Math.hypot(tree.x[end] - goal[0], tree.y[end] - goal[1]) > EPS) path.push(goal);
        step.path = path;
        if (!star) break;
      }
    }
    return finish(w, 'tree', steps, path);
  }

  /* Two trees. One grows towards a sample, the other then runs straight at the new node. */
  function rrtConnect(w, opt) {
    const trees = [new Tree(centre(w, w.start), 0), new Tree(centre(w, w.goal), 1)], draw = sampler(w, opt), steps = [];
    const grow = (t, x, y, step) => {
      const p = t.nearest(x, y), [nx, ny] = steer(t.at(p), x, y, opt.step);
      const edge = lineCost(w, ...t.at(p), nx, ny);
      if (edge === Infinity || Math.hypot(nx - t.x[p], ny - t.y[p]) < EPS) return -1;
      const id = t.add(nx, ny, p, edge);
      step.adds.push([id, nx, ny, p, t.id]);
      return id;
    };
    for (let k = 0; k < opt.samples; k++) {
      const [a, b] = k % 2 ? [trees[1], trees[0]] : trees;
      const sample = draw(0), step = { sample, adds: [], rewires: [] };
      steps.push(step);
      const i = grow(a, ...sample, step);
      if (i < 0) continue;
      const [x, y] = a.at(i);
      for (;;) {
        const near = b.nearest(x, y);
        let j = Math.hypot(b.x[near] - x, b.y[near] - y) < EPS ? near : grow(b, x, y, step);
        if (j < 0) break;
        if (Math.hypot(b.x[j] - x, b.y[j] - y) >= EPS) continue;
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
      about: 'Explores in rings of equal move count. Finds the fewest moves, but does not know that slow ground or diagonals cost more.' },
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
        const next = MOVES.slice(0, 4).filter(([a, b]) => {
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

  function makeWorld(name = 'rooms', seed = 1, cols = 41, rows = 25) {
    const w = { cols, rows, cell: new Uint8Array(cols * rows), start: 12 * cols + 4, goal: 12 * cols + 36, slow: 5 };
    if (name === 'maze') { w.start = 0; w.goal = cols * rows - 1; }
    if (name === 'rooms') { w.start = 3 * cols + 3; w.goal = 21 * cols + 37; }
    for (let k = 0; k < 50; k++) {
      w.cell.fill(FREE);
      maps[name](w, random(seed + k * 1009));
      w.cell[w.start] = w.cell[w.goal] = FREE;
      if (blind(w, defaults, false).path) break;
    }
    return w;
  }

  return { FREE, WALL, SLOW, list, defaults, makeWorld, lineCost, centre, maps: Object.keys(maps) };
})();
if (typeof module !== 'undefined') module.exports = Planners;
