// Switch BFRES (v8, as used by Super Mario Odyssey) parser. No dependencies; browser + Node.
// parseBfres(Uint8Array) -> { name, models:[{name, skeleton, shapes, materials}], externalFiles:{name:Uint8Array} }

class R {
  constructor(u8) { this.u8 = u8; this.v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }
  b(o) { return this.v.getUint8(o); }
  s16(o) { return this.v.getInt16(o, true); }
  u16(o) { return this.v.getUint16(o, true); }
  u32(o) { return this.v.getUint32(o, true); }
  f32(o) { return this.v.getFloat32(o, true); }
  u64(o) { return this.v.getUint32(o, true) + this.v.getUint32(o + 4, true) * 4294967296; }
  str(o) { // u16 length + bytes
    if (!o) return '';
    const n = this.u16(o); let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8[o + 2 + i]);
    return s;
  }
  magic(o) { return String.fromCharCode(this.u8[o], this.u8[o + 1], this.u8[o + 2], this.u8[o + 3]); }
  // _DIC: magic, count, then (count+1) nodes of 16 bytes (root first). Names in node order = array order.
  dict(o) {
    if (!o) return [];
    // magic is "_DIC" in most files but zeroed in SMO's; the layout is the same either way
    const n = this.u32(o + 4), out = [];
    for (let i = 1; i <= n; i++) out.push(this.str(this.u64(o + 8 + i * 16 + 8)));
    return out;
  }
}

// ---- vertex attribute formats: (comp code high byte) -> [bits, count]; low byte -> numeric type
const COMP = {
  0x02: [8, 1], 0x09: [8, 2], 0x0b: [8, 4],
  0x0a: [16, 1], 0x12: [16, 2], 0x15: [16, 4],
  0x14: [32, 1], 0x17: [32, 2], 0x18: [32, 3], 0x19: [32, 4],
};
const half = h => {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  if (!e) return s * m * 5.960464477539063e-8;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
};
// decode one attribute for all vertices -> Float32Array(count*comps)
function decodeAttr(r, fmt, base, stride, n) {
  const hi = fmt >> 8, ty = fmt & 255;
  if (fmt === 0x0e01 || fmt === 0x0e02) { // 10_10_10_2
    const out = new Float32Array(n * 4), sn = fmt === 0x0e02;
    for (let i = 0; i < n; i++) {
      const w = r.u32(base + i * stride);
      for (let k = 0; k < 3; k++) {
        let x = (w >>> (k * 10)) & 1023;
        if (sn) { if (x & 512) x -= 1024; out[i * 4 + k] = Math.max(-1, x / 511); } else out[i * 4 + k] = x / 1023;
      }
      out[i * 4 + 3] = (w >>> 30) / 3;
    }
    return { data: out, comps: 4 };
  }
  const c = COMP[hi];
  if (!c) throw new Error('unknown attribute format 0x' + fmt.toString(16));
  const [bits, comps] = c, bytes = bits / 8, out = new Float32Array(n * comps);
  for (let i = 0; i < n; i++) for (let k = 0; k < comps; k++) {
    const o = base + i * stride + k * bytes; let x;
    if (bits === 8) {
      if (ty === 1) x = r.b(o) / 255; else if (ty === 2) x = Math.max(-1, (r.b(o) << 24 >> 24) / 127);
      else if (ty === 3) x = r.b(o); else x = r.b(o) << 24 >> 24;
    } else if (bits === 16) {
      const u = r.u16(o);
      if (ty === 1) x = u / 65535; else if (ty === 2) x = Math.max(-1, (u << 16 >> 16) / 32767);
      else if (ty === 3) x = u; else if (ty === 4) x = u << 16 >> 16; else x = half(u);
    } else {
      if (ty === 5) x = r.f32(o); else if (ty === 3) x = r.u32(o); else x = r.v.getInt32(o, true);
    }
    out[i * comps + k] = x;
  }
  return { data: out, comps };
}

