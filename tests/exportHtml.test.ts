import { describe, expect, it } from 'vitest';
import { conversationToHtml, escapeHtml } from '../src/webview/exportHtml';

describe('conversation export', () => {
  it('escapes everything so a conversation cannot inject markup or scripts', () => {
    const html = conversationToHtml('<img src=x onerror=alert(1)>', [
      { type: 'message', role: 'user', content: '<script>alert("x")</script>' },
      { type: 'tool', tool: 'run<b>', content: 'a & b' },
      { type: 'file-change', filePath: '"><svg onload=1>', oldContent: 'one\ntwo', newContent: 'one\n<three>' }
    ], new Date('2026-01-02T03:04:05Z'));
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(html).toContain('a &amp; b');
    expect(html).toContain('2026-01-02 03:04 UTC');
  });

  it('shows only the changed lines of a file change, marked + and -', () => {
    const html = conversationToHtml('t', [{ type: 'file-change', filePath: 'a.txt', decision: 'kept', oldContent: 'same\nold\nend', newContent: 'same\nnew\nend' }]);
    expect(html).toContain('<span class="del">-old</span>');
    expect(html).toContain('<span class="add">+new</span>');
    expect(html).not.toContain('same');
    expect(html).toContain('a.txt · kept');
  });

  it('is one self-contained page: no scripts, no external files', () => {
    const html = conversationToHtml('t', [{ type: 'message', role: 'agent', content: 'hi' }]);
    expect(html).not.toMatch(/<script|<link|src=|https?:\/\//i);
    expect(escapeHtml(`'"&<>`)).toBe('&#39;&quot;&amp;&lt;&gt;');
  });
});
