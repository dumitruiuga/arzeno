import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';

/**
 * Drives a real Chrome/Edge (headless, throw-away profile) against a local page. Opt-in because it needs an
 * installed browser: ARZENO_BROWSER_TEST=1 npx vitest run tests/browserTool.test.ts
 */
const enabled = Boolean(process.env.ARZENO_BROWSER_TEST);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'arzeno-browser-test-'));
process.env.ARZENO_BROWSER_PROFILE = profile;
process.env.ARZENO_BROWSER_HEADLESS = '1';

const PAGE = `<!doctype html><html><head><title>Shop</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<h1>Coffee shop</h1>
<p>Pick a size and order.</p>
<label>Name <input id="name" placeholder="Your name"></label>
<select id="size"><option value="s">Small</option><option value="l">Large</option></select>
<button id="order" onclick="order()">Order now</button>
<button id="hello" onclick="document.getElementById('result').textContent = 'Said: ' + confirm('Proceed?'); alert('hi there')">Say hi</button>
<p id="result"></p>
<script>
  console.warn('page loaded');
  function order() {
    document.getElementById('result').textContent = 'Ordered ' + document.getElementById('size').value + ' for ' + document.getElementById('name').value;
    fetch('/api/missing').then(() => { throw new Error('order failed on purpose'); });
  }
</script></body></html>`;

let server: http.Server | undefined;
let base = '';

