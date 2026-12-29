/* Draws a 3D world with Three.js. One WebGL renderer serves every pane: it renders a frame,
 * then copies it onto the pane's own 2D canvas, so both panes share a camera and a context.
 *
 * World axes are x, y and z (height). Three.js wants y up, so points go in as (x, z, y).
 */
const View3D = (() => {
  const SRC = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js';
  const SRI = 'sha384-qOkzR5Ke/XkQxuGVJ9hpFEpDlcoLtWwVYhnJf06cLIZa2vaIptSqaubivErzmD5O';
  const { WALL, SLOW, centre } = Planners;
  const HOME = { az: -0.62, el: 0.72, zoom: 1 };
  /* A camera: { az, el, zoom, home, aspect, dist, mid, shift }. mid is what it looks at, as (x, height, y).
   * shift moves the picture left by that share of its width. The drone's view is the default. */
  const DRONE = { ...HOME, home: HOME, aspect: 41 / 25 };
  let cam = DRONE;
  const use = c => { cam = c ?? DRONE; };
  let T, renderer, scene, camera, parts, staticKey = '', loading;

  function load() {
    return loading ??= new Promise((done, fail) => {
      const s = document.createElement('script');
      Object.assign(s, { src: SRC, integrity: SRI, crossOrigin: 'anonymous', onload: done, onerror: () => fail(new Error('download')) });
      document.head.append(s);
    }).then(setup).catch(e => { loading = null; throw e; });
  }

  function setup() {
    T = window.THREE;
    T.ColorManagement.enabled = false; // use the page's colours exactly as written
    renderer = new T.WebGLRenderer({ antialias: true });
    renderer.outputColorSpace = T.LinearSRGBColorSpace;
    scene = new T.Scene();
    scene.background = new T.Color();
    camera = new T.PerspectiveCamera(32, 41 / 25, 1, 400);
    const add = o => { o.frustumCulled = false; scene.add(o); return o; };
    const basic = o => new T.MeshBasicMaterial(o);
    const faces = m => add(new T.Mesh(new T.BufferGeometry(), m));
    const lines = m => add(new T.LineSegments(new T.BufferGeometry(), m));
    const tint = { vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };
    parts = {
      depth: faces(basic({ ...tint, colorWrite: false, transparent: true })), // so see-through walls blend only once
      walls: faces(basic(tint)),
      slow: faces(basic({ vertexColors: true, transparent: true, opacity: 0.3, depthWrite: false })),
      tiles: lines(new T.LineBasicMaterial({ transparent: true, opacity: 0.2 })), // cell edges on the walls, while editing
      floor: lines(new T.LineBasicMaterial()),
      plane: lines(new T.LineBasicMaterial({ transparent: true, opacity: 0.55 })),
      frontier: null, seen: null, now: null,
      treeA: lines(new T.LineBasicMaterial()),
      treeB: lines(new T.LineBasicMaterial()),
      drops: lines(new T.LineBasicMaterial({ transparent: true, opacity: 0.8 })),
      route: null, ghost: null,
      // The block about to be added or removed. It shows through everything, since it may be inside a wall.
      box: add(new T.Mesh(new T.BoxGeometry(1, 1, 1), basic({ transparent: true, opacity: 0.4, depthTest: false, depthWrite: false }))),
      edge: add(new T.LineSegments(new T.EdgesGeometry(new T.BoxGeometry(1, 1, 1)), new T.LineBasicMaterial({ transparent: true, depthTest: false }))),
    };
    // What is inside goes first, then the see-through walls over it.
    parts.slow.renderOrder = 2; parts.depth.renderOrder = 3; parts.walls.renderOrder = 4; parts.tiles.renderOrder = 5; parts.plane.renderOrder = 5; parts.box.renderOrder = 6; parts.edge.renderOrder = 9;
    camera.updateProjectionMatrix();
  }

  const v3 = p => new T.Vector3(p[0], p[2], p[1]);
  const setLines = (mesh, xyz, colour) => {
    // Keep the buffer while it is big enough: this runs every frame during playback.
    let a = mesh.geometry.getAttribute('position');
    if (!a || a.array.length < xyz.length) {
      mesh.geometry.dispose();
      mesh.geometry = new T.BufferGeometry();
      a = new T.BufferAttribute(new Float32Array(Math.max(300, xyz.length * 2)), 3);
      mesh.geometry.setAttribute('position', a);
    }
    a.array.set(xyz);
    a.needsUpdate = true;
    mesh.geometry.setDrawRange(0, xyz.length / 3);
    mesh.material.color.set(colour);
  };

  /* A growable set of identical shapes. */
  function many(name, geometry, material, need) {
    const old = parts[name];
    if (old && old.instanceMatrix.count >= need) return old;
    if (old) { scene.remove(old); old.dispose(); }
    const mesh = new T.InstancedMesh(old?.geometry ?? geometry(), old?.material ?? material(), Math.max(256, need * 2));
    mesh.frustumCulled = false;
    scene.add(mesh);
    return parts[name] = mesh;
  }

  // ---- Walls, slow air and grids: rebuilt only when the world, cut or colours change ----
  const SIDES = [ // [step to neighbour, four corners, shade]
    [[1, 0, 0], [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]], 0.8],
    [[-1, 0, 0], [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]], 0.8],
    [[0, 1, 0], [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]], 0.64],
    [[0, -1, 0], [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], 0.64],
    [[0, 0, 1], [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], 1],
    [[0, 0, -1], [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]], 0.5],
  ];
  function skin(w, kind, cut, colour, section, rims, hot = -1, hotColour = colour) { // only faces that border something else
    const { cols, rows, cell } = w, pos = [], col = [], idx = [], rim = [], plain = new T.Color(colour), marked = new T.Color(hotColour), sliced = new T.Color(section), c = new T.Color();
    const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= cols || y >= rows || z >= w.layers ? -1 : cell[(z * rows + y) * cols + x]);
    for (let z = 0; z < cut; z++) for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      if (at(x, y, z) !== kind) continue;
      const mine = hot >= 0 && w.blame[(z * rows + y) * cols + x] === hot, base = mine ? marked : plain;
      for (const [d, corners, shade] of SIDES) {
        const beyond = at(x + d[0], y + d[1], z + d[2]), open = d[2] === 1 && z === cut - 1;
        if (beyond === kind && !open) continue;
        const n = pos.length / 3;
        // Higher faces are lighter. Solid rock sliced by the cut gets its own colour.
        c.copy(open && beyond === kind && !mine ? sliced : base).multiplyScalar(open && beyond === kind ? 1 : shade * (0.78 + (0.22 * (z + 1)) / w.layers));
        for (const p of corners) { pos.push(x + p[0], z + p[2], y + p[1]); col.push(c.r, c.g, c.b); }
        idx.push(n, n + 2, n + 1, n, n + 3, n + 2);
        if (rims) corners.forEach((p, i) => { const q = corners[(i + 1) % 4]; rim.push(x + p[0], z + p[2], y + p[1], x + q[0], z + q[2], y + q[1]); });
      }
    }
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new T.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    g.userData.rim = rim;
    return g;
  }
  function gridLines(w, h) {
    const out = [];
    for (let x = 0; x <= w.cols; x++) out.push(x, h, 0, x, h, w.rows);
    for (let y = 0; y <= w.rows; y++) out.push(0, h, y, w.cols, h, y);
    return out;
  }
  function still(w, version, view, ink) {
    const key = [version, view.cut, view.glass, view.editing, view.base, view.hot, ink.block, ink.air].join();
    if (key === staticKey) return;
    staticKey = key;
    for (const p of ['depth', 'walls', 'slow']) parts[p].geometry.dispose();
    parts.walls.geometry = skin(w, WALL, view.cut, ink.block, ink.section, view.editing, view.hot, ink.second);
    setLines(parts.tiles, parts.walls.geometry.userData.rim, ink.section);
    parts.depth.geometry = parts.walls.geometry;
    parts.slow.geometry = skin(w, SLOW, view.cut, ink['slow-dot'], ink['slow-dot']);
    parts.depth.visible = view.glass;
    Object.assign(parts.walls.material, { transparent: view.glass, opacity: view.glass ? 0.3 : 1 });
    parts.walls.material.needsUpdate = true;
    setLines(parts.floor, gridLines(w, 0), ink.line);
    setLines(parts.plane, gridLines(w, view.base), ink.seen);
    parts.plane.visible = view.base > 0;
    scene.background.set(ink.air);
  }

  // ---- One frame -----------------------------------------------------------------
  function aim(w) {
    const mid = cam.mid ? new T.Vector3(...cam.mid) : new T.Vector3(w.cols / 2, w.layers * 0.2, w.rows / 2);
    const d = (cam.dist ?? 67) / cam.zoom / (cam.dist ? Math.min(1, cam.aspect / 1.4) : 1); // step back from a narrow picture
    camera.aspect = cam.aspect;
    if (cam.shift) camera.setViewOffset(cam.aspect, 1, cam.shift * cam.aspect, 0, cam.aspect, 1); else camera.clearViewOffset();
    camera.updateProjectionMatrix();
    camera.position.set(mid.x + d * Math.cos(cam.el) * Math.sin(cam.az), mid.y + d * Math.sin(cam.el), mid.z + d * Math.cos(cam.el) * Math.cos(cam.az));
    camera.lookAt(mid);
    camera.updateMatrixWorld();
  }

  function cubes(name, size, list, w, paint, opacity) {
    const mesh = many(name, () => new T.BoxGeometry(size, size, size), () => new T.MeshBasicMaterial({ transparent: opacity < 1, opacity, depthWrite: opacity === 1 }), list.length);
    const m = mesh.instanceMatrix.array, c = new T.Color();
    m.fill(0, 0, list.length * 16);
    list.forEach((cell, i) => {
      const p = centre(w, cell), o = i * 16;
      m[o] = m[o + 5] = m[o + 10] = m[o + 15] = 1;
      m[o + 12] = p[0]; m[o + 13] = p[2]; m[o + 14] = p[1];
      mesh.setColorAt(i, paint(c, cell));
    });
    mesh.count = list.length;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  function tube(name, pairs, radius, colour, ghost) {
    const n = pairs.length;
    // One rounded unit shape serves as both the straight pieces and the joints.
    const mesh = many(name, () => new T.CylinderGeometry(1, 1, 1, 10), () => new T.MeshBasicMaterial(ghost ? { transparent: true, opacity: 0.35, depthTest: false } : {}), n);
    const up = new T.Vector3(0, 1, 0), m = new T.Matrix4(), q = new T.Quaternion(), s = new T.Vector3();
    let k = 0;
    for (const [from, to] of pairs) {
      const a = v3(from), b = v3(to), d = b.clone().sub(a), len = d.length();
      if (len < 1e-9) continue;
      q.setFromUnitVectors(up, d.divideScalar(len));
      mesh.setMatrixAt(k++, m.compose(a.add(b).multiplyScalar(0.5), q, s.set(radius, len + radius, radius)));
    }
    mesh.count = k;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.material.color.set(colour);
    mesh.renderOrder = ghost ? 8 : 1;
  }

  /* Draw a scene onto part of a pane's canvas: rect is [left, top, width, height]. The renderer only
   * ever grows, since resizing it for each picture would be slow. */
  function render(what, g, rect, w) {
    const [x, y, wide, high] = rect.map(Math.round), size = renderer.getSize(new T.Vector2());
    if (size.x < wide || size.y < high) renderer.setSize(Math.max(size.x, wide), Math.max(size.y, high), false);
    aim(w);
    renderer.setViewport(0, 0, wide, high);
    renderer.setScissor(0, 0, wide, high);
    renderer.setScissorTest(true);
    renderer.render(what, camera);
    g.drawImage(renderer.domElement, 0, renderer.domElement.height - high, wide, high, x, y, wide, high);
  }

  /* frame: { state, cost, top, trees, path, thick, ends, box } */
  function draw(canvas, g, w, version, view, ink, frame, rect = [0, 0, canvas.width, canvas.height]) {
    if (!canvas.width) return;
    const split = w.pieces ?? ((a, b) => [[a, b]]); // a line that goes round the back is drawn in two
    still(w, version, view, ink);

    const top = view.cut * w.cols * w.rows, open = [], done = [];
    for (let c = 0; c < top; c++) if (frame.state[c] === 1) open.push(c); else if (frame.state[c] === 2) done.push(c);
    const pale = new T.Color(ink.air), deep = new T.Color(ink.seen), hot = new T.Color(ink.open);
    cubes('frontier', 0.34, open, w, c => c.copy(hot), 1);
    cubes('seen', 0.3, done, w, (c, cell) => c.copy(pale).lerp(deep, 0.35 + 0.65 * Math.min(1, frame.cost[cell] / frame.top)), 0.6);

    ['treeA', 'treeB'].forEach((name, t) => {
      const xyz = [];
      for (const [p, parent] of frame.trees[t]) {
        if (parent < 0) continue;
        const q = frame.trees[t][parent][0];
        if (p[2] <= view.cut && q[2] <= view.cut) for (const [a, b] of split(p, q)) xyz.push(a[0], a[2], a[1], b[0], b[2], b[1]);
      }
      setLines(parts[name], xyz, t ? ink.second : ink.seen);
    });

    const route = [];
    for (let i = 1; frame.path && i < frame.path.length; i++) route.push(...split(frame.path[i - 1], frame.path[i]));
    tube('route', route, frame.thick, ink.accent, false);
    tube('ghost', route, frame.thick, ink.accent, true); // the route stays faintly visible behind walls
    const drops = []; // plumb lines and a floor shadow, to make height readable
    for (const p of frame.ends) drops.push(p[0], 0, p[1], p[0], p[2], p[1]);
    for (const [a, b] of route) drops.push(a[0], 0.03, a[1], b[0], 0.03, b[1]);
    setLines(parts.drops, drops, ink.section);

    parts.box.visible = parts.edge.visible = !!frame.box;
    if (frame.box) {
      const { lo, hi, colour } = frame.box, size = hi.map((v, i) => v - lo[i] + 1);
      for (const o of [parts.box, parts.edge]) {
        o.position.copy(v3(lo.map((v, i) => v + size[i] / 2)));
        o.scale.copy(v3(size)).addScalar(0.03);
        o.material.color.set(ink[colour]);
      }
    }

    render(scene, g, rect, w);
  }

  // ---- Screen and world ------------------------------------------------------------
  /* fx and fy are fractions of the canvas, from its top left corner. */
  function project(w, p) {
    aim(w);
    const v = v3(p).project(camera);
    return [(v.x + 1) / 2, (1 - v.y) / 2];
  }
  function ray(w, fx, fy) { // through a point on the canvas, in world axes
    aim(w);
    const d = new T.Vector3(fx * 2 - 1, 1 - fy * 2, 0.5).unproject(camera).sub(camera.position).normalize();
    return { from: [camera.position.x, camera.position.z, camera.position.y], dir: [d.x, d.z, d.y] };
  }

  /* Where the view ray meets the plane axis = at, as a point, or null. */
  function onPlane(w, fx, fy, axis, at) {
    const { from, dir } = ray(w, fx, fy), t = (at - from[axis]) / dir[axis];
    return t > 0 && Number.isFinite(t) ? from.map((v, i) => v + dir[i] * t) : null;
  }

  /* How far along an axis through a point the pointer is, in cells. Looking straight down the
   * axis that has no answer, so there moving up the screen counts instead. */
  function along(w, fx, fy, point, axis) {
    const { from, dir } = ray(w, fx, fy), b = dir[axis], flat = 1 - b * b;
    if (flat < 0.04) return (0.5 - fy) * (cam.dist ? cam.dist * 0.36 : 24);
    const r = from.map((v, i) => v - point[i]), d = r[0] * dir[0] + r[1] * dir[1] + r[2] * dir[2];
    return (r[axis] - b * d) / flat;
  }

  /* The first surface under the pointer: a visible wall (or slow air, if asked), else the floor
   * plane at height base. Returns { cell, place, axis, sign }: the cell hit (null for the floor),
   * the open cell in front of it, and which way the surface faces. */
  function surface(w, fx, fy, cut, base, slowToo) {
    const { from, dir } = ray(w, fx, fy), size = [w.cols, w.rows, Math.min(w.layers, Math.max(cut, base + 1))];
    let t = 0, end = Infinity, axis = 2;
    for (let i = 0; i < 3; i++) { // clip to the map
      if (Math.abs(dir[i]) < 1e-12) { if (from[i] < 0 || from[i] >= size[i]) return null; continue; }
      const a = -from[i] / dir[i], b = (size[i] - from[i]) / dir[i];
      if (Math.min(a, b) > t) { t = Math.min(a, b); axis = i; }
      end = Math.min(end, Math.max(a, b));
    }
    if (t >= end) return null;
    const step = dir.map(Math.sign), c = from.map((v, i) => Math.max(0, Math.min(size[i] - 1, Math.floor(v + dir[i] * (t + 1e-9)))));
    const next = c.map((v, i) => (step[i] ? (v + (step[i] > 0 ? 1 : 0) - from[i]) / dir[i] : Infinity));
    for (;;) {
      const kind = c[2] < cut ? w.cell[(c[2] * w.rows + c[1]) * w.cols + c[0]] : 0;
      if (kind === WALL || (slowToo && kind === SLOW)) {
        const place = c.slice();
        place[axis] -= step[axis];
        return { cell: c, place, axis, sign: -step[axis] };
      }
      axis = next[0] < next[1] ? (next[0] < next[2] ? 0 : 2) : next[1] < next[2] ? 1 : 2;
      if (axis === 2 && step[2] < 0 && (c[2] === base || c[2] === 0)) return { cell: null, place: c, axis: 2, sign: 1 };
      c[axis] += step[axis];
      if (c[axis] < 0 || c[axis] >= size[axis]) return null;
      next[axis] += Math.abs(1 / dir[axis]);
    }
  }
  function orbit(dx, dy) { // radians
    cam.az -= dx;
    cam.el = Math.max(0.08, Math.min(1.54, cam.el + dy));
  }
  const zoom = f => { cam.zoom = Math.max(0.6, Math.min(5, cam.zoom * f)); };
  const home = () => Object.assign(cam, cam.home);

  return { load, use, render, draw, project, onPlane, along, surface, orbit, zoom, home };
})();
