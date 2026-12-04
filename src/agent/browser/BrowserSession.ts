import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import axios from 'axios';
import { CdpConnection } from './Cdp';
import { findBrowser } from './BrowserFinder';
import { CLEAR_FX_SCRIPT, findScript, focusScript, FRAME_BOOT_SCRIPT, FRAME_SCRIPT, fxScript, HIDE_FRAME_SCRIPT, locateScript, MARKS_SCRIPT, PICKER_SCRIPT, selectOptionScript, snapshotScript, STOP_PICKER_SCRIPT, UNMARK_SCRIPT } from './PageScripts';
import { agentSpawnOptions } from '../AgentRuntime';

/**
 * The agent's browser: the user's Chrome (or Edge, Brave, Chromium) in its own window with tabs and its own profile
 * (~/.arzeno/browser-profile), driven through the DevTools protocol. The user sees everything the agent does,
 * can browse in the same window, sign in to sites, and point at elements to send them to the chat.
 *
 * One session serves every conversation of the process; it starts on first use and reconnects if the window
 * was closed.
 */

export interface ConsoleEntry { level: string; text: string; source?: string; at: number }
export interface NetworkEntry { id: string; method: string; url: string; type?: string; status?: number; statusText?: string; mimeType?: string; failed?: string; at: number }
export interface PickedElement {
  url: string; title: string; selector: string; tag: string; text: string; html: string;
  attributes: Record<string, string>; rect: { x: number; y: number; width: number; height: number };
  style: Record<string, string>; screenshot?: string;
}

interface Tab {
  targetId: string;
  url: string;
  title: string;
  sessionId?: string;
  console: ConsoleEntry[];
  network: Map<string, NetworkEntry>;
  loading?: boolean;
  /** Image pixels per CSS pixel of the last screenshot of the visible page: maps coordinates read off it. */
  shotScale?: number;
}

// ARZENO_BROWSER_PROFILE and ARZENO_BROWSER_HEADLESS are for tests: a throw-away profile and no visible window.
const PROFILE_DIR = process.env.ARZENO_BROWSER_PROFILE || path.join(os.homedir(), '.arzeno', 'browser-profile');
const MAX_CONSOLE = 300;
const MAX_NETWORK = 400;

/**
 * Minutes without any use (no agent action, nobody watching the live view) after which the browser is closed:
 * an open page that animates keeps a headless browser drawing in software (the server runs it with
 * --disable-gpu), more than a whole CPU core for nobody. ARZENO_BROWSER_IDLE_MINUTES sets it (0: never); by default
 * only a headless browser is closed, never a window the user can see.
 */
export function browserIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const set = env.ARZENO_BROWSER_IDLE_MINUTES;
  const minutes = set !== undefined && set.trim() !== '' ? Number(set) : env.ARZENO_BROWSER_HEADLESS ? 10 : 0;
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
}

export class BrowserSession {
  private connection: CdpConnection | undefined;
  private process: ChildProcess | undefined;
  private connecting: Promise<CdpConnection> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  /** While this says so (the live view is watched), an idle browser stays open. */
  private keepOpen: () => boolean = () => false;
  /** The page that was active when the browser was closed for being idle: reopened when it starts again. */
  private reopenUrl: string | undefined;

  constructor(private readonly idleMs = browserIdleMs()) {}
  private readonly tabs = new Map<string, Tab>();
  private activeTargetId: string | undefined;
  private pickWaiters = new Set<(value: string, sessionId?: string) => void>();
  /** Session of the tab where the last pick happened. */
  private lastPickSession: string | undefined;
  browserName = '';

  /** Host of the active tab, for approval scopes ("clicks on example.com"). */
  activeHost(): string {
    const tab = this.activeTargetId ? this.tabs.get(this.activeTargetId) : undefined;
    try { return tab ? new URL(tab.url).hostname : ''; } catch { return ''; }
  }

  isOpen(): boolean {
    return Boolean(this.connection && !this.connection.closed);
  }

  // ===== Connection =====

  /** Keeps an idle browser open while `when` says so (the live view keeps it while someone watches). */
  keepOpenWhile(when: () => boolean): void {
    this.keepOpen = when;
  }

