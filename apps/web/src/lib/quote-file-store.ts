/**
 * The rate confirmation dropped on a quote, kept in this browser until the quote is booked: a saved quote cannot hold a document on the server (documents belong to loads, server/tl/documents.ts),
 * and a file cannot live in a typed-field draft. So the file and what the reading said about it (a TONU notice, a lumper, its warnings) wait here, under the quote's key, and are
 * uploaded to the load when it is booked. Another computer does not have them: booking there says to attach the file under Paperwork. Browser only; every call fails soft (private windows,
 * full or blocked storage), because the in-memory copy still covers the page as it is.
 *
 * A rate confirmation carries names, phone numbers and addresses, so it is not kept longer than it is useful: each key names the desk and the person (`<desk>:<person>:quote:<id>`, the
 * same scope as the typed drafts), a file older than KEEP_DAYS is dropped when Quote opens or when it is asked for, and signing out clears the lot (the sign-in page calls
 * forgetAllRateCons). Each call closes the database when it is done.
 */
export type KeptRateCon<M> = { file: File | null; meta: M };
type Stored<M> = KeptRateCon<M> & { keptAt?: number };

const DB_NAME = "tl-quote-files";
const STORE = "files";
/** An older store from the rate confirmations page that was folded into Quote: nothing writes it any more, and signing out clears it too. */
const OLD_DB_NAMES = ["tl-rate-con"];
/** How long a dropped file waits in this browser for its quote to be booked (Chris, 2026-12-05). */
export const KEEP_DAYS = 14;
const KEEP_MS = KEEP_DAYS * 24 * 60 * 60 * 1000;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("no indexedDB"));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T | null> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    const open = db;
    return await new Promise<T | null>((resolve) => {
      const req = op(open.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    // close() waits for the transaction to finish, so a write still lands.
    db?.close();
  }
}

/** Whether a kept file is past its time (a file kept before ages were recorded counts as past it). Pure. */
export const isStale = (keptAt: number | undefined, now: number): boolean => keptAt == null || now - keptAt > KEEP_MS;

export const keepRateCon = <M>(key: string, kept: KeptRateCon<M>) => run<IDBValidKey>("readwrite", (s) => s.put({ ...kept, keptAt: Date.now() } satisfies Stored<M>, key));

export const forgetRateCon = (key: string) => run<undefined>("readwrite", (s) => s.delete(key));

export async function readRateCon<M>(key: string): Promise<KeptRateCon<M> | null> {
  const kept = await run<Stored<M>>("readonly", (s) => s.get(key));
  if (!kept) return null;
  if (isStale(kept.keptAt, Date.now())) {
    await forgetRateCon(key);
    return null;
  }
  return { file: kept.file, meta: kept.meta };
}

/** Drops every kept file older than KEEP_DAYS, whoever kept it. Called when Quote opens. */
export async function pruneRateCons(now = Date.now()): Promise<void> {
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    const open = db;
    await new Promise<void>((resolve) => {
      const tx = open.transaction(STORE, "readwrite");
      const req = tx.objectStore(STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (isStale((cursor.value as Stored<unknown> | undefined)?.keptAt, now)) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Storage blocked or gone: nothing kept to drop.
  } finally {
    db?.close();
  }
}

/** Removes every kept rate confirmation in this browser (and the old store): signing out ends what this computer keeps for the person. */
export async function forgetAllRateCons(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await Promise.all(
    [DB_NAME, ...OLD_DB_NAMES].map(
      (name) =>
        new Promise<void>((resolve) => {
          try {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = req.onerror = req.onblocked = () => resolve();
          } catch {
            resolve();
          }
        })
    )
  );
}
