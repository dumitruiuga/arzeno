import { ToolDefinition } from '../../types';
import { ToolResult } from '../arzeno/types';
import { ElementTarget, getBrowser } from './BrowserSession';

/**
 * The browser as one tool with an "action" field (one tool instead of thirty keeps the tool list short for local
 * models). Read-only actions run without approval; navigation is approved per site like web_fetch, and clicks,
 * typing and scripts per site as "interactions". "batch" runs several actions in one call (one model round trip).
 */

export const BROWSER_READ_ACTIONS = new Set(['tabs', 'snapshot', 'text', 'find', 'screenshot', 'zoom', 'console', 'network', 'response_body', 'wait', 'scroll', 'scroll_at', 'hover']);
export const BROWSER_NAVIGATION_ACTIONS = new Set(['open', 'switch_tab', 'close_tab', 'back', 'forward', 'reload', 'viewport']);
export const BROWSER_INTERACTION_ACTIONS = new Set(['click', 'click_at', 'drag', 'type', 'press', 'select', 'evaluate']);
const ALL_ACTIONS = [...BROWSER_READ_ACTIONS, ...BROWSER_NAVIGATION_ACTIONS, ...BROWSER_INTERACTION_ACTIONS];

const STEP_PROPERTIES: Record<string, unknown> = {
  action: { type: 'string', enum: ALL_ACTIONS },
  url: { type: 'string', description: 'open: the URL (http, https, file, or host:port for local servers).' },
  new_tab: { type: 'boolean', description: 'open: open in a new tab instead of the current one.' },
  tab: { type: 'integer', description: 'switch_tab/close_tab: tab number from the tabs action.' },
  ref: { type: 'integer', description: 'Element number [N] from the last snapshot, find or marked screenshot.' },
  selector: { type: 'string', description: 'CSS selector, when there is no ref.' },
  text: { type: 'string', description: 'type: text to type. click/wait: visible text of the element or page text to find.' },
  query: { type: 'string', description: 'find: what you are looking for, e.g. "login button" or "search field".' },
  x: { type: 'number', description: 'click_at/hover/scroll_at/drag: x in pixels of the last screenshot.' },
  y: { type: 'number', description: 'click_at/hover/scroll_at/drag: y in pixels of the last screenshot.' },
  to_x: { type: 'number', description: 'drag: end x.' },
  to_y: { type: 'number', description: 'drag: end y.' },
  region: { type: 'array', items: { type: 'number' }, description: 'zoom: [x0, y0, x1, y1] of the last screenshot to look at closely.' },
  clear: { type: 'boolean', description: 'type: empty the field first.' },
  submit: { type: 'boolean', description: 'type: press Enter after typing.' },
  double: { type: 'boolean', description: 'click/click_at: double-click.' },
  right: { type: 'boolean', description: 'click/click_at: right-click.' },
  key: { type: 'string', description: 'press: key or combination, e.g. Enter, Escape, Tab, ArrowDown, ctrl+a, shift+Tab.' },
  option: { type: 'string', description: 'select: option value or visible text.' },
  direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
  amount: { type: 'integer', description: 'scroll/scroll_at: pixels (default: most of a screen).' },
  full_page: { type: 'boolean', description: 'screenshot: the whole page instead of the visible part.' },
  marks: { type: 'boolean', description: 'screenshot: draw the [N] ref of every visible interactive element on the image.' },
  preset: { type: 'string', enum: ['mobile', 'tablet', 'desktop'], description: 'viewport: device to emulate (desktop = window size).' },
  width: { type: 'integer', description: 'viewport: custom width in CSS pixels.' },
  height: { type: 'integer', description: 'viewport: custom height in CSS pixels.' },
  level: { type: 'string', enum: ['error', 'warn', 'all'] },
  pattern: { type: 'string', description: 'console: only messages containing this text.' },
  failed_only: { type: 'boolean', description: 'network: only failed or 4xx/5xx requests.' },
  filter: { type: 'string', description: 'network: only URLs containing this text.' },
  request_id: { type: 'string', description: 'response_body: id from the network action.' },
  script: { type: 'string', description: 'evaluate: JavaScript run in the page like in the DevTools console; the JSON value of its last expression is returned, so to see several values end with an object, e.g. ({ wave: game.wave, lives: game.lives }).' },
  ms: { type: 'integer', description: 'wait: milliseconds (or the timeout when waiting for text/selector).' },
  screenshot: { type: 'boolean', description: 'Any action: attach a screenshot of the page after it (models that accept images).' }
};