  /** Every use goes through connect(): it restarts the countdown to closing an idle browser. */
  touch(): void {
    if (!this.idleMs) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.closeIfIdle(), this.idleMs);
    this.idleTimer.unref?.();
  }

  private async closeIfIdle(): Promise<void> {
    this.idleTimer = undefined;
    if (!this.isOpen()) return;
    if (this.keepOpen()) {
      this.touch();
      return;
    }
    const active = this.activeTargetId ? this.tabs.get(this.activeTargetId) : undefined;
    this.reopenUrl = active && /^(https?|file):/i.test(active.url) ? active.url : undefined;
    await this.close();
  }

  private async connect(): Promise<CdpConnection> {
    this.touch();
    if (this.connection && !this.connection.closed) return this.connection;
    if (!this.connecting) {
      this.connecting = this.launchAndConnect().finally(() => { this.connecting = undefined; });
    }
    return this.connecting;
  }

  private async launchAndConnect(): Promise<CdpConnection> {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    // A window from an earlier run may still be open: its DevToolsActivePort file still points at it.
    const existing = await this.endpointFromPortFile().catch(() => undefined);
    let url = existing;
    if (!url) {
      const browser = findBrowser();
      if (!browser) throw new Error('No Chrome, Edge, Brave or Chromium was found. Install one, or set ARZENO_BROWSER to the browser executable.');
      this.browserName = browser.name;
      try { fs.unlinkSync(path.join(PROFILE_DIR, 'DevToolsActivePort')); } catch { /* not there */ }
      clearStaleProfileLock(PROFILE_DIR);
      this.process = spawn(browser.executable, [
        '--remote-debugging-port=0',
        `--user-data-dir=${PROFILE_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate',
        '--window-size=1280,900',
        ...(process.env.ARZENO_BROWSER_HEADLESS ? ['--headless=new'] : []),
        ...extraBrowserArgs(),
        '--new-window',
        'about:blank'
      ], agentSpawnOptions({ stdio: 'ignore' as const, detached: false }));
      this.process.on('exit', () => { this.process = undefined; });
      const deadline = Date.now() + 20000;
      while (!url && Date.now() < deadline) {
        await delay(200);
        url = await this.endpointFromPortFile().catch(() => undefined);
      }
      if (!url) throw new Error(`${browser.name} started but did not open its DevTools port.`);
    }
    const connection = await CdpConnection.connect(url);
    this.connection = connection;
    this.tabs.clear();
    this.activeTargetId = undefined;
    connection.on((method, params, sessionId) => this.onEvent(method, params, sessionId));
    connection.onClose(() => {
      this.connection = undefined;
      this.tabs.clear();
      this.activeTargetId = undefined;
      this.viewChanged();
      for (const waiter of this.pickWaiters) waiter(JSON.stringify({ cancelled: true, reason: 'closed' }));
    });
    await connection.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await connection.send('Target.getTargets');
    for (const info of targetInfos || []) if (info.type === 'page') this.tabs.set(info.targetId, { targetId: info.targetId, url: info.url, title: info.title, console: [], network: new Map() });
    if (this.tabs.size === 0) await this.newTab('about:blank');
    else await this.activate([...this.tabs.keys()].pop()!);
    // Closed for being idle: the page the agent was on comes back, so its next step finds it where it left it.
    const reopen = this.reopenUrl;
    this.reopenUrl = undefined;
    if (reopen) {
      const { sessionId } = await this.active();
      await connection.send('Page.navigate', { url: reopen }, sessionId).catch(() => undefined);
    }
    return connection;
  }

  private async endpointFromPortFile(): Promise<string | undefined> {
    const file = path.join(PROFILE_DIR, 'DevToolsActivePort');
    if (!fs.existsSync(file)) return undefined;
    const [port, wsPath] = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    if (!port || !wsPath) return undefined;
    // The file outlives the browser: make sure something is listening before using it.
    await axios.get(`http://127.0.0.1:${port}/json/version`, { timeout: 1500 });
    return `ws://127.0.0.1:${port}${wsPath}`;
  }

  private onEvent(method: string, params: any, sessionId?: string): void {
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      const info = params.targetInfo;
      if (info?.type !== 'page') return;
      const tab = this.tabs.get(info.targetId);
      if (tab) { tab.url = info.url; tab.title = info.title; }
      else this.tabs.set(info.targetId, { targetId: info.targetId, url: info.url, title: info.title, console: [], network: new Map() });
      this.viewChanged();
      return;
    }
    if (method === 'Target.targetDestroyed') {
      this.tabs.delete(params.targetId);
      if (this.activeTargetId === params.targetId) this.activeTargetId = [...this.tabs.keys()].pop();
      this.viewChanged();
      return;
    }
    if (method === 'Runtime.bindingCalled' && params.name === '__arzenoPick') {
      for (const waiter of this.pickWaiters) waiter(params.payload, sessionId);
      this.pickWaiters.clear();
      return;
    }
    const tab = [...this.tabs.values()].find((item) => item.sessionId && item.sessionId === sessionId);
    if (!tab) return;
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const text = (params.args || []).map((arg: any) => arg.value !== undefined ? (typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value)) : arg.description || arg.type).join(' ');
        const frame = params.stackTrace?.callFrames?.[0];
        pushLimited(tab.console, { level: params.type === 'warning' ? 'warn' : params.type, text, source: frame ? `${frame.url}:${frame.lineNumber + 1}` : undefined, at: Date.now() }, MAX_CONSOLE);
        break;
      }
      case 'Runtime.exceptionThrown': {
        const details = params.exceptionDetails || {};
        pushLimited(tab.console, { level: 'exception', text: details.exception?.description || details.text || 'Uncaught exception', source: details.url ? `${details.url}:${(details.lineNumber || 0) + 1}` : undefined, at: Date.now() }, MAX_CONSOLE);
        break;
      }
      case 'Log.entryAdded': {
        const entry = params.entry || {};
        pushLimited(tab.console, { level: entry.level === 'warning' ? 'warn' : entry.level, text: entry.text, source: entry.url, at: Date.now() }, MAX_CONSOLE);
        break;
      }
      case 'Network.requestWillBeSent': {
        tab.network.set(params.requestId, { id: params.requestId, method: params.request?.method, url: params.request?.url, type: params.type, at: Date.now() });
        if (tab.network.size > MAX_NETWORK) tab.network.delete(tab.network.keys().next().value as string);
        break;
      }
      case 'Network.responseReceived': {
        const entry = tab.network.get(params.requestId);
        if (entry) Object.assign(entry, { status: params.response?.status, statusText: params.response?.statusText, mimeType: params.response?.mimeType, type: params.type || entry.type });
        break;
      }
      case 'Network.loadingFailed': {
        const entry = tab.network.get(params.requestId);
        if (entry) entry.failed = params.canceled ? 'canceled' : params.blockedReason ? `blocked (${params.blockedReason})` : params.errorText || 'failed';
        break;
      }
      case 'Page.javascriptDialogOpening': {
        // An alert/confirm/prompt would freeze the page (and every following action): accept it and record it.
        pushLimited(tab.console, { level: 'dialog', text: `${params.type}: ${params.message}`, source: params.url, at: Date.now() }, MAX_CONSOLE);
        void this.connection?.send('Page.handleJavaScriptDialog', { accept: true, promptText: params.defaultPrompt || '' }, sessionId).catch(() => undefined);
        break;
      }
      case 'Page.frameStartedLoading': tab.loading = true; break;
      case 'Page.loadEventFired': tab.loading = false; break;
    }
  }

  /** Attaches to a tab once (console, network and page events start being recorded from then on). */
  private async session(targetId: string): Promise<string> {
    const connection = await this.connect();
    const tab = this.tabs.get(targetId);
    if (!tab) throw new Error('That tab no longer exists.');
    if (tab.sessionId) return tab.sessionId;
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true });
    tab.sessionId = sessionId;
    await Promise.all([
      connection.send('Page.enable', {}, sessionId),
      connection.send('Runtime.enable', {}, sessionId),
      connection.send('Network.enable', {}, sessionId),
      connection.send('Log.enable', {}, sessionId).catch(() => undefined),
      connection.send('Runtime.addBinding', { name: '__arzenoPick' }, sessionId)
    ]);
    if (!process.env.ARZENO_BROWSER_NO_FX) {
      // The "Arzeno controls this tab" frame: on the current page now, and on every page this tab loads later.
      await connection.send('Page.addScriptToEvaluateOnNewDocument', { source: FRAME_BOOT_SCRIPT }, sessionId).catch(() => undefined);
      await connection.send('Runtime.evaluate', { expression: FRAME_SCRIPT }, sessionId).catch(() => undefined);
    }
    return sessionId;
  }

  private async active(): Promise<{ tab: Tab; sessionId: string; connection: CdpConnection }> {
    const connection = await this.connect();
    if (!this.activeTargetId || !this.tabs.has(this.activeTargetId)) {
      const last = [...this.tabs.keys()].pop();
      if (last) await this.activate(last);
      else await this.newTab('about:blank');
    }
    const tab = this.tabs.get(this.activeTargetId!)!;
    return { tab, sessionId: await this.session(tab.targetId), connection };
  }

  private async activate(targetId: string): Promise<void> {
    const connection = await this.connect();
    this.activeTargetId = targetId;
    this.viewChanged();
    await connection.send('Target.activateTarget', { targetId }).catch(() => undefined);
    await this.session(targetId);
  }

  private async newTab(url: string): Promise<Tab> {
    const connection = await this.connect();
    const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank' });
    if (!this.tabs.has(targetId)) this.tabs.set(targetId, { targetId, url: 'about:blank', title: '', console: [], network: new Map() });
    await this.activate(targetId);
    if (url && url !== 'about:blank') await this.navigate(url);
    return this.tabs.get(targetId)!;
  }

  // ===== Actions =====

  async listTabs(): Promise<string> {
    await this.connect();
    const tabs = [...this.tabs.values()];
    return tabs.map((tab, index) => `${tab.targetId === this.activeTargetId ? '*' : ' '} [${index + 1}] ${tab.title || '(untitled)'} — ${tab.url}`).join('\n') || '(no tabs)';
  }

  async open(url: string, inNewTab: boolean): Promise<string> {
    const target = normalizeUrl(url);
    if (inNewTab) await this.newTab(target);
    else await this.navigate(target);
    await this.fx({ kind: 'info', label: `Arzeno opened ${target.replace(/^https?:\/\//, '')}` });
    return this.pageSummary();
  }

  /**
   * Animates an action in the page for the user watching (cursor, click pulse, frame, caption), then gives the
   * cursor a moment to arrive before the real input event. Never fails the action.
   */
  private async fx(effect: Parameters<typeof fxScript>[0], settleMs = 0): Promise<void> {
    if (process.env.ARZENO_BROWSER_NO_FX) return;
    await this.evaluate(fxScript(effect)).catch(() => undefined);
    if (settleMs > 0) await delay(settleMs);
  }

  async switchTab(index: number): Promise<string> {
    await this.connect();
    const tab = [...this.tabs.values()][index - 1];
    if (!tab) throw new Error(`There is no tab ${index}. Tabs:\n${await this.listTabs()}`);
    await this.activate(tab.targetId);
    const { connection, sessionId } = await this.active();
    await connection.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
    return this.pageSummary();
  }

  async closeTab(index?: number): Promise<string> {
    const connection = await this.connect();
    const tabs = [...this.tabs.values()];
    const tab = index ? tabs[index - 1] : tabs.find((item) => item.targetId === this.activeTargetId);
    if (!tab) throw new Error(`There is no tab ${index}.`);
    await connection.send('Target.closeTarget', { targetId: tab.targetId });
    this.tabs.delete(tab.targetId);
    if (this.activeTargetId === tab.targetId) {
      this.activeTargetId = undefined;
      const last = [...this.tabs.keys()].pop();
      if (last) await this.activate(last);
    }
    return `Closed the tab. Tabs now:\n${await this.listTabs()}`;
  }

  async history(direction: 'back' | 'forward' | 'reload'): Promise<string> {
    const { connection, sessionId } = await this.active();
    if (direction === 'reload') {
      await this.waitForLoad(() => connection.send('Page.reload', {}, sessionId));
    } else {
      const { currentIndex, entries } = await connection.send('Page.getNavigationHistory', {}, sessionId);
      const entry = entries?.[currentIndex + (direction === 'back' ? -1 : 1)];
      if (!entry) return `There is no page to go ${direction} to.`;
      await this.waitForLoad(() => connection.send('Page.navigateToHistoryEntry', { entryId: entry.id }, sessionId));
    }
    return this.pageSummary();
  }

  private async navigate(url: string): Promise<void> {
    const { connection, sessionId, tab } = await this.active();
    tab.console = [];
    tab.network.clear();
    const result = await this.waitForLoad(() => connection.send('Page.navigate', { url }, sessionId));
    if (result?.errorText) throw new Error(`Could not open ${url}: ${result.errorText}`);
  }

  /** Runs an action and waits for the page load it causes (if any), at most `timeoutMs`. */
  private async waitForLoad<T>(action: () => Promise<T>, timeoutMs = 20000): Promise<T> {
    const { tab } = await this.active();
    tab.loading = false;
    const result = await action();
    await delay(250);
    const deadline = Date.now() + timeoutMs;
    while (tab.loading && Date.now() < deadline) await delay(150);
    await delay(200);
    return result;
  }

  private async evaluate<T = any>(expression: string, awaitPromise = false, replMode = false): Promise<T> {
    const { connection, sessionId } = await this.active();
    const response = await connection.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true, ...(replMode ? { replMode: true } : {}) }, sessionId);
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'The script threw an error.');
    }
    return response.result?.value as T;
  }

  async snapshot(maxChars = 14000): Promise<string> {
    const page = await this.evaluate<{ title: string; url: string; text: string; truncated: boolean; scroll: { y: number; height: number; viewport: number } }>(snapshotScript(maxChars));
    const below = page.scroll.height - page.scroll.y - page.scroll.viewport;
    return [
      `Page: ${page.title || '(untitled)'}`,
      `URL: ${page.url}`,
      `Scroll: ${page.scroll.y}px of ${page.scroll.height}px${below > 50 ? ` (${below}px more below)` : ''}`,
      '',
      page.text || '(no visible text)',
      page.truncated ? '\n[The outline was cut off; scroll or use evaluate for the rest.]' : '',
      '',
      'Elements marked [N] can be used with click/type/select by ref=N.'
    ].join('\n');
  }

  async click(target: ElementTarget, options: { double?: boolean; button?: 'left' | 'right' } = {}): Promise<string> {
    const point = await this.locate(target);
    const { connection, sessionId } = await this.active();
    const button = options.button || 'left';
    const what = point.label ? `"${shorten(point.label, 40)}"` : point.tag;
    await this.fx({ kind: 'click', x: point.x, y: point.y, label: `${options.double ? 'Double-click' : button === 'right' ? 'Right-click' : 'Click'} ${what}` }, 320);
    await this.waitForLoad(async () => {
      await connection.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, sessionId);
      for (const clickCount of options.double ? [1, 2] : [1]) {
        await connection.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button, clickCount }, sessionId);
        await connection.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button, clickCount }, sessionId);
      }
    }, 10000);
    return `Clicked ${point.tag}${point.label ? ` "${point.label}"` : ''}.\n\n${await this.pageSummary()}`;
  }

  async type(target: ElementTarget | undefined, text: string, options: { clear?: boolean; submit?: boolean } = {}): Promise<string> {
    const { connection, sessionId } = await this.active();
    const typed = `Type "${shorten(text, 40)}"${options.submit ? ' ⏎' : ''}`;
    if (target) {
      const box = await this.locate(target);
      await this.fx({ kind: 'type', x: box.x, y: box.y, rect: box, label: typed }, 260);
      const focused = await this.evaluate<{ found: boolean; focused?: boolean }>(focusScript(target, Boolean(options.clear)));
      if (!focused?.found) throw new Error(`No element matches ${describeTarget(target)}. Take a snapshot to see the current elements.`);
    } else {
      await this.fx({ kind: 'type', label: typed });
    }
    await connection.send('Input.insertText', { text }, sessionId);
    if (options.submit) await this.waitForLoad(() => this.pressKey('Enter'), 10000);
    return `Typed ${text.length} character(s)${options.submit ? ' and pressed Enter' : ''}.${options.submit ? `\n\n${await this.pageSummary()}` : ''}`;
  }

  async press(key: string): Promise<string> {
    await this.fx({ kind: 'key', label: `Press ${key}` });
    await this.waitForLoad(() => this.pressKey(key), 5000);
    return `Pressed ${key}.`;
  }

  /** A key or combination: "Enter", "ctrl+a", "shift+Tab", "cmd+Enter" (cmd/meta = the Command or Windows key). */
  private async pressKey(combo: string): Promise<void> {
    const { connection, sessionId } = await this.active();
    const parts = combo.split('+').map((part) => part.trim()).filter(Boolean);
    const key = parts.pop() || combo;
    const flags: Record<string, number> = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, win: 4, shift: 8 };
    const modifiers = parts.reduce((total, part) => total | (flags[part.toLowerCase()] || 0), 0);
    const single = key.length === 1;
    const definition = KEYS[key.toLowerCase()] || { key, code: single ? (/\d/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`) : key, keyCode: single ? key.toUpperCase().charCodeAt(0) : 0, text: single ? key : undefined };
    const base = { key: definition.key, code: definition.code, windowsVirtualKeyCode: definition.keyCode, nativeVirtualKeyCode: definition.keyCode, modifiers };
    // With Ctrl/Alt/Meta held the key is a shortcut, not text to insert.
    const text = modifiers & 7 ? undefined : (modifiers & 8 && definition.text ? definition.text.toUpperCase() : definition.text);
    await connection.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text }, sessionId);
    await connection.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId);
  }

  // ===== Coordinates (read off a screenshot by models that see images) =====

  /** CSS pixels from screenshot pixels of the last screenshot of the visible page. */
  private async toCss(x: number, y: number): Promise<{ x: number; y: number }> {
    const { tab } = await this.active();
    const scale = tab.shotScale || 1;
    return { x: x / scale, y: y / scale };
  }

  async clickAt(x: number, y: number, options: { double?: boolean; button?: 'left' | 'right' } = {}): Promise<string> {
    const point = await this.toCss(x, y);
    const { connection, sessionId } = await this.active();
    const button = options.button || 'left';
    const hit = await this.evaluate<string>(`(() => { const el = document.elementFromPoint(${point.x}, ${point.y}); if (!el) return 'nothing'; const label = (el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 60); return el.tagName.toLowerCase() + (label ? ' "' + label + '"' : ''); })()`).catch(() => 'an element');
    await this.fx({ kind: 'click', x: point.x, y: point.y, label: `${options.double ? 'Double-click' : button === 'right' ? 'Right-click' : 'Click'} ${shorten(hit, 48)}` }, 320);
    await this.waitForLoad(async () => {
      await connection.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, sessionId);
      for (const clickCount of options.double ? [1, 2] : [1]) {
        await connection.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button, clickCount }, sessionId);
        await connection.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button, clickCount }, sessionId);
      }
    }, 10000);
    return `Clicked ${hit} at (${Math.round(x)}, ${Math.round(y)}).\n\n${await this.pageSummary()}`;
  }

  async hover(target: ElementTarget | undefined, x?: number, y?: number): Promise<string> {
    const point = target ? await this.locate(target) : await this.toCss(Number(x), Number(y));
    const { connection, sessionId } = await this.active();
    await this.fx({ kind: 'move', x: point.x, y: point.y, label: 'Hover' }, 300);
    await connection.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, sessionId);
    await delay(400);
    return `Hovering ${target ? describeTarget(target) : `(${x}, ${y})`}. Take a snapshot or screenshot to see what appeared.`;
  }

  async drag(from: { x: number; y: number }, to: { x: number; y: number }): Promise<string> {
    const start = await this.toCss(from.x, from.y);
    const end = await this.toCss(to.x, to.y);
    const { connection, sessionId } = await this.active();
    await this.fx({ kind: 'move', x: start.x, y: start.y, label: 'Drag' }, 300);
    await connection.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y }, sessionId);
    await connection.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', clickCount: 1 }, sessionId);
    await this.fx({ kind: 'move', x: end.x, y: end.y, label: '' });
    for (let step = 1; step <= 8; step++) {
      await connection.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x + ((end.x - start.x) * step) / 8, y: start.y + ((end.y - start.y) * step) / 8, button: 'left', buttons: 1 }, sessionId);
    }
    await connection.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', clickCount: 1 }, sessionId);
    await delay(300);
    return `Dragged from (${from.x}, ${from.y}) to (${to.x}, ${to.y}).`;
  }

  /** Mouse-wheel scroll at a point (scrolls the element under it, e.g. a list or a map, not only the page). */
  async scrollAt(x: number, y: number, direction: 'up' | 'down' | 'left' | 'right', amount = 400): Promise<string> {
    const point = await this.toCss(x, y);
    const { connection, sessionId } = await this.active();
    const deltaX = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
    const deltaY = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
    await this.fx({ kind: 'scroll', x: point.x, y: point.y, label: `Scroll ${direction}` }, 200);
    await connection.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX, deltaY }, sessionId);
    await delay(350);
    return `Scrolled ${direction} at (${x}, ${y}).`;
  }

  // ===== Reading =====

  /** Interactive elements whose label, placeholder, name or role match the words of a query, best first. */
  async find(query: string): Promise<string> {
    await this.evaluate(snapshotScript(200000)).catch(() => undefined);
    const matches = await this.evaluate<string[]>(findScript(query));
    return matches.length > 0
      ? `Elements matching "${query}":\n${matches.join('\n')}\n\nUse ref=N with click/type/select/hover.`
      : `No interactive element matches "${query}". Take a snapshot to see the page, or scroll: only the loaded page is searched.`;
  }

  /** The readable text of the page (its main content when it has one), for reading articles and docs. */
  async pageText(maxChars = 20000): Promise<string> {
    const page = await this.evaluate<{ title: string; url: string; text: string }>(`(() => { const root = document.querySelector('main, article, [role=main]') || document.body; return { title: document.title, url: location.href, text: root ? root.innerText : '' }; })()`);
    const text = page.text.replace(/\n{3,}/g, '\n\n').trim();
    return `Page: ${page.title || '(untitled)'}\nURL: ${page.url}\n\n${text.length > maxChars ? `${text.slice(0, maxChars)}\n[Text truncated]` : text || '(no text)'}`;
  }

  // ===== Viewport =====

  /** Emulates a phone, a tablet, or a custom size (responsive testing); "desktop" goes back to the window size. */
  async setViewport(preset: string | undefined, width?: number, height?: number): Promise<string> {
    const { connection, sessionId } = await this.active();
    const sizes: Record<string, { width: number; height: number; scale: number; mobile: boolean }> = {
      mobile: { width: 390, height: 844, scale: 3, mobile: true },
      tablet: { width: 820, height: 1180, scale: 2, mobile: true }
    };
    if ((preset || '').toLowerCase() === 'desktop' || (!preset && !width)) {
      await connection.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
      await connection.send('Emulation.setTouchEmulationEnabled', { enabled: false }, sessionId).catch(() => undefined);
      const { userAgent } = await connection.send('Browser.getVersion');
      await connection.send('Emulation.setUserAgentOverride', { userAgent: String(userAgent).replace('HeadlessChrome', 'Chrome') }, sessionId).catch(() => undefined);
      await this.history('reload');
      return 'Viewport back to the window size (desktop).';
    }
    const size = sizes[(preset || '').toLowerCase()] || { width: Number(width) || 1280, height: Number(height) || 800, scale: 1, mobile: false };
    await connection.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: size.scale, mobile: size.mobile }, sessionId);
    await connection.send('Emulation.setTouchEmulationEnabled', { enabled: size.mobile, maxTouchPoints: size.mobile ? 5 : 0 }, sessionId).catch(() => undefined);
    if (size.mobile) {
      await connection.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' }, sessionId).catch(() => undefined);
    }
    // Pages read the size and user agent while loading: reload so layout code runs for the new device.
    await this.history('reload');
    return `Viewport set to ${size.width}×${size.height}${size.mobile ? ` (${preset}, touch)` : ''}.`;
  }

  async select(target: ElementTarget, option: string): Promise<string> {
    const box = await this.locate(target).catch(() => undefined);
    if (box) await this.fx({ kind: 'type', x: box.x, y: box.y, rect: box, label: `Select "${shorten(option, 40)}"` }, 260);
    const result = await this.evaluate<{ found: boolean; error?: string; chosen?: string }>(selectOptionScript(target, option));
    if (!result?.found) throw new Error(`No element matches ${describeTarget(target)}.`);
    if (result.error) throw new Error(result.error);
    return `Selected "${result.chosen}".`;
  }

  async scroll(direction: 'up' | 'down', amount?: number, target?: ElementTarget): Promise<string> {
    if (target) {
      await this.locate(target);
      return `Scrolled ${describeTarget(target)} into view.`;
    }
    const distance = amount && amount > 0 ? amount : 0;
    await this.fx({ kind: 'scroll', label: `Scroll ${direction}` });
    const position = await this.evaluate<{ y: number; height: number; viewport: number }>(`(() => { window.scrollBy(0, ${direction === 'up' ? '-' : ''}(${distance} || innerHeight * 0.85)); return { y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight }; })()`);
    await delay(300);
    return `Scrolled ${direction}; now at ${position.y}px of ${position.height}px.`;
  }

  async waitFor(options: { text?: string; selector?: string; ms?: number }): Promise<string> {
    if (!options.text && !options.selector) {
      await delay(Math.min(Math.max(options.ms || 1000, 100), 30000));
      return `Waited ${options.ms || 1000} ms.`;
    }
    const deadline = Date.now() + Math.min(options.ms || 10000, 60000);
    const check = options.selector
      ? `Boolean(document.querySelector(${JSON.stringify(options.selector)}))`
      : `document.body ? document.body.innerText.toLowerCase().includes(${JSON.stringify(String(options.text).toLowerCase())}) : false`;
    while (Date.now() < deadline) {
      if (await this.evaluate<boolean>(check).catch(() => false)) return `Found ${options.selector ? `selector ${options.selector}` : `text "${options.text}"`}.`;
      await delay(250);
    }
    throw new Error(`Gave up waiting for ${options.selector ? `selector ${options.selector}` : `text "${options.text}"`}.`);
  }

  async runScript(expression: string): Promise<string> {
    // As in the DevTools console (REPL mode): a const or let declared by an earlier script can be declared again,
    // instead of failing with "Identifier 'x' has already been declared", and top-level await works.
    const value = await this.evaluate(expression, true, true);
    const text = value === undefined ? 'undefined' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    return text.length > 20000 ? `${text.slice(0, 20000)}\n[Result truncated]` : text;
  }

  /**
   * Screenshot of the visible page (optionally with the [N] refs drawn on the elements), the whole page, one element,
   * or a zoomed region of the last screenshot, as a JPEG data URL. Coordinates for clickAt & co. refer to the last
   * screenshot of the visible page.
   */
  async screenshot(options: { fullPage?: boolean; target?: ElementTarget; marks?: boolean; region?: number[] } = {}): Promise<{ dataUrl: string; description: string }> {
    // The model sees the page without Arzeno's frame and animations; the user sees them again right after.
    await this.evaluate(HIDE_FRAME_SCRIPT).catch(() => undefined);
    try {
      return await this.capture(options);
    } finally {
      if (!process.env.ARZENO_BROWSER_NO_FX) await this.evaluate(FRAME_SCRIPT).catch(() => undefined);
    }
  }

  private async capture(options: { fullPage?: boolean; target?: ElementTarget; marks?: boolean; region?: number[] }): Promise<{ dataUrl: string; description: string }> {
    const { connection, sessionId, tab } = await this.active();
    // The model sees the page as it is, without the animations shown to the user.
    await this.evaluate(CLEAR_FX_SCRIPT).catch(() => undefined);
    if (options.region && options.region.length === 4) {
      const [x0, y0, x1, y1] = options.region.map(Number);
      const start = await this.toCss(Math.min(x0, x1), Math.min(y0, y1));
      const end = await this.toCss(Math.max(x0, x1), Math.max(y0, y1));
      const metrics = await connection.send('Page.getLayoutMetrics', {}, sessionId);
      const clip = { x: start.x + (metrics.cssVisualViewport?.pageX || 0), y: start.y + (metrics.cssVisualViewport?.pageY || 0), width: Math.max(1, end.x - start.x), height: Math.max(1, end.y - start.y), scale: 2 };
      const { data } = await connection.send('Page.captureScreenshot', { format: 'jpeg', quality: 80, clip, captureBeyondViewport: true }, sessionId, 45000);
      return { dataUrl: `data:image/jpeg;base64,${data}`, description: `Zoomed screenshot of region (${x0}, ${y0})-(${x1}, ${y1}) — coordinates still refer to the previous full screenshot` };
    }
    if (!options.target && !options.fullPage) {
      let legend: string[] = [];
      if (options.marks) legend = await this.evaluate<string[]>(MARKS_SCRIPT).catch(() => []);
      try {
        const { data } = await connection.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, sessionId, 45000);
        const width = jpegSize(Buffer.from(data, 'base64'))?.width;
        const cssWidth = await this.evaluate<number>('innerWidth').catch(() => 0);
        tab.shotScale = width && cssWidth ? width / cssWidth : 1;
        const size = jpegSize(Buffer.from(data, 'base64'));
        const note = `${size ? `${size.width}×${size.height} px; ` : ''}click_at/hover/drag/scroll coordinates use this image's pixels`;
        return {
          dataUrl: `data:image/jpeg;base64,${data}`,
          description: `Screenshot of the visible page — ${tab.title || tab.url} (${note})${legend.length ? `\nMarked elements (use ref=N):\n${legend.join('\n')}` : ''}`
        };
      } finally {
        if (options.marks) await this.evaluate(UNMARK_SCRIPT).catch(() => undefined);
      }
    }
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (options.target) {
      const point = await this.locate(options.target);
      const metrics = await connection.send('Page.getLayoutMetrics', {}, sessionId);
      const scrollX = metrics.cssVisualViewport?.pageX || 0;
      const scrollY = metrics.cssVisualViewport?.pageY || 0;
      clip = { x: Math.max(0, point.left + scrollX - 8), y: Math.max(0, point.top + scrollY - 8), width: Math.max(1, point.width + 16), height: Math.max(1, point.height + 16), scale: 1 };
    } else if (options.fullPage) {
      const metrics = await connection.send('Page.getLayoutMetrics', {}, sessionId);
      const size = metrics.cssContentSize || metrics.contentSize;
      clip = { x: 0, y: 0, width: Math.min(size.width, 2000), height: Math.min(size.height, 8000), scale: 1 };
    }
    const { data } = await connection.send('Page.captureScreenshot', { format: 'jpeg', quality: 72, ...(clip ? { clip, captureBeyondViewport: true } : {}) }, sessionId, 45000);
    const what = options.target ? describeTarget(options.target) : options.fullPage ? 'the whole page' : 'the visible part of the page';
    return { dataUrl: `data:image/jpeg;base64,${data}`, description: `Screenshot of ${what} — ${tab.title || tab.url}` };
  }

  consoleLog(options: { level?: string; pattern?: string; clear?: boolean; limit?: number } = {}): string {
    const tab = this.activeTargetId ? this.tabs.get(this.activeTargetId) : undefined;
    if (!tab) return 'No tab is open.';
    const levels = options.level === 'error' ? ['error', 'exception', 'dialog'] : options.level === 'warn' ? ['error', 'exception', 'warn', 'dialog'] : undefined;
    const pattern = options.pattern?.toLowerCase();
    const entries = tab.console
      .filter((entry) => !levels || levels.includes(entry.level))
      .filter((entry) => !pattern || entry.text.toLowerCase().includes(pattern))
      .slice(-(options.limit || 80));
    if (options.clear) tab.console = [];
    if (entries.length === 0) return `No console messages${levels ? ` at level ${options.level}` : ''} since the page was opened (only messages after the agent attached are recorded; reload to capture start-up errors).`;
    return entries.map((entry) => `[${entry.level}] ${entry.text}${entry.source ? `  (${entry.source})` : ''}`).join('\n');
  }

  networkLog(options: { failedOnly?: boolean; filter?: string; limit?: number } = {}): string {
    const tab = this.activeTargetId ? this.tabs.get(this.activeTargetId) : undefined;
    if (!tab) return 'No tab is open.';
    const entries = [...tab.network.values()]
      .filter((entry) => !options.failedOnly || entry.failed || (entry.status || 0) >= 400)
      .filter((entry) => !options.filter || entry.url.toLowerCase().includes(options.filter.toLowerCase()))
      .slice(-(options.limit || 60));
    if (entries.length === 0) return options.failedOnly ? 'No failed requests.' : 'No requests recorded (reload the page to capture them).';
    return entries.map((entry) => `${entry.id}  ${entry.method} ${entry.status ?? (entry.failed ? 'ERR' : '...')} ${entry.type || ''} ${entry.url.length > 200 ? `${entry.url.slice(0, 200)}…` : entry.url}${entry.failed ? `  [${entry.failed}]` : ''}`).join('\n')
      + '\n\n(Use action response_body with request_id to read a response.)';
  }

  async responseBody(requestId: string): Promise<string> {
    const { connection, sessionId } = await this.active();
    const { body, base64Encoded } = await connection.send('Network.getResponseBody', { requestId }, sessionId);
    if (base64Encoded) return `(binary response, ${Math.round((body.length * 3) / 4 / 1024)} KB)`;
    return body.length > 30000 ? `${body.slice(0, 30000)}\n[Response truncated]` : body;
  }

  /**
   * Lets the user click an element in the browser window; resolves with what it is and a screenshot of it, or
   * undefined when they press Escape, close the window, or wait too long.
   */
  async pickElement(timeoutMs = 5 * 60 * 1000): Promise<PickedElement | undefined> {
    const { connection, sessionId } = await this.active();
    await connection.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
    // Every open tab gets the picker, so the user can pick in whichever tab they are looking at.
    const sessions: string[] = [];
    for (const tab of this.tabs.values()) {
      if (/^(chrome|edge|about|devtools):/i.test(tab.url) && tab.targetId !== this.activeTargetId) continue;
      const tabSession = await this.session(tab.targetId).catch(() => undefined);
      if (tabSession) sessions.push(tabSession);
    }
    const payload = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => { this.pickWaiters.delete(done); resolve(JSON.stringify({ cancelled: true })); }, timeoutMs);
      const done = (value: string, fromSession?: string) => { clearTimeout(timer); this.lastPickSession = fromSession; resolve(value); };
      this.pickWaiters.add(done);
      for (const tabSession of sessions) void connection.send('Runtime.evaluate', { expression: PICKER_SCRIPT }, tabSession).catch(() => undefined);
    });
    for (const tabSession of sessions) void connection.send('Runtime.evaluate', { expression: STOP_PICKER_SCRIPT }, tabSession).catch(() => undefined);
    const picked = JSON.parse(payload);
    if (picked.cancelled) return undefined;
    // The tab the user clicked in becomes the active one.
    const clicked = [...this.tabs.values()].find((tab) => tab.sessionId && tab.sessionId === this.lastPickSession);
    if (clicked) this.activeTargetId = clicked.targetId;
    try {
      const shot = await this.screenshot({ target: { selector: picked.selector } });
      picked.screenshot = shot.dataUrl;
    } catch { /* the element may have gone; the description is still useful */ }
    return picked as PickedElement;
  }

  /** Stops an element pick in progress (the chat's Cancel button). */
  cancelPick(): void {
    for (const waiter of this.pickWaiters) waiter(JSON.stringify({ cancelled: true }));
    this.pickWaiters.clear();
  }

  /** Opens the browser window (starting it if needed), optionally on a URL, and brings it to the front. */
  async show(url?: string): Promise<string> {
    if (url?.trim()) await this.navigate(normalizeUrl(url));
    const { connection, sessionId, tab } = await this.active();
    await connection.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
    return tab.url;
  }

  /** URL of the tab the agent and the picker use. */
  async activeUrl(): Promise<string> {
    const { tab } = await this.active();
    return tab.url;
  }

  // ===== Live view (the web app's Browser page streams the active tab and sends the user's input) =====

  private readonly viewListeners = new Set<() => void>();

  /** Called when the tabs or the active tab change, or the browser closes. */
  onViewChange(listener: () => void): () => void {
    this.viewListeners.add(listener);
    return () => this.viewListeners.delete(listener);
  }

  private viewChanged(): void {
    for (const listener of this.viewListeners) {
      try { listener(); } catch { /* a listener must not break the browser */ }
    }
  }

  /** The tabs as the live view shows them (no browser started: none). */
  viewState(): { open: boolean; tabs: Array<{ id: string; title: string; url: string; active: boolean }> } {
    return {
      open: this.isOpen(),
      tabs: [...this.tabs.values()].map((tab) => ({ id: tab.targetId, title: tab.title, url: tab.url, active: tab.targetId === this.activeTargetId }))
    };
  }

  /** The connection and the session of the active tab, starting the browser when needed. */
  async liveTarget(): Promise<{ connection: CdpConnection; sessionId: string; targetId: string }> {
    const { connection, sessionId, tab } = await this.active();
    return { connection, sessionId, targetId: tab.targetId };
  }

  /** The user picked a tab in the live view. */
  async focusTab(targetId: string): Promise<void> {
    if (!this.tabs.has(targetId)) throw new Error('That tab no longer exists.');
    await this.activate(targetId);
    const { connection, sessionId } = await this.active();
    await connection.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
  }

  /** The user typed an address in the live view (no "Arzeno opened…" animation: the user did it). */
  async goTo(url: string, inNewTab = false): Promise<void> {
    if (inNewTab) await this.newTab(normalizeUrl(url || 'about:blank'));
    else await this.navigate(normalizeUrl(url));
  }

  async close(): Promise<void> {
    if (!this.connection) return;
    await this.connection.send('Browser.close').catch(() => undefined);
    this.connection.close();
  }

  // ===== Helpers =====

  private async locate(target: ElementTarget): Promise<{ x: number; y: number; width: number; height: number; left: number; top: number; tag: string; label: string }> {
    const point = await this.evaluate<any>(locateScript(target));
    if (!point?.found) throw new Error(`No element matches ${describeTarget(target)}. Take a snapshot to see the current elements and their refs.`);
    if (point.width === 0 && point.height === 0) throw new Error(`The element ${describeTarget(target)} is not visible.`);
    return point;
  }

  private async pageSummary(): Promise<string> {
    const { tab } = await this.active();
    const errors = tab.console.filter((entry) => entry.level === 'error' || entry.level === 'exception').length;
    const failed = [...tab.network.values()].filter((entry) => entry.failed || (entry.status || 0) >= 400).length;
    const notes = [errors ? `${errors} console error(s)` : '', failed ? `${failed} failed request(s)` : ''].filter(Boolean).join(', ');
    const outline = await this.snapshot(6000).catch((error) => `(Could not read the page: ${error.message})`);
    return `${notes ? `Note: ${notes} — see action console / network.\n` : ''}${outline}`;
  }
}

