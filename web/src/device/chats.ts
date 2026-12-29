import type { Log } from "../api";
import { db, defaults, done, day } from "./store";
import { changed, user } from "./state";

// Keep the latest room page only, not drafts, session details or credentials.
export async function recent(room: string): Promise<Log[] | undefined> {
  const key = "chat:" + room;
  const tx = (await db()).transaction(["conf", "entries", "chats"], "readwrite");
  const conf = tx.objectStore("conf"), entries = tx.objectStore("entries");
  const owner = conf.get("account"), choice = conf.get("conf"), meta = entries.get(key), page = tx.objectStore("chats").get(key);
  let logs: Log[] | undefined;
  page.onsuccess = () => {
    const rules = choice.result ?? defaults;
    if (!user || owner.result?.user !== user || !rules.chats || !meta.result || !page.result) return;
    if (Date.now() - meta.result.used >= rules.days * day) return;
    logs = page.result.logs;
    entries.put({ ...meta.result, used: Date.now() });
  };
  await done(tx);
  return logs;
}

export async function save(room: string, rows: Log[]) {
  const author = user, key = "chat:" + room, logs = rows.slice(-200);
  if (!author) return;
  const tx = (await db()).transaction(["conf", "entries", "chats"], "readwrite");
  const conf = tx.objectStore("conf");
  const owner = conf.get("account"), rules = conf.get("conf");
  rules.onsuccess = () => {
    if (author !== user || owner.result?.user !== author || rules.result?.chats === false) return;
    if (!logs.length) {
      tx.objectStore("chats").delete(key);
      tx.objectStore("entries").delete(key);
      return;
    }
    const size = new Blob([JSON.stringify(logs)]).size;
    tx.objectStore("chats").put({ key, logs });
    tx.objectStore("entries").put({ key, cat: "chat", room, size, count: logs.length, used: Date.now() });
  };
  await done(tx);
  changed();
}
