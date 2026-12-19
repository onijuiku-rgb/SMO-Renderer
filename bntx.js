// BNTX (Switch texture container) parser + decoder. No dependencies; browser + Node.
// parseBntx(Uint8Array) -> [{ name, width, height, format, formatName, srgb, mipCount, decode(mip=0) -> {width,height,rgba:Uint8Array} }]
// Supported: BC1, BC2, BC3, BC4 (U/S), BC5 (U/S), R8G8B8A8, R8. Others (BC6H, BC7, ASTC) throw on decode().

const FORMATS = {
  0x0201: ['R8_UNORM', 'raw', 1], 0x0b01: ['R8G8B8A8_UNORM', 'raw', 4], 0x0b06: ['R8G8B8A8_SRGB', 'raw', 4],
  0x1a01: ['BC1_UNORM', 'bc1', 8], 0x1a06: ['BC1_SRGB', 'bc1', 8],
  0x1b01: ['BC2_UNORM', 'bc2', 16], 0x1b06: ['BC2_SRGB', 'bc2', 16],
  0x1c01: ['BC3_UNORM', 'bc3', 16], 0x1c06: ['BC3_SRGB', 'bc3', 16],
  0x1d01: ['BC4_UNORM', 'bc4', 8], 0x1d02: ['BC4_SNORM', 'bc4s', 8],
  0x1e01: ['BC5_UNORM', 'bc5', 16], 0x1e02: ['BC5_SNORM', 'bc5s', 16],
  0x1f05: ['BC6H_UF16', 'bc6', 16], 0x1f06: ['BC6H_SF16', 'bc6', 16],
  0x2001: ['BC7_UNORM', 'bc7', 16], 0x2006: ['BC7_SRGB', 'bc7', 16],
};

export function parseBntx(u8) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const str4 = o => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  if (str4(0) !== 'BNTX') throw new Error('not a BNTX');
  const u16 = o => v.getUint16(o, true), u32 = o => v.getUint32(o, true), u64 = o => u32(o) + u32(o + 4) * 4294967296;
  const n = u32(0x24), infoPtrs = u64(0x28), out = [];
  for (let i = 0; i < n; i++) {
    const t = u64(infoPtrs + i * 8);
    if (str4(t) !== 'BRTI') throw new Error('bad BRTI @' + t);
    const nameOff = u64(t + 0x60), nl = u16(nameOff);
    let name = ''; for (let k = 0; k < nl; k++) name += String.fromCharCode(u8[nameOff + 2 + k]);
    const fmt = u32(t + 0x1c), info = FORMATS[fmt];
    const tex = {
      name, width: u32(t + 0x24), height: u32(t + 0x28), depth: u32(t + 0x2c), arrayCount: u32(t + 0x30),
      format: fmt, formatName: info ? info[0] : 'UNKNOWN_0x' + fmt.toString(16),
      srgb: (fmt & 255) === 6, mipCount: u16(t + 0x16), tileMode: u16(t + 0x12),
      blockHeightLog2: u32(t + 0x34), imageSize: u32(t + 0x50),
      mipOffsets: [],
    };
    const mp = u64(t + 0x70);
    for (let m = 0; m < tex.mipCount; m++) tex.mipOffsets.push(u64(mp + m * 8));
    tex.decode = (mip = 0, layer = 0) => decodeTexture(u8, tex, mip, layer);
    tex.linear = (mip = 0, layer = 0) => linearData(u8, tex, mip, layer).lin; // deswizzled blocks (BC) or texels (raw), row-major
    out.push(tex);
  }
  return out;
}

// ---- Tegra X1 block-linear deswizzle (blocks of bpp bytes) ----
function deswizzle(src, start, wB, hB, bpp, blockHeight) {
  const out = new Uint8Array(wB * hB * bpp);
  const gobsX = Math.ceil(wB * bpp / 64);
  for (let y = 0; y < hB; y++) {
    const rowBase = Math.floor(y / (8 * blockHeight)) * 512 * blockHeight * gobsX + (Math.floor((y % (8 * blockHeight)) / 8)) * 512;
    const yIn = ((y % 8) >> 1) * 64 + (y & 1) * 16;
    for (let x = 0; x < wB; x++) {
      const xb = x * bpp;
      const pos = start + rowBase + (xb >> 6) * 512 * blockHeight + (((xb & 63) >> 5) * 256) + yIn + (((xb & 31) >> 4) * 32) + (xb & 15);
      const d = (y * wB + x) * bpp;
      for (let k = 0; k < bpp; k++) out[d + k] = src[pos + k];
    }
  }
  return out;
}

