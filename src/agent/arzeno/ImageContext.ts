import { ChatMessage } from '../../types';

/**
 * Images in the conversation, as sent to the model. A model without image input gets a short note instead of each
 * image (llama.cpp and others reject the whole request otherwise). A model with image input gets only the most recent
 * images: screenshots cost hundreds to thousands of tokens each, and older ones rarely matter once the page changed.
 */
export const MAX_IMAGES_IN_CONTEXT = 3;

type Part = { type: 'text' | 'image_url'; text?: string; image_url?: { url: string } };

export function prepareImagesForModel(messages: ChatMessage[], vision: boolean | undefined, maxImages = MAX_IMAGES_IN_CONTEXT): ChatMessage[] {
  let kept = 0;
  const result = messages.slice();
  for (let index = result.length - 1; index >= 0; index--) {
    const message = result[index];
    if (!Array.isArray(message.content) || !message.content.some((part) => part.type === 'image_url')) continue;
    const parts: Part[] = [];
    // Newest image first within a message as well, so the last screenshot of a run is the one kept.
    const reversed = message.content.slice().reverse().map((part): Part => {
      if (part.type !== 'image_url') return part;
      if (vision === false) return { type: 'text', text: '[An image was attached here, but the current model does not accept images. Ask the user to describe it if it matters.]' };
      if (kept >= maxImages) return { type: 'text', text: '[An earlier image was removed to save context.]' };
      kept++;
      return part;
    });
    parts.push(...reversed.reverse());
    const hasImage = parts.some((part) => part.type === 'image_url');
    result[index] = {
      ...message,
      content: hasImage ? parts : parts.map((part) => part.text || '').filter(Boolean).join('\n')
    };
  }
  return result;
}

/** One user message carrying the images that tool calls produced (most servers accept images only from the user role). */
export function toolImagesMessage(images: Array<{ tool: string; dataUrl: string; caption?: string }>): ChatMessage | undefined {
  if (images.length === 0) return undefined;
  const parts: Part[] = [];
  for (const image of images) {
    parts.push({ type: 'text', text: image.caption || `Image returned by ${image.tool}:` });
    parts.push({ type: 'image_url', image_url: { url: image.dataUrl } });
  }
  return { role: 'user', content: parts };
}
