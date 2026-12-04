import { AppSettings, ProviderConfig } from '../types';
import { IModelProvider } from './IModelProvider';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import { OpenRouterProvider } from './OpenRouterProvider';

export class ProviderFactory {
  static createProvider(settings: AppSettings): IModelProvider {
    const active = settings.providers.find((p) => p.id === settings.activeProviderId);
    const config: ProviderConfig = active ?? settings.providers[0] ?? {
      id: 'default',
      name: 'Default',
      type: 'OpenAICompatible',
      baseUrl: 'http://localhost:11434/v1',
      model: '',
      apiKey: ''
    };

    switch (config.type) {
      case 'OpenAI':
        return new OpenAICompatibleProvider(config.baseUrl || 'https://api.openai.com/v1', config.model, config.apiKey, settings.timeoutSeconds, 'none');
      case 'Anthropic':
        return new OpenAICompatibleProvider(config.baseUrl || 'https://api.anthropic.com/v1', config.model, config.apiKey, settings.timeoutSeconds, 'none');
      case 'OpenRouter':
        return new OpenRouterProvider(config.baseUrl, config.model, config.apiKey, settings.timeoutSeconds);
      case 'GoogleGemini':
        return new OpenAICompatibleProvider(config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai', config.model, config.apiKey, settings.timeoutSeconds, 'none');
      case 'OpenAICompatible':
      default:
        return new OpenAICompatibleProvider(config.baseUrl || 'http://localhost:11434/v1', config.model, config.apiKey, settings.timeoutSeconds);
    }
  }
}
