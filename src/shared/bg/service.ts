import type { ChildProcess } from "node:child_process";
import { createMonitor } from "./monitor.js";
import { createJobStore, type JobStore } from "./store.js";
import type { Job, Owner } from "./types.js";

interface Entry {
  store: JobStore;
  monitor: ReturnType<typeof createMonitor>;
  subscribers: Map<Owner, Set<(job: Job) => void>>;
  watching: Set<string>;
  jobOwner: Map<string, Owner>;
  owners: Set<Owner>;
  pendingSave: boolean;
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
    e = { store, monitor: createMonitor(), subscribers: new Map(), watching: new Set(), jobOwner: new Map(), owners: new Set(), pendingSave: false };
    entries.set(dir, e);
  }
  return e;
};

/** One store per directory: both extensions mutate the same in-memory state, so writes cannot clobber each other. */
export function getSharedJobStore(dir: string): JobStore {
  return entryFor(dir).store;
}

/** Coalesce exit writes: one full save per tick, not one per job (dispatch used to write 50× for 50 exits). */
const scheduleSave = (e: Entry): void => {
  if (e.pendingSave) return;
  e.pendingSave = true;
  const flush = setImmediate(() => {
    if (!e.pendingSave) return;
    e.pendingSave = false;
    e.store.save();
  });
  flush.unref?.();
};

/** Write the pending coalesced state now (shutdown / store switch). */
export function flushShared(dir: string): void {
  const e = entries.get(dir);
  if (!e) return;
  e.pendingSave = false;                 // drop the scheduled write, persist right now
  e.store.save();
}

const dispatch = (e: Entry, job: Job, fallback: Owner): void => {
  e.watching.delete(job.id);
  e.jobOwner.delete(job.id);
  // The monitor captured this child at watch time; a kill requested afterwards (bg_kill, a hard
  // deadline timer) lives only in the stored record. Keep it so owners can report "killed".
  const prev = e.store.get(job.id);
  e.store.put(prev?.kill && !job.kill ? { ...job, kill: prev.kill } : job);   // memory is immediately visible to bg_list
  scheduleSave(e);                                   // disk write is coalesced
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
  e.jobOwner.set(job.id, job.owner ?? owner);
  e.owners.add(owner);
  e.monitor.watch(job, (j) => dispatch(e, j, owner), child);
}

/** Subscribe to exits of jobs owned by `owner` in this directory. Returns an unsubscribe function. */
export function onJobExit(dir: string, owner: Owner, cb: (job: Job) => void): () => void {
  const e = entryFor(dir);
  e.owners.add(owner);
  const set = e.subscribers.get(owner) ?? new Set();
  set.add(cb);
  e.subscribers.set(owner, set);
  return () => { set.delete(cb); };
}

/**
 * Drop only this owner's subscriptions and jobs. Another owner's watches keep running and the
 * directory entry survives until the last owner leaves (shutdown must never dismantle a shared entry).
 */
export function releaseOwner(dir: string, owner: Owner): void {
  const e = entries.get(dir);
  if (!e) return;
  flushShared(dir);
  e.subscribers.delete(owner);
  for (const [id, o] of [...e.jobOwner]) {
    if (o !== owner) continue;
    e.monitor.forget(id);
    e.jobOwner.delete(id);
    e.watching.delete(id);
  }
  e.owners.delete(owner);
  if (e.owners.size === 0) {
    e.monitor.clearAll();
    entries.delete(dir);
  }
}

/** Drop the directory's shared state unconditionally (tests / maintenance). Idempotent. */
export function clearShared(dir: string): void {
  const e = entries.get(dir);
  if (!e) return;
  flushShared(dir);
  e.monitor.clearAll();
  e.subscribers.clear();
  e.watching.clear();
  entries.delete(dir);
}

/** Test/maintenance helper: how many children the directory's shared monitor still tracks. */
export function sharedPending(dir: string): number {
  return entries.get(dir)?.monitor.pending() ?? 0;
}
