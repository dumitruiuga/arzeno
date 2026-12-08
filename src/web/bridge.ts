import { refreshSession } from './api';
import type { ServerToUi, UiToServer } from '../server/protocol';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'failed';

export interface BridgeHandlers {
  /** A chat message for the shared UI (App listens for window "message" events, as in VS Code and the desktop app). */
  onChat(message: unknown): void;
  onServer(message: ServerToUi): void;
  onState(state: ConnectionState): void;
  /** The session ended and could not be renewed. */
  onSignedOut(): void;
  /** The WebSocket could not connect after several attempts (proxy, origin, network). */
  onFailed?(): void;
}

const MAX_QUEUED = 200;

/**
 * The page's WebSocket to the server, for one project. It reconnects by itself (a phone that slept, a server
 * restart), renews the session when the server closes with 4401, and sends "webview-ready" after every reconnect so
 * the controller sends the whole state again. Messages written while disconnected wait in a short queue.
 */
export class Bridge {
  private socket?: WebSocket;
  private queue: string[] = [];
  private attempts = 0;
  private stopped = false;
  private opened = false;
  private wakeListening = false;
  private retryTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly project: string, private readonly handlers: BridgeHandlers) {}

  start(): void {
    this.attempts = 0;
    this.connect();
    // A phone or laptop that woke up, or a network that came back: try now instead of waiting out the backoff.
    if (!this.wakeListening) {
      this.wakeListening = true;
      const retryNow = () => {
        if (this.stopped || this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) return;
        this.attempts = 0;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.connect();
      };
      window.addEventListener('online', retryNow);
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') retryNow(); });
    }
  }

  stop(): void {
    this.stopped = true;
    this.socket?.close(1000, 'Page closed');
  }

  sendChat(message: unknown): void {
    this.sendFrame(JSON.stringify({ ch: 'chat', msg: message }));
  }

  sendServer(message: UiToServer): void {
    this.sendFrame(JSON.stringify({ ch: 'srv', msg: message }));
  }

  private sendFrame(frame: string): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(frame);
    else if (this.queue.length < MAX_QUEUED) this.queue.push(frame);
  }

  private connect(): void {
    if (this.stopped) return;
    this.handlers.onState(this.attempts === 0 && !this.opened ? 'connecting' : 'reconnecting');
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${scheme}//${location.host}/ws?project=${encodeURIComponent(this.project)}`);
    this.socket = socket;
    let openedThisTime = false;
    socket.onopen = () => {
      openedThisTime = true;
      this.attempts = 0;
      const reconnect = this.opened;
      this.opened = true;
      this.handlers.onState('open');
      if (reconnect) socket.send(JSON.stringify({ ch: 'chat', msg: { type: 'webview-ready' } }));
      const pending = this.queue;
      this.queue = [];
      for (const frame of pending) socket.send(frame);
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let frame: any;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame?.ch === 'chat') this.handlers.onChat(frame.msg);
      else if (frame?.ch === 'srv') this.handlers.onServer(frame.msg);
    };
    socket.onclose = async (event) => {
      if (this.stopped || this.socket !== socket) return;
      // 4401: the session ended (sign-out, expiry). A refused handshake looks like 1006 before any open.
      if (event.code === 4401 || !openedThisTime) {
        if (await refreshSession() === 'denied') {
          this.stopped = true;
          this.handlers.onSignedOut();
          return;
        }
      }
      this.attempts++;
      // Never connected after several attempts: that is a proxy, origin or network problem, so say so. Once it has
      // connected before, a drop is a server restart or a sleeping device: keep retrying (with a ceiling on the wait).
      if (!this.opened && this.attempts >= 8) {
        this.handlers.onState('failed');
        this.handlers.onFailed?.();
        return;
      }
      this.handlers.onState('reconnecting');
      this.retryTimer = setTimeout(() => this.connect(), Math.min(15_000, 500 * 2 ** Math.min(this.attempts, 5)));
    };
  }
}
