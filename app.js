{
  const { WALL, SLOW, list, centre } = Planners;
  const $ = id => document.getElementById(id);
  const byId = id => list.find(a => a.id === id);
  const fmt = n => n.toFixed(1);
  const mapNames = {
    rooms: 'Rooms', maze: 'Maze', scatter: 'Scatter', trap: 'Dead end', swamp: 'Swamp', empty: 'Empty',
    city: 'City', building: 'Building', cave: 'Cave', windows: 'Windows', open: 'Open air',
    posts: 'Posts', tuck: 'Tuck in', shelf: 'Shelf', crowd: 'Crowd', clear: 'Clear table',
  };
  const LIFT = 34; // px from S or G to its height grip: above it, or below when there is no room
  const grip = y => (y < LIFT + 12 ? y + LIFT : y - LIFT);
  const LOOK = -1; // the tool that turns the view in 3D, or moves things around the arm
  const MOST = 24; // obstacles around the arm
  const firstCut = { building: 11, cave: 7 }; // sliced open at first, or there is nothing to see

  // ---- State ---------------------------------------------------------------
  /* 2D, 3D and the arm each keep their own map, history and settings. The variables below hold the
   * active one; kept holds the others while they are out of sight. */
  const KEYS = { '2d': 'path-planning-lab', '3d': 'path-planning-lab-3d', arm: 'path-planning-lab-arm' };
  const names = { '2d': Planners.maps, '3d': Planners.spaces, arm: Arm.scenes };
  const make = (m, name, seed) => ({ '2d': Planners.makeWorld, '3d': Planners.makeSpace, arm: Arm.make })[m](name, seed);
  const fresh = m => ({
    world: make(m, names[m][0], 1), map: names[m][0], mapSeed: 1,
    opt: { ...Planners.defaults, ...(m === 'arm' && { step: 3, radius: 6 }) }, tool: m === '2d' ? WALL : LOOK, speed: 55, chosen: ['astar', 'rrtstar'],
    undo: [], redo: [], cut: 12, glass: false,
  });
  const kept = {};
  let mode = '2d', version = 0; // version changes whenever any cell does, so the 3D view knows to rebuild
  let world, map, mapSeed, opt, tool, speed, chosen, undo, redo, cut, glass;
  const adopt = s => { ({ world, map, mapSeed, opt, tool, speed, chosen, undo, redo, cut, glass } = s); version++; };
  const current = () => ({ world, map, mapSeed, opt, tool, speed, chosen, undo, redo, cut, glass });
  let full = false, solo = null; // solo: the one pane shown in full screen, or null for all
  let playing = false, head = 0, max = 0, tableTimer = 0;

  const snapshot = () => (mode === 'arm'
    ? { start: world.start, target: world.target, elbow: world.elbow, obstacles: world.obstacles.map(o => ({ ...o })), map }
    : cells());
  const cells = () => ({ cell: Array.from(world.cell).join(''), start: world.start, goal: world.goal, map });
  function restore(s) {
    if (s.obstacles) {
      Object.assign(world, { start: s.start, target: s.target, elbow: s.elbow, obstacles: s.obstacles.map(o => ({ ...o })) });
      Arm.build(world);
      map = s.map;
      return;
    }
    world.cell = Uint8Array.from(s.cell, Number);
    world.start = s.start; world.goal = s.goal; map = s.map;
    version++;
  }
  function save() {
    try { localStorage.setItem(KEYS[mode], JSON.stringify({ ...snapshot(), slow: world.slow, opt, speed, chosen, cut, glass })); } catch { /* storage blocked */ }
  }
  function open(m) { // what was saved for this mode, or a fresh start
    adopt(fresh(m));
    try {
      const s = JSON.parse(localStorage.getItem(KEYS[m]));
      const n = world.cell.length, inside = c => Number.isInteger(c) && c >= 0 && c < n;
      const number = v => Number.isFinite(v);
      const good = m === 'arm'
        ? inside(s?.start) && s.target?.length === 2 && s.target.every(number) && ['either', 'left', 'right'].includes(s.elbow)
          && Array.isArray(s.obstacles) && s.obstacles.length <= MOST && s.obstacles.every(o => number(o.x) && number(o.y) && o.r > 0)
        : s && new RegExp(`^[012]{${n}}$`).test(s.cell) && inside(s.start) && inside(s.goal);
      if (good) {
        world.slow = s.slow || world.slow;
        restore(s);
        opt = { ...opt, ...s.opt };
        speed = s.speed ?? speed;
        if (byId(s.chosen?.[0]) && (s.chosen[1] === '' || byId(s.chosen[1]))) chosen = s.chosen;
        if (s.cut >= 1 && s.cut <= world.layers) cut = s.cut;
        glass = !!s.glass;
      }
    } catch { /* nothing usable saved */ }
  }
  open('2d');

  // ---- Colours: canvas needs resolved values, not var() ----------------------
  let ink = {};
  function readColours() {
    const probe = document.body.appendChild(document.createElement('span'));
    for (const k of ['floor', 'grid', 'wall', 'slow', 'slow-dot', 'seen', 'open', 'second', 'accent', 'bg', 'line', 'air', 'block', 'section', 'ink', 'soft']) {
      probe.style.color = `var(--${k})`;
      ink[k] = getComputedStyle(probe).color;
    }
    probe.remove();
  }

  // ---- Panes -----------------------------------------------------------------
  /* A pane replays one recording. State is rebuilt from step 0 only when scrubbing backwards. */
  class Pane {
    constructor(slot) {
      this.slot = slot;
      this.el = document.createElement('section');
      this.el.className = 'pane';
      const icon = '<svg viewBox="0 0 18 18" aria-hidden="true"><path/></svg>';
      const none = slot ? '<option value="">Nothing (one map)</option>' : '';
      this.el.innerHTML = `<div class="top"><div class="pick"><span class="select"><select id="planner${slot}" aria-label="${slot ? 'Compare with' : 'Planner'}">${none}${list.map(a => `<option value="${a.id}">${a.name}</option>`).join('')}</select></span></div><b></b><button class="expand">${icon}</button></div>
        <div class="map"><canvas tabindex="0" role="application" aria-label="Map. Arrow keys move the cursor, or turn the view with the Rotate tool. Page Up and Page Down change height in 3D. Enter draws, S and G place the start and goal. In arm mode, arrow keys turn the joints at the start, and with Shift they move the target."></canvas></div>
        <div class="note"><p class="probe"></p><p class="about"></p></div>`;
      [this.select, this.status, this.canvas, this.probe, this.about, this.pick, this.expand] = ['select', 'b', 'canvas', '.probe', '.about', '.pick', '.expand'].map(q => this.el.querySelector(q));
      this.select.onchange = () => { chosen[slot] = this.select.value; layout(); replan(false); };
      this.expand.onclick = () => (full && (solo === slot || !chosen[1]) ? leave() : enter(slot));
      this.g = this.canvas.getContext('2d');
      bindDrawing(this);
      sizes.observe(this.canvas);
    }
    load() {
      this.algo = byId(chosen[this.slot]);
      this.select.value = chosen[this.slot];
      this.about.textContent = this.algo.about;
      this.result = solve(this.algo);
      this.reset();
    }
    reset() {
      const n = world.cell.length;
      this.done = 0;
      this.state = new Uint8Array(n); // 1 frontier, 2 expanded
      this.parent = new Int32Array(n).fill(-1);
      this.cost = new Float64Array(n);
      this.est = new Float64Array(n).fill(NaN);
      this.top = 1;
      this.nodes = [[], []];
      if (this.result.kind === 'grid') this.state[world.start] = 1;
      else this.nodes = [[[centre(world, world.start), -1]], Planners.goalsOf(world).map(c => [centre(world, c), -1])];
      this.route = this.last = null;
    }
    seek(step) {
      step = Math.min(step, this.result.steps.length);
      if (step < this.done) this.reset();
      for (; this.done < step; this.done++) {
        const s = this.last = this.result.steps[this.done];
        if (this.result.kind === 'grid') {
          this.state[s.at] = 2;
          this.top = Math.max(this.top, this.cost[s.at]);
          for (const [c, p, g, h] of s.opens) { this.state[c] = 1; this.parent[c] = p; this.cost[c] = g; if (h !== null) this.est[c] = h; }
        } else {
          for (const [id, point, p, t] of s.adds) this.nodes[t][id] = [point, p];
          for (const [id, p] of s.rewires) this.nodes[0][id][1] = p;
          if (s.path) this.route = s.path;
        }
      }
      this.describe();
      this.draw();
    }
    get finished() { return this.done >= this.result.steps.length; }
    describe() {
      const { result: r } = this, n = this.done.toLocaleString();
      const unit = r.kind === 'grid' ? (mode === 'arm' ? 'poses expanded' : 'cells expanded') : 'samples';
      if (world.trouble) this.status.textContent = world.trouble;
      else if (!this.finished) this.status.textContent = `${n} ${unit}`;
      else if (r.path) this.status.textContent = `Cost ${price(r.cost)} after ${n} ${unit}`;
      else this.status.textContent = r.kind === 'grid' ? 'No route exists' : `No route in ${n} samples`;
    }
    /* What to trace right now: the finished route, the best one so far, or the way back from the latest cell. */
    trail() {
      if (this.result.kind === 'tree') return this.route;
      if (this.finished) return this.result.path;
      const back = [];
      for (let c = this.last ? this.last.at : -1; c >= 0; c = this.parent[c]) back.push(centre(world, c));
      return back.length ? back : null;
    }
    marker(x, y, r, label) { // in canvas pixels
      const { g } = this;
      g.beginPath(); g.arc(x, y, r, 0, 7);
      g.fillStyle = ink.accent; g.fill();
      g.lineWidth = r * 0.17; g.strokeStyle = ink.bg; g.stroke();
      g.fillStyle = ink.bg; g.font = `800 ${r * 1.2}px Overpass, Arial, sans-serif`;
      g.textAlign = 'left'; g.textBaseline = 'alphabetic';
      const m = g.measureText(label); // centre the drawn glyph, not its line box
      g.fillText(label, x + (m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2, y + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
    }
    handle(x, y, r) { // the grip above S and G that changes their height
      const { g } = this, d = y - grip(y / devicePixelRatio) * devicePixelRatio, a = r * 0.42;
      g.lineWidth = r * 0.17; g.lineCap = g.lineJoin = 'round'; g.strokeStyle = ink.accent;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x, y - d); g.stroke();
      g.beginPath(); g.arc(x, y - d, a * 1.7, 0, 7); g.fillStyle = ink.bg; g.fill(); g.stroke();
      g.beginPath();
      for (const s of [-1, 1]) { g.moveTo(x - a * 0.7, y - d + s * a * 0.35); g.lineTo(x, y - d + s * a); g.lineTo(x + a * 0.7, y - d + s * a * 0.35); }
      g.stroke();
    }
    tag(x, y, r, text) {
      const { g, canvas } = this, h = r * 1.9;
      g.font = `600 ${r * 1.25}px Overpass, Arial, sans-serif`;
      const w = g.measureText(text).width + r * 1.4;
      x = Math.max(w / 2 + 4, Math.min(canvas.width - w / 2 - 4, x)); y = Math.max(h + 4, y - r * 1.2);
      g.fillStyle = ink.wall; g.fillRect(x - w / 2, y - h, w, h);
      g.fillStyle = ink.bg; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(text, x, y - h * 0.46);
    }
    drawArm() {
      const { result: r, g } = this, start = centre(world, world.start), busy = !this.finished && this.last;
      const moving = r.path && move && head > plan && arm.held !== 'start';
      // While searching, show the pose being tried right now.
      const trying = !busy ? null : r.kind === 'grid' ? centre(world, this.last.at) : this.last.adds.length ? this.last.adds[this.last.adds.length - 1][1] : null;
      ArmView.draw(this.canvas, g, world, ink, {
        state: this.state, cost: this.cost, top: this.top, trees: this.nodes, sample: busy && r.kind === 'tree' ? this.last.sample : null,
        trail: this.trail(), finished: this.finished, start, trying, hot: arm.hot, probe: arm.probe,
        pose: moving ? Arm.along(r.path, (head - plan) / move) : start,
      }, (x, y, size, label) => this.marker(x, y, size, label));
    }
    draw3() {
      const { g, canvas } = this, ends = [centre(world, world.start), centre(world, world.goal)];
      const editing = tool !== LOOK, box = preview(this);
      const bare = editing && !playing; // while building, only the route is shown, not the search around it
      View3D.draw(canvas, g, world, version, { cut, glass, editing, base: tool > 0 ? base : 0 }, ink, {
        state: bare ? [] : this.state, cost: this.cost, top: this.top, trees: bare ? [[], []] : this.nodes,
        path: this.trail(), thick: this.finished ? 0.2 : 0.09, ends, box,
      });
      const px = p => { const [x, y] = View3D.project(world, p); return [x * canvas.width, y * canvas.height]; };
      const r = Math.max(9 * devicePixelRatio, canvas.width / 62);
      if (this.result.kind === 'tree' && this.last && !this.finished) {
        g.beginPath(); g.arc(...px(this.last.sample), r * 0.4, 0, 7);
        g.lineWidth = r * 0.16; g.strokeStyle = ink.accent; g.stroke();
      }
      ends.forEach((p, i) => { this.handle(...px(p), r); this.marker(...px(p), r, 'SG'[i]); });
      if (box?.size) { // say how big it is, just above it
        const { lo, hi } = box, top = [(lo[0] + hi[0] + 1) / 2, (lo[1] + hi[1] + 1) / 2, hi[2] + 1];
        this.tag(...px(top), r, hi.map((v, i) => v - lo[i] + 1).join(' × '));
      }
    }
    draw() {
      if (mode === '3d') { this.draw3(); return; }
      if (mode === 'arm') { this.drawArm(); return; }
      const { g, canvas } = this, { cols, rows, cell } = world;
      const k = canvas.width / cols;
      if (!k) return;
      const line = (pts, width, colour) => {
        g.beginPath();
        pts.forEach(([x, y], i) => (i ? g.lineTo(x * k, y * k) : g.moveTo(x * k, y * k)));
        g.lineWidth = Math.max(1, width * k); g.strokeStyle = colour; g.lineJoin = g.lineCap = 'round';
        g.stroke();
      };
      g.fillStyle = ink.floor;
      g.fillRect(0, 0, canvas.width, canvas.height);
      const walls = [];
      for (let c = 0; c < cell.length; c++) {
        // Snap to device pixels so neighbouring cells meet without seams.
        const x = c % cols, y = Math.floor(c / cols), l = Math.round(x * k), t = Math.round(y * k);
        const w = Math.round((x + 1) * k) - l, h = Math.round((y + 1) * k) - t;
        const fill = (colour, alpha = 1) => { g.globalAlpha = alpha; g.fillStyle = colour; g.fillRect(l, t, w, h); g.globalAlpha = 1; };
        if (cell[c] === WALL) { walls.push([l, t, w, h]); continue; }
        if (cell[c] === SLOW) fill(ink.slow);
        if (this.state[c] === 2) fill(ink.seen, 0.22 + 0.6 * Math.min(1, this.cost[c] / this.top));
        if (this.state[c] === 1) fill(ink.open);
        if (cell[c] === SLOW) {
          g.fillStyle = ink['slow-dot'];
          for (const [a, b] of [[0.28, 0.28], [0.72, 0.72]]) { g.beginPath(); g.arc((x + a) * k, (y + b) * k, k * 0.1, 0, 7); g.fill(); }
        }
      }
      g.beginPath();
      for (let x = 1; x < cols; x++) { g.moveTo(Math.round(x * k) + 0.5, 0); g.lineTo(Math.round(x * k) + 0.5, canvas.height); }
      for (let y = 1; y < rows; y++) { g.moveTo(0, Math.round(y * k) + 0.5); g.lineTo(canvas.width, Math.round(y * k) + 0.5); }
      g.lineWidth = 1; g.strokeStyle = ink.grid; g.globalAlpha = 0.7; g.stroke(); g.globalAlpha = 1;
      g.fillStyle = ink.wall; // after the grid lines, so walls read as solid
      for (const r of walls) g.fillRect(...r);

      if (this.result.kind === 'tree') {
        this.nodes.forEach((tree, t) => {
          g.beginPath();
          for (const [q, p] of tree) if (p >= 0) { g.moveTo(tree[p][0][0] * k, tree[p][0][1] * k); g.lineTo(q[0] * k, q[1] * k); }
          g.lineWidth = Math.max(1, k * 0.08); g.strokeStyle = t ? ink.second : ink.seen; g.stroke();
        });
        if (this.last && !this.finished) {
          const [x, y] = this.last.sample;
          g.beginPath(); g.arc(x * k, y * k, k * 0.35, 0, 7);
          g.lineWidth = Math.max(1, k * 0.14); g.strokeStyle = ink.accent; g.stroke();
        }
      }
      const trail = this.trail();
      if (trail) line(trail, this.finished ? 0.32 : 0.14, ink.accent);
      for (const [c, label] of [[world.start, 'S'], [world.goal, 'G']]) {
        const [x, y] = centre(world, c);
        this.marker(x * k, y * k, k * 0.95, label);
      }
      if (this.cursor != null && document.activeElement === canvas) {
        const [x, y] = centre(world, this.cursor);
        g.lineWidth = Math.max(2, k * 0.16); g.strokeStyle = ink.accent;
        g.strokeRect((x - 0.5) * k, (y - 0.5) * k, k, k);
      }
    }
    inspect(c) {
      if (c == null) { this.probe.textContent = ''; return; }
      const three = mode === '3d', [x, y, z] = centre(world, c).map(Math.floor);
      const kind = (three ? ['Open air', 'Wall', 'Slow air'] : ['Open ground', 'Wall', 'Slow ground'])[world.cell[c]];
      let text = `${kind} at ${x}, ${y}${three ? `, height ${z + 1}` : ''}`;
      if (this.result.kind === 'grid' && this.state[c]) {
        text += `: cost so far ${fmt(this.cost[c])}`;
        if (!Number.isNaN(this.est[c])) text += `, estimate to goal ${fmt(this.est[c])}`;
      }
      this.probe.textContent = text;
    }
  }

  // ---- Drawing on the map ------------------------------------------------------
  function record(before) { undo.push(before); if (undo.length > 100) undo.shift(); redo = []; refresh(); }
  const remember = () => record(snapshot());

  function setCell(c, value) {
    if (c === world.start || c === world.goal || world.cell[c] === value) return false;
    world.cell[c] = value;
    version++;
    map = '';
    return true;
  }
  function setEnd(which, c) {
    if (c === world.start || c === world.goal || world.cell[c] === WALL) return false;
    world[which] = c;
    map = '';
    return true;
  }

  function bindDrawing(pane) {
    const { canvas } = pane;
    let drag = null;
    const point = e => {
      const b = canvas.getBoundingClientRect();
      const x = Math.floor(((e.clientX - b.left) / canvas.clientWidth) * world.cols);
      const y = Math.floor(((e.clientY - b.top) / canvas.clientHeight) * world.rows);
      return [Math.max(0, Math.min(world.cols - 1, x)), Math.max(0, Math.min(world.rows - 1, y))];
    };
    const near = (c, [x, y]) => Math.hypot((c % world.cols) - x, Math.floor(c / world.cols) - y) < 1.5;

    canvas.addEventListener('pointerdown', e => {
      if (mode !== '2d' || e.button) return;
      canvas.setPointerCapture(e.pointerId);
      const p = point(e);
      drag = { at: p, before: snapshot(), changed: false, end: near(world.start, p) ? 'start' : near(world.goal, p) ? 'goal' : null };
      stroke(p);
    });
    canvas.addEventListener('pointermove', e => {
      if (mode !== '2d') return;
      const p = point(e);
      if (drag) stroke(p);
      pane.inspect(p[1] * world.cols + p[0]);
      if (!drag) canvas.style.cursor = near(world.start, p) || near(world.goal, p) ? 'grab' : '';
    });
    canvas.addEventListener('pointerleave', () => pane.inspect(null));
    const stop = () => {
      if (drag?.changed) record(drag.before);
      drag = null;
    };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);

    function stroke(p) {
      let hit = false;
      if (drag.end) hit = setEnd(drag.end, p[1] * world.cols + p[0]);
      else { // fill in cells skipped by a fast pointer
        const [x0, y0] = drag.at, n = Math.max(Math.abs(p[0] - x0), Math.abs(p[1] - y0), 1);
        for (let i = 0; i <= n; i++) {
          const x = Math.round(x0 + ((p[0] - x0) * i) / n), y = Math.round(y0 + ((p[1] - y0) * i) / n);
          hit = setCell(y * world.cols + x, tool) || hit;
        }
      }
      drag.at = p;
      if (hit) { drag.changed = true; edited(); }
    }

    canvas.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const move = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (mode === '3d') { keys3(pane, e, move); return; }
      if (mode === 'arm') { keysArm(e, move); return; }
      const c = pane.cursor ?? world.start;
      if (move) {
        const x = Math.max(0, Math.min(world.cols - 1, (c % world.cols) + move[0]));
        const y = Math.max(0, Math.min(world.rows - 1, Math.floor(c / world.cols) + move[1]));
        pane.cursor = y * world.cols + x;
        pane.draw();
        pane.inspect(pane.cursor);
      } else if (['Enter', 's', 'g'].includes(e.key)) {
        const before = snapshot();
        const ok = e.key === 'Enter' ? setCell(c, tool) : setEnd(e.key === 's' ? 'start' : 'goal', c);
        if (ok) { undo.push(before); redo = []; edited(); refresh(); }
      } else return;
      e.preventDefault();
    });
    canvas.addEventListener('focus', () => { if (canvas.matches(':focus-visible')) { pane.cursor ??= world.start; pane.draw(); } });
    canvas.addEventListener('blur', () => { pane.cursor = null; pane.draw(); });
    bindBuilding(pane);
    bindArm(pane);
  }

  // ---- The arm ------------------------------------------------------------------------
  /* held   what is being dragged: 'start', 'target', 'move' or 'size' (an obstacle), or 'pose' or 'goal' on the joint map
   * hot    the obstacle to highlight, on the table and as the poses it blocks
   * probe  the pose under the pointer on the joint map */
  const arm = { held: null, hot: -1, probe: null };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function setHand(p) { // put the start pose's hand at p, keeping the elbow bent the same way
    const left = Arm.poseOf(world.start)[1] >= 0;
    world.start = Arm.cellOf(Arm.poses(p)[left ? 0 : 1]);
  }
  function setTarget(p) {
    const d = Math.hypot(...p) || 1e-6, far = clamp(d, Arm.LINKS[0] - Arm.LINKS[1] + 0.02, Arm.REACH - 0.02) / d;
    world.target = p.map(v => v * far);
  }
  function place(o, [x, y]) { // on the table, but clear of the shoulder
    x = clamp(x, -ArmView.VIEW, ArmView.VIEW); y = clamp(y, -ArmView.VIEW, ArmView.VIEW);
    const d = Math.hypot(x, y) || 1e-6, out = Math.max(1, (o.r + Arm.BASE) / d);
    o.x = x * out; o.y = y * out;
  }

  function bindArm(pane) {
    const { canvas } = pane;
    let before = null, changed = false, off = [0, 0], which = -1;
    const frame = () => ArmView.layout(canvas.clientWidth, canvas.clientHeight);
    const at = e => { const b = canvas.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
    /* What is under the pointer: [kind, obstacle index]. */
    const find = (l, p) => {
      const near = (q, r) => Math.hypot(q[0] - p[0], q[1] - p[1]) < r, spot = ArmView.read(l, ...p);
      if (spot.map) {
        if (near(ArmView.onMap(l, centre(world, world.start)), 15)) return ['pose', -1];
        return [world.goals.some(c => near(ArmView.onMap(l, centre(world, c)), 15)) ? 'goal' : null, -1];
      }
      if (!spot.table) return [null, -1];
      if (near(ArmView.onTable(l, Arm.joints(Arm.poseOf(world.start))[1]), 16)) return ['start', -1];
      if (near(ArmView.onTable(l, world.target), 16)) return ['target', -1];
      for (let i = world.obstacles.length - 1; i >= 0; i--) {
        const o = world.obstacles[i], d = Math.hypot(spot.table[0] - o.x, spot.table[1] - o.y) * l.k, r = o.r * l.k;
        if (d < r + 6) return [d > r - Math.min(6, r * 0.35) && tool ? 'size' : 'move', i];
      }
      return [null, -1];
    };

    canvas.addEventListener('pointerdown', e => {
      if (mode !== 'arm' || e.button) return;
      const l = frame(), p = at(e), spot = ArmView.read(l, ...p);
      let kind;
      [kind, which] = find(l, p);
      before = snapshot(); changed = false; off = [0, 0];
      if (!tool) { // erase
        if (which < 0) return;
        world.obstacles.splice(which, 1);
        arm.hot = -1;
        Arm.build(world); map = ''; record(before); edited();
        return;
      }
      if (!kind && tool === WALL && spot.table) {
        if (world.obstacles.length >= MOST) { pane.probe.textContent = `That's the limit of ${MOST} obstacles. Erase one first.`; return; }
        const o = { x: 0, y: 0, r: 0.08 };
        place(o, spot.table);
        which = world.obstacles.push(o) - 1;
        kind = 'size'; changed = true;
        Arm.build(world); map = ''; edited();
      }
      if (!kind) return;
      canvas.setPointerCapture(e.pointerId);
      const held = kind === 'start' ? Arm.joints(Arm.poseOf(world.start))[1] : kind === 'target' ? world.target : kind === 'move' ? [world.obstacles[which].x, world.obstacles[which].y] : null;
      if (held) off = held.map((v, i) => v - spot.table[i]); // so it doesn't jump to the pointer
      arm.held = kind; arm.hot = which; arm.probe = null;
      canvas.style.cursor = 'grabbing';
      redraw();
    });
    canvas.addEventListener('pointermove', e => {
      if (mode !== 'arm') return;
      const l = frame(), p = at(e);
      if (!arm.held) { look(l, p); return; }
      const s = l.s, inMap = arm.held === 'pose' || arm.held === 'goal', [ox, oy] = inMap ? l.map : l.table;
      // Stay in the square the drag began in.
      const spot = ArmView.read({ ...l, table: inMap ? [-1e6, 0] : l.table, map: inMap ? l.map : [-1e6, 0] }, clamp(p[0], ox, ox + s - 0.01), clamp(p[1], oy, oy + s - 0.01));
      const q = inMap ? spot.map : spot.table.map((v, i) => v + off[i]), o = world.obstacles[which];
      if (arm.held === 'start') setHand(q);
      else if (arm.held === 'target') setTarget(q);
      else if (arm.held === 'move') place(o, q);
      else if (arm.held === 'size') o.r = clamp(Math.hypot(q[0] - o.x, q[1] - o.y), 0.05, Math.min(0.9, Math.hypot(o.x, o.y) - Arm.BASE));
      else if (arm.held === 'pose') world.start = Arm.cellOf(Arm.toPose(q));
      else {
        const pose = Arm.toPose(q);
        setTarget(Arm.joints(pose)[1]);
        if (world.elbow !== 'either') world.elbow = pose[1] >= 0 ? 'left' : 'right';
      }
      changed = true; map = '';
      Arm.build(world);
      edited();
    });
    const stop = () => {
      if (mode !== 'arm' || !arm.held) return;
      arm.held = null; arm.hot = -1;
      canvas.style.cursor = '';
      if (changed) record(before);
      redraw();
    };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
    canvas.addEventListener('pointerleave', () => {
      if (mode !== 'arm' || arm.held) return;
      arm.hot = -1; arm.probe = null; pane.inspect(null); redraw();
    });

    function look(l, p) { // hovering links the two pictures
      const [kind, i] = find(l, p), { map: q } = ArmView.read(l, ...p);
      canvas.style.cursor = !tool ? (i >= 0 ? 'pointer' : 'default') : kind === 'size' ? 'nwse-resize' : kind ? 'grab' : tool === WALL && !q ? 'crosshair' : 'default';
      arm.probe = q ?? null; arm.hot = i;
      if (!q) pane.probe.textContent = i >= 0 ? 'The highlighted poses on the joint map are the ones this obstacle blocks.' : '';
      else {
        const pose = Arm.toPose(q), c = Arm.cellOf(pose), blocked = world.cell[c] === WALL;
        if (blocked) arm.hot = world.blame[c];
        let text = `Shoulder ${Math.round(pose[0])}°, elbow ${Math.round(pose[1])}°: `;
        text += blocked ? 'the arm would hit the highlighted obstacle' : world.cell[c] === SLOW ? 'close to an obstacle' : 'clear';
        if (pane.result.kind === 'grid' && pane.state[c]) text += `, cost so far ${price(pane.cost[c])}`;
        pane.probe.textContent = text;
      }
      redraw();
    }
  }

  function keysArm(e, way) { // arrows turn the start pose's joints; with Shift they move the target
    if (!way) return;
    e.preventDefault();
    const before = snapshot(), n = Arm.N, x = world.start % n, y = Math.floor(world.start / n);
    if (e.shiftKey) setTarget([world.target[0] + way[0] * 0.05, world.target[1] - way[1] * 0.05]);
    else world.start = Planners.mod(y + way[1], n) * n + Planners.mod(x + way[0], n);
    Arm.build(world); map = ''; record(before); edited();
  }

  // ---- Building in 3D ---------------------------------------------------------------
  /* Every edit is a box, made in two moves. First drag a rectangle across the surface you point at,
   * then pull it: outwards to add, inwards to erase. build holds the box in progress:
   *   stage  'base' while the rectangle is dragged, 'pull' while its depth is set
   *   a, b   opposite corner cells of the rectangle
   *   axis, face, way   the surface's axis and position, and which way the box grows (+1 or -1)
   *   depth, grab   cells deep, and the offset that keeps the depth steady when a pull starts */
  let build = null, hover = null, base = 0;
  const colours = { [WALL]: 'seen', [SLOW]: 'slow-dot', 0: 'accent' };
  const sizeOf = () => [world.cols, world.rows, world.layers];
  const indexOf = p => (p[2] * world.rows + p[1]) * world.cols + p[0];

  function boxOf(b) {
    const lo = b.a.map((v, i) => Math.min(v, b.b[i])), hi = b.a.map((v, i) => Math.max(v, b.b[i]));
    if (b.way > 0) hi[b.axis] = lo[b.axis] + b.depth - 1; else if (b.way < 0) lo[b.axis] = hi[b.axis] - b.depth + 1;
    return { lo, hi };
  }
  function preview(pane) { // what to outline: the box in progress, or the cell a press would start from
    const b = build || hover;
    if (tool === LOOK) return null;
    if (b) return { ...boxOf(b), colour: colours[tool], size: !!build };
    if (document.activeElement !== pane.canvas || pane.cursor == null) return null;
    const p = centre(world, pane.cursor).map(Math.floor);
    return { lo: p, hi: p, colour: colours[tool] };
  }
  function drop() { build = hover = null; hint(); redraw(); }
  function finish() {
    const { lo, hi } = boxOf(build), before = snapshot();
    let hit = false;
    for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) {
      const c = indexOf([x, y, z]);
      if (tool === SLOW && world.cell[c] === WALL) continue; // slow air flows around walls
      hit = setCell(c, tool) || hit;
    }
    if (tool && hi[2] >= cut) cut = hi[2] + 1; // never build something that is then cut out of view
    drop();
    if (hit) { record(before); edited(); }
  }

  function bindBuilding(pane) {
    const { canvas } = pane;
    const fingers = new Map(); // pointers now on the canvas, by id
    let turning = false, held = null; // held: the end being dragged, as { which, lift, from, before, changed, off }
    let pressed = null; // where a pull was pressed, to tell a click from a drag
    const spot = e => { // position as fractions of the canvas
      const b = canvas.getBoundingClientRect();
      return [(e.clientX - b.left) / canvas.clientWidth, (e.clientY - b.top) / canvas.clientHeight];
    };
    const target = at => { // the box a press here would start, or null
      const s = View3D.surface(world, ...at, cut, tool ? base : 0, !tool);
      if (!s || (!tool && !s.cell)) return null;
      const from = tool ? s.place : s.cell;
      if (from.some((v, i) => v < 0 || v >= sizeOf()[i])) return null;
      const face = s.sign > 0 ? s.place[s.axis] : s.place[s.axis] + 1;
      return { stage: 'base', a: from, b: from, axis: s.axis, face, way: tool ? s.sign : -s.sign, depth: 1, grab: 0 };
    };
    const reach = at => { // how far along the pull axis the pointer is
      const p = build.b.map(v => v + 0.5);
      p[build.axis] = build.face;
      return View3D.along(world, ...at, p, build.axis) * build.way;
    };
    const steady = at => { if (build?.stage === 'pull') build.grab = build.depth - reach(at); };
    const pull = at => {
      const i = build.axis, room = build.way > 0 ? sizeOf()[i] - build.a[i] : build.a[i] + 1;
      build.depth = Math.max(1, Math.min(room, Math.round(reach(at) + build.grab)));
    };
    const endAt = at => {
      const px = ([x, y]) => Math.hypot((x - at[0]) * canvas.clientWidth, (y - at[1]) * canvas.clientHeight);
      for (const which of ['start', 'goal']) {
        const p = View3D.project(world, centre(world, world[which]));
        if (px([p[0], grip(p[1] * canvas.clientHeight) / canvas.clientHeight]) < 15) return { which, lift: true };
        if (px(p) < 17) return { which, lift: false };
      }
      return null;
    };

    function moveEnd(pointer) {
      const at = pointer.map((v, i) => v - held.off[i]); // as if the end itself had been grabbed
      const p = centre(world, world[held.which]), size = sizeOf(), q = p.map(Math.floor);
      if (held.lift) q[2] = Math.floor(held.from[2] + View3D.along(world, ...at, held.from, 2));
      else {
        const hit = View3D.onPlane(world, ...at, 2, p[2]);
        if (!hit) return;
        q[0] = Math.floor(hit[0]); q[1] = Math.floor(hit[1]);
      }
      if (setEnd(held.which, indexOf(q.map((v, i) => Math.max(0, Math.min(size[i] - 1, v)))))) { held.changed = true; edited(); }
    }

    canvas.addEventListener('pointerdown', e => {
      if (mode !== '3d') return;
      const at = spot(e);
      fingers.set(e.pointerId, [e.clientX, e.clientY]);
      canvas.setPointerCapture(e.pointerId);
      if (fingers.size === 2) { // a second finger means turn and zoom
        if (held?.changed) { restore(held.before); replan(); }
        if (build?.stage === 'base') build = null;
        held = pressed = null; turning = true;
        hint(); redraw();
        return;
      }
      if (e.button) { turning = true; return; }
      if (build?.stage === 'pull') { steady(at); pressed = at; return; }
      const end = endAt(at);
      if (end) {
        const from = centre(world, world[end.which]), p = View3D.project(world, from);
        held = { ...end, from, before: snapshot(), changed: false, off: [at[0] - p[0], at[1] - p[1]] };
        return;
      }
      build = tool === LOOK ? null : target(at);
      hover = null;
      if (!build) turning = true; // dragging from empty space turns the view, whatever the tool
      hint(); redraw();
    });
    canvas.addEventListener('pointermove', e => {
      if (mode !== '3d') return;
      const at = spot(e), was = fingers.get(e.pointerId);
      if (turning && was) {
        const now = [e.clientX, e.clientY], share = 1 / fingers.size, turn = 4 / canvas.clientWidth;
        if (fingers.size === 2) {
          const [other] = [...fingers].filter(([id]) => id !== e.pointerId).map(([, p]) => p);
          const gap = p => Math.hypot(p[0] - other[0], p[1] - other[1]);
          View3D.zoom(gap(now) / Math.max(1, gap(was)));
        }
        View3D.orbit((now[0] - was[0]) * turn * share, (now[1] - was[1]) * turn * share);
        fingers.set(e.pointerId, now);
        steady(at);
        redraw();
        return;
      }
      if (held) { moveEnd(at); return; }
      if (build?.stage === 'base') {
        const hit = View3D.onPlane(world, ...at, build.axis, build.face), size = sizeOf();
        if (hit) build.b = hit.map((v, i) => (i === build.axis ? build.a[i] : Math.max(0, Math.min(size[i] - 1, Math.floor(v)))));
      } else if (build) pull(at);
      else {
        const end = endAt(at);
        canvas.style.cursor = end ? (end.lift ? 'ns-resize' : 'grab') : '';
        if (tool === LOOK) return;
        hover = end || e.pointerType === 'touch' ? null : target(at);
        pane.inspect(hover ? indexOf(hover.a) : null);
      }
      redraw();
    });
    const stop = e => {
      if (!fingers.delete(e.pointerId)) return;
      const at = spot(e), cancelled = e.type === 'pointercancel';
      if (turning) { if (!fingers.size) turning = false; steady(at); return; }
      if (held) { if (held.changed) record(held.before); held = null; return; }
      if (!build) return;
      if (cancelled) drop();
      else if (build.stage === 'base') { build.stage = 'pull'; hint(); redraw(); } // grab stays 0: the end of the box follows the pointer
      else if (pressed) { pressed = null; finish(); }
    };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
    canvas.addEventListener('pointerleave', () => {
      if (mode !== '3d') return;
      pane.inspect(null);
      if (hover) { hover = null; redraw(); }
    });
    canvas.addEventListener('contextmenu', e => { if (mode === '3d') e.preventDefault(); });
    canvas.addEventListener('wheel', e => {
      // Until the map has been clicked, scrolling still belongs to the page.
      if (mode !== '3d' || !(full || e.ctrlKey || document.activeElement === canvas)) return;
      e.preventDefault();
      View3D.zoom(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
      steady(spot(e));
      redraw();
    }, { passive: false });
  }

  /* Keyboard: arrows and Page Up/Down move a cursor. Enter marks one corner, Enter again the opposite one. */
  function keys3(pane, e, move) {
    const lift = { PageUp: 1, PageDown: -1 }[e.key] || 0;
    if (tool === LOOK) {
      if (move) View3D.orbit(-move[0] * 0.1, -move[1] * 0.1);
      else if (e.key === '+' || e.key === '=') View3D.zoom(1.15);
      else if (e.key === '-') View3D.zoom(1 / 1.15);
      else return;
    } else if (move || lift) {
      const size = sizeOf(), at = centre(world, pane.cursor ?? world.start).map(Math.floor);
      const p = [at[0] + (move?.[0] || 0), at[1] + (move?.[1] || 0), at[2] + lift].map((v, i) => Math.max(0, Math.min(size[i] - 1, v)));
      pane.cursor = indexOf(p);
      hover = null;
      if (build?.stage === 'keys') build.b = p;
      pane.inspect(pane.cursor);
    } else if (e.key === 'Enter') {
      const p = centre(world, pane.cursor ?? world.start).map(Math.floor);
      if (build?.stage === 'keys') finish(); else build = { stage: 'keys', a: p, b: p, axis: 2, way: 0 };
      hint();
    } else if (e.key === 's' || e.key === 'g') {
      const before = snapshot();
      if (setEnd(e.key === 's' ? 'start' : 'goal', pane.cursor ?? world.start)) { record(before); edited(); }
    } else return;
    e.preventDefault();
    redraw();
  }

  // ---- Planning and playback ---------------------------------------------------
  const sizes = new ResizeObserver(() => {
    for (const p of panes) {
      if (fit(p) && p.result) p.draw();
    }
  });
  function fit({ canvas }) { // match the canvas to its size on the page; true if that changed it
    const w = Math.round(canvas.clientWidth * devicePixelRatio), h = Math.round(canvas.clientHeight * devicePixelRatio);
    if (!w || (canvas.width === w && canvas.height === h)) return false;
    canvas.width = w; canvas.height = h;
    return true;
  }
  const panes = [];
  panes.push(new Pane(0), new Pane(1));
  $('panes').append(...panes.map(p => p.el));
  const live = () => panes.filter(p => chosen[p.slot]);

  function layout() {
    const one = !chosen[1];
    $('panes').classList.toggle('one', one);
    // With one map, its second picker moves up beside the first so comparing can be turned back on.
    const picker = panes[1].select, box = picker.parentElement;
    if (one) { picker.value = ''; panes[0].pick.append(box); picker.options[0].textContent = 'Compare with…'; }
    else { panes[1].pick.append(box); picker.options[0].textContent = 'Nothing (one map)'; }
    if (one && solo) solo = 0;
    for (const p of panes) {
      const alone = full && (one || solo === p.slot), name = alone ? 'Exit full screen' : 'Show this map full screen';
      p.el.style.display = (one && p.slot) || (full && solo !== null && solo !== p.slot) ? 'none' : '';
      p.expand.title = name;
      p.expand.setAttribute('aria-label', name);
      p.expand.querySelector('path').setAttribute('d', alone ? 'M7 2v5H2M11 2v5h5M7 16v-5H2M11 16v-5h5' : 'M2 7V2h5M16 7V2h-5M2 11v5h5M16 11v5h-5');
    }
    document.body.classList.toggle('full', full);
    document.body.classList.toggle('solo', full && (one || solo !== null));
    $('full').textContent = full ? 'Exit full screen' : one ? 'Full screen' : 'Both full screen';
  }

  // ---- Full screen ---------------------------------------------------------------
  /* The CSS alone fills the window. Real full screen is a bonus: iPhones and some frames refuse it. */
  function enter(slot) {
    const already = full;
    full = true; solo = slot;
    layout();
    if (!already) $('stage').requestFullscreen?.().then(() => { if (!full) document.exitFullscreen(); }, () => {});
  }
  function leave() {
    full = false; solo = null;
    layout();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && full) leave(); });

  /* In arm mode the arm carries out the route once every search is done. That part of the timeline
   * is move steps long and starts at plan. */
  let plan = 0, move = 0;
  const nothing = a => ({ kind: a.kind, steps: [], path: null, cost: null, length: null });
  const solve = a => (world.trouble ? nothing(a) : a.run(world, opt));
  const price = cost => (mode === 'arm' ? `${Math.round(cost * Arm.UNIT).toLocaleString()}°` : fmt(cost));

  /* Rerun the planners. toEnd shows the finished route at once; otherwise playback restarts. */
  function replan(toEnd = true) {
    for (const p of live()) p.load();
    plan = Math.max(...live().map(p => p.result.steps.length));
    move = mode === 'arm' && live().some(p => p.result.path?.length > 1) ? Math.max(180, Math.round(plan / 4)) : 0;
    max = plan + move;
    $('time').max = max;
    if (toEnd) { playing = false; show(max); }
    else { show(0); play(true); }
    refresh();
    clearTimeout(tableTimer);
    tableTimer = setTimeout(() => { table(); save(); }, 200);
  }

  let drawing = false;
  function redraw() { // the view changed, the plans did not
    if (drawing) return;
    drawing = true;
    requestAnimationFrame(() => { drawing = false; for (const p of live()) p.draw(); });
  }

  let queued = false;
  function edited() { // many pointer moves can land in one frame
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; replan(); });
  }

  function show(step) {
    head = Math.max(0, Math.min(max, step));
    const whole = Math.floor(head);
    for (const p of live()) p.seek(Math.min(whole, plan));
    $('time').value = whole;
    $('count').textContent = whole > plan ? `Moving ${Math.round(((whole - plan) / move) * 100)}%` : `${whole.toLocaleString()} / ${plan.toLocaleString()}`;
    $('back').disabled = whole === 0;
    $('next').disabled = whole === max;
    $('play').textContent = playing ? 'Pause' : whole === max ? 'Replay' : 'Play';
  }

  let before = 0;
  function play(on) {
    if (on && head >= max) head = 0;
    if (on && !playing) { before = performance.now(); requestAnimationFrame(tick); }
    playing = on;
    show(head);
  }
  function tick(now) {
    if (!playing) return;
    let rate = 4 * 10 ** (speed / 36); // steps per second: 4 to about 2,400
    if (head >= plan) rate = (move / 4) * clamp(speed / 55, 0.25, 2); // the arm moves for about 4 seconds
    const next = head + (Math.max(0, Math.min(100, now - before)) / 1000) * rate;
    before = now;
    if (next >= max) playing = false;
    show(next);
    if (playing) requestAnimationFrame(tick);
  }

  // ---- Comparison table ----------------------------------------------------------
  function table() {
    const all = list.map(a => ({ a, r: solve(a) }));
    const costs = all.filter(o => o.r.path).map(o => o.r.cost), best = Math.min(...costs);
    // One terrible route (depth-first) must not flatten every other bar.
    const topCost = Math.min(Math.max(...costs), best * 3), topSteps = Math.max(1, ...all.map(o => o.r.steps.length));
    $('rows').innerHTML = all.map(({ a, r }) => {
      const n = r.steps.length;
      const cost = r.path
        ? `<div class="meter ${r.cost < best + 1e-6 ? 'best' : ''}">${price(r.cost)}<i style="width:${Math.min(100, (r.cost / topCost) * 100)}%"></i></div>`
        : world.trouble ? '–' : a.kind === 'grid' ? 'No route exists' : `No route in ${n.toLocaleString()} samples`;
      return `<tr><td><button data-algo="${a.id}">${a.name}</button></td><td>${cost}</td>
        <td><div class="meter">${n.toLocaleString()}<i style="width:${(n / topSteps) * 100}%"></i></div></td></tr>`;
    }).join('');
  }
  $('rows').onclick = e => {
    const id = e.target.dataset.algo;
    if (!id) return;
    chosen[0] = id;
    replan(false);
    panes[0].el.scrollIntoView({ block: 'center' });
  };

  // ---- Controls ----------------------------------------------------------------
  const hints = {
    '2d': 'Draw on the map. Drag S or G to move the start or goal.',
    look: 'Drag to turn the view. Pinch, or click the map and scroll, to zoom. Drag S or G to move them, or their arrows to change height.',
    add: 'Press on the floor or a wall and drag out a shape. Drag empty space to turn the view.',
    erase: 'Press on a wall and drag over the part to remove. Drag empty space to turn the view.',
    base: 'Let go when the shape is right.',
    pullAdd: 'Now move to set how far it goes, then click. Esc cancels.',
    pullErase: 'Now move to set how deep to cut, then click. Esc cancels.',
    arm: 'Drag an obstacle to move it, or its edge to resize it. Drag S or G, on the table or on the joint map.',
    armAdd: 'Press on the table and drag to add a round obstacle.',
    armErase: 'Click an obstacle to remove it.',
    keys: 'Move to the opposite corner and press Enter. Esc cancels.',
  };
  function hint() {
    const now = mode === '2d' ? '2d' : mode === 'arm' ? (tool === LOOK ? 'arm' : tool ? 'armAdd' : 'armErase') : tool === LOOK ? 'look' : !build ? (tool ? 'add' : 'erase')
      : build.stage === 'pull' ? (tool ? 'pullAdd' : 'pullErase') : build.stage;
    $('hint').textContent = hints[now];
  }

  function refresh() {
    for (const b of $('maps').children) b.setAttribute('aria-pressed', b.dataset.map === map);
    for (const b of $('tools').children) b.setAttribute('aria-pressed', +b.dataset.tool === tool);
    const three = mode === '3d', look = three && tool === LOOK;
    document.body.classList.toggle('three', three);
    document.body.classList.toggle('look', look);
    const isArm = mode === 'arm', say = (id, words) => { $(id).textContent = words[mode]; };
    document.body.classList.toggle('arm', isArm);
    for (const el of document.querySelectorAll('.slow-name')) el.textContent = { '2d': 'Slow ground', '3d': 'Slow air', arm: 'Near an obstacle' }[mode];
    say('slowcost', { '2d': 'Slow ground cost', '3d': 'Slow air cost', arm: 'Cost near obstacles' });
    say('looktool', { '2d': 'Rotate', '3d': 'Rotate', arm: 'Move' });
    say('walltool', { '2d': 'Wall', '3d': 'Wall', arm: 'Add obstacle' });
    say('costnote', {
      '2d': 'Cost counts one per cell of open ground and more on slow ground.',
      '3d': 'Cost counts one per cell of open air and more in slow air.',
      arm: 'Cost is how far the arm turns, measured in degrees along the route on the joint map, not how far the hand travels.',
    });
    $('slow').min = isArm ? 1 : 2;
    if (isArm) $('elbow').value = world.elbow;
    document.body.classList.toggle('adding', three && tool > 0);
    hint();
    say('ways', { '2d': 'eight', '3d': '26', arm: 'eight' });
    if (three) {
      const height = c => Math.floor(c / (world.cols * world.rows)) + 1;
      for (const [id, out, v] of [['cut', 'cutout', cut], ['starth', 'startout', height(world.start)], ['goalh', 'goalout', height(world.goal)]]) {
        $(id).max = world.layers; $(id).value = v;
        $(out).textContent = id === 'cut' ? `${v} of ${world.layers}` : v;
      }
      $('glass').checked = glass;
      $('base').value = base;
      $('baseout').textContent = base ? base + 1 : 'floor';
    }
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
    const span = v => (isArm ? `${v * Arm.UNIT}°` : `${v} cells`);
    const units = { slow: v => (isArm && v === 1 ? 'off' : `${v}×`), weight: v => `${v}×`, samples: v => v.toLocaleString(), step: span, bias: v => `${Math.round(v * 100)}%`, radius: span };
    for (const o of document.querySelectorAll('fieldset output[for]')) {
      const id = o.htmlFor[0], v = id === 'slow' ? world.slow : opt[id];
      o.textContent = units[id](v);
      $(id).value = v;
    }
    $('heuristic').value = opt.heuristic;
    $('diagonal').checked = opt.diagonal;
    const over = opt.heuristic === 'manhattan' && opt.diagonal;
    $('warn').textContent = over ? 'Manhattan distance overshoots when diagonals are allowed, so A* may miss the cheapest route.'
      : opt.weight > 1 ? `A* now searches less, for a route at most ${opt.weight}× the cheapest.` : '';
  }

  $('maps').onclick = e => {
    const m = e.target.dataset.map;
    if (!m) return;
    remember();
    mapSeed = m === map ? mapSeed + 1 : 1; // pressing the same map again deals a new one
    world = { ...make(mode, m, mapSeed), slow: world.slow, elbow: world.elbow };
    if (mode === 'arm') Arm.build(world);
    version++;
    if (m !== map) cut = firstCut[m] ?? 12;
    build = hover = null; base = 0;
    map = m;
    replan(false);
  };
  $('tools').onclick = e => { if (e.target.dataset.tool) { build = hover = null; tool = +e.target.dataset.tool; refresh(); redraw(); } };
  $('clear').onclick = () => {
    remember();
    if (mode === 'arm') { world.obstacles = []; Arm.build(world); } else world.cell.fill(0);
    version++; map = ''; replan();
  };
  function step(from, to) {
    if (!from.length) return;
    build = hover = null;
    to.push(snapshot());
    restore(from.pop());
    replan();
  }
  $('undo').onclick = () => step(undo, redo);
  $('redo').onclick = () => step(redo, undo);

  $('full').onclick = () => (full ? leave() : enter(null));
  $('play').onclick = () => play(!playing);
  $('back').onclick = () => { playing = false; show(Math.floor(head) - 1); };
  $('next').onclick = () => { playing = false; show(Math.floor(head) + 1); };
  $('time').oninput = e => { playing = false; show(+e.target.value); };
  $('speed').oninput = e => { speed = +e.target.value; save(); };

  // ---- 3D only -----------------------------------------------------------------------
  $('cut').oninput = e => { cut = +e.target.value; build = hover = null; refresh(); redraw(); save(); };
  $('base').oninput = e => { base = +e.target.value; build = hover = null; refresh(); redraw(); };
  $('glass').onchange = e => { glass = e.target.checked; redraw(); save(); };
  $('in').onclick = () => { View3D.zoom(1.25); redraw(); };
  $('out').onclick = () => { View3D.zoom(0.8); redraw(); };
  $('home').onclick = () => { View3D.home(); redraw(); };
  for (const [id, which] of [['starth', 'start'], ['goalh', 'goal']]) {
    let before = null; // one undo entry per drag of the slider
    $(id).oninput = e => {
      const flat = world.cols * world.rows, was = snapshot();
      if (setEnd(which, (world[which] % flat) + (+e.target.value - 1) * flat)) { before ??= was; edited(); }
      refresh(); // a wall in the way puts the slider back
    };
    $(id).onchange = () => { if (before) { undo.push(before); redo = []; before = null; refresh(); } };
  }

  /* The address picks the mode, so #3d can be linked to. */
  async function go() {
    let want = { '#3d': '3d', '#arm': 'arm' }[location.hash] ?? '2d';
    const links = document.querySelectorAll('nav a');
    const mark = () => { for (const a of links) { if (a.hash === `#${mode}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); } };
    $('fault').hidden = true;
    if (want === '3d') {
      if (mode !== '3d') links[1].textContent = 'Loading…';
      try { await View3D.load(); } catch (e) {
        $('fault').textContent = e.message === 'download'
          ? "The 3D view couldn't be downloaded. Check your connection, then choose 3D again."
          : "This browser couldn't start 3D graphics. WebGL may be turned off.";
        $('fault').hidden = false;
        history.replaceState(null, '', '#2d');
        want = '2d';
        if (max && mode !== '3d') { // the last mode is still on screen
          history.replaceState(null, '', `#${mode}`);
          links[1].textContent = '3D';
          return;
        }
      }
      links[1].textContent = '3D';
      if (want === '3d' && location.hash !== '#3d') return; // changed their mind while it loaded
    }
    if (want !== mode) {
      if (max) save();
      kept[mode] = current();
      mode = want;
      if (kept[mode]) adopt(kept[mode]); else open(mode);
      build = hover = null; base = 0;
      Object.assign(arm, { held: null, hot: -1, probe: null });
      for (const p of panes) { p.cursor = null; p.inspect(null); p.canvas.style.cursor = ''; }
    }
    mark();
    $('maps').innerHTML = names[mode].map(m => `<button data-map="${m}">${mapNames[m]}</button>`).join('');
    $('speed').value = speed;
    playing = false;
    layout();
    refresh(); // sets the shape of the canvases
    for (const p of live()) fit(p);
    replan(still.matches);
  }
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  addEventListener('hashchange', go);

  for (const id of ['weight', 'samples', 'step', 'bias', 'radius']) $(id).oninput = e => { opt[id] = +e.target.value; edited(); };
  $('slow').oninput = e => { world.slow = +e.target.value; if (mode === 'arm') Arm.build(world); edited(); };
  $('elbow').onchange = e => { remember(); world.elbow = e.target.value; Arm.build(world); replan(); };
  $('heuristic').onchange = e => { opt.heuristic = e.target.value; replan(); };
  $('diagonal').onchange = e => { opt.diagonal = e.target.checked; replan(); };
  $('reseed').onclick = () => { opt.seed = (opt.seed * 31 + 17) % 1e6; replan(false); };

  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); $(e.shiftKey ? 'redo' : 'undo').click(); }
    else if (e.key === 'Escape' && build) drop();
    else if (e.key === 'Escape' && full) leave();
    else if (e.key === ' ' && !e.target.closest('button, input, select')) { e.preventDefault(); play(!playing); }
  });

  function repaint() { readColours(); for (const p of live()) if (p.result) p.draw(); }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  new MutationObserver(repaint).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  document.fonts?.ready.then(repaint);

  addEventListener('pagehide', save); // the usual save is delayed, so catch a quick exit

  readColours();
  go();
}