export function parseBfres(u8) {
  const r = new R(u8);
  if (r.magic(0) !== 'FRES') throw new Error('not a BFRES');
  const ver = [r.u16(0x0a), r.b(0x09), r.b(0x08)]; // major.minor.micro-ish; printed for info
  const res = { name: r.str(r.u64(0x20)), version: ver, models: [], externalFiles: {} };

  // memory pool: BufferInfo { u32 ?, u32 size, u64 offset }  => vertex/index data region
  const bufInfo = r.u64(0x90);
  const pool = bufInfo ? r.u64(bufInfo + 8) : 0;

  // external files (e.g. textures.bntx)
  const exArr = r.u64(0x98), exDict = r.u64(0xa0);
  if (exArr && exDict) {
    r.dict(exDict).forEach((nm, i) => {
      const off = r.u64(exArr + i * 16), size = r.u64(exArr + i * 16 + 8);
      res.externalFiles[nm] = u8.subarray(off, off + size);
    });
  }

  // models
  const mArr = r.u64(0x28), mDict = r.u64(0x30), mCount = r.u16(0xbc);
  const mNames = r.dict(mDict);
  for (let mi = 0; mi < mCount; mi++) {
    const m = findBlock(r, mArr, mi, 'FMDL', 0x78);
    res.models.push(parseModel(r, m, pool, mNames[mi]));
  }
  return res;
}

// array elements have fixed stride; verify magic, otherwise scan forward for it
function findBlock(r, arr, i, magic, size) {
  const o = arr + i * size;
  if (r.magic(o) !== magic) throw new Error(`expected ${magic} @${o}, found ${r.magic(o)}`);
  return o;
}

function parseModel(r, o, pool, dictName) {
  const m = { name: r.str(r.u64(o + 0x10)) || dictName };
  const skl = r.u64(o + 0x20), vbArr = r.u64(o + 0x28), shArr = r.u64(o + 0x30), shDict = r.u64(o + 0x38);
  const mtArr = r.u64(o + 0x40), mtDict = r.u64(o + 0x48);
  const nVB = r.u16(o + 0x68), nSH = r.u16(o + 0x6a), nMT = r.u16(o + 0x6c);
  m.skeleton = parseSkeleton(r, skl);
  m.vertexBuffers = [];
  for (let i = 0; i < nVB; i++) m.vertexBuffers.push(parseFvtx(r, findBlock(r, vbArr, i, 'FVTX', 0x60), pool));
  const shNames = r.dict(shDict), mtNames = r.dict(mtDict);
  m.materials = [];
  for (let i = 0; i < nMT; i++) m.materials.push(parseFmat(r, findBlock(r, mtArr, i, 'FMAT', 0xb8), mtNames[i]));
  m.shapes = [];
  for (let i = 0; i < nSH; i++) m.shapes.push(parseFshp(r, findBlock(r, shArr, i, 'FSHP', 0x70), pool, m, shNames[i]));
  return m;
}

function parseSkeleton(r, o) {
  if (!o) return { bones: [], matrixToBone: [] };
  if (r.magic(o) !== 'FSKL') throw new Error('bad FSKL');
  const boneArr = r.u64(o + 0x18), m2b = r.u64(o + 0x20), invM = r.u64(o + 0x28);
  const flags = r.u32(o + 0x48), nBone = r.u16(o + 0x4c), nSmooth = r.u16(o + 0x4e), nRigid = r.u16(o + 0x50);
  const bones = [];
  for (let i = 0; i < nBone; i++) {
    const b = boneArr + i * 0x60, fl = r.u32(b + 0x34), rotMode = (fl >> 12) & 7;
    const bone = {
      name: r.str(r.u64(b)), index: r.u16(b + 0x28), parent: r.s16(b + 0x2a),
      smooth: r.s16(b + 0x2c), rigid: r.s16(b + 0x2e), flags: fl,
      s: [r.f32(b + 0x38), r.f32(b + 0x3c), r.f32(b + 0x40)],
      t: [r.f32(b + 0x54), r.f32(b + 0x58), r.f32(b + 0x5c)],
    };
    if (rotMode === 0) { bone.q = [r.f32(b + 0x44), r.f32(b + 0x48), r.f32(b + 0x4c), r.f32(b + 0x50)]; }
    else bone.r = [r.f32(b + 0x44), r.f32(b + 0x48), r.f32(b + 0x4c)]; // Euler XYZ, radians
    bones.push(bone);
  }
  const matrixToBone = [];
  for (let i = 0; i < nSmooth + nRigid; i++) matrixToBone.push(r.u16(m2b + i * 2));
  const inverse = [];
  for (let i = 0; i < nSmooth; i++) {
    const a = []; for (let k = 0; k < 12; k++) a.push(r.f32(invM + i * 48 + k * 4));
    inverse.push(a); // 3x4 row-major inverse bind
  }
  return { bones, matrixToBone, inverse, nSmooth, nRigid, flags };
}

