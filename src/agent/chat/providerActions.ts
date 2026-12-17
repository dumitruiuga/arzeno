import { ExtensionMessage, ProviderConfig, ProviderModel } from '../../types';
import { HostAdapter } from '../../host/HostAdapter';
import { OpenAICompatibleProvider } from '../../providers/OpenAICompatibleProvider';
import { OpenRouterProvider } from '../../providers/OpenRouterProvider';

type Post = (message: ExtensionMessage) => void;

export function createSettingsProvider(provider: ProviderConfig): OpenAICompatibleProvider {
  return provider.type === 'OpenRouter'
    ? new OpenRouterProvider(provider.baseUrl, provider.model, provider.apiKey)
    : new OpenAICompatibleProvider(provider.baseUrl, provider.model, provider.apiKey);
}

/** Tests a provider from the settings form: a notification plus a status line on the provider card. */
export async function testProvider(host: HostAdapter, postMessage: Post, provider: ProviderConfig): Promise<void> {
  const label = provider.name || provider.baseUrl;
  postMessage({ type: 'provider-status', providerId: provider.id, state: 'loading', message: 'Testing the connection...' });
  let result: { ok: boolean; message: string };
  try {
    result = await createSettingsProvider(provider).checkConnectionAsync();
  } catch (error: any) {
    result = { ok: false, message: error?.message || String(error) };
  }
  postMessage({ type: 'provider-status', providerId: provider.id, state: result.ok ? 'ok' : 'error', message: result.message });
  if (result.ok) host.notify('info', `Arzeno: connection to "${label}" succeeded. ${result.message}`);
  else host.notify('error', `Arzeno: connection to "${label}" failed: ${result.message}`);
}

export async function listProviderModels(postMessage: Post, provider: ProviderConfig, saveDetectedContexts: (providerId: string, models: ProviderModel[]) => Promise<void>): Promise<void> {
  postMessage({ type: 'provider-status', providerId: provider.id, state: 'loading', message: 'Loading models and context sizes...' });
  try {
    const models = await createSettingsProvider(provider).listModelsAsync();
    const withContext = models.filter((model) => model.contextLength).length;
    postMessage({ type: 'provider-models', providerId: provider.id, models });
    await saveDetectedContexts(provider.id, models);
    postMessage({
      type: 'provider-status',
      providerId: provider.id,
      state: models.length > 0 ? 'ok' : 'error',
      message: models.length === 0
        ? 'The server answered but listed no models.'
        : `${models.length} model(s) loaded; context size known for ${withContext}.${withContext < models.length ? ' Set the others with "Fallback context" in Runtime.' : ''}`
    });
  } catch (error: any) {
    const reason = error?.response?.data?.error?.message || error?.message || String(error);
    postMessage({ type: 'provider-models', providerId: provider.id, models: [], error: reason });
    postMessage({ type: 'provider-status', providerId: provider.id, state: 'error', message: `Could not load models: ${reason}` });
  }
}
