// Real kingdom scenery: the stage's static map parts and sky, read from game files.
//
// loadKingdomScene({ base, stage, scenario, skyModel, prepare, onProgress, maxTex })
//   base       folder holding StageData/ and ObjectData/ (a RomFS dump served next to the page, e.g. 'romfs/')
//   stage      e.g. 'CapWorldHomeStage'
//   scenario   1-based scenario (the map lists one placement set per scenario)
//   skyModel   the preset's Sky.Name (ObjectData/<name>.szs), drawn around the camera
//   prepare    (material, category, wrapCoef) => void: lets the page hook its lighting into each scenery material
//   maxTex     textures larger than this use a smaller mip (decode time + GPU memory)
// -> { group, sky, start, stats }
//
// What counts as scenery: placements whose UnitConfig.ParameterConfigName is a map part (FixMapParts, RippleFixMapParts,
// SubActorLodFixPartsScenarioAction ...) and everything in SkyList. NPCs, coins, enemies and other actors are left out.
import * as THREE from 'three';
import { yaz0, sarc } from './szs.js';
import { parseBfres, shapeToMesh } from './bfres.js';
import { parseBntx } from './bntx.js';
import { parseByml } from './byml.js';

const SCENERY = /MapParts|FixParts|PaintObj|PoleClimbParts|FastenerObj/;
const SCENERY_NAME = /WorldHome/; // the kingdom's own models, whatever actor drives them (Wooded's painted tower is a PaintObj)
// map parts that are never drawn: shadow-casting proxies, invisible walls, collision-only models
const HELPER = /Shadow\d*$|TransparentWall|MoveLimit|Collision\d*$|PartsHolder$/;
const utf8 = new TextDecoder();

