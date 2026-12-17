import { ConversationMessage } from '../../types';
import { IModelProvider } from '../../providers/IModelProvider';

/** A commit message for the given changes, written with the given provider (the Git panel's Suggest button). */
export async function requestCommitMessage(provider: IModelProvider, temperature: number, changes: string): Promise<string> {
  const response = await provider.invokeAsync({
    messages: [
      {
        role: 'system',
        content: 'Write a git commit message for the changes below. Use the imperative mood. The first line is a summary of at most 72 characters. If useful, add a blank line and a short body of plain sentences or bullets that explain why. Return only the message, with no quotes, no markdown fences and no preamble.'
      },
      { role: 'user', content: changes }
    ],
    temperature: Math.min(temperature, 0.3),
    max_tokens: 400
  });
  const message = response.content.replace(/^```[a-z]*\s*\n?|\n?```\s*$/gi, '').replace(/^["']|["']$/g, '').trim();
  if (!message) throw new Error('The model returned an empty commit message.');
  return message;
}

/** Asks the model for the (at most two) most likely next requests, given the recent messages. */
export async function requestNextPromptSuggestions(provider: IModelProvider, temperature: number, recent: ConversationMessage[]): Promise<string[]> {
  const transcript = recent.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1500)}`).join('\n\n');
  const response = await provider.invokeAsync({
    messages: [
      {
        role: 'system',
        content: 'You predict what the user will type next in a coding-agent chat. Reply with TWO short follow-up requests (at most 12 words each) the user is most likely to want next, written as the user would write it, in the language the user has been using. Make them different directions (for example one refining the work just done, one a new step). One per line: no numbering, no quotes, no preamble, no explanation. If only one natural follow-up exists, return one line; if none, return nothing.'
      },
      { role: 'user', content: transcript }
    ],
    temperature: Math.min(temperature, 0.3),
    // No thinking: a model that reasons first would spend the whole budget on it and answer with nothing.
    reasoning: 'off',
    max_tokens: 300
  });
  return response.content.split('\n')
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/^["'`]+|["'`]+$/g, '').trim())
    .filter((line) => line && line.length <= 200)
    .filter((line, index, all) => all.indexOf(line) === index)
    .slice(0, 2);
}

/** Rewrites the user's prompt to be clearer for a coding agent. */
export async function requestEnhancedPrompt(provider: IModelProvider, temperature: number, contextK: number, prompt: string): Promise<string> {
  const response = await provider.invokeAsync({
    messages: [
      {
        role: 'system',
        content: 'Rewrite the user prompt to be clearer, more specific, and easier for a coding agent to execute. Preserve the original intent, constraints, language, and requested output. Add useful acceptance criteria only when implied by the request. Return only the rewritten prompt, with no preamble, explanation, quotes, or markdown fences.'
      },
      { role: 'user', content: prompt }
    ],
    temperature: Math.min(temperature, 0.3),
    max_tokens: Math.min(2000, Math.max(512, Math.floor(contextK * 8)))
  });
  const enhanced = response.content.trim();
  if (!enhanced) throw new Error('The model returned an empty enhanced prompt.');
  return enhanced;
}
