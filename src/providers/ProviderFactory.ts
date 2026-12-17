import { AppSettings, ProviderConfig } from '../types';
import { IModelProvider } from './IModelProvider';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import { OpenRouterProvider } from './OpenRouterProvider';
import { AnthropicProvider } from './AnthropicProvider';
import { withRedaction } from '../agent/arzeno/Redactor';

export class ProviderFactory {
  /** The address the active provider is reached at, with each type's standard address when none is set. */
  static baseUrlOf(settings: AppSettings): string {
    const config = settings.providers.find((p) => p.id === settings.activeProviderId) ?? settings.providers[0];
    if (!config) return 'http://localhost:11434/v1';
    if (config.baseUrl) return config.baseUrl;
    return config.type === 'OpenAICompatible' ? 'http://localhost:11434/v1' : 'https://external.invalid/v1';
  }

  /** The active provider with sensitive values masked (when the Redaction setting applies to its address). */
  static createGuarded(settings: AppSettings, projectRoot: string, onNotice: (message: string) => void): IModelProvider {
    return withRedaction(ProviderFactory.createProvider(settings), settings.redaction, ProviderFactory.baseUrlOf(settings), projectRoot, onNotice);
  }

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
        return new OpenAICompatibleProvider(config.baseUrl || 'https://api.openai.com/v1', config.model, config.apiKey, settings.timeoutSeconds, 'none', config.modelPricing);
      case 'Anthropic':
        return new AnthropicProvider(config.baseUrl || 'https://api.anthropic.com/v1', config.model, config.apiKey, settings.timeoutSeconds, config.modelPricing);
      case 'OpenRouter':
        return new OpenRouterProvider(config.baseUrl, config.model, config.apiKey, settings.timeoutSeconds, config.modelPricing);
      case 'GoogleGemini':
        return new OpenAICompatibleProvider(config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai', config.model, config.apiKey, settings.timeoutSeconds, 'none', config.modelPricing);
      case 'OpenAICompatible':
      default:
        return new OpenAICompatibleProvider(config.baseUrl || 'http://localhost:11434/v1', config.model, config.apiKey, settings.timeoutSeconds, 'template', config.modelPricing);
    }
  }
}
