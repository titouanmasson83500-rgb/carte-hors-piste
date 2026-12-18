/* Calcul du relief ombré « Hiver » et des pentes, hors du fil principal.
   Une tuile d'altitude Terrarium est téléchargée une seule fois puis gardée
   en mémoire : les deux calques la partagent. */
"use strict";
const DEM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/";
const N = 256, NN = N * N;
const elev = new Map();      // clé -> Promise<Float32Array> (LRU)
const MAX_ELEV = 48;

/* Endianness : on écrit les pixels en Uint32 */
const LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const rgba = (r, g, b, a) => LE ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;

/* Pentes : comparaison sur tan² (pas de atan/sqrt par pixel) */
const t2 = d => { const t = Math.tan(d * Math.PI / 180); return t * t; };
const S10 = t2(10), S20 = t2(20), S30 = t2(30), S35 = t2(35), S47 = t2(47);
const C_GREEN = rgba(46, 160, 67, 150), C_BLUE = rgba(31, 111, 235, 150), C_RED = rgba(229, 54, 43, 150), C_BLACK = rgba(12, 12, 14, 150);

/* Ombrage : même éclairage que l'original, formule sans trigonométrie par pixel */
const Z = Math.PI / 4.2, CZ = Math.cos(Z), SZ = Math.sin(Z), AZ = 5.4978;
const CAZ = Math.cos(AZ), SAZ = Math.sin(AZ);
const LUT = 2048, POW = new Float32Array(LUT + 1);
for (let i = 0; i <= LUT; i++) POW[i] = Math.pow(i / LUT, 0.75);

/* Décodage PNG maison : les valeurs d'altitude sont codées dans les couleurs,
   et Safari modifie légèrement les couleurs (gestion colorimétrique) quand il
   décode via canvas, ce qui donnait une carte bruitée. Ici les octets sont lus tels quels. */
