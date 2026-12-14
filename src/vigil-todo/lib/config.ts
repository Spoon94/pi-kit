export interface VigilConfig {
  wipLimit: number; retries: number; retryDelaysMs: number[]; staleReverify: number;
  nonRetryableExitCodes: number[];
  maxTurns: number; maxConcurrentJobs: number; completedTtlMs: number;
  taskRetentionMs: number;
  tailLines: number; maxTailBytes: number; maxWidgetLines: number; collapseKey: string;
  haltKey: string;
  notifyRetryMs: number;
  wakeMergeMs: number;
  onboardingPrompt: "off" | "once" | "live";
  breathingLight: "off" | "spin";
  breathingMs: number;
  elapsedGranularityMs: number;
}

export const DEFAULTS: VigilConfig = {
  wipLimit: 1, retries: 5,
  retryDelaysMs: [0, 30_000, 120_000, 300_000, 600_000], staleReverify: 1,
  nonRetryableExitCodes: [2, 126, 127],
  maxTurns: 50, maxConcurrentJobs: 10, completedTtlMs: 7 * 24 * 3600_000,
  taskRetentionMs: 7 * 24 * 3600_000,
  tailLines: 20, maxTailBytes: 8192, maxWidgetLines: 9, collapseKey: "ctrl+shift+t",
  haltKey: "alt+h",
  notifyRetryMs: 600_000,
  wakeMergeMs: 250,
  onboardingPrompt: "live",
  breathingLight: "spin",
  breathingMs: 200,
  elapsedGranularityMs: 60_000,
};

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => typeof v === "object" && v !== null && !Array.isArray(v);

export const CONFIG_KEYS: Record<keyof VigilConfig, { type: "int" | "int[]" | "string"; min?: number; max?: number; reload: boolean; default: unknown; allowed?: readonly string[]; allowEmpty?: boolean }> = {
  wipLimit: { type: "int", min: 1, max: 100, reload: false, default: DEFAULTS.wipLimit },
  retries: { type: "int", min: 0, max: 20, reload: false, default: DEFAULTS.retries },
  retryDelaysMs: { type: "int[]", min: 0, max: 3_600_000, reload: false, default: DEFAULTS.retryDelaysMs },
  staleReverify: { type: "int", min: 0, max: 10, reload: false, default: DEFAULTS.staleReverify },
  nonRetryableExitCodes: { type: "int[]", min: 1, max: 255, allowEmpty: true, reload: false, default: DEFAULTS.nonRetryableExitCodes },
  maxTurns: { type: "int", min: 1, max: 10_000, reload: false, default: DEFAULTS.maxTurns },
  maxConcurrentJobs: { type: "int", min: 1, max: 200, reload: false, default: DEFAULTS.maxConcurrentJobs },
  completedTtlMs: { type: "int", min: 1, max: 365 * 24 * 3600_000, reload: false, default: DEFAULTS.completedTtlMs },
  taskRetentionMs: { type: "int", min: 0, max: 365 * 24 * 3600_000, reload: false, default: DEFAULTS.taskRetentionMs },
  tailLines: { type: "int", min: 1, max: 500, reload: false, default: DEFAULTS.tailLines },
  maxTailBytes: { type: "int", min: 1, max: 1_048_576, reload: false, default: DEFAULTS.maxTailBytes },
  maxWidgetLines: { type: "int", min: 3, max: 200, reload: false, default: DEFAULTS.maxWidgetLines },
  collapseKey: { type: "string", reload: true, default: DEFAULTS.collapseKey },
  haltKey: { type: "string", reload: true, default: DEFAULTS.haltKey },
  notifyRetryMs: { type: "int", min: 1, max: 86_400_000, reload: false, default: DEFAULTS.notifyRetryMs },
  wakeMergeMs: { type: "int", min: 0, max: 60_000, reload: false, default: DEFAULTS.wakeMergeMs },
  onboardingPrompt: { type: "string", reload: false, allowed: ["off", "once", "live"], default: DEFAULTS.onboardingPrompt },
  breathingLight: { type: "string", reload: false, allowed: ["off", "spin"], default: DEFAULTS.breathingLight },
  breathingMs: { type: "int", min: 100, max: 2000, reload: false, default: DEFAULTS.breathingMs },
  elapsedGranularityMs: { type: "int", min: 1000, max: 3_600_000, reload: false, default: DEFAULTS.elapsedGranularityMs },
};

const posInt = (v: unknown, min: number, max?: number): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= min && (max === undefined || v <= max) ? v : undefined;

/** file > settings.vigilTodo > legacy.bgRun > DEFAULTS; invalid/out-of-range values fall back to defaults item by item. */
export function resolveConfig(s: { file?: unknown; settings?: unknown; legacy?: unknown }): VigilConfig {
  const layers = [s.legacy, s.settings, s.file].filter(isBag);
  const pick = (k: keyof VigilConfig): unknown => {
    for (let i = layers.length - 1; i >= 0; i--) if (layers[i][k] !== undefined) return layers[i][k];
    return undefined;
  };
  const out = { ...DEFAULTS };
  for (const [k, meta] of Object.entries(CONFIG_KEYS)) {
    if (meta.type === "int") {
      const v = posInt(pick(k as keyof VigilConfig), meta.min ?? 0, meta.max);
      if (v !== undefined) (out as unknown as Bag)[k] = v;
    } else if (meta.type === "int[]") {
      const arr = pick(k as keyof VigilConfig);
      const lenOk = (arr as unknown[] | undefined)?.length ? true : meta.allowEmpty === true;
      if (Array.isArray(arr) && lenOk
        && arr.every((d) => posInt(d, meta.min ?? 0, meta.max) !== undefined)) {
        (out as unknown as Bag)[k] = arr as number[];
      }
    }
  }
  for (const k of ["collapseKey", "haltKey"] as const) {
    const key = pick(k);
    if (typeof key === "string" && key.trim() !== "") out[k] = key.trim().toLowerCase();
  }
  for (const [k, meta] of Object.entries(CONFIG_KEYS)) {
    if (meta.type !== "string" || !meta.allowed) continue;
    const v = pick(k as keyof VigilConfig);
    if (typeof v === "string" && meta.allowed.includes(v.trim().toLowerCase())) {
      (out as unknown as Bag)[k] = v.trim().toLowerCase();
    }
  }
  return out;
}

/** Separate stat from read: stat runs on every render; file read/parse only when mtime or settings change. */
export function createConfigLoader(input: {
  stat(): { mtimeMs: number; settingsKey: string };
  read(): { file?: unknown; settings?: unknown; legacy?: unknown };
}) {
  let cached: { key: string; config: VigilConfig } | undefined;
  return (): VigilConfig => {
    const { mtimeMs, settingsKey } = input.stat();
    const key = `${mtimeMs}|${settingsKey}`;
    if (!cached || cached.key !== key) cached = { key, config: resolveConfig(input.read()) };
    return cached.config;
  };
}