export type ElementTarget = { ref?: number; selector?: string; text?: string };

function describeTarget(target: ElementTarget): string {
  return target.ref ? `ref ${target.ref}` : target.selector ? `selector ${target.selector}` : `text "${target.text}"`;
}

function normalizeUrl(url: string): string {
  const trimmed = url.trim();
  if (/^(https?|file|about|data|chrome|edge):/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)) return `http://${trimmed}`;
  return `https://${trimmed}`;
}

function shorten(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Width and height of a JPEG, from its start-of-frame segment. */
export function jpegSize(data: Buffer): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) return undefined;
    const marker = data[offset + 1];
    const length = data.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return undefined;
}

function pushLimited<T>(list: T[], item: T, max: number): void {
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' }
};

/**
 * Extra browser flags from ARZENO_BROWSER_ARGS (the server's container: --no-sandbox, --disable-dev-shm-usage...).
 * Only --flags are taken, so the variable cannot add a page to open.
 */
export function extraBrowserArgs(value = process.env.ARZENO_BROWSER_ARGS): string[] {
  return (value || '').split(/\s+/).filter((arg) => /^--[a-z0-9][\w.-]*(?:=\S*)?$/i.test(arg));
}

/**
 * Chromium (Linux, macOS) locks its profile with a SingletonLock link to "<host>-<pid>". A browser that was killed
 * (an app or container that stopped abruptly) leaves it behind, and the next start refuses the profile as "in use by
 * another computer": a new container always has another host name. The lock is removed when it names another host,
 * or a process of this host that no longer runs. No live browser is touched: the DevTools port was checked first.
 */
export function clearStaleProfileLock(profileDir: string, hostname = os.hostname(), isRunning: (pid: number) => boolean = processRunning): boolean {
  let owner: string;
  try {
    owner = fs.readlinkSync(path.join(profileDir, 'SingletonLock'));
  } catch {
    return false; // no lock (or Windows, which locks another way)
  }
  const match = owner.match(/^(.*)-(\d+)$/);
  if (!match) return false;
  const [, host, pid] = match;
  if (host === hostname && isRunning(Number(pid))) return false;
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fs.unlinkSync(path.join(profileDir, name)); } catch { /* already gone */ }
  }
  return true;
}

function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

/** The process-wide browser (shared by every conversation and sub-agent). */
let shared: BrowserSession | undefined;
export function getBrowser(): BrowserSession {
  if (!shared) shared = new BrowserSession();
  return shared;
}

export async function closeBrowser(): Promise<void> {
  if (shared) await shared.close();
}
