import { describe, expect, it } from 'vitest';
import { BrowserStream, LiveBrowser } from '../../src/server/BrowserStream';

/** A CDP connection that records commands and lets the test emit events. */
function fakeConnection() {
  const calls: Array<{ method: string; params: any; sessionId?: string }> = [];
  const listeners = new Set<(method: string, params: any, sessionId?: string) => void>();
  return {
    calls,
    closed: false,
    send: (method: string, params: any = {}, sessionId?: string) => { calls.push({ method, params, sessionId }); return Promise.resolve({}); },
    on: (listener: (method: string, params: any, sessionId?: string) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    emit: (method: string, params: any, sessionId?: string) => { for (const listener of listeners) listener(method, params, sessionId); },
    listenerCount: () => listeners.size
  };
}

function fakeBrowser(connection: ReturnType<typeof fakeConnection>) {
  let active = 'tab-1';
  const viewListeners = new Set<() => void>();
  const browser: LiveBrowser & { switchTo(id: string): void; navigations: string[] } = {
    navigations: [],
    isOpen: () => true,
    viewState: () => ({ open: true, tabs: [{ id: 'tab-1', title: 'One', url: 'http://localhost:5173/', active: active === 'tab-1' }, { id: 'tab-2', title: 'Two', url: 'about:blank', active: active === 'tab-2' }] }),
    liveTarget: async () => ({ connection: connection as any, sessionId: `session-${active}`, targetId: active }),
    onViewChange: (listener) => { viewListeners.add(listener); return () => viewListeners.delete(listener); },
    focusTab: async (id) => { browser.switchTo(id); },
    goTo: async (url) => { browser.navigations.push(url); },
    history: async (direction) => { browser.navigations.push(direction); return ''; },
    switchTo: (id) => { active = id; for (const listener of viewListeners) listener(); }
  };
  return browser;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('live browser stream', () => {
  it('streams the active tab to watchers, acknowledging every frame, and stops with the last watcher', async () => {
    const connection = fakeConnection();
    const stream = new BrowserStream(() => fakeBrowser(connection));
    const received: any[] = [];
    const watcher = { send: (message: any) => received.push(message) };
    await stream.watch(watcher, true);
    expect(connection.calls.find((call) => call.method === 'Page.startScreencast')).toMatchObject({ sessionId: 'session-tab-1', params: { format: 'jpeg' } });
    expect(received.at(-1)).toMatchObject({ type: 'browser-state', open: true });

    connection.emit('Page.screencastFrame', { data: 'AAAA', sessionId: 7, metadata: { deviceWidth: 1280, deviceHeight: 900 } }, 'session-tab-1');
    connection.emit('Page.screencastFrame', { data: 'BBBB', sessionId: 8, metadata: {} }, 'session-other');
    expect(received.filter((message) => message.type === 'browser-frame')).toEqual([{ type: 'browser-frame', data: 'AAAA', width: 1280, height: 900 }]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(connection.calls.filter((call) => call.method === 'Page.screencastFrameAck').map((call) => call.params.sessionId)).toEqual([7]);

    await stream.watch(watcher, false);
    expect(connection.calls.at(-1)).toMatchObject({ method: 'Page.stopScreencast', sessionId: 'session-tab-1' });
    expect(connection.listenerCount()).toBe(0);
  });

  it('shows a tab that starts watching the last frame at once (a still page sends no new one)', async () => {
    const connection = fakeConnection();
    const stream = new BrowserStream(() => fakeBrowser(connection));
    await stream.watch({ send: () => undefined }, true);
    connection.emit('Page.screencastFrame', { data: 'STILL', sessionId: 1, metadata: { deviceWidth: 800, deviceHeight: 600 } }, 'session-tab-1');
    const late: any[] = [];
    await stream.watch({ send: (message: any) => late.push(message) }, true);
    expect(late.find((message) => message.type === 'browser-frame')).toEqual({ type: 'browser-frame', data: 'STILL', width: 800, height: 600 });
  });

  it('spaces the acknowledgements out, so the frame rate stays low', async () => {
    const connection = fakeConnection();
    const stream = new BrowserStream(() => fakeBrowser(connection));
    await stream.watch({ send: () => undefined }, true);
    connection.emit('Page.screencastFrame', { data: 'A', sessionId: 1, metadata: {} }, 'session-tab-1');
    connection.emit('Page.screencastFrame', { data: 'B', sessionId: 2, metadata: {} }, 'session-tab-1');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const early = connection.calls.filter((call) => call.method === 'Page.screencastFrameAck').length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const later = connection.calls.filter((call) => call.method === 'Page.screencastFrameAck').length;
    expect(early).toBeLessThanOrEqual(1);
    expect(later).toBe(2);
  });

  it('skips frames for a tab whose socket is backed up', async () => {
    const connection = fakeConnection();
    const stream = new BrowserStream(() => fakeBrowser(connection));
    const fast: any[] = [];
    const slow: any[] = [];
    await stream.watch({ send: (message: any) => fast.push(message) }, true);
    await stream.watch({ send: (message: any) => slow.push(message), backlog: () => 10 * 1024 * 1024 }, true);
    connection.emit('Page.screencastFrame', { data: 'AAAA', sessionId: 1, metadata: {} }, 'session-tab-1');
    expect(fast.some((message) => message.type === 'browser-frame')).toBe(true);
    expect(slow.some((message) => message.type === 'browser-frame')).toBe(false);
  });

  it('turns the user\'s input into CDP input events on the streamed tab', async () => {
    const connection = fakeConnection();
    const stream = new BrowserStream(() => fakeBrowser(connection));
    await stream.watch({ send: () => undefined }, true);
    await stream.input({ kind: 'mouse', type: 'mousePressed', x: 100.6, y: 50.2, button: 'left', clickCount: 1 });
    await stream.input({ kind: 'mouse', type: 'mouseWheel', x: 10, y: 10, deltaY: 120 });
    await stream.input({ kind: 'key', type: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13 });
    await stream.input({ kind: 'key', type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 });
    await stream.input({ kind: 'text', text: 'hello' });
    await stream.input({ kind: 'mouse', type: 'evil' as any, x: 1, y: 1 });
    const input = connection.calls.filter((call) => call.method.startsWith('Input.'));
    expect(input.map((call) => [call.method, call.params.type, call.sessionId])).toEqual([
      ['Input.dispatchMouseEvent', 'mousePressed', 'session-tab-1'],
      ['Input.dispatchMouseEvent', 'mouseWheel', 'session-tab-1'],
      ['Input.dispatchKeyEvent', 'keyDown', 'session-tab-1'],
      ['Input.dispatchKeyEvent', 'rawKeyDown', 'session-tab-1'],
      ['Input.insertText', undefined, 'session-tab-1']
    ]);
    expect(input[0].params).toMatchObject({ x: 101, y: 50, button: 'left', buttons: 1, clickCount: 1 });
    expect(input[1].params).toMatchObject({ deltaY: 120 });
    expect(input[2].params).toMatchObject({ key: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    expect(input[4].params).toEqual({ text: 'hello' });
  });

  it('follows the agent to another tab, and navigates for the user', async () => {
    const connection = fakeConnection();
    const browser = fakeBrowser(connection);
    const stream = new BrowserStream(() => browser);
    await stream.watch({ send: () => undefined }, true);
    browser.switchTo('tab-2');
    await tick();
    await tick();
    const casts = connection.calls.filter((call) => call.method === 'Page.startScreencast' || call.method === 'Page.stopScreencast');
    expect(casts.map((call) => `${call.method}@${call.sessionId}`)).toEqual(['Page.startScreencast@session-tab-1', 'Page.stopScreencast@session-tab-1', 'Page.startScreencast@session-tab-2']);
    await stream.navigate('go', 'localhost:5173');
    await stream.navigate('back');
    expect(browser.navigations).toEqual(['localhost:5173', 'back']);
  });
});
