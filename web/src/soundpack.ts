// A sound pack made ready to send, on the machine that has it: its sounds cut and pressed to Opus,
// so neither the way up nor everyone's way down carries more than a few KB of each.

const rate = 48000,
  longest = 3,
  most = 32 << 20;
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const bytes = (s: string) => new TextEncoder().encode(s);
function join(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/* --- zip --- */

type Entry = { name: string; body: Uint8Array };

async function inflate(data: Uint8Array<ArrayBuffer>, budget: number) {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const parts: Uint8Array[] = [];
  for (let size = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return join(parts);
    // However little it is packed to, no more than this is unpacked.
    if ((size += value.length) > budget) throw new Error("音声包过大");
    parts.push(value);
  }
}

export async function unzip(file: ArrayBuffer): Promise<Entry[]> {
  const v = new DataView(file),
    wrong = new Error("不是有效的 zip 文件");
  let end = v.byteLength - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw wrong;
  const count = v.getUint16(end + 10, true),
    out: Entry[] = [];
  if (count > 64) throw new Error("音声包里的文件过多");
  let at = v.getUint32(end + 16, true),
    left = most;
  for (let i = 0; i < count; i++) {
    if (at + 46 > v.byteLength || v.getUint32(at, true) !== 0x02014b50) throw wrong;
    const method = v.getUint16(at + 10, true),
      size = v.getUint32(at + 20, true),
      named = v.getUint16(at + 28, true),
      local = v.getUint32(at + 42, true);
    const name = text(new Uint8Array(file, at + 46, named));
    at += 46 + named + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    if (name.endsWith("/")) continue;
    if (local + 30 > v.byteLength) throw wrong;
    const from = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    if (from + size > v.byteLength) throw wrong;
    const data = new Uint8Array(file, from, size);
    if (method !== 0 && method !== 8) throw wrong;
    const body = method ? await inflate(data, left) : data;
    if ((left -= body.length) < 0) throw new Error("音声包过大");
    out.push({ name, body });
  }
  return out;
}

function crc(data: Uint8Array) {
  let c = ~0;
  for (const b of data) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

export function zip(entries: Entry[]) {
  const files: Uint8Array[] = [],
    index: Uint8Array[] = [];
  let at = 0;
  for (const { name, body } of entries) {
    const n = bytes(name),
      sum = crc(body);
    const head = (extra: number, sign: number) => {
      const v = new DataView(new ArrayBuffer(30 + extra)),
        o = extra ? 2 : 0;
      v.setUint32(0, sign, true);
      if (extra) v.setUint16(4, 20, true);
      v.setUint16(4 + o, 20, true);
      v.setUint16(6 + o, 0x800, true); // the name is UTF-8
      v.setUint32(14 + o, sum, true);
      v.setUint32(18 + o, body.length, true);
      v.setUint32(22 + o, body.length, true);
      v.setUint16(26 + o, n.length, true);
      if (extra) v.setUint32(42, at, true);
      return new Uint8Array(v.buffer);
    };
    files.push(head(0, 0x04034b50), n, body);
    index.push(head(16, 0x02014b50), n);
    at += 30 + n.length + body.length;
  }
  const list = join(index),
    end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, list.length, true);
  end.setUint32(16, at, true);
  return join([...files, list, new Uint8Array(end.buffer)]);
}

/* --- WebM, the one box for Opus that every browser takes --- */

function el(id: number, body: Uint8Array | Uint8Array[] | number | string): Uint8Array {
  const data =
    typeof body === "string" ? bytes(body) : typeof body === "number" ? whole(body) : Array.isArray(body) ? join(body) : body;
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, 0x10000000 | data.length);
  return join([whole(id), size, data]);
}
function whole(n: number) {
  const out: number[] = [];
  do out.unshift(n % 256);
  while ((n = Math.floor(n / 256)));
  return Uint8Array.from(out);
}
function float(n: number) {
  const v = new DataView(new ArrayBuffer(8));
  v.setFloat64(0, n);
  return new Uint8Array(v.buffer);
}

export function webm(packets: { ms: number; data: Uint8Array }[], head: Uint8Array, channels: number, ms: number) {
  const skip = head[10] | (head[11] << 8);
  return join([
    el(0x1a45dfa3, [el(0x4286, 1), el(0x42f7, 1), el(0x42f2, 4), el(0x42f3, 8), el(0x4282, "webm"), el(0x4287, 4), el(0x4285, 2)]),
    el(0x18538067, [
      el(0x1549a966, [el(0x2ad7b1, 1_000_000), el(0x4489, float(ms)), el(0x4d80, "Tsu"), el(0x5741, "Tsu")]),
      el(0x1654ae6b, [
        el(0xae, [
          ...[el(0xd7, 1), el(0x73c5, 1), el(0x83, 2), el(0x86, "A_OPUS")],
          ...[el(0x56aa, Math.round((skip / rate) * 1e9)), el(0x56bb, 80_000_000), el(0x63a2, head)],
          el(0xe1, [el(0xb5, float(rate)), el(0x9f, channels)]),
        ]),
      ]),
      el(0x1f43b675, [
        el(0xe7, 0),
        ...packets.map(({ ms, data }) => el(0xa3, [Uint8Array.of(0x81, ms >> 8, ms & 255, 0x80), data])),
      ]),
    ]),
  ]);
}

/* --- one sound --- */

