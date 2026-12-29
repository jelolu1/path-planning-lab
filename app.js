{
  const { WALL, SLOW, list, centre } = Planners;
  const $ = id => document.getElementById(id);
  const byId = id => list.find(a => a.id === id);
  const fmt = n => n.toFixed(1);
  const mapNames = { rooms: 'Rooms', maze: 'Maze', scatter: 'Scatter', trap: 'Dead end', swamp: 'Swamp', empty: 'Empty' };

  // ---- State ---------------------------------------------------------------
  const KEY = 'path-planning-lab';
  let world = Planners.makeWorld('rooms', 1);
  let opt = { ...Planners.defaults };
  let map = 'rooms', mapSeed = 1, tool = WALL, speed = 55, chosen = ['astar', 'rrtstar'];
  let full = false, solo = null; // solo: the one pane shown in full screen, or null for all
  let undo = [], redo = [];
  let playing = false, head = 0, max = 0, tableTimer = 0;

  const snapshot = () => ({ cell: Array.from(world.cell).join(''), start: world.start, goal: world.goal, map });
  function restore(s) {
    world.cell = Uint8Array.from(s.cell, Number);
    world.start = s.start; world.goal = s.goal; map = s.map;
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify({ ...snapshot(), slow: world.slow, opt, speed, chosen })); } catch { /* storage blocked */ }
  }
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    const n = world.cell.length, inside = c => Number.isInteger(c) && c >= 0 && c < n;
    if (s && new RegExp(`^[012]{${n}}$`).test(s.cell) && inside(s.start) && inside(s.goal)) {
      restore(s);
      world.slow = s.slow || world.slow;
      opt = { ...opt, ...s.opt };
      speed = s.speed ?? speed;
      if (byId(s.chosen?.[0]) && (s.chosen[1] === '' || byId(s.chosen[1]))) chosen = s.chosen;
    }
  } catch { /* nothing usable saved */ }

  // ---- Colours: canvas needs resolved values, not var() ----------------------
  let ink = {};
  function readColours() {
    const probe = document.body.appendChild(document.createElement('span'));
    for (const k of ['floor', 'grid', 'wall', 'slow', 'slow-dot', 'seen', 'open', 'second', 'accent', 'bg']) {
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
        <div class="map"><canvas tabindex="0" role="application" aria-label="Map. Arrow keys move the cursor, Enter draws, S and G place the start and goal."></canvas></div>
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
      this.result = this.algo.run(world, opt);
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
      else this.nodes = [[[...centre(world, world.start), -1]], [[...centre(world, world.goal), -1]]];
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
          for (const [id, x, y, p, t] of s.adds) this.nodes[t][id] = [x, y, p];
          for (const [id, p] of s.rewires) this.nodes[0][id][2] = p;
          if (s.path) this.route = s.path;
        }
      }
      this.describe();
      this.draw();
    }
    get finished() { return this.done >= this.result.steps.length; }
    describe() {
      const { result: r } = this, n = this.done.toLocaleString();
      const unit = r.kind === 'grid' ? 'cells expanded' : 'samples';
      if (!this.finished) this.status.textContent = `${n} ${unit}`;
      else if (r.path) this.status.textContent = `Cost ${fmt(r.cost)} after ${n} ${unit}`;
      else this.status.textContent = r.kind === 'grid' ? 'No route exists' : `No route in ${n} samples`;
    }
    draw() {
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
          for (const [x, y, p] of tree) if (p >= 0) { g.moveTo(tree[p][0] * k, tree[p][1] * k); g.lineTo(x * k, y * k); }
          g.lineWidth = Math.max(1, k * 0.08); g.strokeStyle = t ? ink.second : ink.seen; g.stroke();
        });
        if (this.last && !this.finished) {
          const [x, y] = this.last.sample;
          g.beginPath(); g.arc(x * k, y * k, k * 0.35, 0, 7);
          g.lineWidth = Math.max(1, k * 0.14); g.strokeStyle = ink.accent; g.stroke();
        }
        if (this.route) line(this.route, this.finished ? 0.32 : 0.14, ink.accent);
      } else if (this.finished && this.result.path) {
        line(this.result.path, 0.32, ink.accent);
      } else if (this.last && !this.finished) {
        const back = [];
        for (let c = this.last.at; c >= 0; c = this.parent[c]) back.push(centre(world, c));
        line(back, 0.14, ink.accent);
      }
      for (const [c, label] of [[world.start, 'S'], [world.goal, 'G']]) {
        const [x, y] = centre(world, c);
        g.beginPath(); g.arc(x * k, y * k, k * 0.95, 0, 7);
        g.fillStyle = ink.accent; g.fill();
        g.lineWidth = k * 0.16; g.strokeStyle = ink.bg; g.stroke();
        g.fillStyle = ink.bg; g.font = `800 ${k * 1.15}px Overpass, Arial, sans-serif`;
        g.textAlign = 'left'; g.textBaseline = 'alphabetic';
        const m = g.measureText(label); // centre the drawn glyph, not its line box
        g.fillText(label, x * k + (m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2, y * k + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
      }
      if (this.cursor != null && document.activeElement === canvas) {
        const [x, y] = centre(world, this.cursor);
        g.lineWidth = Math.max(2, k * 0.16); g.strokeStyle = ink.accent;
        g.strokeRect((x - 0.5) * k, (y - 0.5) * k, k, k);
      }
    }
    inspect(c) {
      if (c == null) { this.probe.textContent = ''; return; }
      const kind = ['Open ground', 'Wall', 'Slow ground'][world.cell[c]];
      let text = `${kind} at ${c % world.cols}, ${Math.floor(c / world.cols)}`;
      if (this.result.kind === 'grid' && this.state[c]) {
        text += `: cost so far ${fmt(this.cost[c])}`;
        if (!Number.isNaN(this.est[c])) text += `, estimate to goal ${fmt(this.est[c])}`;
      }
      this.probe.textContent = text;
    }
  }

  // ---- Drawing on the map ------------------------------------------------------
  function remember() { undo.push(snapshot()); if (undo.length > 100) undo.shift(); redo = []; }

  function setCell(c, value) {
    if (c === world.start || c === world.goal || world.cell[c] === value) return false;
    world.cell[c] = value;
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
      if (e.button) return;
      canvas.setPointerCapture(e.pointerId);
      const p = point(e);
      drag = { at: p, before: snapshot(), changed: false, end: near(world.start, p) ? 'start' : near(world.goal, p) ? 'goal' : null };
      stroke(p);
    });
    canvas.addEventListener('pointermove', e => {
      const p = point(e);
      if (drag) stroke(p);
      pane.inspect(p[1] * world.cols + p[0]);
      if (!drag) canvas.style.cursor = near(world.start, p) || near(world.goal, p) ? 'grab' : '';
    });
    canvas.addEventListener('pointerleave', () => pane.inspect(null));
    const stop = () => {
      if (drag?.changed) { undo.push(drag.before); if (undo.length > 100) undo.shift(); redo = []; refresh(); }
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
  }

  // ---- Planning and playback ---------------------------------------------------
  const sizes = new ResizeObserver(() => {
    for (const p of panes) {
      const w = Math.round(p.canvas.clientWidth * devicePixelRatio);
      if (!w || p.canvas.width === w) continue;
      p.canvas.width = w;
      p.canvas.height = Math.round((w * world.rows) / world.cols);
      if (p.result) p.draw();
    }
  });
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

  /* Rerun the planners. toEnd shows the finished route at once; otherwise playback restarts. */
  function replan(toEnd = true) {
    for (const p of live()) p.load();
    max = Math.max(...live().map(p => p.result.steps.length));
    $('time').max = max;
    if (toEnd) { playing = false; show(max); }
    else { show(0); play(true); }
    refresh();
    clearTimeout(tableTimer);
    tableTimer = setTimeout(() => { table(); save(); }, 200);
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
    for (const p of live()) p.seek(whole);
    $('time').value = whole;
    $('count').textContent = `${whole.toLocaleString()} / ${max.toLocaleString()}`;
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
    const rate = 4 * 10 ** (speed / 36); // steps per second: 4 to about 2,400
    const next = head + (Math.max(0, Math.min(100, now - before)) / 1000) * rate;
    before = now;
    if (next >= max) playing = false;
    show(next);
    if (playing) requestAnimationFrame(tick);
  }

  // ---- Comparison table ----------------------------------------------------------
  function table() {
    const all = list.map(a => ({ a, r: a.run(world, opt) }));
    const costs = all.filter(o => o.r.path).map(o => o.r.cost), best = Math.min(...costs);
    // One terrible route (depth-first) must not flatten every other bar.
    const topCost = Math.min(Math.max(...costs), best * 3), topSteps = Math.max(...all.map(o => o.r.steps.length));
    $('rows').innerHTML = all.map(({ a, r }) => {
      const n = r.steps.length;
      const cost = r.path
        ? `<div class="meter ${r.cost < best + 1e-6 ? 'best' : ''}">${fmt(r.cost)}<i style="width:${Math.min(100, (r.cost / topCost) * 100)}%"></i></div>`
        : a.kind === 'grid' ? 'No route exists' : `No route in ${n.toLocaleString()} samples`;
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
  $('maps').innerHTML = Planners.maps.map(m => `<button data-map="${m}">${mapNames[m]}</button>`).join('');

  function refresh() {
    for (const b of $('maps').children) b.setAttribute('aria-pressed', b.dataset.map === map);
    for (const b of $('tools').children) b.setAttribute('aria-pressed', +b.dataset.tool === tool);
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
    const units = { slow: v => `${v}×`, weight: v => `${v}×`, samples: v => v.toLocaleString(), step: v => `${v} cells`, bias: v => `${Math.round(v * 100)}%`, radius: v => `${v} cells` };
    for (const o of document.querySelectorAll('fieldset output')) {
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
    world = { ...Planners.makeWorld(m, mapSeed), slow: world.slow };
    map = m;
    replan(false);
  };
  $('tools').onclick = e => { if (e.target.dataset.tool) { tool = +e.target.dataset.tool; refresh(); } };
  $('clear').onclick = () => { remember(); world.cell.fill(0); map = ''; replan(); };
  function step(from, to) {
    if (!from.length) return;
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
  $('speed').value = speed;
  $('speed').oninput = e => { speed = +e.target.value; save(); };

  for (const id of ['weight', 'samples', 'step', 'bias', 'radius']) $(id).oninput = e => { opt[id] = +e.target.value; edited(); };
  $('slow').oninput = e => { world.slow = +e.target.value; edited(); };
  $('heuristic').onchange = e => { opt.heuristic = e.target.value; replan(); };
  $('diagonal').onchange = e => { opt.diagonal = e.target.checked; replan(); };
  $('reseed').onclick = () => { opt.seed = (opt.seed * 31 + 17) % 1e6; replan(false); };

  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); $(e.shiftKey ? 'redo' : 'undo').click(); }
    else if (e.key === 'Escape' && full) leave();
    else if (e.key === ' ' && !e.target.closest('button, input, select')) { e.preventDefault(); play(!playing); }
  });

  function repaint() { readColours(); for (const p of live()) if (p.result) p.draw(); }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  new MutationObserver(repaint).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  document.fonts?.ready.then(repaint);

  addEventListener('pagehide', save); // the usual save is delayed, so catch a quick exit

  readColours();
  layout();
  replan(matchMedia('(prefers-reduced-motion: reduce)').matches);
}
