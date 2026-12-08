import axios from 'axios';
import { WebSearchConfig } from '../../types';

export interface SearchHit { title: string; url: string; snippet: string }

const MAX_RESULTS = 8;
const USER_AGENT = 'Mozilla/5.0 (compatible; Arzeno)';

const decodeEntities = (value: string) => value
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ');
const stripTags = (value: string) => decodeEntities(value.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

/** DuckDuckGo's HTML page: each result is a link (result__a, through its redirect) followed by a snippet. */
export function parseDuckDuckGo(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const pattern = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]*class="[^"]*result__a|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) && hits.length < MAX_RESULTS) {
    let url = decodeEntities(match[1]);
    const redirect = /[?&]uddg=([^&]+)/.exec(url);
    if (redirect) url = decodeURIComponent(redirect[1]);
    else if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:\/\//i.test(url)) continue;
    const snippet = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div)>/.exec(match[3]);
    hits.push({ title: stripTags(match[2]), url, snippet: snippet ? stripTags(snippet[1]) : '' });
  }
  return hits;
}

export function formatHits(query: string, hits: SearchHit[]): string {
  if (hits.length === 0) return `No results for "${query}". Try other words.`;
  return hits.map((hit, index) => `${index + 1}. ${hit.title}\n   ${hit.url}${hit.snippet ? `\n   ${hit.snippet}` : ''}`).join('\n\n')
    + '\n\nRead a page with web_fetch (use the URL as given); the snippets above are not enough to rely on.';
}

function apiKey(config: WebSearchConfig, fallbackEnv: string): string {
  const key = process.env[config.apiKeyEnv || fallbackEnv];
  if (!key) throw new Error(`The ${config.provider} search needs an API key in the environment variable ${config.apiKeyEnv || fallbackEnv}.`);
  return key;
}

export async function searchWeb(query: string, config: WebSearchConfig | undefined, signal?: AbortSignal): Promise<string> {
  const settings: WebSearchConfig = config || { provider: 'duckduckgo' };
  const common = { signal, timeout: 20000, headers: { 'User-Agent': USER_AGENT } as Record<string, string> };
  let hits: SearchHit[] = [];
  switch (settings.provider) {
    case 'searxng': {
      if (!settings.url) throw new Error('webSearch.url (the SearXNG address) is not set in settings.json.');
      const response = await axios.get(`${settings.url.replace(/\/+$/, '')}/search`, { ...common, params: { q: query, format: 'json' } });
      hits = (response.data?.results || []).slice(0, MAX_RESULTS).map((item: any) => ({ title: String(item.title || item.url), url: String(item.url), snippet: String(item.content || '') }));
      break;
    }
    case 'brave': {
      const response = await axios.get('https://api.search.brave.com/res/v1/web/search', { ...common, params: { q: query, count: MAX_RESULTS }, headers: { ...common.headers, 'X-Subscription-Token': apiKey(settings, 'BRAVE_API_KEY'), Accept: 'application/json' } });
      hits = (response.data?.web?.results || []).slice(0, MAX_RESULTS).map((item: any) => ({ title: stripTags(String(item.title || '')), url: String(item.url), snippet: stripTags(String(item.description || '')) }));
      break;
    }
    case 'tavily': {
      const response = await axios.post('https://api.tavily.com/search', { query, max_results: MAX_RESULTS }, { ...common, headers: { ...common.headers, Authorization: `Bearer ${apiKey(settings, 'TAVILY_API_KEY')}` } });
      hits = (response.data?.results || []).slice(0, MAX_RESULTS).map((item: any) => ({ title: String(item.title || item.url), url: String(item.url), snippet: String(item.content || '').slice(0, 300) }));
      break;
    }
    default: {
      const response = await axios.post('https://html.duckduckgo.com/html/', new URLSearchParams({ q: query }).toString(), { ...common, headers: { ...common.headers, 'Content-Type': 'application/x-www-form-urlencoded' }, responseType: 'text' });
      hits = parseDuckDuckGo(String(response.data));
    }
  }
  return formatHits(query, hits);
}