function parseFvtx(r, o, pool) {
  const attrArr = r.u64(o + 0x10), sizeArr = r.u64(o + 0x38), strideArr = r.u64(o + 0x40);
  const bufOff = r.u32(o + 0x50), nAttr = r.b(o + 0x54), nBuf = r.b(o + 0x55), n = r.u32(o + 0x58);
  const sizes = [], strides = [], offs = [];
  let cur = pool + bufOff;
  for (let i = 0; i < nBuf; i++) {
    sizes.push(r.u32(sizeArr + i * 16)); strides.push(r.u32(strideArr + i * 16));
    cur = (cur + 7) & ~7; offs.push(cur); cur += sizes[i];
  }
  const attrs = {};
  for (let i = 0; i < nAttr; i++) {
    const a = attrArr + i * 16, name = r.str(r.u64(a)), fmt = r.u16(a + 8), off = r.u16(a + 12), bi = r.u16(a + 14);
    const d = decodeAttr(r, fmt, offs[bi] + off, strides[bi], n);
    attrs[name] = { ...d, format: fmt };
  }
  return { count: n, attrs };
}

function parseFshp(r, o, pool, model, dictName) {
  const sh = { name: r.str(r.u64(o + 0x10)) || dictName };
  const vb = r.u64(o + 0x18), meshArr = r.u64(o + 0x20), skinList = r.u64(o + 0x28), bbArr = r.u64(o + 0x40);
  sh.flags = r.u32(o + 0x58);
  sh.materialIndex = r.u16(o + 0x5e); sh.boneIndex = r.u16(o + 0x60); sh.vertexBufferIndex = r.u16(o + 0x62);
  const nSkin = r.u16(o + 0x64); sh.vertexSkinCount = r.b(o + 0x66);
  const nMesh = r.b(o + 0x67);
  sh.skinBoneIndices = []; for (let i = 0; i < nSkin; i++) sh.skinBoneIndices.push(r.u16(skinList + i * 2));
  sh.bbox = bbArr ? [r.f32(bbArr), r.f32(bbArr + 4), r.f32(bbArr + 8), r.f32(bbArr + 12), r.f32(bbArr + 16), r.f32(bbArr + 20)] : null;
  sh.lods = [];
  for (let i = 0; i < nMesh; i++) {
    const mo = meshArr + i * 0x38;
    const faceOff = r.u32(mo + 0x20), prim = r.u32(mo + 0x24), ifmt = r.u32(mo + 0x28), cnt = r.u32(mo + 0x2c), first = r.u32(mo + 0x30);
    const base = pool + faceOff, idx = new Uint32Array(cnt);
    for (let k = 0; k < cnt; k++) idx[k] = (ifmt === 2 ? r.u32(base + k * 4) : ifmt === 1 ? r.u16(base + k * 2) : r.b(base + k)) + first;
    sh.lods.push({ primitive: prim, indices: idx });
  }
  sh.vertices = model.vertexBuffers[sh.vertexBufferIndex];
  return sh;
}

