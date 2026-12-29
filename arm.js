/* A two-joint arm on a table, turned into a map the planners already understand.
 *
 * The arm is fixed at (0, 0). A pose is two angles: the shoulder, measured from the x axis, and the
 * elbow, measured from the upper link. The joint map puts the shoulder across and the elbow up,
 * N cells each, and marks every pose where the arm would touch an obstacle as a wall. Both angles
 * wrap round. No DOM here, so this also runs under Node.
 */
const Arm = (() => {
  const P = typeof module !== 'undefined' ? require('./planners.js') : Planners;
  const N = 72, UNIT = 360 / N; // cells per turn, degrees per cell
  const LINKS = [1.1, 0.9], REACH = LINKS[0] + LINKS[1], THICK = 0.06; // THICK is half the arm's width
  const MARGIN = 0.015; // covers the small swings between the poses that are checked
  const NEAR = 0.16; // closer than this counts as near an obstacle
  const BASE = 0.14; // obstacles stay this far from the shoulder
  const rad = Math.PI / 180;

  /* Map points and angles in degrees, -180 to 180. The elbow axis points up, so it runs against y. */
  const toPose = ([x, y]) => [x * UNIT - 180, 180 - y * UNIT];
  const toPoint = ([s, e]) => [P.mod((s + 180) / UNIT, N), P.mod((180 - e) / UNIT, N), 0.5];
  const cellOf = pose => { const [x, y] = toPoint(pose); return (Math.floor(y) % N) * N + (Math.floor(x) % N); };
  const poseOf = c => toPose(P.centre({ cols: N, rows: N }, c));

  function joints([s, e]) { // where the elbow and the hand are
    const a = s * rad, b = a + e * rad, elbow = [LINKS[0] * Math.cos(a), LINKS[0] * Math.sin(a)];
    return [elbow, [elbow[0] + LINKS[1] * Math.cos(b), elbow[1] + LINKS[1] * Math.sin(b)]];
  }
  const inReach = ([x, y]) => { const d = Math.hypot(x, y); return d <= REACH + 1e-9 && d >= LINKS[0] - LINKS[1] - 1e-9; };

  /* The poses that put the hand at a point: elbow bent left (positive) and right. Out of reach, it points that way. */
  function poses([x, y]) {
    const [a, b] = LINKS, d = Math.hypot(x, y), e = Math.acos(Math.max(-1, Math.min(1, (d * d - a * a - b * b) / (2 * a * b))));
    return [e, -e].map(q => [(Math.atan2(y, x) - Math.atan2(b * Math.sin(q), a + b * Math.cos(q))) / rad, q / rad]);
  }

  function toSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  }
  /* Free space between the arm and the nearest obstacle (negative if they overlap), and which one that is. */
  function clearance(pose, obstacles) {
    const [[ex, ey], [hx, hy]] = joints(pose);
    let room = Infinity, which = -1;
    obstacles.forEach((o, i) => {
      const d = Math.min(toSegment(o.x, o.y, 0, 0, ex, ey), toSegment(o.x, o.y, ex, ey, hx, hy)) - o.r - THICK;
      if (d < room) { room = d; which = i; }
    });
    return [room, which];
  }

  /* Fill in the joint map. A cell is open only if the arm is clear at its centre and all four corners. */
  function build(w) {
    const obs = w.obstacles, corner = new Float32Array(N * N);
    w.blame = new Int8Array(N * N).fill(-1); // the obstacle that blocks each cell
    const who = new Int8Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) [corner[y * N + x], who[y * N + x]] = clearance(toPose([x, y]), obs);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const c = y * N + x;
      let [room, which] = clearance(toPose([x + 0.5, y + 0.5]), obs);
      for (const k of [c, y * N + ((x + 1) % N), ((y + 1) % N) * N + x, ((y + 1) % N) * N + ((x + 1) % N)]) {
        if (corner[k] < room) { room = corner[k]; which = who[k]; }
      }
      w.cell[c] = room < MARGIN ? P.WALL : w.slow > 1 && room < NEAR ? P.SLOW : P.FREE;
      if (room < MARGIN) w.blame[c] = which;
    }
    const want = poses(w.target).filter((_, i) => w.elbow === 'either' || (w.elbow === 'left') === (i === 0));
    const cells = [...new Set(want.map(cellOf))];
    w.goals = inReach(w.target) ? cells.filter(c => w.cell[c] !== P.WALL) : [];
    w.goal = w.goals[0] ?? cells[0];
    // Why there is nothing to plan, if there isn't.
    w.trouble = w.cell[w.start] === P.WALL ? 'The start pose touches an obstacle'
      : !inReach(w.target) ? 'The target is out of reach'
      : !w.goals.length ? 'The arm would hit something at the target' : '';
    return w;
  }

  const polar = (r, deg) => [r * Math.cos(deg * rad), r * Math.sin(deg * rad)];
  /* Problems to start from: [obstacles as [x, y, r], where the hand starts, target]. */
  const scenes = {
    posts(rnd) {
      const turn = rnd() * 360;
      return [[0, 1, 2, 3].map(i => [...polar(0.75 + rnd() * 0.9, turn + i * 90 + rnd() * 40), 0.14 + rnd() * 0.16]), polar(1.6, turn + 10), polar(1.5, turn + 190)];
    },
    tuck(rnd) { // a disc either way round: too far out for the elbow, so fold the forearm in to pass
      const a = rnd() * 360;
      return [[90, -90].map(d => [...polar(1.62, a + d + rnd() * 24 - 12), 0.3 + rnd() * 0.06]), polar(1.75, a), polar(1.75, a + 180)];
    },
    shelf(rnd) { // a bar sticking in from one side, with the start above it and the target below
      const y = 0.3 + rnd() * 0.3, side = rnd() < 0.5 ? 1 : -1, out = [];
      for (let x = 0.6; x < 1.85; x += 0.16) out.push([side * x, y, 0.09]);
      return [out, [side * (0.9 + rnd() * 0.3), y + 0.6], [side * (1 + rnd() * 0.4), y - 0.6]];
    },
    crowd(rnd) {
      const out = [];
      for (let i = 0; i < 9; i++) out.push([...polar(0.6 + rnd() * 1.4, rnd() * 360), 0.07 + rnd() * 0.09]);
      return [out, polar(1.5, rnd() * 360), polar(1.5, rnd() * 360)];
    },
    clear: () => [[], [1.3, 0.9], [-1.2, -0.8]],
  };

  function make(name = 'posts', seed = 1) {
    const w = { cols: N, rows: N, layers: 1, wrap: [true, true, false], cell: new Uint8Array(N * N), slow: 1, elbow: 'either' };
    const plan = P.list.find(a => a.id === 'astar').run;
    for (let k = 0; k < 200; k++) {
      const [obstacles, hand, target] = scenes[name](P.random(seed + k * 1009));
      Object.assign(w, { obstacles: obstacles.map(([x, y, r]) => ({ x, y, r })), target, start: cellOf(poses(hand)[k % 2]) });
      build(w);
      if (w.trouble) continue;
      const r = plan(w, P.defaults);
      if (r.path && r.cost > 12) break; // solvable, and not already there
    }
    return w;
  }

  /* The pose a fraction f of the way along a route, moving at a steady rate. */
  function along(path, f) {
    const size = path.slice(1).map((b, i) => Math.hypot(P.short(b[0] - path[i][0], N), P.short(b[1] - path[i][1], N)));
    let left = f * size.reduce((a, b) => a + b, 0);
    for (let i = 0; i < size.length; i++) {
      if (left <= size[i] || i === size.length - 1) {
        const a = path[i], b = path[i + 1], t = size[i] ? Math.min(1, left / size[i]) : 0;
        return [P.mod(a[0] + P.short(b[0] - a[0], N) * t, N), P.mod(a[1] + P.short(b[1] - a[1], N) * t, N), 0.5];
      }
      left -= size[i];
    }
    return path[0];
  }

  return { N, UNIT, LINKS, REACH, THICK, BASE, make, build, joints, poses, poseOf, cellOf, toPose, toPoint, clearance, inReach, along, scenes: Object.keys(scenes) };
})();
if (typeof module !== 'undefined') module.exports = Arm;