// One page server and one browser for every group below.
beforeAll(async () => {
  if (!enabled) return;
  server = http.createServer((request, response) => {
    if (request.url === '/' || request.url?.startsWith('/?')) { response.writeHead(200, { 'content-type': 'text/html' }); response.end(PAGE); return; }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"not here"}');
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (!enabled) return;
  const { closeBrowser } = await import('../src/agent/browser/BrowserSession');
  await closeBrowser();
  server?.close();
  setTimeout(() => fs.rmSync(profile, { recursive: true, force: true }), 1500);
});

describe.skipIf(!enabled)('browser tool (real browser)', () => {
  it('opens a page, reads it, fills a form, clicks, and reports console and network errors', async () => {
    const { runBrowserAction } = await import('../src/agent/browser/BrowserTool');

    const opened = await runBrowserAction({ action: 'open', url: base });
    expect(opened.error).toBeUndefined();
    expect(opened.output).toContain('# Coffee shop');
    const nameRef = Number(opened.output.match(/\[(\d+)\] input "Your name"/)?.[1]);
    const orderRef = Number(opened.output.match(/\[(\d+)\] button "Order now"/)?.[1]);
    expect(nameRef).toBeGreaterThan(0);
    expect(orderRef).toBeGreaterThan(0);

    expect((await runBrowserAction({ action: 'type', ref: nameRef, text: 'Ana' })).success).toBe(true);
    expect((await runBrowserAction({ action: 'select', selector: '#size', option: 'Large' })).output).toContain('Large');
    const clicked = await runBrowserAction({ action: 'click', ref: orderRef });
    expect(clicked.output).toContain('Ordered l for Ana');

    const network = await runBrowserAction({ action: 'network', failed_only: true });
    expect(network.output).toMatch(/GET 404 .*\/api\/missing/);
    const requestId = network.output.trim().split(/\s+/)[0];
    expect((await runBrowserAction({ action: 'response_body', request_id: requestId })).output).toContain('not here');

    await runBrowserAction({ action: 'wait', ms: 300 });
    const consoleLog = await runBrowserAction({ action: 'console', level: 'all' });
    expect(consoleLog.output).toContain('order failed on purpose');

    const shot = await runBrowserAction({ action: 'screenshot' });
    expect(shot.images?.[0].dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    const element = await runBrowserAction({ action: 'screenshot', selector: '#order' });
    expect(element.images?.[0].dataUrl.length).toBeLessThan(shot.images![0].dataUrl.length);

    expect((await runBrowserAction({ action: 'evaluate', script: 'document.querySelectorAll("option").length' })).output).toBe('2');
    const second = await runBrowserAction({ action: 'open', url: `${base}/?second`, new_tab: true });
    expect(second.success).toBe(true);
    expect((await runBrowserAction({ action: 'tabs' })).output.split('\n').length).toBeGreaterThanOrEqual(2);
    expect((await runBrowserAction({ action: 'click', text: 'no such button' })).error).toContain('No element matches');
  }, 90000);

  it('lets the user pick an element and returns its selector, text and a screenshot of it', async () => {
    const { getBrowser } = await import('../src/agent/browser/BrowserSession');
    const { runBrowserAction } = await import('../src/agent/browser/BrowserTool');
    await runBrowserAction({ action: 'open', url: base });
    const picking = getBrowser().pickElement(20000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    // A real mouse click, as the user would make; the picker takes it instead of the page.
    await getBrowser().click({ selector: '#order' });
    const picked = await picking;
    expect(picked).toMatchObject({ selector: '#order', tag: 'button', text: 'Order now' });
    expect(picked!.html).toContain('onclick="order()"');
    expect(picked!.screenshot).toMatch(/^data:image\/jpeg;base64,/);
    // The page's own handler did not run for the picking click.
    expect((await runBrowserAction({ action: 'evaluate', script: 'document.getElementById("result").textContent' })).output).toBe('');

    const cancelled = getBrowser().pickElement(20000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    getBrowser().cancelPick();
    expect(await cancelled).toBeUndefined();
  }, 60000);
});

describe.skipIf(!enabled)('browser tool: testing actions (real browser)', () => {
  it('finds elements, reads text, handles dialogs, presses key combos and runs batches', async () => {
    const { runBrowserAction } = await import('../src/agent/browser/BrowserTool');
    await runBrowserAction({ action: 'open', url: base });
    const found = await runBrowserAction({ action: 'find', query: 'order button' });
    expect(found.output).toMatch(/\[\d+\] button "Order now"/);
    expect((await runBrowserAction({ action: 'text' })).output).toContain('Pick a size and order.');

    // confirm() and alert() would block the page: they are accepted and recorded.
    const said = await runBrowserAction({ action: 'click', selector: '#hello' });
    expect(said.output).toContain('Said: true');
    expect((await runBrowserAction({ action: 'console', level: 'error', pattern: 'hi there' })).output).toContain('alert: hi there');

    await runBrowserAction({ action: 'type', selector: '#name', text: 'abc' });
    await runBrowserAction({ action: 'press', key: 'ctrl+a' });
    await runBrowserAction({ action: 'type', text: 'Zed' });
    expect((await runBrowserAction({ action: 'evaluate', script: 'document.getElementById("name").value' })).output).toBe('Zed');

    const batch = await runBrowserAction({ action: 'batch', steps: [
      { action: 'type', selector: '#name', text: 'Ion', clear: true },
      { action: 'select', selector: '#size', option: 'Small' },
      { action: 'click', text: 'Order now' }
    ] });
    expect(batch.success).toBe(true);
    expect(batch.output).toContain('Ordered s for Ion');
    const stopped = await runBrowserAction({ action: 'batch', steps: [{ action: 'click', selector: '#missing' }, { action: 'reload' }] });
    expect(stopped.error).toContain('Batch stopped at step 1 of 2');
  }, 90000);

  it('clicks by screenshot coordinates, draws marks, zooms and emulates a phone', async () => {
    const { runBrowserAction } = await import('../src/agent/browser/BrowserTool');
    await runBrowserAction({ action: 'open', url: base });
    await runBrowserAction({ action: 'type', selector: '#name', text: 'Ana' });
    const marked = await runBrowserAction({ action: 'screenshot', marks: true });
    expect(marked.output).toMatch(/\[\d+\] button "Order now"/);
    expect(await runBrowserAction({ action: 'evaluate', script: 'Boolean(document.getElementById("__arzeno_marks"))' })).toMatchObject({ output: 'false' });

    const size = marked.output.match(/(\d+)×(\d+) px/);
    expect(size).toBeTruthy();
    const box = JSON.parse((await runBrowserAction({ action: 'evaluate', script: 'JSON.stringify((() => { const r = document.getElementById("order").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: innerWidth }; })())' })).output);
    const scale = Number(size![1]) / box.w;
    const clicked = await runBrowserAction({ action: 'click_at', x: Math.round(box.x * scale), y: Math.round(box.y * scale) });
    expect(clicked.output).toContain('Clicked button "Order now"');
    expect(clicked.output).toContain('Ordered s for Ana');

    const zoom = await runBrowserAction({ action: 'zoom', region: [0, 0, 200, 100] });
    expect(zoom.images?.[0].dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    const withShot = await runBrowserAction({ action: 'scroll', direction: 'down', screenshot: true });
    expect(withShot.images).toHaveLength(1);

    await runBrowserAction({ action: 'viewport', preset: 'mobile' });
    expect((await runBrowserAction({ action: 'evaluate', script: 'innerWidth + " " + navigator.userAgent.includes("Mobile")' })).output).toBe('390 true');
    await runBrowserAction({ action: 'viewport', preset: 'desktop' });
    expect(Number((await runBrowserAction({ action: 'evaluate', script: 'innerWidth' })).output)).toBeGreaterThan(390);
    expect((await runBrowserAction({ action: 'hover', selector: '#order' })).success).toBe(true);
  }, 90000);
});

describe.skipIf(!enabled)('browser tool: what the user sees (real browser)', () => {
  it('frames every page Arzeno controls and animates actions, without showing either to the model', async () => {
    const { runBrowserAction } = await import('../src/agent/browser/BrowserTool');
    const opened = await runBrowserAction({ action: 'open', url: `${base}/?framed` });
    expect(opened.output).not.toContain('Arzeno controls this tab');
    expect((await runBrowserAction({ action: 'evaluate', script: 'Boolean(document.getElementById("__arzeno_frame"))' })).output).toBe('true');
    await runBrowserAction({ action: 'reload' });
    expect((await runBrowserAction({ action: 'evaluate', script: 'Boolean(document.getElementById("__arzeno_frame"))' })).output).toBe('true');

    await runBrowserAction({ action: 'click', selector: '#order' });
    expect((await runBrowserAction({ action: 'evaluate', script: 'Boolean(document.getElementById("__arzeno_cursor"))' })).output).toBe('true');
    expect((await runBrowserAction({ action: 'snapshot' })).output).not.toMatch(/Arzeno controls|Click "Order now"/);
    // Hidden for the screenshot, back right after.
    await runBrowserAction({ action: 'screenshot' });
    expect((await runBrowserAction({ action: 'evaluate', script: 'document.getElementById("__arzeno_frame").style.visibility' })).output).toBe('visible');
  }, 60000);
});