function parseFmat(r, o, dictName) {
  const mt = { name: r.str(r.u64(o + 0x10)) || dictName };
  const texNames = r.u64(o + 0x38), nTex = r.b(o + 0xa8);
  mt.textures = [];
  for (let i = 0; i < nTex; i++) mt.textures.push(r.str(r.u64(texNames + i * 8)));
  // samplers (same order as the textures): wrap modes 0 = repeat, 1 = mirror, 2 = clamp
  const smp = r.u64(o + 0x48);
  mt.samplers = r.dict(r.u64(o + 0x50)).map((name, i) => ({ name, wrapU: r.b(smp + i * 0x20), wrapV: r.b(smp + i * 0x20 + 1) }));
  // render info: named int / float / string arrays (display_face and friends)
  const ri = r.u64(o + 0x18);
  mt.renderInfo = {};
  r.dict(r.u64(o + 0x20)).forEach((name, i) => {
    const e = ri + i * 0x18, d = r.u64(e + 8), n = r.u16(e + 16), type = r.b(e + 18), val = [];
    for (let k = 0; k < n; k++) val.push(type === 2 ? r.str(r.u64(d + k * 8)) : type === 1 ? r.f32(d + k * 4) : r.v.getInt32(d + k * 4, true));
    mt.renderInfo[name] = val;
  });
  // float shader parameters (type 12..15 = float..float4)
  const pa = r.u64(o + 0x58), data = r.u64(o + 0x68);
  mt.params = {}; mt.texSrt = {};
  r.dict(r.u64(o + 0x60)).forEach((name, i) => {
    const e = pa + i * 0x20, type = r.b(e + 16), off = r.u16(e + 18);
    if (type >= 12 && type <= 15) mt.params[name] = Array.from({ length: type - 11 }, (_, k) => r.f32(data + off + k * 4));
    // texture SRT (tex_mtx0..): u32 mode, scale x/y, rotation (radians), translation x/y
    else if (type === 30) { const d = data + off; mt.texSrt[name] = { mode: r.u32(d), s: [r.f32(d + 4), r.f32(d + 8)], r: r.f32(d + 12), t: [r.f32(d + 16), r.f32(d + 20)] }; }
  });
  // shader options (enable_alphamask, enable_base_color_mul_color...)
  const sa = r.u64(o + 0x28);
  mt.options = {};
  if (sa) { mt.shaderArchive = r.str(r.u64(sa)); mt.shadingModel = r.str(r.u64(sa + 8)); }
  if (sa) { const values = r.u64(sa + 0x30); r.dict(r.u64(sa + 0x38)).forEach((name, i) => { mt.options[name] = r.str(r.u64(values + i * 8)); }); }
  return mt;
}

// Flatten a shape into plain arrays ready for three.js / glTF.
// joints are resolved to *skeleton bone indices* (vertex index -> matrixToBone -> bone); weights are zero past vertexSkinCount.
// Rigid shapes (no _i0) are bound 100% to the shape's own bone (shape.boneIndex).
export function shapeToMesh(shape, skeleton, lod = 0) {
  const v = shape.vertices, a = v.attrs, n = v.count;
  const out = {
    name: shape.name, materialIndex: shape.materialIndex, boneIndex: shape.boneIndex,
    positions: a._p0.data, normals: new Float32Array(n * 3),
    tangents: a._t0 ? new Float32Array(n * 4) : null,
    colors: a._c0 ? a._c0.data : null,
    uv0: pick(a._u0, n), uv1: pick(a._u1, n),
    joints: new Uint16Array(n * 4), weights: new Float32Array(n * 4),
    indices: shape.lods[lod].indices,
  };
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) out.normals[i * 3 + k] = a._n0.data[i * 4 + k];
  if (out.tangents) for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) out.tangents[i * 4 + k] = a._t0.data[i * 4 + k];
  if (a._i0) {
    const ic = a._i0.comps, wc = a._w0 ? a._w0.comps : 0, sc = Math.min(shape.vertexSkinCount || 1, ic);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = 0; k < sc; k++) {
        const w = a._w0 && k < wc ? a._w0.data[i * wc + k] : (k === 0 ? 1 : 0);
        out.joints[i * 4 + k] = skeleton.matrixToBone[a._i0.data[i * ic + k]] ?? shape.boneIndex;
        out.weights[i * 4 + k] = w; sum += w;
      }
      if (sum > 0 && Math.abs(sum - 1) > 1e-3) for (let k = 0; k < sc; k++) out.weights[i * 4 + k] /= sum;
    }
  } else {
    for (let i = 0; i < n; i++) { out.joints[i * 4] = shape.boneIndex; out.weights[i * 4] = 1; }
  }
  return out;
}
function pick(attr, n) { // return a 2-component Float32Array
  if (!attr) return null;
  if (attr.comps === 2) return attr.data;
  const o = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { o[i * 2] = attr.data[i * attr.comps]; o[i * 2 + 1] = attr.data[i * attr.comps + 1]; }
  return o;
}