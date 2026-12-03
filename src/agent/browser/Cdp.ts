import WebSocket from 'ws';

/**
 * Minimal Chrome DevTools Protocol client over one browser-level WebSocket. Pages are reached through flattened
 * sessions (Target.attachToTarget with flatten), so every command and event carries the sessionId of its tab.
 */
export class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; method: string }>();
  private readonly listeners = new Set<(method: string, params: any, sessionId?: string) => void>();
  private closedListeners = new Set<() => void>();
  closed = false;

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      let message: any;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (typeof message.id === 'number') {
        const waiting = this.pending.get(message.id);
        if (!waiting) return;
        this.pending.delete(message.id);
        if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message || 'failed'}`));
        else waiting.resolve(message.result || {});
      } else if (message.method) {
        for (const listener of this.listeners) {
          try { listener(message.method, message.params || {}, message.sessionId); } catch { /* a listener must not break the others */ }
        }
      }
    });
    socket.on('close', () => this.markClosed());
    socket.on('error', () => this.markClosed());
  }

  static connect(url: string, timeoutMs = 8000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      // perMessageDeflate off and a large payload limit: screenshots are several MB of base64.
      const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
      const timer = setTimeout(() => { socket.terminate(); reject(new Error('Timed out connecting to the browser.')); }, timeoutMs);
      socket.once('open', () => { clearTimeout(timer); resolve(new CdpConnection(socket)); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The browser connection is closed.'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  on(listener: (method: string, params: any, sessionId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): void {
    this.closedListeners.add(listener);
  }

  close(): void {
    try { this.socket.close(); } catch { /* already closed */ }
    this.markClosed();
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of this.pending.values()) waiting.reject(new Error('The browser was closed.'));
    this.pending.clear();
    for (const listener of this.closedListeners) listener();
  }
}
