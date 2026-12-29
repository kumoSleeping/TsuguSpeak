// Cache metadata, private payloads and preferences share one database with
// public/sw.js. Deleting the index and bytes together avoids orphaned files.
export const kinds = ["face", "image", "audio", "chat"] as const;
export type Kind = (typeof kinds)[number];
export interface Entry {
  key: string;
  cat: Kind;
  size: number;
  used: number;
  room?: string;
  log?: number;
  count?: number;
}
export interface Conf {
  days: number;
  capMB: number;
  chats: boolean;
}
export const defaults: Conf = { days: 7, capMB: 300, chats: true };
const stores = ["entries", "media", "chats", "conf"];
export const day = 86_400_000;
let opened: Promise<IDBDatabase> | undefined;

export function db() {
  return (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const q = indexedDB.open("tsu-device", 1);
    q.onupgradeneeded = () => {
      for (const name of stores) q.result.createObjectStore(name, { keyPath: "key" });
    };
    q.onsuccess = () => {
      q.result.onversionchange = () => {
        q.result.close();
        opened = undefined;
      };
      resolve(q.result);
    };
    q.onerror = () => reject(q.error);
  }).catch((err) => {
    opened = undefined;
    throw err;
  }));
}

export const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });

export function request<T>(q: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}

function reset(tx: IDBTransaction) {
  for (const key of ["entries", "media", "chats"]) tx.objectStore(key).clear();
  tx.objectStore("conf").delete("account");
}

export async function account(user: string) {
  const tx = (await db()).transaction(stores, "readwrite");
  const conf = tx.objectStore("conf");
  const old = conf.get("account");
  old.onsuccess = () => {
    if (user && old.result?.user === user) return;
    reset(tx);
    if (user) conf.put({ key: "account", user, epoch: Date.now() });
  };
  await done(tx);
}

// One sweep both expires unused entries and applies the shared LRU budget.
export function evict(es: Entry[], rules: Conf, now: number, drop?: (e: Entry) => boolean) {
  const gone: Entry[] = [], left: Entry[] = [];
  let bytes = 0;
  for (const e of es) {
    if (drop?.(e) || (!rules.chats && e.cat === "chat") || now - e.used >= day * rules.days) gone.push(e);
    else {
      left.push(e);
      bytes += e.size;
    }
  }
  const limit = rules.capMB * 1024 ** 2;
  if (bytes > limit) {
    for (const e of left.sort((a, b) => a.used - b.used)) {
      if (bytes <= limit) break;
      gone.push(e);
      bytes -= e.size;
    }
  }
  return gone;
}

export async function maintain(user: string, patch?: Partial<Conf>, drop?: (e: Entry) => boolean, invalidate?: Kind) {
  const tx = (await db()).transaction(stores, "readwrite");
  const items = tx.objectStore("entries");
  const conf = tx.objectStore("conf");
  const owner = conf.get("account"), saved = conf.get("conf"), entries = items.getAll();
  entries.onsuccess = () => {
    if (!user || user !== owner.result?.user) return;
    const rules = { ...defaults, ...saved.result, ...patch };
    if (patch) conf.put({ ...rules, key: "conf" });
    const gone = evict(entries.result, rules, Date.now(), drop);
    // Invalidate only the cleared category. A room change must not waste
    // a model download in progress on a slow link.
    if (invalidate) {
      const old = owner.result;
      conf.put({ ...old, [invalidate]: (old[invalidate] ?? 0) + 1 });
    }
    for (const { key, cat } of gone) {
      items.delete(key);
      tx.objectStore(cat === "chat" ? "chats" : "media").delete(key);
    }
  };
  await done(tx);
}

export async function readState() {
  const tx = (await db()).transaction(["entries", "conf"]);
  const [entries, saved] = await Promise.all([
    request<Entry[]>(tx.objectStore("entries").getAll()),
    request(tx.objectStore("conf").get("conf")),
  ]);
  const usage = { face: { n: 0, bytes: 0 }, image: { n: 0, bytes: 0 }, audio: { n: 0, bytes: 0 }, chat: { n: 0, bytes: 0 } };
  let total = 0;
  for (const e of entries) {
    usage[e.cat].n += e.count ?? 1;
    usage[e.cat].bytes += e.size;
    total += e.size;
  }
  return { conf: { ...defaults, ...saved } as Conf, usage, total };
}
