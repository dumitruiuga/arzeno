import { AppSettings, ProviderModel, resolveContextWindow } from '../../types';
import { log } from '../../utils/Logger';
import { createSettingsProvider } from './providerActions';

/** Detects the context window (and vision support) of the models from their servers and saves what is learned. */
export class ModelContext {
  /** provider:model whose context window is being detected in the background. */
  private detectingContextFor?: string;

  constructor(
    private readonly getSettings: () => AppSettings,
    /** Writes the settings, reloads them, updates the agent and the context panel. */
    private readonly saveSettings: (settings: AppSettings) => Promise<void>
  ) {}

  /**
   * When the active model's context size is unknown (never detected or never saved), ask its server once in the
   * background and save it, so runs and the context panel use the model's real window instead of the fallback.
   */
  async ensureActiveModelContext(): Promise<void> {
    const settings = this.getSettings();
    const provider = settings.providers.find((item) => item.id === settings.activeProviderId) || settings.providers[0];
    const visionKnown = provider?.modelVision?.[provider.model] !== undefined;
    if (resolveContextWindow(settings).source === 'model' && visionKnown) return;
    if (!provider?.baseUrl?.trim() || !provider.model?.trim()) return;
    const key = `${provider.id}:${provider.model}`;
    if (this.detectingContextFor === key) return;
    this.detectingContextFor = key;
    try {
      const models = await createSettingsProvider(provider).listModelsAsync();
      await this.saveDetectedContexts(provider.id, models);
      if (resolveContextWindow(this.getSettings()).source === 'model') {
        log(`Context window of ${provider.model} detected: ${resolveContextWindow(this.getSettings()).tokens} tokens.`);
      }
    } catch (error: any) {
      log(`Could not detect the context window of ${provider.model}: ${error?.message || error}`);
    } finally {
      this.detectingContextFor = undefined;
    }
  }

  /**
   * Stores the context sizes the server reported for an already saved provider, so the agent uses the model's real
   * window right away instead of waiting for "Save settings". The settings form is not refreshed, so unsaved
   * edits in it are kept (it already shows the detected sizes).
   */
  async saveDetectedContexts(providerId: string, models: ProviderModel[]): Promise<void> {
    const current = this.getSettings();
    const saved = current.providers.find((item) => item.id === providerId);
    const detected = Object.fromEntries(models.filter((model) => model.contextLength).map((model) => [model.id, model.contextLength as number]));
    const vision = Object.fromEntries(models.filter((model) => model.vision !== undefined).map((model) => [model.id, model.vision as boolean]));
    if (!saved) return;
    const contextChanged = Object.entries(detected).some(([id, size]) => saved.modelContexts?.[id] !== size);
    const visionChanged = Object.entries(vision).some(([id, value]) => saved.modelVision?.[id] !== value);
    if (!contextChanged && !visionChanged) return;
    try {
      await this.saveSettings({
        ...current,
        providers: current.providers.map((item) => item.id === providerId ? {
          ...item,
          modelContexts: { ...(item.modelContexts || {}), ...detected },
          modelVision: { ...(item.modelVision || {}), ...vision }
        } : item)
      });
    } catch (error: any) {
      log(`Could not save detected context sizes: ${error?.message || error}`);
    }
  }
}
