import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';

export class OpenRouterProvider extends OpenAICompatibleProvider {
  constructor(baseUrl: string | undefined, model: string, apiKey?: string, timeoutSeconds?: number) {
    super(baseUrl || 'https://openrouter.ai/api/v1', model, apiKey, timeoutSeconds, 'openrouter');
  }
}