import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserActionHost, browserActionKind, describeBrowserCall, reservedPortOf, runBrowserAction } from '../src/agent/browser/BrowserTool';
import { buildSystemPrompt } from '../src/agent/arzeno/ArzenoSystemPrompt';
import { detectRuntimes, servePageAdvice } from '../src/agent/arzeno/Runtimes';
import { BrowserSession, browserIdleMs, jpegSize } from '../src/agent/browser/BrowserSession';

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

describe('an idle browser', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('is closed after 10 minutes only when headless, unless set otherwise', () => {
    expect(browserIdleMs({ ARZENO_BROWSER_HEADLESS: '1' })).toBe(600_000);
    expect(browserIdleMs({})).toBe(0);
    expect(browserIdleMs({ ARZENO_BROWSER_HEADLESS: '1', ARZENO_BROWSER_IDLE_MINUTES: '0' })).toBe(0);
    expect(browserIdleMs({ ARZENO_BROWSER_IDLE_MINUTES: '3' })).toBe(180_000);
  });

  it('closes after the idle time, not while the live view is watched, and each use restarts the countdown', async () => {
    vi.useFakeTimers();
    const session = new BrowserSession(1000);
    const close = vi.fn(async () => undefined);
    Object.assign(session, { isOpen: () => true, close });
    let watched = true;
    session.keepOpenWhile(() => watched);
    session.touch();
    await vi.advanceTimersByTimeAsync(2500);
    expect(close).not.toHaveBeenCalled();
    watched = false;
    await vi.advanceTimersByTimeAsync(400); // 2900 ms: the countdown re-armed at 2000 would end at 3000
    session.touch(); // used again just before the countdown ended
    await vi.advanceTimersByTimeAsync(900);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(close).toHaveBeenCalledTimes(1);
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

describe('installed commands', () => {
  const base = { projectRoot: process.cwd(), model: 'm', shell: 'bash', mode: 'agent', toolNames: ['run_terminal', 'browser', 'ask_user'], skillsCatalog: '', projectInstructions: '' };

  it('finds commands on PATH without running them, and ignores the Windows Store python alias', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-path-'));
    const store = path.join(dir, 'WindowsApps');
    fs.mkdirSync(store);
    fs.writeFileSync(path.join(dir, 'node'), '');
    fs.writeFileSync(path.join(dir, 'git.EXE'), '');
    fs.writeFileSync(path.join(store, 'python3.exe'), '');
    if (process.platform === 'win32') {
      // Windows looks for name + PATHEXT, so the extension-less "node" does not count.
      const windows = detectRuntimes({ Path: `${dir};${store}`, PATHEXT: '.EXE;.CMD' }, 'win32');
      expect(windows.found).toEqual(['git']);
      expect(windows.missing).toContain('python3');
    } else {
      const linux = detectRuntimes({ PATH: `${dir}:${store}` }, 'linux');
      expect(linux.found).toEqual(['node']);
      expect(linux.missing).toContain('python3');
    }
  });

  it('tells the model what is installed and suggests only a server it can start', () => {
    const noPython = { found: ['node', 'npm', 'npx', 'git'], missing: ['python3', 'python', 'pip'] };
    const prompt = buildSystemPrompt({ ...base, reservedPorts: [8765], runtimes: noPython });
    expect(prompt).toContain('Installed commands: node, npm, npx, git. Not installed: python3, python, pip');
    expect(prompt).not.toContain('python3 -m http.server');
    expect(prompt).toContain('npx --yes http-server -p 8000');
    expect(servePageAdvice({ found: ['python3'], missing: [] })).toContain('python3 -m http.server 8000');
    expect(servePageAdvice({ found: [], missing: ['python3', 'npx'] })).toBe('open a static page as file:///absolute/path/index.html');
  });

  it('asks before building a request too vague to build without guessing', () => {
    expect(buildSystemPrompt(base)).toContain('ask one ask_user question about the choice that matters most');
    expect(buildSystemPrompt({ ...base, toolNames: ['run_terminal'] })).not.toContain('ask_user question');
  });
});