export const BROWSER_TOOL_SCHEMA: ToolDefinition = {
  name: 'browser',
  description: [
    'Controls a real browser window (Chrome/Edge) with tabs that the user can see. Use it to test web apps (including the local dev server) like a user would, find bugs, read docs and scrape pages.',
    'Workflow: open a URL, then snapshot (outline with [N] refs) or find (search elements); act with ref=N. If you can see images, screenshot with marks=true shows the [N] refs on the elements, and click_at/hover/drag/scroll_at take x,y in that screenshot\'s pixels; zoom looks at a region closely.',
    'Bugs: after each step check console (level error) and network (failed_only); try mobile and tablet with viewport; report what you did, what you expected and what happened.',
    'Actions: open, tabs, switch_tab, close_tab, back, forward, reload, viewport, snapshot, text, find, screenshot, zoom, click, click_at, hover, drag, type, press, select, scroll, scroll_at, wait, console, network, response_body, evaluate, batch.',
    'batch: steps = [{action, ...}, ...] runs several actions in one call and stops at the first error; use it for sequences like fill a form and submit.',
    'Dialogs (alert/confirm/prompt) are accepted automatically and appear in console. Opening pages and interacting with them requires user approval. Never type passwords or payment details; ask the user to do that in the window.'
  ].join('\n'),
  parameters: {
    type: 'object',
    properties: {
      ...STEP_PROPERTIES,
      action: { type: 'string', enum: [...ALL_ACTIONS, 'batch'] },
      steps: { type: 'array', items: { type: 'object' }, description: 'batch: the actions to run in order, each an object with action and the same fields as a single call.' }
    },
    required: ['action']
  }
};

const KIND_ORDER = { read: 0, navigate: 1, interact: 2 } as const;

export function browserActionKind(parameters: Record<string, any>): 'read' | 'navigate' | 'interact' {
  const action = String(parameters.action || '');
  if (action === 'batch') {
    // A batch needs the approval of its strongest step.
    const kinds = (Array.isArray(parameters.steps) ? parameters.steps : []).map((step: Record<string, any>) => browserActionKind(step || {}));
    return kinds.reduce((strongest: 'read' | 'navigate' | 'interact', kind: 'read' | 'navigate' | 'interact') => KIND_ORDER[kind] > KIND_ORDER[strongest] ? kind : strongest, 'read');
  }
  if (BROWSER_READ_ACTIONS.has(action)) return 'read';
  if (BROWSER_NAVIGATION_ACTIONS.has(action)) return 'navigate';
  return 'interact';
}

/** Site the action is about, for approval scopes: the URL being opened, else the active tab. */
export function browserActionHost(parameters: Record<string, any>): string {
  const open = parameters.action === 'batch'
    ? (Array.isArray(parameters.steps) ? parameters.steps : []).find((step: Record<string, any>) => step?.action === 'open' && step.url)
    : parameters.action === 'open' ? parameters : undefined;
  if (open?.url) {
    try { return new URL(/^[a-z]+:/i.test(open.url) ? open.url : `http://${open.url}`).hostname; } catch { return ''; }
  }
  return getBrowser().activeHost();
}

export function describeBrowserCall(parameters: Record<string, any>): string {
  if (parameters.action === 'batch') {
    const steps = Array.isArray(parameters.steps) ? parameters.steps : [];
    return `Browser: ${steps.length} steps\n${steps.map((step: Record<string, any>, index: number) => `${index + 1}. ${describeBrowserCall(step || {}).replace(/^Browser: /, '')}`).join('\n')}`;
  }
  const target = parameters.ref ? ` [${parameters.ref}]` : parameters.selector ? ` ${parameters.selector}` : parameters.text && parameters.action === 'click' ? ` "${parameters.text}"` : '';
  const host = getBrowser().activeHost() || 'the page';
  switch (parameters.action) {
    case 'open': return `Browser: open ${parameters.url}${parameters.new_tab ? ' in a new tab' : ''}`;
    case 'click': return `Browser: click${target} on ${host}`;
    case 'click_at': return `Browser: click at (${parameters.x}, ${parameters.y}) on ${host}`;
    case 'drag': return `Browser: drag (${parameters.x}, ${parameters.y}) → (${parameters.to_x}, ${parameters.to_y}) on ${host}`;
    case 'type': return `Browser: type "${String(parameters.text || '').slice(0, 120)}"${target}${parameters.submit ? ' and press Enter' : ''} on ${host}`;
    case 'press': return `Browser: press ${parameters.key}`;
    case 'select': return `Browser: select "${parameters.option}"${target}`;
    case 'viewport': return `Browser: viewport ${parameters.preset || `${parameters.width}×${parameters.height}`}`;
    case 'evaluate': return `Browser: run JavaScript on ${host}\n${String(parameters.script || '').slice(0, 600)}`;
    default: return `Browser: ${parameters.action}${target}`;
  }
}

