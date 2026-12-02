import type { ChildProcess } from "node:child_process";
import { createMonitor } from "./monitor.js";
import { createJobStore, type JobStore } from "./store.js";
import type { Job, Owner } from "./types.js";

interface Entry {
  store: JobStore;
  monitor: ReturnType<typeof createMonitor>;
  subscribers: Map<Owner, Set<(job: Job) => void>>;
  watching: Set<string>;
}

// pi loads each extension in its own module graph (jiti moduleCache:false), so a module-scoped Map
// would give every extension a private copy. The registry lives on globalThis instead, which makes
// getSharedJobStore/watchOwned/onJobExit/clearShared act on one process-wide instance per directory.
const REGISTRY_KEY = Symbol.for("pi-kit.shared-bg.entries");
const registry = globalThis as unknown as { [REGISTRY_KEY]?: Map<string, Entry> };
const entries: Map<string, Entry> = registry[REGISTRY_KEY] ?? (registry[REGISTRY_KEY] = new Map());

const entryFor = (dir: string): Entry => {
  let e = entries.get(dir);
  if (!e) {
    const store = createJobStore(dir);
    store.load();                                   // read whatever is already on disk before anyone writes
    e = { store, monitor: createMonitor(), subscribers: new Map(), watching: new Set() };
    entries.set(dir, e);
  }
  return e;
};

/** One store per directory: both extensions mutate the same in-memory state, so writes cannot clobber each other. */
export function getSharedJobStore(dir: string): JobStore {
  return entryFor(dir).store;
}

const dispatch = (e: Entry, job: Job, fallback: Owner): void => {
  e.watching.delete(job.id);
  e.store.put(job);
  e.store.save();
  const owner = job.owner ?? fallback;
  for (const cb of e.subscribers.get(owner) ?? []) cb(job);
};

/**
 * Register the child once per job id on the directory's single monitor. Late duplicates (a second
 * extension trying to watch the same job) are ignored, so `onExit` fires exactly once per job.
 */
export function watchOwned(dir: string, job: Job, owner: Owner, child?: ChildProcess): void {
  const e = entryFor(dir);
  if (e.watching.has(job.id)) return;
  e.watching.add(job.id);
  e.monitor.watch({ ...job, owner: job.owner ?? owner }, (j) => dispatch(e, j, owner), child);
}

/** Subscribe to exits of jobs owned by `owner` in this directory. Returns an unsubscribe function. */
export function onJobExit(dir: string, owner: Owner, cb: (job: Job) => void): () => void {
  const e = entryFor(dir);
  const set = e.subscribers.get(owner) ?? new Set();
  set.add(cb);
  e.subscribers.set(owner, set);
  return () => { set.delete(cb); };
}

/** Drop the directory's shared state (store, monitor handles, subscribers). Idempotent. */
export function clearShared(dir: string): void {
  const e = entries.get(dir);
  if (!e) return;
  e.monitor.clearAll();
  e.subscribers.clear();
  e.watching.clear();
  entries.delete(dir);
}

/** Test/maintenance helper: how many children the directory's shared monitor still tracks. */
export function sharedPending(dir: string): number {
  return entries.get(dir)?.monitor.pending() ?? 0;
}
