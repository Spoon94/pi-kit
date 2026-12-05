// Process-wide API registry shared by extensions. Module scope is not enough: pi loads each
// extension in its own module graph (jiti moduleCache:false), so the registry lives on globalThis.
export const apiKey = (ext: string, api = "api"): symbol => Symbol.for(`pi-kit.${ext}.${api}`);

export function registerApi<T>(ext: string, handle: T, api = "api"): () => void {
  const key = apiKey(ext, api);
  const g = globalThis as unknown as Record<symbol, unknown>;
  g[key] = handle;
  // Token-checked unregister: a stale instance after /reload must never delete a newer handle.
  return () => { if (g[key] === handle) delete g[key]; };
}

export function getApi<T>(ext: string, api = "api"): T | undefined {
  return (globalThis as unknown as Record<symbol, unknown>)[apiKey(ext, api)] as T | undefined;
}