async function inflate(u8) {
  const ds = new DecompressionStream("deflate");
  const out = new Response(new Blob([u8]).stream().pipeThrough(ds));
  return new Uint8Array(await out.arrayBuffer());
}
async function decodePNG(buf) {
  const b = new Uint8Array(buf), dv = new DataView(buf);
  if (b[0] !== 0x89 || b[1] !== 0x50) throw new Error("png");
  let p = 8, w = 0, h = 0, depth = 0, ctype = 0, inter = 0, plte = null, trns = null; const idat = [];
  while (p < b.length) {
    const len = dv.getUint32(p), type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]), d = p + 8;
    if (type === "IHDR") { w = dv.getUint32(d); h = dv.getUint32(d + 4); depth = b[d + 8]; ctype = b[d + 9]; inter = b[d + 12]; }
    else if (type === "PLTE") plte = b.subarray(d, d + len);
    else if (type === "tRNS") trns = b.subarray(d, d + len);
    else if (type === "IDAT") idat.push(b.subarray(d, d + len));
    else if (type === "IEND") break;
    p = d + len + 4;
  }
  if (depth !== 8 || inter || w !== N || h !== N) throw new Error("png fmt");
  const ch = ctype === 2 ? 3 : ctype === 6 ? 4 : ctype === 3 ? 1 : 0;
  if (!ch) throw new Error("png type");
  let tot = 0; for (const c of idat) tot += c.length;
  const z = new Uint8Array(tot); let o = 0; for (const c of idat) { z.set(c, o); o += c.length; }
  const raw = await inflate(z), stride = w * ch, px = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride, up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? px[dst + i - ch] : 0, u = y ? px[up + i] : 0, c = (i >= ch && y) ? px[up + i - ch] : 0;
      let v = raw[src + i];
      if (f === 1) v += a; else if (f === 2) v += u; else if (f === 3) v += (a + u) >> 1;
      else if (f === 4) { const pp = a + u - c, pa = Math.abs(pp - a), pb = Math.abs(pp - u), pc = Math.abs(pp - c); v += (pa <= pb && pa <= pc) ? a : pb <= pc ? u : c; }
      px[dst + i] = v;
    }
  }
  const e = new Float32Array(NN);
  if (ch === 1) { for (let i = 0; i < NN; i++) { const k = px[i] * 3; e[i] = plte[k] * 256 + plte[k + 1] + plte[k + 2] / 256 - 32768; } }
  else for (let i = 0, j = 0; i < NN; i++, j += ch) e[i] = px[j] * 256 + px[j + 1] + px[j + 2] / 256 - 32768;
  return e;
}
async function loadElev(z, x, y) {
  const r = await fetch(DEM + z + "/" + x + "/" + y + ".png", { mode: "cors" });
  if (!r.ok) throw new Error("http " + r.status);
  if (typeof DecompressionStream !== "undefined") {
    const buf = await r.arrayBuffer();
    try { return await decodePNG(buf); } catch (err) { return decodeCanvas(new Blob([buf])); }
  }
  return decodeCanvas(await r.blob());
}
async function decodeCanvas(blob) {
  const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const cv = new OffscreenCanvas(N, N), cx = cv.getContext("2d", { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0); bmp.close && bmp.close();
  const d = cx.getImageData(0, 0, N, N).data, e = new Float32Array(NN);
  for (let i = 0, j = 0; i < NN; i++, j += 4) e[i] = d[j] * 256 + d[j + 1] + d[j + 2] / 256 - 32768;
  return e;
}
function getElev(z, x, y) {
  const k = z + "/" + x + "/" + y;
  let p = elev.get(k);
  if (p) { elev.delete(k); elev.set(k, p); return p; }
  p = loadElev(z, x, y);
  p.catch(() => elev.delete(k));
  elev.set(k, p);
  if (elev.size > MAX_ELEV) elev.delete(elev.keys().next().value);
  return p;
}
function resOf(z, y) {
  const n = Math.PI - 2 * Math.PI * (y + 0.5) / Math.pow(2, z), lat = Math.atan(Math.sinh(n));
  return 156543.03392 * Math.cos(lat) / Math.pow(2, z);
}

function hill(e, res) {
  const out = new Uint32Array(NN);
  for (let y = 0; y < N; y++) {
    const y0 = y > 0 ? y - 1 : 0, y1 = y < N - 1 ? y + 1 : N - 1, dy = (y1 - y0) * res;
    for (let x = 0; x < N; x++) {
      const x0 = x > 0 ? x - 1 : 0, x1 = x < N - 1 ? x + 1 : N - 1;
      const gx = (e[y * N + x1] - e[y * N + x0]) / ((x1 - x0) * res), gy = (e[y1 * N + x] - e[y0 * N + x]) / dy;
      const g2 = gx * gx + gy * gy;
      let s = (CZ + SZ * (SAZ * gy - CAZ * gx)) / Math.sqrt(1 + g2);
      s = s <= 0 ? 0 : s >= 1 ? 1 : POW[(s * LUT + 0.5) | 0];
      let r = 165 + 90 * s, g = 185 + 70 * s, b = 212 + 43 * s;
      if (g2 > S47) {
        const deg = Math.atan(Math.sqrt(g2)) * 57.29578, m = Math.min(1, (deg - 47) / 12) * 0.75;
        r += (112 - r) * m; g += (122 - g) * m; b += (134 - b) * m;
      }
      out[y * N + x] = rgba((r + .5) | 0, (g + .5) | 0, (b + .5) | 0, 255);
    }
  }
  return out;
}
function slope(e, res) {
  const out = new Uint32Array(NN), k = 2;
  for (let y = 0; y < N; y++) {
    const y0 = y - k < 0 ? 0 : y - k, y1 = y + k > N - 1 ? N - 1 : y + k, dy = (y1 - y0) * res;
    for (let x = 0; x < N; x++) {
      const x0 = x - k < 0 ? 0 : x - k, x1 = x + k > N - 1 ? N - 1 : x + k;
      const gx = (e[y * N + x1] - e[y * N + x0]) / ((x1 - x0) * res), gy = (e[y1 * N + x] - e[y0 * N + x]) / dy;
      const g2 = gx * gx + gy * gy;
      if (g2 < S10) continue;
      out[y * N + x] = g2 < S20 ? C_GREEN : g2 < S30 ? C_BLUE : g2 < S35 ? C_RED : C_BLACK;
    }
  }
  return out;
}

const cancelled = new Set();
self.onmessage = async ev => {
  const m = ev.data;
  if (m.cancel != null) { cancelled.add(m.cancel); return; }
  try {
    if (m.e) { /* altitudes décodées par la page (navigateur sans OffscreenCanvas) */
      const k = m.z + "/" + m.x + "/" + m.y; elev.set(k, Promise.resolve(new Float32Array(m.e)));
      if (elev.size > MAX_ELEV) elev.delete(elev.keys().next().value);
    }
    const e = await getElev(m.z, m.x, m.y);
    if (cancelled.delete(m.id)) { self.postMessage({ id: m.id, cancelled: true }); return; }
    const res = resOf(m.z, m.y);
    const px = m.kind === "hill" ? hill(e, res) : slope(e, res);
    self.postMessage({ id: m.id, buf: px.buffer }, [px.buffer]);
  } catch (err) {
    cancelled.delete(m.id);
    self.postMessage({ id: m.id, error: String(err && err.message || err) });
  }
};
