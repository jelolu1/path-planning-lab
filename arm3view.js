/* Draws the three-joint arm among its obstacles, using View3D's renderer. World axes are x, y and
 * z (height), in the units of arm3.js. The joint map beside it is drawn by View3D itself.
 */
const Arm3View = (() => {
  const { HEIGHT, THICK, POST, REACH, joints, toPose, along } = Arm3;
  const v3 = p => [p[0], p[2], p[1]]; // Three.js wants y up
  let T, scene, pool, used, shapes, lines;

  function setup() {
    T = window.THREE;
    scene = new T.Scene();
    scene.background = new T.Color();
    scene.add(new T.HemisphereLight(0xffffff, 0x8a9a96, 2.3));
    const sun = new T.DirectionalLight(0xffffff, 1.5);
    sun.position.set(-2, 5, 3);
    scene.add(sun);
    shapes = { ball: new T.SphereGeometry(1, 28, 18), rod: new T.CylinderGeometry(1, 1, 1, 18), disc: new T.CircleGeometry(1, 40).rotateX(-Math.PI / 2) };
    pool = { ball: [], rod: [], disc: [] };
    lines = new T.LineSegments(new T.BufferGeometry(), new T.LineBasicMaterial({ transparent: true, opacity: 0.6 }));
    lines.frustumCulled = false;
    scene.add(lines);
  }

  /* Take a mesh from the pool. look: { alpha, flat (no shading), over (drawn through everything) } */
  function put(kind, colour, { alpha = 1, flat = false, over = false } = {}) {
    let m = pool[kind][used[kind]++];
    if (!m) {
      m = new T.Mesh(shapes[kind], null);
      m.looks = {};
      pool[kind].push(m);
      scene.add(m);
    }
    m.material = m.looks[flat] ??= new T[flat ? 'MeshBasicMaterial' : 'MeshLambertMaterial']({ transparent: true });
    m.material.color.set(colour);
    m.material.opacity = alpha;
    m.material.depthWrite = alpha === 1;
    m.material.depthTest = !over;
    m.renderOrder = over ? 3 : alpha < 1 ? 2 : 0;
    m.visible = true;
    return m;
  }
  function ball(p, r, colour, look) { const m = put('ball', colour, look); m.position.set(...v3(p)); m.scale.setScalar(r); }
  function disc(x, y, r, colour, look, lift = 0.004) { const m = put('disc', colour, { flat: true, ...look }); m.position.set(x, lift, y); m.scale.setScalar(r); }
  const up = () => new T.Vector3(0, 1, 0);
  function rod(a, b, r, colour, look) {
    const p = new T.Vector3(...v3(a)), d = new T.Vector3(...v3(b)).sub(p), len = d.length();
    if (len < 1e-6) return;
    const m = put('rod', colour, look);
    m.position.copy(p).addScaledVector(d, 0.5);
    m.quaternion.setFromUnitVectors(up(), d.divideScalar(len));
    m.scale.set(r, len, r);
  }
  function limbs(point, colour, look) {
    const [shoulder, elbow, hand] = joints(toPose(point));
    rod(shoulder, elbow, THICK, colour, look); rod(elbow, hand, THICK, colour, look);
    for (const p of [elbow, hand]) ball(p, THICK, colour, look);
    return [shoulder, elbow, hand];
  }

  /* f: { pose, start, trying, probe, trail, finished, hot, picked } with poses as joint map points */
  function draw(g, rect, w, ink, f) {
    if (!scene) setup();
    used = { ball: 0, rod: 0, disc: 0 };
    scene.background.set(ink.air);
    disc(0, 0, REACH, ink.floor, {}, 0);
    const drop = [];
    w.obstacles.forEach((o, i) => {
      ball([o.x, o.y, o.z], o.r, i === f.hot ? ink.second : ink.block);
      disc(o.x, o.y, o.r, ink.section, { alpha: 0.25 }, 0.006 + i * 0.0004);
      if (o.z > o.r) drop.push(o.x, 0, o.y, o.x, o.z - o.r, o.y);
    });
    rod([0, 0, 0], [0, 0, HEIGHT], POST, ink.section);
    disc(0, 0, POST * 2.2, ink.section, {}, 0.02);

    if (f.finished && f.trail && f.trail.length > 1) {
      for (let i = 1; i < 9; i++) limbs(along(f.trail, i / 9), ink.seen, { alpha: 0.13, flat: true });
      let last = null; // the path of the hand, faintly visible through things
      for (let i = 0; i <= 90; i++) {
        const hand = joints(toPose(along(f.trail, i / 90)))[2];
        if (last) { rod(last, hand, 0.016, ink.accent, { flat: true }); rod(last, hand, 0.016, ink.accent, { flat: true, alpha: 0.35, over: true }); drop.push(last[0], 0.03, last[1], hand[0], 0.03, hand[1]); }
        last = hand;
      }
    }
    if (f.trying) limbs(f.trying, ink.open, { alpha: 0.75 });
    if (f.probe) limbs(f.probe, ink.second, { alpha: 0.6 });
    if (f.pose !== f.start) limbs(f.start, ink.ink, { alpha: 0.22, flat: true });
    const [shoulder, elbow, hand] = limbs(f.pose, ink.ink);
    ball(shoulder, THICK * 1.5, ink.seen); ball(elbow, THICK * 1.35, ink.seen); ball(hand, THICK * 1.2, ink.accent);
    for (const p of [joints(toPose(f.start))[2], w.target]) drop.push(p[0], 0, p[1], p[0], p[2], p[1]);

    for (const kind of Object.keys(pool)) for (let i = used[kind]; i < pool[kind].length; i++) pool[kind][i].visible = false;
    const at = lines.geometry.getAttribute('position');
    if (!at || at.array.length < drop.length) {
      lines.geometry.dispose();
      lines.geometry = new T.BufferGeometry();
      lines.geometry.setAttribute('position', new T.BufferAttribute(new Float32Array(Math.max(900, drop.length * 2)), 3));
    }
    const a = lines.geometry.getAttribute('position');
    a.array.set(drop); a.needsUpdate = true;
    lines.geometry.setDrawRange(0, drop.length / 3);
    lines.material.color.set(ink.section);
    View3D.render(scene, g, rect, w);
  }

  return { draw };
})();
