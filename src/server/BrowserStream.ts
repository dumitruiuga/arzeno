import type { CdpConnection } from '../agent/browser/Cdp';
import type { BrowserInput, ServerToUi } from './protocol';

/** The part of the agent's BrowserSession the live view needs (tests give a fake). */
export interface LiveBrowser {
  isOpen(): boolean;
  viewState(): { open: boolean; tabs: Array<{ id: string; title: string; url: string; active: boolean }> };
  liveTarget(): Promise<{ connection: CdpConnection; sessionId: string; targetId: string }>;
  onViewChange(listener: () => void): () => void;
  focusTab(targetId: string): Promise<void>;
  goTo(url: string, inNewTab?: boolean): Promise<void>;
  history(direction: 'back' | 'forward' | 'reload'): Promise<string>;
  /** The user did something in the live view: an idle headless browser is closed after a while, watched or not. */
  touch?(): void;
}

export interface Watcher {
  send(message: ServerToUi): void;
  /** Bytes still waiting to be sent: a slow tab skips frames instead of piling them up. */
  backlog?(): number;
}

const MAX_BACKLOG = 2 * 1024 * 1024;
/** At most about 12 frames a second: the acknowledgement that lets Chromium send the next frame waits this long. */
const FRAME_INTERVAL_MS = 80;
const MOUSE_TYPES = new Set(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']);
const BUTTONS = new Set(['none', 'left', 'middle', 'right']);

/**
 * The agent's browser, live in the page: while at least one tab watches, the active browser tab is streamed with
 * CDP Page.startScreencast (JPEG frames, sent as they change, acknowledged one by one so the browser never runs
 * ahead), and the user's mouse, keyboard and navigation go back to that tab. The agent keeps using the same
 * browser, so the user sees its clicks and typing as they happen, and can take over (sign in, pick an element).
 */
export class BrowserStream {
  private readonly watchers = new Set<Watcher>();
  private streaming?: { connection: CdpConnection; sessionId: string; targetId: string; unsubscribe: () => void };
  private starting?: Promise<void>;
  private unsubscribeView?: () => void;
  private lastError?: string;
  /** The newest frame, for a tab that starts watching while nothing on the page moves (no new frame would come). */
  private lastFrame?: Extract<ServerToUi, { type: 'browser-frame' }>;
  private lastAck = 0;
  private viewportMode: 'desktop' | 'phone' = 'desktop';

  constructor(private readonly browser: () => LiveBrowser) {}

  watching(): number {
    return this.watchers.size;
  }

  async watch(watcher: Watcher, on: boolean): Promise<void> {
    if (!on) {
      this.watchers.delete(watcher);
      if (this.watchers.size === 0) await this.stop();
      return;
    }
    this.watchers.add(watcher);
    if (!this.unsubscribeView) this.unsubscribeView = this.browser().onViewChange(() => void this.follow());
    this.sendState();
    if (this.lastFrame && this.streaming) watcher.send(this.lastFrame);
    await this.ensureStreaming();
  }

  /** Starts the browser if needed and streams its active tab. */
  private ensureStreaming(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = (async () => {
      try {
        const target = await this.browser().liveTarget();
        if (this.streaming?.sessionId === target.sessionId && !target.connection.closed) return;
        await this.stopScreencast();
        if (this.watchers.size === 0) return;
        const unsubscribe = target.connection.on((method, params, sessionId) => {
          if (method === 'Page.screencastFrame' && sessionId === target.sessionId) this.frame(target.connection, sessionId, params);
        });
        this.streaming = { ...target, unsubscribe };
        if (this.viewportMode === 'phone') await this.applyViewport(target.connection, target.sessionId);
        await target.connection.send('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: 1600, maxHeight: 1200, everyNthFrame: 1 }, target.sessionId);
        this.lastError = undefined;
      } catch (error: any) {
        this.lastError = error?.message || String(error);
      } finally {
        this.starting = undefined;
        this.sendState();
      }
    })();
    return this.starting;
  }

  private async applyViewport(connection: CdpConnection, sessionId: string): Promise<void> {
    if (this.viewportMode === 'phone') {
      await connection.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId).catch(() => undefined);
      await connection.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId).catch(() => undefined);
    } else {
      await connection.send('Emulation.clearDeviceMetricsOverride', {}, sessionId).catch(() => undefined);
      await connection.send('Emulation.setTouchEmulationEnabled', { enabled: false }, sessionId).catch(() => undefined);
    }
  }

  /** Phone mode shows (and lets the agent test) pages at a 390x844 touch screen; desktop mode restores the window size. */
  async setViewport(mode: 'desktop' | 'phone'): Promise<void> {
    this.viewportMode = mode;
    const target = this.streaming;
    if (target && !target.connection.closed) await this.applyViewport(target.connection, target.sessionId);
  }

  /** The agent or the user switched, opened or closed a tab: stream the new active one. */
  private async follow(): Promise<void> {
    if (this.watchers.size === 0) return;
    const state = this.browser().viewState();
    const active = state.tabs.find((tab) => tab.active);
    this.sendState();
    if (!state.open) {
      await this.stopScreencast();
      return;
    }
    if (active && active.id !== this.streaming?.targetId) await this.ensureStreaming();
  }

  private frame(connection: CdpConnection, sessionId: string, params: any): void {
    // Chromium sends the next frame only after this acknowledgement: spacing them out caps the frame rate (an
    // animated page would otherwise send ~60 a second, several MB/s), and it is produced while this one travels.
    const wait = Math.max(0, this.lastAck + FRAME_INTERVAL_MS - Date.now());
    this.lastAck = Date.now() + wait;
    setTimeout(() => void connection.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => undefined), wait);
    const metadata = params.metadata || {};
    const message: Extract<ServerToUi, { type: 'browser-frame' }> = { type: 'browser-frame', data: String(params.data || ''), width: Number(metadata.deviceWidth) || 0, height: Number(metadata.deviceHeight) || 0 };
    this.lastFrame = message;
    for (const watcher of this.watchers) {
      if ((watcher.backlog?.() || 0) > MAX_BACKLOG) continue;
      watcher.send(message);
    }
  }

  private sendState(): void {
    const state = this.browser().viewState();
    const message: ServerToUi = { type: 'browser-state', open: state.open, starting: Boolean(this.starting), error: this.lastError, tabs: state.tabs };
    for (const watcher of this.watchers) watcher.send(message);
  }

  private async stopScreencast(): Promise<void> {
    const current = this.streaming;
    this.streaming = undefined;
    this.lastFrame = undefined;
    if (!current) return;
    current.unsubscribe();
    await current.connection.send('Page.stopScreencast', {}, current.sessionId).catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.unsubscribeView?.();
    this.unsubscribeView = undefined;
    await this.stopScreencast();
  }

  // ===== The user's input =====

  async input(event: BrowserInput): Promise<void> {
    const target = this.streaming;
    if (!target || target.connection.closed) {
      // Closed for being idle while the page stayed open: a click brings it back.
      if (event.kind === 'mouse' && event.type === 'mousePressed' && this.watchers.size > 0) await this.ensureStreaming();
      return;
    }
    this.browser().touch?.();
    const send = (method: string, params: Record<string, unknown>) => target.connection.send(method, params, target.sessionId).catch(() => undefined);
    const modifiers = event.kind === 'text' ? 0 : clamp(event.modifiers, 0, 15);
    if (event.kind === 'mouse') {
      if (!MOUSE_TYPES.has(event.type)) return;
      await send('Input.dispatchMouseEvent', {
        type: event.type,
        x: clamp(event.x, -10, 20000),
        y: clamp(event.y, -10, 20000),
        button: BUTTONS.has(event.button || '') ? event.button : 'none',
        buttons: event.type === 'mousePressed' || (event.type === 'mouseMoved' && event.button && event.button !== 'none') ? 1 : 0,
        clickCount: clamp(event.clickCount, 0, 3),
        deltaX: clamp(event.deltaX, -10000, 10000),
        deltaY: clamp(event.deltaY, -10000, 10000),
        modifiers
      });
    } else if (event.kind === 'key') {
      if (event.type !== 'keyDown' && event.type !== 'keyUp') return;
      const key = String(event.key || '').slice(0, 32);
      const keyCode = clamp(event.keyCode, 0, 255);
      // Enter needs its text on keyDown to submit forms and add new lines.
      const text = event.type === 'keyDown' && key === 'Enter' ? '\r' : undefined;
      await send('Input.dispatchKeyEvent', {
        type: event.type === 'keyDown' ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
        key,
        code: String(event.code || '').slice(0, 32),
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
        modifiers,
        ...(text ? { text, unmodifiedText: text } : {})
      });
    } else if (event.kind === 'text') {
      const text = String(event.text || '').slice(0, 10_000);
      if (text) await send('Input.insertText', { text });
    }
  }

  async navigate(action: 'go' | 'back' | 'forward' | 'reload' | 'new-tab', url?: string): Promise<void> {
    const browser = this.browser();
    try {
      if (action === 'go' && url) await browser.goTo(url);
      else if (action === 'new-tab') await browser.goTo(url || 'about:blank', true);
      else if (action === 'back' || action === 'forward' || action === 'reload') await browser.history(action);
      this.lastError = undefined;
    } catch (error: any) {
      this.lastError = error?.message || String(error);
    }
    await this.ensureStreaming();
  }

  async focusTab(id: string): Promise<void> {
    try {
      await this.browser().focusTab(id);
    } catch (error: any) {
      this.lastError = error?.message || String(error);
    }
    await this.ensureStreaming();
  }
}

function clamp(value: unknown, min: number, max: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.round(number))) : 0;
}
