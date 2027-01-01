// Like Ir, keep only whole, same-origin media GETs. The bytes and their
// index share an IndexedDB transaction so clearing a category is atomic.
const stores = ["entries", "media", "chats", "conf"];
let opened;
function db() {
  return (opened ??= new Promise((resolve, reject) => {
    const q = indexedDB.open("tsu-device", 1);
    q.onupgradeneeded = () => {
      for (const name of stores) q.result.createObjectStore(name, { keyPath: "key" });
    };
    q.onsuccess = () => {
      q.result.onversionchange = () => { q.result.close(); opened = undefined; };
      resolve(q.result);
    };
    q.onerror = () => reject(q.error);
  }).catch((e) => { opened = undefined; throw e; }));
}

const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = resolve;
  tx.onabort = tx.onerror = () => reject(tx.error);
});

function category(path) {
  if (/^\/v1\/internal\/(face|(users|channels)\/[^/]+\/avatar)$/.test(path)) return "face";
  if (/^\/v1\/internal\/voice\.images\/[^/]+\/[^/]+(\/thumb)?$/.test(path)) return "image";
  if (/^\/v1\/internal\/sounds\/[^/]+\/[^/]+$|^\/assets\/rnnoise-[\w-]+\.wasm$/.test(path)) return "audio";
}

async function notify(type, path) {
  for (const c of await self.clients.matchAll()) c.postMessage({ type, path });
}

async function forget() {
  const tx = (await db()).transaction(stores, "readwrite");
  for (const s of ["entries", "media", "chats"]) tx.objectStore(s).clear();
  tx.objectStore("conf").delete("account");
  await done(tx);
  await notify("device:forgotten");
}

// A cache hit must belong to this signed-in tab. For pictures the page
// verifies the message still exists and the channel remains unlocked.
async function scope(clientId, path, cat) {
  const page = clientId && await self.clients.get(clientId);
  if (!page) return;
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = value => { clearTimeout(timer); port1.close(); resolve(value); };
    const timer = setTimeout(() => finish(null), 800);
    port1.onmessage = e => finish(e.data);
    page.postMessage({ type: "device:scope", path, cat }, [port2]);
  });
}

async function read(key, user, cat) {
  const tx = (await db()).transaction(["entries", "media", "conf"], "readwrite");
  const account = tx.objectStore("conf").get("account");
  const entries = tx.objectStore("entries");
  const meta = entries.get(key);
  const file = tx.objectStore("media").get(key);
  file.onsuccess = () => {
    if (account.result?.user === user && meta.result && file.result)
      entries.put({ ...meta.result, used: Date.now() });
  };
  await done(tx);
  if (account.result?.user !== user) return;
  return { hit: meta.result && file.result, epoch: account.result.epoch, version: account.result[cat] };
}

async function save(key, cat, access, { epoch, version }, response) {
  const body = await response.blob();
  const tx = (await db()).transaction(["entries", "media", "conf"], "readwrite");
  const account = tx.objectStore("conf").get("account");
  account.onsuccess = () => {
    // A logout, withdrawal or manual cleanup may have overtaken the download.
    if (account.result?.user !== access.user || account.result.epoch !== epoch || account.result[cat] !== version) return;
    const entries = tx.objectStore("entries"), media = tx.objectStore("media");
    entries.put({ key, cat, size: body.size, used: Date.now(), room: access.room, log: access.log });
    media.put({ key, body, headers: [...response.headers] });
    // Drop superseded RNNoise model revisions once the new binary is stored.
    if (cat === "audio" && /^\/assets\/rnnoise-[\w-]+\.wasm$/.test(key)) {
      entries.openCursor().onsuccess = (e) => {
        const cur = e.target.result;
        if (!cur) return;
        const old = cur.value.key;
        if (old !== key && /^\/assets\/rnnoise-[\w-]+\.wasm$/.test(old)) {
          cur.delete();
          media.delete(old);
        }
        cur.continue();
      };
    }
  };
  await done(tx);
  await notify("device:changed");
}

async function network(request) {
  const response = await fetch(request);
  const path = new URL(request.url).pathname;
  if (response.status === 401 || (response.ok && path === "/v1/internal/session.logout"))
    await forget().catch(() => {});
  else if (response.ok && category(path) === "face" && ["PUT", "DELETE"].includes(request.method))
    await notify("device:invalidate", path).catch(() => {});
  return response;
}

// A second consumer (e.g. another tab) waits for the first write rather
// than starting a second network request while the file is still arriving.
const pending = new Map();
async function serve(e, url, cat) {
  const key = url.pathname + url.search;
  const access = await scope(e.clientId, url.pathname, cat).catch(() => null);
  const cached = access && await read(key, access.user, cat).catch(() => null);
  const slot = access && access.user + ":" + key;
  if (cached && pending.has(slot)) {
    await pending.get(slot);
    return serve(e, url, cat);
  }
  // The audio engine explicitly reloads a model that failed to initialize.
  const retry = url.pathname.endsWith(".wasm") && e.request.cache === "reload";
  if (cached?.hit && !retry) {
    const headers = new Headers(cached.hit.headers);
    // The stored blob already contains the decoded representation.
    headers.delete("Content-Encoding");
    headers.set("Content-Length", String(cached.hit.body.size));
    headers.set("Cache-Control", "private, no-store");
    return new Response(cached.hit.body, { headers });
  }
  const headers = new Headers(e.request.headers);
  if (cached && cat === "image") headers.set("X-Tsu-Device", "1");
  const request = new Request(url, { headers, credentials: "same-origin", mode: "same-origin", cache: "no-store", signal: e.request.signal });
  const loading = network(request);
  if (cached) {
    const saved = loading.then(response => {
      if (response.status === 200 && response.type === "basic" && !response.redirected &&
          !/no-store/i.test(response.headers.get("cache-control") || ""))
        return save(key, cat, access, cached, response.clone());
    }).catch(() => {}).finally(() => pending.delete(slot));
    pending.set(slot, saved);
    e.waitUntil(saved);
  }
  return loading;
}

self.addEventListener("install", e => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("message", e => {
  if (e.data?.type === "clear") e.waitUntil(forget().catch(() => {}));
});
self.addEventListener("fetch", e => {
  const r = e.request, url = new URL(r.url);
  if (url.origin !== location.origin || r.credentials === "omit" || r.headers.has("authorization")) return;
  const cat = category(url.pathname);
  if (cat && r.method === "GET" && !r.headers.has("range") && r.mode !== "navigate")
    e.respondWith(serve(e, url, cat));
  else if (url.pathname.startsWith("/v1/")) e.respondWith(network(r));
});