/** From where it begins to where it is out, three seconds at most. */
function cut(sound: AudioBuffer) {
  const channels = Array.from({ length: Math.min(2, sound.numberOfChannels) }, (_, i) => sound.getChannelData(i));
  const heard = (i: number) => channels.some((c) => Math.abs(c[i]) > 0.001);
  let from = 0,
    to = sound.length;
  while (from < to && !heard(from)) from++;
  while (to > from && !heard(to - 1)) to--;
  if (from === to) throw new Error("没有声音");
  to = Math.min(to, from + longest * rate);
  // The same at both sides is one.
  const [left, right] = channels;
  if (right && !left.some((x, i) => i >= from && i < to && Math.abs(x - right[i]) > 0.01)) channels.pop();
  const fade = Math.min(960, to - from);
  return channels.map((c) => {
    const out = c.slice(from, to);
    for (let i = 0; i < fade; i++) out[out.length - 1 - i] *= i / fade;
    return out;
  });
}

async function press(data: Uint8Array): Promise<Uint8Array | undefined> {
  const ctx = new OfflineAudioContext(1, 1, rate);
  let sound: AudioBuffer;
  try {
    sound = await ctx.decodeAudioData(data.slice().buffer as ArrayBuffer);
  } catch {
    throw new Error("无法解码");
  }
  const channels = cut(sound),
    frames = channels[0].length;
  const config: AudioEncoderConfig = {
    codec: "opus",
    sampleRate: rate,
    numberOfChannels: channels.length,
    bitrate: channels.length > 1 ? 80_000 : 48_000,
  };
  if (!window.AudioEncoder || !(await AudioEncoder.isConfigSupported(config).catch(() => undefined))?.supported) return;
  const packets: { ms: number; data: Uint8Array }[] = [];
  let head: Uint8Array | undefined,
    failed: unknown;
  const encoder = new AudioEncoder({
    output(chunk, meta) {
      const d = meta?.decoderConfig?.description;
      if (d) head = new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : (d as ArrayBuffer));
      const body = new Uint8Array(chunk.byteLength);
      chunk.copyTo(body);
      packets.push({ ms: Math.round(chunk.timestamp / 1000), data: body });
    },
    error: (e) => (failed = e),
  });
  try {
    encoder.configure(config);
    // Twenty ms more of nothing, for what the encoder holds back.
    const all = new Float32Array((frames + 960) * channels.length);
    channels.forEach((c, i) => all.set(c, i * (frames + 960)));
    const audio = new AudioData({
      ...{ format: "f32-planar", sampleRate: rate, numberOfChannels: channels.length },
      ...{ numberOfFrames: frames + 960, timestamp: 0, data: all },
    } as AudioDataInit);
    encoder.encode(audio);
    audio.close();
    await encoder.flush();
  } catch (e) {
    failed ??= e;
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
  if (failed || !packets.length) return;
  if (!head) {
    head = Uint8Array.from([...bytes("OpusHead"), 1, channels.length, 56, 1, 0x80, 0xbb, 0, 0, 0, 0, 0]);
  }
  return webm(packets, head, channels.length, ((frames + 960) / rate) * 1000);
}

/** The pack in file, ready to send: a zip of its pack.json and its sounds, those of a known name. */
export async function ready(file: File, names: string[]) {
  if (file.size > most) throw new Error("音声包过大");
  const entries = (await unzip(await file.arrayBuffer())).filter((e) => !/(^|\/)(\.|__MACOSX\/)/.test(e.name));
  const meta = entries
    .filter((e) => /(^|\/)pack\.json$/.test(e.name))
    .sort((a, b) => a.name.length - b.name.length)[0];
  if (!meta) throw new Error("缺少 pack.json");
  const top = meta.name.slice(0, -"pack.json".length),
    out: Entry[] = [{ name: "pack.json", body: meta.body }],
    left: { file: string; reason: string }[] = [];
  for (const { name, body } of entries) {
    if (name === meta.name || !name.startsWith(top)) continue;
    const own = name.slice(top.length),
      [, stem = "", ext = ""] = /^(.*)\.(\w+)$/.exec(own) ?? [];
    if (!names.includes(stem) || out.some((e) => e.name.startsWith(stem + "."))) {
      left.push({ file: own, reason: names.includes(stem) ? "同名声音已有一个" : "文件名不在清单中" });
      continue;
    }
    try {
      const small = await press(body);
      out.push(small && small.length < body.length ? { name: stem + ".webm", body: small } : { name: `${stem}.${ext.toLowerCase()}`, body });
    } catch (e) {
      left.push({ file: own, reason: (e as Error).message });
    }
  }
  if (out.length === 1) throw new Error(left.length ? `${left[0].file}：${left[0].reason}` : "音声包里没有声音");
  let name = "";
  try {
    name = String(JSON.parse(text(meta.body)).name ?? "");
  } catch {}
  return { name, body: new Blob([zip(out)], { type: "application/zip" }), left };
}

/** What the pack goes by in the server's folder: its file's name, when that will do. */
export function idFor(file: string, name: string, taken: { id: string; name: string }[]) {
  const base =
    file
      .toLowerCase()
      .replace(/\.zip$/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "pack";
  // The same pack again takes its place; another of the same file name does not.
  for (let n = 1; ; n++) {
    const id = n > 1 ? `${base}-${n}` : base;
    const there = taken.find((p) => p.id === id);
    if (!there || there.name === name) return id;
  }
}
