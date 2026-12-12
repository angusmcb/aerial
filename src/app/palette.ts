// Single-band palette images: one band of colour indices plus a colour table
// (TIFF ColorMap). TiTiler renders the indices as grey and ignores the table
// (Bolivia's "Urb. Polígonos de Thiessen - Viacha - SNA" comes out as black
// specks on white), so the viewer reads the table from the COG's header and
// colours tiles and previews itself (edges.ts). The indices must arrive
// unchanged, so these images are fetched as PNG, never JPEG or lossy WebP.

/** 256 RGB triples, or null if the file has no colour table. */
export async function fetchPalette(cogUrl: string): Promise<Uint8Array | null> {
  const head = await range(cogUrl, 0, 65536);
  const v = new DataView(head);
  const le = v.getUint16(0) === 0x4949; // "II"
  const u16 = (o: number) => v.getUint16(o, le);
  const u32 = (o: number) => v.getUint32(o, le);
  const u64 = (o: number) => Number(v.getBigUint64(o, le));
  const big = u16(2) === 43; // BigTIFF
  const ifd = big ? u64(8) : u32(4);
  const n = big ? u64(ifd) : u16(ifd);
  const entry0 = ifd + (big ? 8 : 2);
  const size = big ? 20 : 12;
  for (let i = 0; i < n; i++) {
    const e = entry0 + i * size;
    if (e + size > head.byteLength) return null;
    if (u16(e) !== 320) continue; // ColorMap
    const count = big ? u64(e + 4) : u32(e + 4); // 3 x 2^bits SHORTs
    const offset = big ? u64(e + 12) : u32(e + 8);
    const bytes = count * 2;
    const buf = offset + bytes <= head.byteLength ? head.slice(offset, offset + bytes) : await range(cogUrl, offset, bytes);
    const d = new DataView(buf);
    const entries = count / 3;
    const out = new Uint8Array(256 * 3);
    for (let k = 0; k < Math.min(256, entries); k++) {
      // 16-bit channels: keep the high byte.
      out[k * 3] = d.getUint16(k * 2, le) >> 8;
      out[k * 3 + 1] = d.getUint16((entries + k) * 2, le) >> 8;
      out[k * 3 + 2] = d.getUint16((2 * entries + k) * 2, le) >> 8;
    }
    return out;
  }
  return null;
}

async function range(url: string, start: number, length: number): Promise<ArrayBuffer> {
  const r = await fetch(url, { headers: { Range: `bytes=${start}-${start + length - 1}` } });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.arrayBuffer();
}
