// Visor MDL v10 (GoldSrc). Lee el .mdl desde adentro del .rar/.zip de downloadUrl,
// al abrir la info del modelo, y lo muestra cuando se marca "Render 3D".
function parseMDL(buf, texBuf) {
  const reader = b => {
    const d = new DataView(b);
    return {
      i: o => d.getInt32(o, true), h: o => d.getInt16(o, true), H: o => d.getUint16(o, true),
      f: o => d.getFloat32(o, true), b: o => d.getUint8(o),
      s: (o, n) => String.fromCharCode(...new Uint8Array(b, o, n)).split('\0')[0]
    };
  };
  const r = reader(buf), list = (n, o, size, fn) => Array.from({ length: n }, (_, k) => fn(o + k * size, k));
  if (r.s(0, 4) !== 'IDST' || r.i(4) !== 10) throw new Error('No es un .mdl de GoldSrc (v10)');
  const t = texBuf ? reader(texBuf) : r, tb = texBuf || buf;
  const bones = list(r.i(140), r.i(144), 112, o => ({ parent: r.i(o + 32),
    value: list(6, o + 64, 4, p => r.f(p)), scale: list(6, o + 88, 4, p => r.f(p)) }));
  const seqs = list(r.i(164), r.i(168), 176, o => ({ name: r.s(o, 32), fps: r.f(o + 32),
    frames: r.i(o + 56), anim: r.i(o + 124), group: r.i(o + 156) }));
  const textures = list(t.i(180), t.i(184), 80, o => {
    const w = t.i(o + 68), h = t.i(o + 72), at = t.i(o + 76);
    return { name: t.s(o, 64), flags: t.i(o + 64), w, h,
      pixels: new Uint8Array(tb, at, w * h), palette: new Uint8Array(tb, at + w * h, 768) };
  });
  const skins = list(t.i(192), t.i(200), 2, o => t.h(o));
  const meshes = [];
  list(r.i(204), r.i(208), 76, part => {
    const m = r.i(part + 72); // primer submodelo de cada bodygroup
    const info = r.i(m + 84), verts = r.i(m + 88);
    list(r.i(m + 72), r.i(m + 76), 20, mesh => {
      let p = r.i(mesh + 4), n;
      const tex = skins[r.i(mesh + 8)], corners = [];
      while ((n = r.h(p)) !== 0) {
        p += 2;
        const fan = n < 0, v = [];
        for (n = Math.abs(n); n--; p += 8) v.push([r.h(p), r.h(p + 4), r.h(p + 6)]);
        for (let k = 2; k < v.length; k++)
          corners.push(...(fan ? [v[0], v[k - 1], v[k]] : k % 2 ? [v[k - 1], v[k - 2], v[k]] : [v[k - 2], v[k - 1], v[k]]));
      }
      meshes.push({ tex,
        bone: corners.map(c => r.b(info + c[0])),
        pos: corners.map(c => [r.f(verts + c[0] * 12), r.f(verts + c[0] * 12 + 4), r.f(verts + c[0] * 12 + 8)]),
        uv: corners.map(c => [c[1], c[2]]) });
    });
  });
  // Valor de un canal de animacion comprimido (RLE)
  const channel = (at, frame) => {
    let k = frame;
    while (r.b(at + 1) <= k) { if (!r.b(at + 1)) return 0; k -= r.b(at + 1); at += (r.b(at) + 1) * 2; }
    const valid = r.b(at);
    return r.h(at + 2 * (valid > k ? k + 1 : valid));
  };
  const pose = (seq, frame) => bones.map((bone, b) => {
    const base = seq.anim + b * 12;
    return bone.value.map((v, j) => {
      const off = seq.group === 0 ? r.H(base + j * 2) : 0;
      return off ? v + channel(base + off, frame) * bone.scale[j] : v;
    });
  });
  return { bones, seqs, textures, meshes, pose, needsTex: r.i(180) === 0 };
}