function elementTarget(parameters: Record<string, any>, allowText: boolean): ElementTarget | undefined {
  if (Number.isInteger(parameters.ref) && parameters.ref > 0) return { ref: parameters.ref };
  if (typeof parameters.selector === 'string' && parameters.selector.trim()) return { selector: parameters.selector.trim() };
  if (allowText && typeof parameters.text === 'string' && parameters.text.trim()) return { text: parameters.text.trim() };
  return undefined;
}

const hasPoint = (parameters: Record<string, any>) => Number.isFinite(Number(parameters.x)) && Number.isFinite(Number(parameters.y)) && parameters.x !== undefined && parameters.y !== undefined;

export interface BrowserActionOptions {
  /** Ports of the app's own server on this machine: opening them would show the agent the app itself. */
  reservedPorts?: number[];
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);

/**
 * The reserved port a URL points at on this machine, if any: the app's own server, which the model sometimes
 * opens by mistake (it starts a test server on the same port, that fails, and it opens the URL anyway).
 */
export function reservedPortOf(url: string, reservedPorts: number[] = []): number | undefined {
  if (reservedPorts.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`);
  } catch {
    return undefined;
  }
  if (!/^(https?|wss?):$/.test(parsed.protocol) || !LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  const port = Number(parsed.port || (/^(https|wss):$/.test(parsed.protocol) ? 443 : 80));
  return reservedPorts.includes(port) ? port : undefined;
}

export async function runBrowserAction(parameters: Record<string, any>, options: BrowserActionOptions = {}): Promise<ToolResult> {
  if (parameters.action === 'batch') return runBatch(Array.isArray(parameters.steps) ? parameters.steps : [], options);
  if (parameters.action === 'open' && parameters.url) {
    const port = reservedPortOf(String(parameters.url), options.reservedPorts);
    if (port) {
      return { success: false, output: '', error: `Not opened: port ${port} on this machine is the Arzeno server you run in, not a server you started, so it would show Arzeno's own sign-in page. Serve your page on another port (for example python3 -m http.server 8000 in the project folder, then open localhost:8000/index.html), or open a static page as file:///absolute/path/index.html.` };
    }
  }
  const result = await runOne(parameters);
  if (result.success && parameters.screenshot === true && parameters.action !== 'screenshot' && parameters.action !== 'zoom') {
    try {
      const shot = await getBrowser().screenshot();
      result.images = [...(result.images || []), { dataUrl: shot.dataUrl, caption: `${shot.description}:` }];
    } catch { /* the action itself succeeded */ }
  }
  return result;
}

/** Runs steps in order and stops at the first failure; the output lists what each step did. */
async function runBatch(steps: Array<Record<string, any>>, options: BrowserActionOptions): Promise<ToolResult> {
  if (steps.length === 0) return { success: false, output: '', error: 'batch needs steps: [{action, ...}, ...].' };
  if (steps.some((step) => step?.action === 'batch')) return { success: false, output: '', error: 'A batch cannot contain another batch.' };
  const parts: string[] = [];
  const images: NonNullable<ToolResult['images']> = [];
  for (const [index, step] of steps.slice(0, 25).entries()) {
    const result = await runBrowserAction(step || {}, options);
    images.push(...(result.images || []));
    if (!result.success) {
      parts.push(`${index + 1}. ${step?.action}: FAILED — ${result.error}`);
      return { success: false, output: '', error: `Batch stopped at step ${index + 1} of ${steps.length}.\n\n${parts.join('\n\n')}`, images: images.slice(-2) };
    }
    // Intermediate page outlines are long; keep each step short and the last one complete.
    const text = index === steps.length - 1 ? result.output : result.output.split('\n').slice(0, 3).join('\n');
    parts.push(`${index + 1}. ${step.action}: ${text}`);
  }
  return { success: true, output: parts.join('\n\n'), images: images.slice(-2) };
}

