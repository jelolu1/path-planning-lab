/* The arm with a third joint: a turning base. Same idea as arm.js, but the joint map is a box:
 * base across (it goes all the way round), shoulder deep, elbow up. The shoulder and elbow have limits.
 *
 * Two answers to "does this pose hit something?" live here. build() fills the grid for the grid
 * planners, 10 degrees a cell, and closes any cell that is not clear all through. exact() checks
 * the arm itself along a movement, for the sampling planners, which need no grid.
 * No DOM here, so this also runs under Node.
 */
const Arm3 = (() => {
  const P = typeof module !== 'undefined' ? require('./planners.js') : Planners;
  const UNIT = 10, COLS = 36, ROWS = 18, LAYERS = 32; // degrees per cell; base 360, shoulder 0 to 180, elbow -160 to 160
  const BEND = (LAYERS * UNIT) / 2;
  const LINKS = [1.1, 0.9], REACH = LINKS[0] + LINKS[1], THICK = 0.07, HEIGHT = 0.5; // HEIGHT of the shoulder
  const POST = 0.1; // radius of the stand
  const NEAR = 0.16, MARGIN = 0.03; // MARGIN covers what falls between the poses that build() samples
  const FINE = 3; // samples per cell along each joint
  const FLOOR = -2, STAND = -3; // stand-ins for an obstacle's number
  const rad = Math.PI / 180;
  const SIZE = { cols: COLS, rows: ROWS, layers: LAYERS };

  /* Poses are [base, shoulder, elbow] in degrees. The shoulder is measured up from level. */
  const toPose = ([x, y, z]) => [x * UNIT - 180, y * UNIT, z * UNIT - BEND];
  const toPoint = ([b, s, e]) => [P.mod((b + 180) / UNIT, COLS), s / UNIT, (e + BEND) / UNIT];
  const inside = ([, y, z]) => y >= 0 && y <= ROWS && z >= 0 && z <= LAYERS;
  const cellOf = pose => {
    const [x, y, z] = toPoint(pose).map((v, i) => Math.max(0, Math.min([COLS, ROWS, LAYERS][i] - 1, Math.floor(v + 1e-9))));
    return (z * ROWS + y) * COLS + x;
  };
  const poseOf = c => toPose(P.centre(SIZE, c));

  /* The arm always lies in one upright plane. In it: [distance out, height] of the elbow and hand. */
  function reachOf(s, e) {
    const a = s * rad, b = a + e * rad, x = LINKS[0] * Math.cos(a), z = HEIGHT + LINKS[0] * Math.sin(a);
    return [x, z, x + LINKS[1] * Math.cos(b), z + LINKS[1] * Math.sin(b)];
  }
  function joints([b, s, e]) { // the shoulder, elbow and hand in space
    const [ex, ez, hx, hz] = reachOf(s, e), c = Math.cos(b * rad), n = Math.sin(b * rad);
    return [[0, 0, HEIGHT], [ex * c, ex * n, ez], [hx * c, hx * n, hz]];
  }
  const inReach = ([x, y, z]) => { const d = Math.hypot(x, y, z - HEIGHT); return d <= REACH + 1e-9 && d >= LINKS[0] - LINKS[1] - 1e-9; };

  /* Every pose within the joint limits that puts the hand at a point: up to four, facing it or leaning back over. */
  function poses([x, y, z]) {
    const [a, b] = LINKS, out = Math.hypot(x, y), up = z - HEIGHT, turn = Math.atan2(y, x) / rad, d2 = out * out + up * up;
    const bend = Math.acos(Math.max(-1, Math.min(1, (d2 - a * a - b * b) / (2 * a * b)))), all = [];
    for (const [base, r] of [[turn, out], [turn > 0 ? turn - 180 : turn + 180, -out]]) for (const e of [-bend, bend]) {
      let s = (Math.atan2(up, r) - Math.atan2(b * Math.sin(e), a + b * Math.cos(e))) / rad;
      s = P.mod(s + 90, 360) - 90;
      if (s >= 0 && s <= 180 && Math.abs(e / rad) <= BEND) all.push([base, s, e / rad]);
    }
    return all;
  }

  function toSegment(px, py, ax, ay, bx, by) { // squared distance
    const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    const x = px - ax - t * dx, y = py - ay - t * dy;
    return x * x + y * y;
  }
  /* Room between the arm and the floor or its own stand. Returns [room, which]. */
  function own([ex, ez, hx, hz]) {
    const low = Math.min(ez, hz) - THICK, top = HEIGHT - 0.2;
    let near = Math.min(toSegment(0, 0, ex, ez, hx, hz), toSegment(0, top, ex, ez, hx, hz), toSegment(ex, ez, 0, 0, 0, top), toSegment(hx, hz, 0, 0, 0, top));
    if (ex * hx < 0) { const z = ez + ((hz - ez) * ex) / (ex - hx); if (z > 0 && z < top) near = 0; }
    const stand = Math.sqrt(near) - THICK - POST;
    return low < stand ? [low, FLOOR] : [stand, STAND];
  }
  /* Free space around the arm (negative if it overlaps something), and what is nearest. */
  function clearance([b, s, e], obstacles) {
    const arm = reachOf(s, e), c = Math.cos(b * rad), n = Math.sin(b * rad);
    let [room, which] = own(arm);
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i], u = o.x * c + o.y * n, v = o.y * c - o.x * n; // along and across the arm's plane
      const d = Math.sqrt(v * v + Math.min(toSegment(u, o.z, 0, HEIGHT, arm[0], arm[1]), toSegment(u, o.z, arm[0], arm[1], arm[2], arm[3]))) - o.r - THICK;
      if (d < room) { room = d; which = i; }
    }
    return [room, which];
  }

  /* Cost of moving straight from a to b on the joint map, or Infinity if the arm would touch anything.
   * No part of the arm can move faster than pace, so from a pose with some room, that much is safe to skip. */
  function exact(w, a, b) {
    if (!inside(a) || !inside(b)) return Infinity;
    if (a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])))) [a, b] = [b, a]; // same answer both ways
    const way = P.span(w, a, b), len = Math.hypot(...way), touch = 0.004;
    const pace = (Math.abs(way[0]) * REACH + Math.abs(way[1]) * REACH + Math.abs(way[2]) * LINKS[1]) * UNIT * rad;
    let sum = 0;
    for (let t = 0; ;) {
      const [room] = clearance(toPose([a[0] + way[0] * t, a[1] + way[1] * t, a[2] + way[2] * t]), w.obstacles);
      if (room < touch) return Infinity;
      if (t >= 1) return sum * len;
      let skip = Math.max(room - touch / 2, touch / 2) / pace;
      if (w.slow > 1) skip = Math.min(skip, 0.2 / len);
      const next = Math.min(1, t + skip);
      sum += (next - t) * (w.slow > 1 && room < NEAR ? w.slow : 1);
      t = next;
    }
  }

  // Everything about build() that does not depend on the obstacles is worked out once.
  const LX = COLS * FINE, LY = ROWS * FINE + 1, LZ = LAYERS * FINE + 1, STEP = UNIT / FINE;
  const shapes = [], ownRoom = new Float32Array(LY * LZ), ownWhich = new Int8Array(LY * LZ);
  for (let z = 0; z < LZ; z++) for (let y = 0; y < LY; y++) {
    const shape = reachOf(y * STEP, z * STEP - BEND), i = z * LY + y;
    shapes[i] = shape;
    [ownRoom[i], ownWhich[i]] = own(shape);
  }

  function build(w) {
    const room = new Float32Array(LX * LY * LZ), who = new Int8Array(LX * LY * LZ), far = NEAR + 0.01;
    for (let x = 0; x < LX; x++) {
      const b = (x * STEP - 180) * rad, c = Math.cos(b), n = Math.sin(b), near = [];
      w.obstacles.forEach((o, i) => {
        const v = o.y * c - o.x * n;
        if (Math.abs(v) < o.r + THICK + far) near.push([o.x * c + o.y * n, o.z, v * v, o.r + THICK, i]);
      });
      for (let i = 0; i < LY * LZ; i++) {
        let best = Math.min(ownRoom[i], far), which = ownWhich[i];
        const s = shapes[i];
        for (const [u, h, v2, r, k] of near) {
          const d = Math.sqrt(v2 + Math.min(toSegment(u, h, 0, HEIGHT, s[0], s[1]), toSegment(u, h, s[0], s[1], s[2], s[3]))) - r;
          if (d < best) { best = d; which = k; }
        }
        room[i * LX + x] = best; who[i * LX + x] = which;
      }
    }
    w.blame = new Int8Array(w.cell.length).fill(-1);
    for (let z = 0, c = 0; z < LAYERS; z++) for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++, c++) {
      let least = Infinity, which = -1;
      for (let k = 0; k <= FINE; k++) for (let j = 0; j <= FINE; j++) for (let i = 0; i <= FINE; i++) {
        const q = ((z * FINE + k) * LY + y * FINE + j) * LX + ((x * FINE + i) % LX);
        if (room[q] < least) { least = room[q]; which = who[q]; }
      }
      w.cell[c] = least < MARGIN ? P.WALL : w.slow > 1 && least < NEAR ? P.SLOW : P.FREE;
      if (least < MARGIN) w.blame[c] = which;
    }
    return aim(w);
  }

  /* Goals and problems. Cheap, so it can also run on its own while something is dragged. */
  function aim(w) {
    const all = inReach(w.target) ? poses(w.target) : [], clear = pose => clearance(pose, w.obstacles)[0] > 0.004;
    w.exact = (a, b) => exact(w, a, b);
    w.aims = all.filter(clear).map(toPoint);
    w.goals = [...new Set(all.map(cellOf))].filter(c => w.cell[c] !== P.WALL);
    w.goal = w.goals[0] ?? w.start;
    // Why there is nothing to plan, if there isn't. The grid can fail where the real arm would fit.
    w.trouble = !clear(poseOf(w.start)) ? 'The start pose touches something'
      : !inReach(w.target) || !all.length ? 'The target is out of reach'
      : !w.aims.length ? 'The arm would hit something at the target' : '';
    w.gridTrouble = w.trouble || (w.cell[w.start] === P.WALL ? 'The start is too tight a spot for the 10° grid'
      : !w.goals.length ? 'The target is too tight a spot for the 10° grid' : '');
    return w;
  }

  const polar = (r, deg, z) => [r * Math.cos(deg * rad), r * Math.sin(deg * rad), z];
  const row = (from, to, n, r) => Array.from({ length: n }, (_, i) => [...from.map((v, j) => v + ((to[j] - v) * i) / (n - 1)), r]);
  /* Problems to start from: [obstacles as [x, y, z, r], where the hand starts, target]. */
  const scenes = {
    posts(rnd) { // columns to reach round or over
      const turn = rnd() * 360, out = [];
      for (let i = 0; i < 4; i++) {
        const [x, y] = polar(1 + rnd() * 0.5, turn + i * 90 + rnd() * 30, 0), h = 0.6 + rnd() * 0.9;
        out.push(...row([x, y, 0.14], [x, y, h], 4, 0.15));
      }
      return [out, polar(1.4, turn - 25, 0.5), polar(1.4, turn + 155, 0.5)];
    },
    shelf(rnd) { // from under a bar to above it
      const a = rnd() * 360, z = 1.05 + rnd() * 0.1, out = row(polar(1.5, a - 35, z), polar(1.5, a + 35, z), 9, 0.12);
      return [out, polar(1.15 + rnd() * 0.15, a, 0.3 + rnd() * 0.1), polar(1.4, a, z + 0.5)];
    },
    ring(rnd) { // put the hand through a hoop
      const a = rnd() * 360, out = [], mid = 0.95, wide = 0.68;
      for (let i = 0; i < 16; i++) {
        const t = (i * 22.5) * rad, [x, y] = polar(1.2, a, 0), side = wide * Math.cos(t);
        out.push([x - side * Math.sin(a * rad), y + side * Math.cos(a * rad), mid + wide * Math.sin(t), 0.1]);
      }
      return [out, polar(1.3, a + 110, 0.8), polar(1.7, a, 0.9)];
    },
    crowd(rnd) {
      const out = [];
      for (let i = 0; i < 10; i++) out.push([...polar(0.8 + rnd() * 1, rnd() * 360, 0.2 + rnd() * 1.4), 0.12 + rnd() * 0.12]);
      return [out, polar(1.4, rnd() * 360, 0.4), polar(1.4, rnd() * 360, 0.6)];
    },
    clear: () => [[], [1.3, 0.8, 0.4], [-1.1, -0.9, 0.9]],
  };

  function make(name = 'posts', seed = 1) {
    const w = { ...SIZE, wrap: [true, false, false], pieces, cell: new Uint8Array(COLS * ROWS * LAYERS), slow: 1 };
    const plan = P.list.find(a => a.id === 'astar').run;
    for (let k = 0; k < 60; k++) {
      const [obstacles, hand, target] = scenes[name](P.random(seed + k * 1009));
      Object.assign(w, { obstacles: obstacles.map(([x, y, z, r]) => ({ x, y, z, r })), target });
      const ways = poses(hand).map(cellOf);
      w.start = ways.find(c => clearance(poseOf(c), w.obstacles)[0] > MARGIN) ?? ways[0] ?? cellOf([0, 90, 0]);
      build(w);
      if (w.gridTrouble) continue;
      const r = plan(w, P.defaults);
      if (r.path && r.cost > 7) break; // solvable, and not already there
    }
    return w;
  }

  /* The pose a fraction f of the way along a route, moving at a steady rate. */
  function along(path, f) {
    const ring = { ...SIZE, wrap: [true, false, false] }, ways = path.slice(1).map((b, i) => P.span(ring, path[i], b)), size = ways.map(v => Math.hypot(...v));
    let left = f * size.reduce((a, b) => a + b, 0);
    for (let i = 0; i < size.length; i++) {
      if (left <= size[i] || i === size.length - 1) {
        const t = size[i] ? Math.min(1, left / size[i]) : 0, q = path[i].map((v, j) => v + ways[i][j] * t);
        return [P.mod(q[0], COLS), q[1], q[2]];
      }
      left -= size[i];
    }
    return path[0];
  }

  /* A line on the joint map as pieces that stay inside it: two if it goes round the back, else one. */
  function pieces(a, b) {
    const d = P.short(b[0] - a[0], COLS), x = a[0] + d;
    if (x >= 0 && x <= COLS) return [[a, b]];
    const edge = x < 0 ? 0 : COLS, t = (edge - a[0]) / d, mid = [1, 2].map(i => a[i] + (b[i] - a[i]) * t);
    return [[a, [edge, ...mid]], [[COLS - edge, ...mid], b]];
  }

  return { COLS, ROWS, LAYERS, UNIT, LINKS, REACH, THICK, HEIGHT, POST, FLOOR, STAND, make, build, aim, joints, poses, poseOf, cellOf, toPose, toPoint, clearance, exact, inReach, along, pieces, scenes: Object.keys(scenes) };
})();
if (typeof module !== 'undefined') module.exports = Arm3;