export async function loadKingdomScene({ base, stage, scenario = 1, skyModel, prepare = () => {}, onProgress = () => {}, maxTex = 1024 }) {
  const archives = new Map(); // name -> Promise<{ files } | null>
  const openSzs = name => {
    if (!archives.has(name)) archives.set(name, (async () => {
      const r = await fetch(base + name);
      if (!r.ok) return null;
      let u = new Uint8Array(await r.arrayBuffer());
      if (u[0] === 0x59 && u[1] === 0x61) u = yaz0(u);
      const files = {};
      for (const [k, v] of Object.entries(sarc(u))) files[utf8.decode(Uint8Array.from(k, c => c.charCodeAt(0)))] = v;
      return files;
    })().catch(() => null));
    return archives.get(name);
  };
  const byml = f => (f ? parseByml(f) : null);

  // ---- placements
  onProgress('Reading the stage map…');
  const map = await openSzs(`StageData/${stage}Map.szs`);
  if (!map) throw new Error(`StageData/${stage}Map.szs not found under ${base}`);
  const pick = all => (Array.isArray(all) ? all[Math.max(0, Math.min(all.length - 1, scenario - 1))] : all) || {};
  const sc = pick(byml(map[`${stage}Map.byml`]));
  const place = new Map(); // archive name -> world matrices
  const trs = o => { const T = o.Translate || {}, R = o.Rotate || {}, S = o.Scale || {}, d = Math.PI / 180;
    return new THREE.Matrix4().compose(new THREE.Vector3(T.X || 0, T.Y || 0, T.Z || 0),
      new THREE.Quaternion().setFromEuler(new THREE.Euler((R.X || 0) * d, (R.Y || 0) * d, (R.Z || 0) * d, 'ZYX')), new THREE.Vector3(S.X ?? 1, S.Y ?? 1, S.Z ?? 1)); };
  const collect = (m, parent) => {
    for (const L of ['ObjectList', 'SkyList']) for (const o of m[L] || []) {
      const n = o.ModelName || o.UnitConfigName;
      if (L !== 'SkyList' && !SCENERY.test(o.UnitConfig?.ParameterConfigName || '') && !(L === 'ObjectList' && SCENERY_NAME.test(n))) continue;
      if (HELPER.test(n)) continue;
      if (!place.has(n)) place.set(n, []);
      place.get(n).push(parent.clone().multiply(trs(o)));
    }
  };
  collect(sc, new THREE.Matrix4());
  // zones: sub-stages (Lake's town, Seaside's caves ...) placed into the kingdom with their own transform
  const zones = [];
  const loadZones = async (m, parent, depth) => {
    for (const z of m.ZoneList || []) {
      const zf = await openSzs(`StageData/${z.UnitConfigName}Map.szs`);
      const zm = zf && pick(byml(zf[`${z.UnitConfigName}Map.byml`]));
      if (!zm) continue;
      const M = parent.clone().multiply(trs(z));
      zones.push(z.UnitConfigName); collect(zm, M);
      if (depth < 2) await loadZones(zm, M, depth + 1);
    }
  };
  onProgress('Reading zones…');
  await loadZones(sc, new THREE.Matrix4(), 1);
  const p0 = sc.PlayerList?.[0]?.Translate || { X: 0, Y: 0, Z: 0 };
  const start = new THREE.Vector3(p0.X, p0.Y, p0.Z);

  // ---- textures: by name, from the model's own BNTX first, then its InitModel TextureArc pack
  const texPacks = new Map(); // pack name -> Promise<map name -> BRTI>
  const bntxOf = f => {
    const files = {};
    if (!f) return files;
    const add = u => { for (const t of parseBntx(u)) files[t.name] = t; };
    for (const v of Object.values(f)) {
      if (v[0] === 0x42 && v[1] === 0x4e && v[2] === 0x54 && v[3] === 0x58) add(v); // BNTX
      else if (v[0] === 0x46 && v[1] === 0x52 && v[2] === 0x45 && v[3] === 0x53) { // FRES: textures sit in its external files
        for (const x of Object.values(parseBfres(v).externalFiles)) if (x[0] === 0x42 && x[1] === 0x4e) add(x);
      }
    }
    return files;
  };
  const pack = name => {
    if (!texPacks.has(name)) texPacks.set(name, openSzs(`ObjectData/${name}.szs`).then(bntxOf));
    return texPacks.get(name);
  };
  const texCache = new Map();
  const WRAP = [THREE.RepeatWrapping, THREE.MirroredRepeatWrapping, THREE.ClampToEdgeWrapping];
  const makeTex = (brti, srgb, wrap) => {
    const key = brti.name + '|' + srgb + '|' + wrap;
    if (texCache.has(key)) return texCache.get(key);
    let t = null;
    try {
      let mip = 0;
      while (mip < brti.mipCount - 1 && Math.max(brti.width, brti.height) >> mip > maxTex) mip++;
      const d = brti.decode(mip);
      t = new THREE.DataTexture(d.rgba, d.width, d.height, THREE.RGBAFormat, THREE.UnsignedByteType);
      t.flipY = false; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
      t.anisotropy = 8; t.wrapS = WRAP[wrap[0]] ?? THREE.RepeatWrapping; t.wrapT = WRAP[wrap[1]] ?? THREE.RepeatWrapping;
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      t.name = brti.name; t.needsUpdate = true;
    } catch (e) { console.warn('kingdom texture', brti.name, e.message); }
    texCache.set(key, t);
    return t;
  };

  // ---- one archive -> a template group (shared geometry + materials), cloned per placement
  const stats = { archives: 0, missing: [], meshes: 0, triangles: 0, textures: 0, zones };
  const loadModel = async (name, sky) => {
    const f = await openSzs(`ObjectData/${name}.szs`);
    const bf = f && (f[name + '.bfres'] || Object.entries(f).find(([k]) => k.endsWith('.bfres'))?.[1]);
    if (!bf) { stats.missing.push(name); return null; }
    const res = parseBfres(bf);
    const initModel = byml(f['InitModel.byml']);
    const lightCats = byml(f['InitMaterialLight.byml']) || {};
    const own = bntxOf({ own: bf });
    const packTex = initModel?.TextureArc ? await pack(initModel.TextureArc) : {};
    const findTex = n => own[n] || packTex[n] || null;
    const g = new THREE.Group(); g.name = name;
    const model = res.models[0];
    if (!model) return null;
    const boneW = boneWorld(model.skeleton.bones);
    const mats = model.materials.map(mt => makeMaterial(mt, findTex, sky, lightCats));
    for (const shape of model.shapes) {
      const mesh = shapeToMesh(shape, model.skeleton, 0);
      const geo = new THREE.BufferGeometry();
      const nv = shape.vertices.count, pc = shape.vertices.attrs._p0.comps || 3, nrm = Float32Array.from(mesh.normals);
      const pos = new Float32Array(nv * 3); for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = mesh.positions[i * pc + k];
      // rigid shapes are stored in their bone's space (smooth-skinned ones in model space); map parts are static, so bake the bind pose
      const rigid = shape.vertexSkinCount <= 1;
      if (rigid) {
        const nM = new THREE.Matrix3(), v = new THREE.Vector3();
        const n = shape.vertices.count, ji = mesh.joints;
        for (let i = 0; i < n; i++) {
          const b = shape.vertexSkinCount === 0 ? shape.boneIndex : ji[i * 4];
          const W = boneW[b]; if (!W) continue;
          v.fromArray(pos, i * 3).applyMatrix4(W).toArray(pos, i * 3);
          nM.getNormalMatrix(W); v.fromArray(nrm, i * 3).applyMatrix3(nM).normalize().toArray(nrm, i * 3);
        }
      }
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      if (mesh.uv0) geo.setAttribute('uv', new THREE.BufferAttribute(mesh.uv0, 2));
      geo.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
      if (mats[shape.materialIndex]?.userData?.vcol) {
        const c = shape.vertices.attrs._c0, col = new Float32Array(nv * 4).fill(1);
        if (c) for (let i = 0; i < nv; i++) for (let k = 0; k < Math.min(4, c.comps); k++) col[i * 4 + k] = c.data[i * c.comps + k];
        geo.setAttribute('color', new THREE.BufferAttribute(col, 4));
      }
      const bl = mats[shape.materialIndex]?.userData?.blend;
      if (bl) { // two-layer terrain: the blend coefficient is painted into a vertex colour channel
        const c = shape.vertices.attrs[bl.vtx ? '_c1' : '_c0'] || shape.vertices.attrs._c0, k = new Float32Array(nv);
        if (c) for (let i = 0; i < nv; i++) k[i] = Math.min(1, Math.max(0, c.data[i * c.comps + Math.min(bl.ch, c.comps - 1)]));
        geo.setAttribute('kBlend', new THREE.BufferAttribute(k, 1));
      }
      geo.computeBoundingSphere();
      const m = new THREE.Mesh(geo, mats[shape.materialIndex]);
      m.name = shape.name; m.receiveShadow = !sky; m.castShadow = false;
      if (sky) { m.frustumCulled = false; m.renderOrder = -1e5; }
      else if (m.material.transparent) m.renderOrder = m.material.userData.priority || 0;
      g.add(m); stats.meshes++; stats.triangles += mesh.indices.length / 3;
    }
    stats.archives++;
    return g;
  };

  const makeMaterial = (mt, findTex, sky, lightCats) => {
    const o = mt.options, P = mt.params;
    const prio = (mt.renderInfo.draw_priority || [0])[0];
    if (mt.shadingModel === 'alRenderCloudLayer') { // cloud cards: _dns = density (alpha), lit like the rest
      const i = mt.textures.findIndex(n => /_dns$/.test(n)), b = i >= 0 ? findTex(mt.textures[i]) : null;
      // density (_dns) x vertex colour (cIsMultVertexColor: alpha fades the card edges), colour = the material's albedo param
      const al = P.albedo || [0.8, 0.8, 0.8, 1], k = 1 / Math.max(al[0], al[1], al[2], 1e-3);
      const m = new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(al[0] * k * 0.9, al[1] * k * 0.9, al[2] * k * 0.9, THREE.LinearSRGBColorSpace),
        roughness: 1, metalness: 0, transparent: true, depthWrite: false, side: THREE.DoubleSide, vertexColors: o.cIsMultVertexColor === '1' });
      if (b) { m.alphaMap = makeTex(b, false, [mt.samplers[i].wrapU, mt.samplers[i].wrapV]); stats.textures++; }
      m.name = mt.name; m.userData.priority = prio; m.userData.vcol = m.vertexColors;
      prepare(m, 'Cloud', (mt.renderInfo.wrap_coef || [0.5])[0]);
      return m;
    }
    const slot = re => { const i = mt.samplers.findIndex(s => re.test(s.name)); return i < 0 ? null : { name: mt.textures[i], wrap: [mt.samplers[i].wrapU, mt.samplers[i].wrapV] }; };
    const byName = re => { const i = mt.textures.findIndex(n => re.test(n)); return i < 0 ? null : { name: mt.textures[i], wrap: [mt.samplers[i]?.wrapU ?? 0, mt.samplers[i]?.wrapV ?? 0] }; };
    const tex = (s, srgb) => { if (!s) return null; const b = findTex(s.name); if (!b) return null; const t = makeTex(b, srgb, s.wrap); if (t) stats.textures++; return t; };
    const alb = tex(slot(/^_a0$/), true);
    const face = mt.renderInfo.display_face?.[0];
    const side = face === 'both' ? THREE.DoubleSide : face === 'back' ? THREE.BackSide : THREE.FrontSide;
    const mul = P.base_color_mul_color || [1, 1, 1, 1];
    // no albedo texture: base_color_mul_color is the colour (glass, lamps); with one, it multiplies the texture when enabled
    const constColor = !alb;
    const useMul = constColor || o.enable_base_color_mul_color === '1';
    const color = useMul ? new THREE.Color().setRGB(mul[0], mul[1], mul[2], THREE.LinearSRGBColorSpace) : new THREE.Color(1, 1, 1);
    if (sky) {
      const m = new THREE.MeshBasicMaterial({ map: alb, color, side: THREE.DoubleSide, depthWrite: false, fog: false, transparent: true }); // nebula / wisp cards carry alpha
      m.toneMapped = false; m.name = mt.name;
      return m;
    }
    const additive = mt.renderInfo.forward_xlu?.[0] === 'Add';
    const m = new THREE.MeshStandardMaterial({ map: constColor ? null : alb, color: additive ? new THREE.Color(1, 1, 1) : color, side, roughness: 1, metalness: 0 });
    m.name = mt.name;
    if (additive) { m.transparent = true; m.depthWrite = false; m.blending = THREE.AdditiveBlending; m.opacity = 0.35; m.userData.priority = prio; } // glow / glass panes (Wooded's greenhouse)
    const nrm = tex(byName(/_nrm$/) || slot(/^_n[01]$/), false);
    if (nrm) m.normalMap = nrm;
    // o_roughness / o_metalness 110..113 = const_single0..3; otherwise a texture (_rgh / _mtl) when there is one
    const single = k => { const n = +o['o_' + k]; return n >= 110 && n <= 113 ? (P['const_single' + (n - 110)] || [0])[0] : null; };
    const rgh = tex(byName(/_rgh$/) || slot(/^_s0$/), false);
    if (single('roughness') != null) m.roughness = single('roughness'); else if (rgh) m.roughnessMap = rgh; else m.roughness = 0.8;
    const mtl = tex(byName(/_mtl$/), false);
    if (single('metalness') != null) m.metalness = single('metalness'); else if (mtl) { m.metalnessMap = mtl; m.metalness = 1; }
    // alpha source (o_alpha): 50..59 = one of the material's extra textures (the _alpha / _mask one), 10 / 80..85 = albedo alpha,
    // 110..116 = constants (116 = opaque, the usual case)
    const extraTex = () => { const j = mt.textures.findIndex(n => !/_(alb|nrm|rgh|mtl|emm|emn|ref|ind|trs)$/.test(n) && n !== mt.textures[mt.samplers.findIndex(x => x.name === '_a0')]); return j < 0 ? null : { name: mt.textures[j], wrap: [mt.samplers[j]?.wrapU ?? 0, mt.samplers[j]?.wrapV ?? 0] }; };
    const oa = +o.o_alpha, maskTex = oa >= 50 && oa <= 59 ? tex(byName(/_(alpha|alp|mask|msk)$/) || extraTex(), false) : null;
    const hasAlpha = !!maskTex || oa === 10 || (oa >= 80 && oa <= 85);
    if (maskTex) m.alphaMap = maskTex;
    if (o.enable_alphamask === '1' && hasAlpha) m.alphaTest = (P.alpha_test_value || [0.5])[0];
    // transparent_type is the surface kind, not blending: 20/25 water + ice + glass, 30 glass/posters/felt, 40 cloud/jade.
    // Only water (no depth write) is really see-through; ice and glass get a clear look; the rest stays opaque.
    const tt = o.transparent_type, noDepth = mt.renderInfo.enable_depth_write?.[0] === 'false';
    if (noDepth || ((tt === '20' || tt === '25') && /water/i.test(mt.name))) { m.transparent = true; m.depthWrite = false; m.opacity = hasAlpha ? 1 : 0.6; m.roughness = 0.1; m.userData.priority = prio; }
    else if ((tt === '20' || tt === '25') && /ice|crystal/i.test(mt.name)) { m.transparent = true; m.opacity = 0.8; m.roughness = 0.15; m.userData.priority = prio; }
    else if (/glass/i.test(mt.name) && !constColor) { m.transparent = true; m.opacity = 0.45; m.depthWrite = false; m.roughness = 0.1; m.userData.priority = prio; }
    if (mt.renderInfo.enable_polygon_offset?.[0] === 'true') { // decals laid on the ground (_seal materials)
      m.polygonOffset = true; m.polygonOffsetFactor = -1; m.polygonOffsetUnits = -4;
      if (hasAlpha && !m.alphaTest) { m.transparent = true; m.depthWrite = false; m.userData.priority = prio + 1; }
    }
    if (constColor) { // untextured: glass is see-through, lamps (huge const_color0) glow
      const c0 = P.const_color0 || [1, 1, 1, 1];
      if (/glass/i.test(mt.name)) { m.transparent = true; m.opacity = 0.35; m.depthWrite = false; m.roughness = 0.1; }
      if (Math.max(c0[0], c0[1], c0[2]) > 10) { m.emissive.setRGB(1, 1, 1); m.emissiveIntensity = Math.min(8, Math.max(c0[0], c0[1], c0[2]) / 10); }
    }
    const srt = mt.texSrt?.tex_mtx0;
    if (srt && (srt.s[0] !== 1 || srt.s[1] !== 1 || srt.r || srt.t[0] || srt.t[1])) {
      for (const k of ['map', 'normalMap', 'roughnessMap', 'alphaMap']) if (m[k]) {
        const t = m[k].clone(); t.needsUpdate = true; t.repeat.set(srt.s[0], srt.s[1]); t.rotation = srt.r; t.offset.set(srt.t[0], srt.t[1]); m[k] = t;
      }
    }
    // two-layer terrain (o_base_color 80..85 -> a lerp of _a0 and the material's second albedo by a vertex colour channel)
    const ob = +o.o_base_color;
    if (alb && ob >= 80 && ob <= 85) {
      const g = k => o[`blend${ob - 80}_${k}`];
      if (g('eq') === '0' && g('src') === '10' && /^5[0-3]$/.test(g('dst')) && (g('cof') === '10' || g('cof') === '20')) {
        const first = mt.textures[mt.samplers.findIndex(x => x.name === '_a0')];
        const other = re => { const j = mt.textures.findIndex(n => re.test(n) && n !== first && !mt.textures.slice(0, 0).includes(n)); return j < 0 ? null : { name: mt.textures[j], wrap: [mt.samplers[j]?.wrapU ?? 0, mt.samplers[j]?.wrapV ?? 0] }; };
        const map2 = tex(other(/_alb$/), true);
        const r1 = byName(/_rgh$/)?.name, rj = mt.textures.findIndex(n => /_rgh$/.test(n) && n !== r1);
        const rgh2 = rj >= 0 && m.roughnessMap ? tex({ name: mt.textures[rj], wrap: [mt.samplers[rj]?.wrapU ?? 0, mt.samplers[rj]?.wrapV ?? 0] }, false) : null;
        if (map2) m.userData.blend = { map2, rgh2, ch: { 10: 0, 20: 1, 30: 2, 40: 3, 50: 3 }[g('cof_ch')] ?? 3, vtx: g('cof') === '20' ? 1 : 0 };
      }
    }
    prepare(m, lightCats[mt.name] || lightCats.Category || 'Default', (P.wrap_coef || [0])[0]);
    if (m.userData.blend) {
      const b = m.userData.blend, prev = m.onBeforeCompile;
      m.defines = { ...(m.defines || {}), KBLEND: '', ...(b.rgh2 ? { KBLEND_RGH: '' } : {}) };
      m.onBeforeCompile = function KBLENDPATCH(sh, r) {
        prev.call(this, sh, r);
        sh.uniforms.kMap2 = { value: b.map2 }; sh.uniforms.kRgh2 = { value: b.rgh2 };
        sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float kBlend;\nvarying float vKBlend;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvKBlend = kBlend;');
        sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nuniform sampler2D kMap2;\nuniform sampler2D kRgh2;\nvarying float vKBlend;')
          .replace('#include <map_fragment>', '#ifdef USE_MAP\n\tdiffuseColor *= mix( texture2D( map, vMapUv ), texture2D( kMap2, vMapUv ), vKBlend );\n#endif')
          .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n#if defined( KBLEND_RGH ) && defined( USE_ROUGHNESSMAP )\n\troughnessFactor = roughness * mix( texture2D( roughnessMap, vRoughnessMapUv ).g, texture2D( kRgh2, vRoughnessMapUv ).g, vKBlend );\n#endif');
      };
    }
    return m;
  };

  // ---- build
  const group = new THREE.Group(); group.name = stage;
  const names = [...place.keys()];
  let done = 0;
  const templates = new Map();
  await Promise.all(names.map(async n => {
    const t = await loadModel(n, false).catch(e => { console.warn('kingdom model', n, e); stats.missing.push(n); return null; });
    templates.set(n, t);
    onProgress(`Loading scenery ${++done} / ${names.length}…`);
  }));
  for (const [n, list] of place) {
    const t = templates.get(n); if (!t) continue;
    for (const M of list) { const c = t.clone(); M.decompose(c.position, c.quaternion, c.scale); group.add(c); }
  }
  let sky = null;
  if (skyModel) { onProgress('Loading the sky…'); sky = await loadModel(skyModel, true).catch(() => null); }
  onProgress('');
  return { group, sky, start, stats };
}

// bone world matrices (bind pose): scale, rotation (Euler XYZ radians or quaternion), translation, parent first
function boneWorld(bones) {
  const W = [];
  const solve = i => {
    if (W[i]) return W[i];
    const b = bones[i], q = new THREE.Quaternion();
    if (b.q) q.set(b.q[0], b.q[1], b.q[2], b.q[3]); else q.setFromEuler(new THREE.Euler(b.r[0], b.r[1], b.r[2], 'ZYX'));
    const L = new THREE.Matrix4().compose(new THREE.Vector3(...b.t), q, new THREE.Vector3(...b.s));
    W[i] = b.parent >= 0 ? solve(b.parent).clone().multiply(L) : L;
    return W[i];
  };
  bones.forEach((_, i) => solve(i));
  return W;
}