// array layers (cube faces) follow each other, each holding its own mip chain: layer stride = imageSize / arrayCount
function linearData(u8, tex, mip, layer) {
  const info = FORMATS[tex.format];
  if (!info) throw new Error('unknown texture format 0x' + tex.format.toString(16) + ' (' + tex.name + ')');
  const kind = info[1], bpp = info[2];
  const w = Math.max(1, tex.width >> mip), h = Math.max(1, tex.height >> mip);
  const bc = kind !== 'raw';
  const wB = bc ? Math.ceil(w / 4) : w, hB = bc ? Math.ceil(h / 4) : h;
  const start = tex.mipOffsets[mip] + layer * (tex.imageSize / Math.max(1, tex.arrayCount));
  // block height: from the header for mip0; for smaller mips shrink it to fit the surface (as the GPU does)
  let bh = 1 << tex.blockHeightLog2;
  if (mip > 0) { bh = Math.max(1, Math.min(bh, 1 << Math.ceil(Math.log2(Math.max(1, hB / 8))))); }
  const lin = tex.tileMode === 1
    ? (() => { const p = Math.ceil(wB * bpp / 32) * 32, o = new Uint8Array(wB * hB * bpp); for (let y = 0; y < hB; y++) o.set(u8.subarray(start + y * p, start + y * p + wB * bpp), y * wB * bpp); return o; })()
    : deswizzle(u8, start, wB, hB, bpp, bh);
  return { lin, kind, bpp, w, h, wB, hB };
}

function decodeTexture(u8, tex, mip, layer = 0) {
  const info = FORMATS[tex.format];
  if (info && (info[1] === 'bc6' || info[1] === 'bc7')) throw new Error(info[0] + ' decoding not implemented (' + tex.name + ')');
  const { lin, kind, bpp, w, h, wB, hB } = linearData(u8, tex, mip, layer);
  const rgba = new Uint8Array(w * h * 4);
  if (kind === 'raw') {
    for (let i = 0; i < w * h; i++) {
      if (bpp === 1) { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = lin[i]; rgba[i * 4 + 3] = 255; }
      else for (let k = 0; k < 4; k++) rgba[i * 4 + k] = lin[i * 4 + k];
    }
    return { width: w, height: h, rgba };
  }
  const blk = new Uint8Array(64); // 4x4 RGBA scratch
  for (let by = 0; by < hB; by++) for (let bx = 0; bx < wB; bx++) {
    const o = (by * wB + bx) * bpp;
    switch (kind) {
      case 'bc1': bc1(lin, o, blk, false); break;
      case 'bc2': bc1(lin, o + 8, blk, true); bc2a(lin, o, blk); break;
      case 'bc3': bc1(lin, o + 8, blk, true); bc4ch(lin, o, blk, 3, false); break;
      case 'bc4': bc4ch(lin, o, blk, 0, false); for (let i = 0; i < 16; i++) { blk[i * 4 + 1] = blk[i * 4 + 2] = blk[i * 4]; blk[i * 4 + 3] = 255; } break;
      case 'bc4s': bc4ch(lin, o, blk, 0, true); for (let i = 0; i < 16; i++) { blk[i * 4 + 1] = blk[i * 4 + 2] = blk[i * 4]; blk[i * 4 + 3] = 255; } break;
      case 'bc5': bc4ch(lin, o, blk, 0, false); bc4ch(lin, o + 8, blk, 1, false); for (let i = 0; i < 16; i++) { blk[i * 4 + 2] = 0; blk[i * 4 + 3] = 255; } break;
      case 'bc5s': bc4ch(lin, o, blk, 0, true); bc4ch(lin, o + 8, blk, 1, true); for (let i = 0; i < 16; i++) { blk[i * 4 + 2] = 0; blk[i * 4 + 3] = 255; } break;
    }
    for (let py = 0; py < 4; py++) for (let px = 0; px < 4; px++) {
      const X = bx * 4 + px, Y = by * 4 + py; if (X >= w || Y >= h) continue;
      const d = (Y * w + X) * 4, s = (py * 4 + px) * 4;
      rgba[d] = blk[s]; rgba[d + 1] = blk[s + 1]; rgba[d + 2] = blk[s + 2]; rgba[d + 3] = blk[s + 3];
    }
  }
  // BC5 normal maps: store X,Y and rebuild Z so the result is a ready-to-use tangent-space normal map
  if (kind === 'bc5' || kind === 'bc5s') {
    for (let i = 0; i < w * h; i++) {
      const x = rgba[i * 4] / 127.5 - 1, y = rgba[i * 4 + 1] / 127.5 - 1;
      rgba[i * 4 + 2] = Math.round((Math.sqrt(Math.max(0, 1 - x * x - y * y)) * 0.5 + 0.5) * 255);
    }
  }
  return { width: w, height: h, rgba };
}

