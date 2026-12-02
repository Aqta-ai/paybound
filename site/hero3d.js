// Decorative but data-honest: one beam per recent vault decision (green passes through, red is deflected).
export async function startHero(canvas, events) {
  const THREE = await import("https://unpkg.com/three@0.160.0/build/three.module.js");
  const W = () => canvas.clientWidth, H = () => canvas.clientHeight;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(38, 1, 0.1, 100); cam.position.set(0, 0, 13);
  const vault = new THREE.Group(); scene.add(vault);
  const ringMat = new THREE.MeshBasicMaterial({ color: 0x0e7c45, transparent: true, opacity: .9 });
  const r1 = new THREE.Mesh(new THREE.TorusGeometry(1.6, .035, 12, 128), ringMat); vault.add(r1);
  const r2 = new THREE.Mesh(new THREE.TorusGeometry(1.6, .02, 12, 128), new THREE.MeshBasicMaterial({ color: 0x8ee6b4, transparent: true, opacity: .7 })); r2.rotation.y = Math.PI / 2; vault.add(r2);
  const core = new THREE.Mesh(new THREE.SphereGeometry(1.15, 48, 48), new THREE.MeshBasicMaterial({ color: 0xeaf6ef, transparent: true, opacity: .55 })); vault.add(core);
  const supplier = new THREE.Mesh(new THREE.TorusGeometry(.35, .03, 8, 64), new THREE.MeshBasicMaterial({ color: 0x0e7c45 })); supplier.position.set(5.6, 0, 0); scene.add(supplier);
  const recent = events.slice(0, 16);
  const beams = recent.map((e, i) => {
    const y = (i - (recent.length - 1) / 2) * 0.32;
    const paid = e.kind === "paid";
    const pts = paid ? [new THREE.Vector3(-6.5, y, 0), new THREE.Vector3(-1.6, y * .25, 0), new THREE.Vector3(1.6, y * .1, 0), new THREE.Vector3(5.25, 0, 0)]
                     : [new THREE.Vector3(-6.5, y, 0), new THREE.Vector3(-1.75, y * .3, 0), new THREE.Vector3(-2.6, y * .3 + (y >= 0 ? 1.4 : -1.4), 0)];
    const curve = new THREE.CatmullRomCurve3(pts);
    const geo = new THREE.TubeGeometry(curve, 80, .018, 6, false);
    const mat = new THREE.MeshBasicMaterial({ color: paid ? 0x0e7c45 : 0xc2362b, transparent: true, opacity: .16 });
    scene.add(new THREE.Mesh(geo, mat));
    const head = new THREE.Mesh(new THREE.SphereGeometry(.07, 12, 12), new THREE.MeshBasicMaterial({ color: paid ? 0x0e7c45 : 0xc2362b }));
    scene.add(head);
    return { curve, head, mat, t: -i * 0.18, paid };
  });
  const resize = () => { renderer.setSize(W(), H(), false); cam.aspect = W() / H(); cam.updateProjectionMatrix(); };
  resize(); new ResizeObserver(resize).observe(canvas);
  let visible = true; new IntersectionObserver(([en]) => visible = en.isIntersecting).observe(canvas);
  let last = performance.now(), flash = 0;
  const tick = (now) => {
    requestAnimationFrame(tick);
    if (!visible || document.hidden) { last = now; return; }
    const dt = Math.min(.05, (now - last) / 1000); last = now;
    vault.rotation.y += dt * .25; r2.rotation.x += dt * .3;
    for (const b of beams) {
      b.t += dt * .32; if (b.t > 1.25) b.t = -0.4 - Math.random() * .4;
      const u = Math.max(0, Math.min(1, b.t));
      b.head.position.copy(b.curve.getPointAt(u)); b.head.visible = b.t > 0 && b.t < 1;
      b.mat.opacity = .1 + .25 * Math.max(0, 1 - Math.abs(b.t - .5) * 2);
      if (!b.paid && b.t > .55 && b.t < .58) flash = 1;
    }
    flash *= .92; ringMat.color.setRGB(.055 + flash * .7, .486 - flash * .25, .27 - flash * .1);
    renderer.render(scene, cam);
  };
  requestAnimationFrame(tick);
}
