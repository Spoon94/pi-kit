export interface RelayConfig {
  enabled: boolean;
  /** @deprecated Kept for config compatibility; relay-bg no longer injects a timeout. */
  defaultTimeoutSeconds: number;
  thresholdSeconds: number;
}

export const RELAY_DEFAULTS: RelayConfig = {
  enabled: true,
  defaultTimeoutSeconds: 120,
  thresholdSeconds: 120,
};

const isBag = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const intIn = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;

/** file.relayBg > settings.relayBg > defaults; invalid values fall back per key. */
export function resolveRelayConfig(s: { file?: unknown; settings?: unknown }): RelayConfig {
  const layers = [s.settings, s.file].filter(isBag).map((l) => (isBag(l.relayBg) ? l.relayBg : undefined)).filter(isBag);
  const pick = (k: keyof RelayConfig): unknown => {
    for (let i = layers.length - 1; i >= 0; i--) if (layers[i][k] !== undefined) return layers[i][k];
    return undefined;
  };
  const out = { ...RELAY_DEFAULTS };
  const enabled = pick("enabled");
  if (typeof enabled === "boolean") out.enabled = enabled;
  const def = intIn(pick("defaultTimeoutSeconds"), 30, 86_400);
  if (def !== undefined) out.defaultTimeoutSeconds = def;
  const thr = intIn(pick("thresholdSeconds"), 30, 86_400);
  if (thr !== undefined) out.thresholdSeconds = thr;
  return out;
}