function c565(c, o, k) { // -> r,g,b in out[k..k+2]
  return [((c >> 11) & 31) * 255 / 31, ((c >> 5) & 63) * 255 / 63, (c & 31) * 255 / 31];
}
function bc1(s, o, blk, opaqueOnly) {
  const c0 = s[o] | (s[o + 1] << 8), c1 = s[o + 2] | (s[o + 3] << 8);
  const a = c565(c0), b = c565(c1), pal = [a, b], al = [255, 255, 255, 255];
  if (c0 > c1 || opaqueOnly) {
    pal.push(a.map((x, i) => (2 * x + b[i]) / 3), a.map((x, i) => (x + 2 * b[i]) / 3));
  } else { pal.push(a.map((x, i) => (x + b[i]) / 2), [0, 0, 0]); al[3] = 0; }
  const bits = s[o + 4] | (s[o + 5] << 8) | (s[o + 6] << 16) | (s[o + 7] << 24);
  for (let i = 0; i < 16; i++) {
    const c = pal[(bits >>> (i * 2)) & 3];
    blk[i * 4] = c[0] + 0.5; blk[i * 4 + 1] = c[1] + 0.5; blk[i * 4 + 2] = c[2] + 0.5;
    blk[i * 4 + 3] = (!opaqueOnly && c0 <= c1 && ((bits >>> (i * 2)) & 3) === 3) ? 0 : 255;
  }
}
function bc2a(s, o, blk) { for (let i = 0; i < 16; i++) { const n = (s[o + (i >> 1)] >> ((i & 1) * 4)) & 15; blk[i * 4 + 3] = n * 17; } }
// BC4-style single channel block -> blk[i*4+ch]
function bc4ch(s, o, blk, ch, signed) {
  let a0 = s[o], a1 = s[o + 1];
  if (signed) { a0 = (a0 << 24 >> 24); a1 = (a1 << 24 >> 24); }
  const p = [a0, a1];
  if (a0 > a1) for (let i = 1; i <= 6; i++) p.push(((7 - i) * a0 + i * a1) / 7);
  else { for (let i = 1; i <= 4; i++) p.push(((5 - i) * a0 + i * a1) / 5); p.push(signed ? -127 : 0, signed ? 127 : 255); }
  // 48 bits of 3-bit indices
  let lo = s[o + 2] | (s[o + 3] << 8) | (s[o + 4] << 16), hi = s[o + 5] | (s[o + 6] << 8) | (s[o + 7] << 16);
  for (let i = 0; i < 16; i++) {
    const idx = i < 8 ? (lo >> (i * 3)) & 7 : (hi >> ((i - 8) * 3)) & 7;
    let v = p[idx];
    if (signed) v = (Math.max(-127, Math.min(127, v)) + 127) * 255 / 254; // map -1..1 to 0..255
    blk[i * 4 + ch] = v + 0.5;
  }
}