async function runOne(parameters: Record<string, any>): Promise<ToolResult> {
  const browser = getBrowser();
  const action = String(parameters.action || '');
  const ok = (output: string): ToolResult => ({ success: true, output });
  const fail = (error: string): ToolResult => ({ success: false, output: '', error });
  try {
    switch (action) {
      case 'open':
        if (!parameters.url) return fail('open needs a url.');
        return ok(await browser.open(String(parameters.url), parameters.new_tab === true));
      case 'tabs': return ok(await browser.listTabs());
      case 'switch_tab': return ok(await browser.switchTab(Number(parameters.tab)));
      case 'close_tab': return ok(await browser.closeTab(parameters.tab ? Number(parameters.tab) : undefined));
      case 'back': case 'forward': case 'reload': return ok(await browser.history(action));
      case 'viewport': return ok(await browser.setViewport(parameters.preset, Number(parameters.width) || undefined, Number(parameters.height) || undefined));
      case 'snapshot': return ok(await browser.snapshot());
      case 'text': return ok(await browser.pageText());
      case 'find':
        if (!parameters.query && !parameters.text) return fail('find needs a query.');
        return ok(await browser.find(String(parameters.query || parameters.text)));
      case 'screenshot': case 'zoom': {
        if (action === 'zoom' && !(Array.isArray(parameters.region) && parameters.region.length === 4)) return fail('zoom needs region: [x0, y0, x1, y1].');
        const shot = await browser.screenshot({ fullPage: parameters.full_page === true, target: elementTarget(parameters, false), marks: parameters.marks === true, region: action === 'zoom' ? parameters.region : undefined });
        return { success: true, output: `${shot.description}\nThe image is attached below when the model accepts images; otherwise use snapshot to read the page.`, images: [{ dataUrl: shot.dataUrl, caption: `${shot.description.split('\n')[0]}:` }] };
      }
      case 'click': {
        const target = elementTarget(parameters, true);
        if (!target) return hasPoint(parameters) ? runOne({ ...parameters, action: 'click_at' }) : fail('click needs ref, selector or text (or x,y with click_at).');
        return ok(await browser.click(target, { double: parameters.double === true, button: parameters.right === true ? 'right' : 'left' }));
      }
      case 'click_at':
        if (!hasPoint(parameters)) return fail('click_at needs x and y from the last screenshot.');
        return ok(await browser.clickAt(Number(parameters.x), Number(parameters.y), { double: parameters.double === true, button: parameters.right === true ? 'right' : 'left' }));
      case 'hover': {
        const target = elementTarget(parameters, true);
        if (!target && !hasPoint(parameters)) return fail('hover needs ref, selector, text, or x and y.');
        return ok(await browser.hover(target, Number(parameters.x), Number(parameters.y)));
      }
      case 'drag':
        if (!hasPoint(parameters) || parameters.to_x === undefined || parameters.to_y === undefined) return fail('drag needs x, y, to_x and to_y from the last screenshot.');
        return ok(await browser.drag({ x: Number(parameters.x), y: Number(parameters.y) }, { x: Number(parameters.to_x), y: Number(parameters.to_y) }));
      case 'type': {
        if (typeof parameters.text !== 'string') return fail('type needs text.');
        return ok(await browser.type(elementTarget(parameters, false), parameters.text, { clear: parameters.clear === true, submit: parameters.submit === true }));
      }
      case 'press':
        if (!parameters.key) return fail('press needs key.');
        return ok(await browser.press(String(parameters.key)));
      case 'select': {
        const target = elementTarget(parameters, false);
        if (!target || !parameters.option) return fail('select needs ref or selector, and option.');
        return ok(await browser.select(target, String(parameters.option)));
      }
      case 'scroll': return ok(await browser.scroll(parameters.direction === 'up' ? 'up' : 'down', Number(parameters.amount) || undefined, elementTarget(parameters, false)));
      case 'scroll_at':
        if (!hasPoint(parameters)) return fail('scroll_at needs x and y.');
        return ok(await browser.scrollAt(Number(parameters.x), Number(parameters.y), ['up', 'down', 'left', 'right'].includes(parameters.direction) ? parameters.direction : 'down', Number(parameters.amount) || undefined));
      case 'wait': return ok(await browser.waitFor({ text: parameters.text, selector: parameters.selector, ms: Number(parameters.ms) || undefined }));
      case 'console': return ok(browser.consoleLog({ level: parameters.level, pattern: parameters.pattern }));
      case 'network': return ok(browser.networkLog({ failedOnly: parameters.failed_only === true, filter: parameters.filter }));
      case 'response_body':
        if (!parameters.request_id) return fail('response_body needs request_id from the network action.');
        return ok(await browser.responseBody(String(parameters.request_id)));
      case 'evaluate':
        if (!parameters.script) return fail('evaluate needs script.');
        return ok(await browser.runScript(String(parameters.script)));
      default:
        return fail(`Unknown browser action "${action}".`);
    }
  } catch (error: any) {
    return fail(`browser ${action}: ${error?.message || error}`);
  }
}
