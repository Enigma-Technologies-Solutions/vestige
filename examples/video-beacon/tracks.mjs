// Which tracks a video file holds. Players choose among them, and show subtitles, so a check has to know of every one. A
// browser only tells about those it can play. Reads MP4, QuickTime, WebM and Matroska headers.

const text = (v, at) => String.fromCharCode(...[0, 1, 2, 3].map((i) => v.getUint8(at + i)));

// The boxes of an MP4 between two offsets: [{ type, from, until }].
function* boxes(v, from, until) {
  while (from + 8 <= until) {
    let size = v.getUint32(from), head = 8;
    if (size === 1 && from + 16 <= until) (size = Number(v.getBigUint64(from + 8))), (head = 16);
    if (size === 0) size = until - from;
    if (size < head) return;
    yield { type: text(v, from + 4), from: from + head, until: Math.min(until, from + size) };
    from += size;
  }
}

// An EBML number at an offset: { value, size }. Ids keep their marker bits.
function number(v, at, id) {
  const first = v.getUint8(at), size = Math.clz32(first) - 23;
  if (size > 8) throw new Error("Not EBML");
  let value = id ? first : first & ((1 << (8 - size)) - 1), unknown = value === (1 << (8 - size)) - 1;
  for (let i = 1; i < size; i++) (value = value * 256 + v.getUint8(at + i)), (unknown &&= v.getUint8(at + i) === 255);
  return { value: !id && unknown ? Infinity : value, size };
}
function* elements(v, from, until) {
  while (from + 2 <= until) {
    const id = number(v, from, true), size = number(v, from + id.size);
    const start = from + id.size + size.size;
    yield { id: id.value, from: start, until: Math.min(until, start + size.value) };
    from = start + size.value;
  }
}

const view = async (blob, from, until) => new DataView(await blob.slice(from, until).arrayBuffer());

/** { video, audio, others }: how many tracks of each kind, or null for a file of another kind. */
export async function tracksOf(blob) {
  const count = { video: 0, audio: 0, others: 0 };
  const add = (kind) => count[kind]++;
  try {
    const start = await view(blob, 0, 12);
    if (start.getUint32(0) === 0x1a45dfa3) {
      // The track list comes before the pictures, so the first megabytes are enough.
      const v = await view(blob, 0, 4 << 20), SEGMENT = 0x18538067, TRACKS = 0x1654ae6b, ENTRY = 0xae, TYPE = 0x83;
      for (const s of elements(v, 0, v.byteLength)) if (s.id === SEGMENT) for (const t of elements(v, s.from, s.until)) if (t.id === TRACKS) {
        for (const e of elements(v, t.from, t.until)) if (e.id === ENTRY)
          for (const f of elements(v, e.from, e.until)) if (f.id === TYPE) add({ 1: "video", 2: "audio" }[v.getUint8(f.from)] ?? "others");
        return count;
      }
      return null;
    }
    let at = 0, known = false;
    while (at + 8 <= blob.size) {
      const head = await view(blob, at, at + 16), type = text(head, 4);
      let size = head.getUint32(0);
      if (size === 1) size = Number(head.getBigUint64(8));
      if (size === 0) size = blob.size - at;
      if (size < 8) break;
      if (type === "moov") {
        const v = await view(blob, at, at + size);
        for (const moov of boxes(v, 0, v.byteLength)) for (const trak of boxes(v, moov.from, moov.until)) if (trak.type === "trak")
          for (const mdia of boxes(v, trak.from, trak.until)) if (mdia.type === "mdia")
            for (const hdlr of boxes(v, mdia.from, mdia.until)) if (hdlr.type === "hdlr") add({ vide: "video", soun: "audio" }[text(v, hdlr.from + 8)] ?? "others");
        known = true;
        break;
      }
      at += size;
    }
    return known ? count : null;
  } catch {
    return null; // cut short or malformed: the reader of the pictures will say so
  }
}