if (typeof window !== 'undefined') (() => {
  const $ = id => document.getElementById(id);
  let ren, scene, cam, root, mdl, items = [], seq = 0, start = 0, wire = false, on = false;
  let yaw = 0, pitch = 0.1, dist = 120, ticket = 0, busy = false;

  const anchor = document.querySelector('.anim-btn').parentElement;
  const panel = document.createElement('div');
  panel.className = 'mt-3 flex flex-col gap-2 font-mono text-xs text-white';
  panel.innerHTML = `
    <div class="flex flex-wrap gap-4">
      <label><input type="checkbox" id="v-render"> Render 3D</label>
      <label><input type="checkbox" id="v-wire"> Wireframe</label>
      <span id="v-color"></span>
    </div>
    <label>Animaci&oacute;n: <select id="v-seq" class="bg-sc-bg border border-sc-border rounded p-1"></select></label>
    <div id="v-sliders" class="flex flex-col gap-1">
      <label>Top color <input type="range" id="v-top" min="0" max="255" value="0"></label>
      <label>Bottom color <input type="range" id="v-bottom" min="0" max="255" value="0"></label>
    </div>
    <div id="v-status"></div>`;
  anchor.nextElementSibling?.remove();
  anchor.replaceWith(panel);
  const poster = document.createElement('img');
  poster.className = 'absolute inset-0 w-full h-full object-contain hidden';
  $('viewport-wrapper').prepend(poster);

  function setup() {
    if (ren) return;
    const canvas = $('viewer-canvas');
    ren = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    scene = new THREE.Scene();
    cam = new THREE.PerspectiveCamera(40, 1, 1, 2000);
    let drag = null;
    canvas.style.touchAction = 'none';
    canvas.onpointerdown = e => { drag = e; canvas.setPointerCapture(e.pointerId); };
    canvas.onpointerup = () => drag = null;
    canvas.onpointermove = e => {
      if (!drag) return;
      yaw -= (e.clientX - drag.clientX) * 0.01;
      pitch = Math.max(-1.4, Math.min(1.4, pitch + (e.clientY - drag.clientY) * 0.01));
      drag = e;
    };
    canvas.addEventListener('wheel', e => { e.preventDefault(); dist = Math.max(30, Math.min(500, dist + e.deltaY * 0.1)); }, { passive: false });
    requestAnimationFrame(draw);
  }

  // Rangos de colores remapeables: [inicio, fin, deslizador]
  function ranges(tex) {
    if (/^dm_base/i.test(tex.name)) return [[160, 191, 'v-top'], [192, 223, 'v-bottom']];
    const m = tex.name.match(/^remap\w_(\d{3})_(\d{3})(?:_(\d{3}))?/i);
    if (!m) return [];
    const out = [[+m[1], +m[2], 'v-top']];
    if (+m[3]) out.push([+m[2] + 1, +m[3], 'v-bottom']);
    return out;
  }

  function paint(tex, data) {
    const pal = Uint8Array.from(tex.palette);
    for (const [from, to, slider] of ranges(tex)) {
      const value = +$(slider).value;
      if (!value) continue; // 0 = color original
      const color = new THREE.Color();
      for (let i = from; i <= to && i < 256; i++) {
        const c = pal.subarray(i * 3, i * 3 + 3), max = Math.max(...c) / 255, min = Math.min(...c) / 255;
        const l = (max + min) / 2, s = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
        color.setHSL(value / 255, s, l);
        c.set([color.r * 255, color.g * 255, color.b * 255]);
      }
    }
    tex.pixels.forEach((p, i) => {
      data.set(pal.subarray(p * 3, p * 3 + 3), i * 4);
      data[i * 4 + 3] = (tex.flags & 64) && p === 255 ? 0 : 255;
    });
  }

  function show(model) {
    setup();
    if (root) scene.remove(root);
    mdl = model; seq = 0; start = performance.now();
    root = new THREE.Group(); root.rotation.x = -Math.PI / 2; scene.add(root);
    const maps = mdl.textures.map(tex => {
      const data = new Uint8Array(tex.w * tex.h * 4);
      paint(tex, data);
      const map = new THREE.DataTexture(data, tex.w, tex.h, THREE.RGBAFormat);
      map.magFilter = map.minFilter = THREE.LinearFilter; map.needsUpdate = true;
      return map;
    });
    items = mdl.meshes.map(m => {
      const tex = mdl.textures[m.tex], geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(m.pos.length * 3), 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(m.uv.flatMap(u => [u[0] / tex.w, u[1] / tex.h]), 2));
      const mat = new THREE.MeshBasicMaterial({ map: maps[m.tex], side: THREE.DoubleSide, alphaTest: 0.5, wireframe: wire });
      const mesh = new THREE.Mesh(geo, mat); mesh.frustumCulled = false; root.add(mesh);
      return { m, geo, mat };
    });
    $('v-seq').replaceChildren(...mdl.seqs.map((s, i) => new Option(`${i} : ${s.name}`, i)));
    const colorable = mdl.textures.some(t => ranges(t).length);
    $('v-color').textContent = `Top/Bottom color: ${colorable ? 'SI' : 'NO'}`;
    $('v-sliders').classList.toggle('hidden', !colorable);
    $('v-top').value = $('v-bottom').value = 0;
    $('v-top').oninput = $('v-bottom').oninput = () => mdl.textures.forEach((t, i) => {
      if (ranges(t).length) { paint(t, maps[i].image.data); maps[i].needsUpdate = true; }
    });
    $('v-status').textContent = `${mdl.seqs.length} animaciones - ${Math.round(mdl.meshes.reduce((n, m) => n + m.pos.length / 3, 0))} tris`;
    resize();
  }

  function draw(now) {
    requestAnimationFrame(draw);
    if (!mdl || !on || !$('model-modal').offsetParent && $('model-modal').classList.contains('hidden')) return;
    const s = mdl.seqs[seq];
    const frame = s.frames > 1 ? Math.floor((now - start) / 1000 * s.fps) % (s.frames - 1) : 0;
    const world = [];
    mdl.pose(s, frame).forEach((p, i) => {
      const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(p[3], p[4], p[5], 'ZYX')).setPosition(p[0], p[1], p[2]);
      const parent = mdl.bones[i].parent;
      world.push(parent < 0 ? m : world[parent].clone().multiply(m));
    });
    const v = new THREE.Vector3();
    for (const { m, geo } of items) {
      const a = geo.attributes.position;
      m.pos.forEach((p, i) => { v.fromArray(p).applyMatrix4(world[m.bone[i]]); a.setXYZ(i, v.x, v.y, v.z); });
      a.needsUpdate = true;
    }
    cam.position.set(Math.cos(yaw) * Math.cos(pitch) * dist, Math.sin(pitch) * dist, Math.sin(yaw) * Math.cos(pitch) * dist);
    cam.lookAt(0, 0, 0);
    ren.render(scene, cam);
  }

  function resize() {
    const box = $('viewport-wrapper');
    if (!ren || !box.clientWidth) return;
    ren.setSize(box.clientWidth, box.clientHeight, false);
    cam.aspect = box.clientWidth / box.clientHeight; cam.updateProjectionMatrix();
  }

  const JSZIP = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
  const UNRAR = 'https://cdn.jsdelivr.net/npm/node-unrar-js@2.0.2';

  // Devuelve un Map: nombre del .mdl en minusculas -> ArrayBuffer
  async function extract(buffer) {
    const sig = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
    const files = new Map();
    const add = (path, data) => files.set(path.split(/[\\/]/).pop().toLowerCase(), data.slice().buffer);
    if (sig === 'IDST') files.set('model.mdl', buffer);
    else if (sig.startsWith('PK')) {
      if (!window.JSZip) await new Promise((ok, fail) => {
        const tag = document.createElement('script');
        tag.src = JSZIP; tag.onload = ok; tag.onerror = () => fail(new Error('No se pudo cargar JSZip'));
        document.head.appendChild(tag);
      });
      const zip = await window.JSZip.loadAsync(buffer);
      for (const f of Object.values(zip.files)) {
        if (!f.dir && /\.mdl$/i.test(f.name)) add(f.name, await f.async('uint8array'));
      }
    } else if (sig === 'Rar!') {
      const lib = await import(UNRAR + '/+esm');
      const create = lib.createExtractorFromData || lib.default.createExtractorFromData;
      const wasmBinary = await (await fetch(UNRAR + '/dist/js/unrar.wasm')).arrayBuffer();
      const extractor = await create({ wasmBinary, data: buffer });
      for (const f of extractor.extract().files) {
        if (f.extraction && /\.mdl$/i.test(f.fileHeader.name)) add(f.fileHeader.name, f.extraction);
      }
    } else throw new Error('Formato no reconocido (.rar, .zip o .mdl)');
    return files;
  }

  // Elige el .mdl principal (no el de texturas ni los de animaciones)
  function fromFiles(files, wanted) {
    const names = [...files.keys()].filter(k => {
      const d = new DataView(files.get(k));
      return d.byteLength > 244 && d.getUint32(0, true) === 0x54534449 && d.getInt32(140, true) > 0 && d.getInt32(204, true) > 0;
    });
    if (!names.length) throw new Error('No hay ningun .mdl de modelo dentro del archivo');
    const main = names.find(k => k === `${wanted}.mdl`.toLowerCase()) ||
      names.sort((a, b) => files.get(b).byteLength - files.get(a).byteLength)[0];
    const buf = files.get(main);
    if (new DataView(buf).getInt32(180, true)) return parseMDL(buf);
    const tex = files.get(main.replace(/\.mdl$/, 't.mdl'));
    if (!tex) throw new Error('Falta el archivo de texturas (T.mdl) dentro del archivo');
    return parseMDL(buf, tex);
  }

  function clear() {
    ticket++;
    mdl = null;
    busy = false;
    if (root) root.visible = false;
    if (ren) ren.clear();
    $('v-seq').replaceChildren();
    $('v-sliders').classList.add('hidden');
    $('v-color').textContent = '';
    $('v-status').textContent = '';
  }

  function setRender(value) {
    on = value;
    $('v-render').checked = value;
    $('viewer-canvas').classList.toggle('invisible', !value);
    poster.classList.toggle('hidden', value);
  }

  async function open(getBuffer, wanted) {
    const mine = ++ticket;
    busy = true;
    $('v-status').textContent = 'Cargando modelo...';
    try {
      const files = await extract(await getBuffer());
      if (mine !== ticket) return;
      show(fromFiles(files, wanted));
      busy = false;
    } catch (e) {
      if (mine !== ticket) return;
      busy = false;
      $('v-status').textContent = location.protocol === 'file:'
        ? 'Con doble clic el navegador no deja abrir el .rar/.zip. Abri la web desde un servidor.'
        : e.message;
      setRender(false);
    }
  }

  const baseName = () => currentModel.downloadUrl.split('/').pop().replace(/\.[^.]+$/, '');

  function load() {
    const url = currentModel.downloadUrl;
    open(async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error('No encontre ' + url);
      return res.arrayBuffer();
    }, baseName());
  }

  $('v-seq').onchange = e => { seq = +e.target.value; start = performance.now(); };
  $('v-wire').onchange = e => { wire = e.target.checked; items.forEach(i => i.mat.wireframe = wire); };
  $('v-render').onchange = e => {
    setRender(e.target.checked);
    if (on && !mdl && !busy) load(); // reintenta si la carga fallo
  };
  window.addEventListener('resize', resize);
  // Reemplazan al visor de cubos original
  window.initThreeIfNeeded = () => { setup(); clear(); poster.src = currentModel.thumbnail; setRender(false); load(); };
  window.applyModelColors = () => {};
  window.setAnimation = () => {};
  window.resizeViewer = resize;
  window.resetCamera = () => { yaw = 0; pitch = 0.1; dist = 120; };
  window.toggleWireframe = () => $('v-wire').click();
})();
if (typeof module !== 'undefined') module.exports = parseMDL;
