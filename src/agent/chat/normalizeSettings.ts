import { AppSettings } from '../../types';

/** Clamps the numeric limits, gives every provider an id and makes sure activeProviderId points at one of them. */
export function normalizeSettings(settings: AppSettings): AppSettings {
  // Normalize: ensure every provider has an id, and activeProviderId is valid.
  const normalized: AppSettings = {
    ...settings,
    maxIterations: settings.marathonMode ? Math.min(1000, Math.max(1, settings.maxIterations ?? 1000)) : Math.min(160, Math.max(1, settings.maxIterations ?? 160)),
    contextCompactionThreshold: Math.min(0.95, Math.max(0.5, settings.contextCompactionThreshold ?? 0.75)),
    timeoutSeconds: Math.min(600, Math.max(1, settings.timeoutSeconds ?? 30)),
    providers: settings.providers.map((p) => ({
      ...p,
      id: p.id || `provider-${Date.now()}-${Math.floor(Math.random() * 100000)}`
    }))
  };

  if (normalized.providers.length === 0) {
    normalized.activeProviderId = '';
  } else if (!normalized.providers.some((p) => p.id === normalized.activeProviderId)) {
    normalized.activeProviderId = normalized.providers[0].id;
  }
  return normalized;
}
