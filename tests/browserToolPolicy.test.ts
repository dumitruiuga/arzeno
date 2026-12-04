import { describe, expect, it } from 'vitest';
import { browserActionHost, browserActionKind, describeBrowserCall, reservedPortOf, runBrowserAction } from '../src/agent/browser/BrowserTool';
import { buildSystemPrompt } from '../src/agent/arzeno/ArzenoSystemPrompt';
import { jpegSize } from '../src/agent/browser/BrowserSession';

describe('browser tool approvals', () => {
  it('asks for a batch with the approval of its strongest step', () => {
    expect(browserActionKind({ action: 'batch', steps: [{ action: 'snapshot' }, { action: 'console' }] })).toBe('read');
    expect(browserActionKind({ action: 'batch', steps: [{ action: 'open', url: 'x.dev' }, { action: 'snapshot' }] })).toBe('navigate');
    expect(browserActionKind({ action: 'batch', steps: [{ action: 'open', url: 'x.dev' }, { action: 'click_at', x: 1, y: 2 }] })).toBe('interact');
    expect(browserActionKind({ action: 'viewport', preset: 'mobile' })).toBe('navigate');
    expect(browserActionKind({ action: 'zoom', region: [0, 0, 1, 1] })).toBe('read');
  });

  it('names the site a batch opens and lists its steps for the approval card', () => {
    expect(browserActionHost({ action: 'batch', steps: [{ action: 'open', url: 'https://shop.example.com/cart' }, { action: 'click', ref: 3 }] })).toBe('shop.example.com');
    const text = describeBrowserCall({ action: 'batch', steps: [{ action: 'type', ref: 2, text: 'Ana' }, { action: 'press', key: 'Enter' }] });
    expect(text).toContain('2 steps');
    expect(text).toContain('1. type "Ana" [2]');
    expect(text).toContain('2. press Enter');
  });

  it('reads the size of a JPEG (screenshot coordinates depend on it)', () => {
    // SOI, APP0 (length 16), SOF0 with height 600 and width 800.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0), 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03]);
    expect(jpegSize(jpeg)).toEqual({ width: 800, height: 600 });
  });
});

describe("the app's own server port", () => {
  it('finds the reserved port in local URLs, with or without a scheme', () => {
    expect(reservedPortOf('localhost:8765/index.html', [8765])).toBe(8765);
    expect(reservedPortOf('http://127.0.0.1:8765/', [8765])).toBe(8765);
    expect(reservedPortOf('http://[::1]:8765', [8765])).toBe(8765);
    expect(reservedPortOf('http://localhost:8000/index.html', [8765])).toBeUndefined();
    expect(reservedPortOf('https://example.com:8765/', [8765])).toBeUndefined();
    expect(reservedPortOf('file:///projects/game/index.html', [8765])).toBeUndefined();
    expect(reservedPortOf('http://localhost/', [80])).toBe(80);
    expect(reservedPortOf('localhost:8765', [])).toBeUndefined();
  });

  it('does not open it, also inside a batch, and tells the model what to do instead', async () => {
    const result = await runBrowserAction({ action: 'open', url: 'localhost:8765/index.html' }, { reservedPorts: [8765] });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Arzeno server you run in');
    expect(result.error).toContain('file:///');
    const batch = await runBrowserAction({ action: 'batch', steps: [{ action: 'open', url: 'http://localhost:8765' }] }, { reservedPorts: [8765] });
    expect(batch.success).toBe(false);
    expect(batch.error).toContain('Arzeno server you run in');
  });

  it('names it in the system prompt only when the host has one', () => {
    const base = { projectRoot: process.cwd(), model: 'm', shell: 'bash', mode: 'agent', toolNames: ['run_terminal', 'browser'], skillsCatalog: '', projectInstructions: '' };
    expect(buildSystemPrompt({ ...base, reservedPorts: [8765] })).toContain('Reserved ports: 8765 on this machine is the Arzeno server you run in');
    expect(buildSystemPrompt(base)).not.toContain('Reserved ports');
  });
});
