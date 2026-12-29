/* Draws the arm mode: the table with the arm on it, and beside it the joint map, where every
 * point is a pose. On a tall canvas the two are stacked. All sizes here are in CSS pixels.
 */
const ArmView = (() => {
  const { N, THICK, joints, toPose, along } = Arm;
  const VIEW = 2.2; // the table shows -VIEW to VIEW
  const tiles = document.createElement('canvas');
  tiles.width = tiles.height = N;

  function layout(w, h) { // two squares: [left, top] of each, and their side
    const s = Math.min(w, h);
    return { s, table: [0, 0], map: w > h ? [w - s, 0] : [0, h - s], k: s / (2 * VIEW) };
  }
  const onTable = (l, p) => [l.table[0] + l.s / 2 + p[0] * l.k, l.table[1] + l.s / 2 - p[1] * l.k];
  const onMap = (l, p) => [l.map[0] + (p[0] * l.s) / N, l.map[1] + (p[1] * l.s) / N];
  /* What a canvas position means: { table: [x, y] } or { map: [x, y, 0.5] }, or {} in between. */
  function read(l, x, y) {
    const inside = ([a, b]) => x >= a && y >= b && x < a + l.s && y < b + l.s;
    if (inside(l.table)) return { table: [(x - l.table[0] - l.s / 2) / l.k, -(y - l.table[1] - l.s / 2) / l.k] };
    if (inside(l.map)) return { map: [((x - l.map[0]) * N) / l.s, ((y - l.map[1]) * N) / l.s, 0.5] };
    return {};
  }

  const rgb = c => c.match(/[\d.]+/g).slice(0, 3).map(Number);
  const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

  function limb(g, l, point, width, colour, alpha) {
    const [elbow, hand] = joints(toPose(point));
    g.globalAlpha = alpha;
    g.strokeStyle = colour; g.lineWidth = width; g.lineCap = g.lineJoin = 'round';
    g.beginPath(); g.moveTo(...onTable(l, [0, 0])); g.lineTo(...onTable(l, elbow)); g.lineTo(...onTable(l, hand)); g.stroke();
    g.globalAlpha = 1;
    return { elbow, hand };
  }

  /* f: { state, cost, top, trees, sample, trail, finished, pose, start, trying, hot, probe } */
  function draw(canvas, g, w, ink, f, marker) {
    const dpr = devicePixelRatio, W = canvas.width / dpr, H = canvas.height / dpr, l = layout(W, H), { s, k } = l;
    if (!s) return;
    g.save();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = ink.bg; g.fillRect(0, 0, W, H);

    // ---- The table
    const clip = ([x, y]) => { g.save(); g.beginPath(); g.rect(x, y, s, s); g.clip(); };
    clip(l.table);
    g.fillStyle = ink.air; g.fillRect(...l.table, s, s);
    const origin = onTable(l, [0, 0]);
    g.beginPath(); g.arc(...origin, Arm.REACH * k, 0, 7); g.fillStyle = ink.floor; g.fill();
    g.setLineDash([4, 5]); g.lineWidth = 1; g.strokeStyle = ink.soft; g.stroke(); g.setLineDash([]);
    w.obstacles.forEach((o, i) => {
      g.beginPath(); g.arc(...onTable(l, [o.x, o.y]), o.r * k, 0, 7);
      g.fillStyle = i === f.hot ? ink.second : ink.wall; g.fill();
    });
    const wide = 2 * THICK * k;
    if (f.finished && f.trail && f.trail.length > 1) {
      for (let i = 0; i <= 10; i++) limb(g, l, along(f.trail, i / 10), wide, ink.seen, 0.13);
      g.beginPath(); // the path of the hand
      for (let i = 0; i <= 120; i++) g.lineTo(...onTable(l, joints(toPose(along(f.trail, i / 120)))[1]));
      g.strokeStyle = ink.accent; g.lineWidth = Math.max(1.5, s * 0.007); g.lineJoin = 'round'; g.stroke();
    }
    if (f.trying) limb(g, l, f.trying, wide, ink.open, 0.75);
    if (f.probe) limb(g, l, f.probe, wide, ink.second, 0.6);
    limb(g, l, f.start, wide, ink.ink, 0.25);
    const now = limb(g, l, f.pose, wide, ink.ink, 1);
    for (const p of [[0, 0], now.elbow]) {
      g.beginPath(); g.arc(...onTable(l, p), wide * 0.72, 0, 7); g.fillStyle = ink.ink; g.fill();
      g.beginPath(); g.arc(...onTable(l, p), wide * 0.3, 0, 7); g.fillStyle = ink.bg; g.fill();
    }
    g.beginPath(); g.arc(...onTable(l, now.hand), wide * 0.55, 0, 7); // the hand, under the markers so S and G stay readable
    g.fillStyle = ink.bg; g.fill(); g.lineWidth = 2; g.strokeStyle = ink.ink; g.stroke();
    const r = Math.max(9, s / 34);
    marker(...onTable(l, w.target), r, 'G');
    marker(...onTable(l, joints(toPose(f.start))[1]), r, 'S');
    g.restore();

    // ---- The joint map
    const c = { floor: rgb(ink.floor), wall: rgb(ink.wall), slow: rgb(ink.slow), seen: rgb(ink.seen), open: rgb(ink.open), hot: rgb(ink.second) };
    const t = tiles.getContext('2d'), image = t.createImageData(N, N);
    for (let i = 0; i < N * N; i++) {
      let v = w.cell[i] === 1 ? (f.hot >= 0 && w.blame[i] === f.hot ? c.hot : c.wall) : w.cell[i] === 2 ? c.slow : c.floor;
      if (f.state[i] === 2) v = mix(v, c.seen, 0.22 + 0.6 * Math.min(1, f.cost[i] / f.top));
      if (f.state[i] === 1) v = c.open;
      image.data.set([...v, 255], i * 4);
    }
    t.putImageData(image, 0, 0);
    clip(l.map);
    g.imageSmoothingEnabled = false;
    g.drawImage(tiles, ...l.map, s, s);
    g.beginPath(); // every 45 degrees
    for (let i = 1; i < 8; i++) { const d = (i * s) / 8; g.moveTo(l.map[0] + d, l.map[1]); g.lineTo(l.map[0] + d, l.map[1] + s); g.moveTo(l.map[0], l.map[1] + d); g.lineTo(l.map[0] + s, l.map[1] + d); }
    g.globalAlpha = 0.22; g.lineWidth = 1; g.strokeStyle = ink.soft; g.stroke(); g.globalAlpha = 1;
    /* A line the short way round. If it crosses an edge it is drawn from both ends, and the clip trims it. */
    const link = (a, b) => {
      const dx = Planners.short(b[0] - a[0], N), dy = Planners.short(b[1] - a[1], N);
      g.moveTo(...onMap(l, a)); g.lineTo(...onMap(l, [a[0] + dx, a[1] + dy]));
      if (Math.abs(a[0] + dx - b[0]) + Math.abs(a[1] + dy - b[1]) > 1e-6) { g.moveTo(...onMap(l, [b[0] - dx, b[1] - dy])); g.lineTo(...onMap(l, b)); }
    };
    f.trees.forEach((tree, i) => {
      g.beginPath();
      for (const [q, p] of tree) if (p >= 0) link(tree[p][0], q);
      g.lineWidth = 1; g.strokeStyle = i ? ink.second : ink.seen; g.stroke();
    });
    if (f.trail) {
      g.beginPath();
      for (let i = 1; i < f.trail.length; i++) link(f.trail[i - 1], f.trail[i]);
      g.lineWidth = f.finished ? Math.max(2.5, s * 0.011) : 1.5; g.lineCap = 'round'; g.strokeStyle = ink.accent; g.stroke();
    }
    const dot = (p, size, fill) => { g.beginPath(); g.arc(...onMap(l, p), size, 0, 7); g.fillStyle = fill; g.fill(); g.lineWidth = 2; g.strokeStyle = ink.bg; g.stroke(); };
    if (f.sample) { g.beginPath(); g.arc(...onMap(l, f.sample), 4, 0, 7); g.lineWidth = 1.5; g.strokeStyle = ink.accent; g.stroke(); }
    if (f.probe) dot(f.probe, 5, ink.second);
    if (f.pose !== f.start) dot(f.pose, 6, ink.ink);
    for (const q of w.goals) marker(...onMap(l, Planners.centre(w, q)), r * 0.85, 'G');
    marker(...onMap(l, f.start), r * 0.85, 'S');
    g.restore();

    // ---- Names
    g.font = '600 13px Overpass, Arial, sans-serif'; g.textBaseline = 'alphabetic'; g.lineJoin = 'round';
    const say = (text, x, y, align = 'left') => { g.textAlign = align; g.lineWidth = 4; g.strokeStyle = ink.bg; g.strokeText(text, x, y); g.fillStyle = ink.ink; g.fillText(text, x, y); };
    say('Table', l.table[0] + 8, l.table[1] + 18);
    say('Joint map', l.map[0] + 8, l.map[1] + 18);
    say('Shoulder angle →', l.map[0] + s - 8, l.map[1] + s - 8, 'right');
    g.save(); g.translate(l.map[0] + 16, l.map[1] + s - 8); g.rotate(-Math.PI / 2); say('Elbow angle →', 0, 0); g.restore();
    g.fillStyle = ink.wall; // a divider between the two squares
    if (W > H) g.fillRect(s, 0, 1, H), g.fillRect(l.map[0] - 1, 0, 1, H); else g.fillRect(0, s, W, 1), g.fillRect(0, l.map[1] - 1, W, 1);
    g.restore();
  }

  return { layout, onTable, onMap, read, draw, VIEW };
})();
