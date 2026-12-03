/**
 * JavaScript evaluated inside the page (Runtime.evaluate). Kept as plain ES2017 strings so they run in any page.
 *
 * Elements the agent can act on get a numeric data-arzeno-ref attribute in the snapshot; actions find them again by it.
 */

/** Readable outline of the visible page: headings, text, and interactive elements as [N] lines. */
export function snapshotScript(maxChars: number): string {
  return `(() => {
  const MAX = ${maxChars};
  const lines = [];
  let size = 0;
  let next = window.__arzenoNextRef || 1;
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|PATH|HEAD|META|LINK)$/;
  const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[onclick]';
  const clean = (text, limit) => (text || '').replace(/\\s+/g, ' ').trim().slice(0, limit);
  const visible = (el) => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0 || style.display === 'contents';
  };
  const push = (line) => { if (size <= MAX) { lines.push(line); size += line.length + 1; } };
  const describe = (el) => {
    let ref = el.getAttribute('data-arzeno-ref');
    if (!ref) { ref = String(next++); el.setAttribute('data-arzeno-ref', ref); }
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'select' ? 'select' : tag === 'textarea' ? 'textbox' : tag === 'input' ? 'input' : tag);
    const type = tag === 'input' ? (el.getAttribute('type') || 'text') : '';
    const name = clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.value, 80);
    const parts = ['[' + ref + '] ' + role + (type && type !== 'text' ? '[' + type + ']' : '') + (name ? ' "' + name + '"' : '')];
    if (tag === 'input' || tag === 'textarea') {
      if (type === 'checkbox' || type === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
      else if (el.value) parts.push('value="' + clean(type === 'password' ? '••••' : el.value, 60) + '"');
      if (el.placeholder && el.placeholder !== name) parts.push('placeholder="' + clean(el.placeholder, 40) + '"');
    }
    if (tag === 'select') parts.push('selected="' + clean(el.options[el.selectedIndex] && el.options[el.selectedIndex].text, 40) + '"');
    if (tag === 'a') { const href = el.getAttribute('href') || ''; if (href && !href.startsWith('javascript:')) parts.push('-> ' + href.slice(0, 80)); }
    if (el.disabled) parts.push('disabled');
    return parts.join(' ');
  };
  const walk = (el) => {
    // Arzeno's own overlays (animations, marks, picker) are not part of the page.
    if (size > MAX || SKIP.test(el.tagName.toUpperCase()) || (el.id && el.id.startsWith('__arzeno')) || !visible(el)) return;
    if (el.matches(INTERACTIVE)) { push(describe(el)); return; }
    if (/^H[1-6]$/.test(el.tagName)) { const text = clean(el.innerText, 160); if (text) push('#'.repeat(Number(el.tagName[1])) + ' ' + text); return; }
    if (el.tagName === 'IMG') { const alt = clean(el.getAttribute('alt'), 80); if (alt) push('[image] ' + alt); return; }
    for (const child of el.childNodes) {
      if (child.nodeType === 3) { const text = clean(child.textContent, 300); if (text.length > 1) push(text); }
      else if (child.nodeType === 1) walk(child);
    }
    if (el.shadowRoot) for (const child of el.shadowRoot.children) walk(child);
  };
  if (document.body) walk(document.body);
  window.__arzenoNextRef = next;
  const deduped = lines.filter((line, index) => line !== lines[index - 1]);
  return { title: document.title, url: location.href, text: deduped.join('\\n'), truncated: size > MAX,
    scroll: { y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight } };
})()`;
}

type Target = { ref?: number; selector?: string; text?: string };

/** In-page function that finds the element of a target: by ref, CSS selector, or visible text (exact match first). */
function findElement(target: Target): string {
  return `((target) => {
  if (target.ref) return document.querySelector('[data-arzeno-ref="' + target.ref + '"]');
  if (target.selector) return document.querySelector(target.selector);
  const wanted = String(target.text || '').toLowerCase().trim();
  if (!wanted) return null;
  const nodes = Array.from(document.querySelectorAll('a,button,input,select,textarea,summary,label,[role],[onclick],[contenteditable]'));
  const label = (node) => (node.getAttribute('aria-label') || node.innerText || node.value || node.getAttribute('placeholder') || node.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  return nodes.find((node) => label(node) === wanted) || nodes.find((node) => label(node).includes(wanted)) || null;
})(${JSON.stringify(target)})`;
}

/** Scrolls the element into view and returns where it is (its center is where a click lands). */
export function locateScript(target: Target): string {
  return `(() => {
  const el = ${findElement(target)};
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = el.getBoundingClientRect();
  const tag = el.tagName.toLowerCase();
  return { found: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height,
    left: rect.left, top: rect.top, tag, editable: tag === 'input' || tag === 'textarea' || el.isContentEditable,
    label: (el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80) };
})()`;
}

/** Focuses an element and optionally clears it, so the following Input.insertText types into it. */
export function focusScript(target: Target, clear: boolean): string {
  return `(() => {
  const el = ${findElement(target)};
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  el.focus();
  if (${clear}) {
    if ('value' in el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
    else if (el.isContentEditable) el.textContent = '';
  }
  return { found: true, tag: el.tagName.toLowerCase(), focused: document.activeElement === el || el.contains(document.activeElement) };
})()`;
}

/** Chooses an option of a <select> by its value or visible text. */
export function selectOptionScript(target: Target, option: string): string {
  return `(() => {
  const found = ${findElement(target)};
  const el = found && (found.tagName === 'SELECT' ? found : found.querySelector('select'));
  if (!found) return { found: false };
  if (!el) return { found: true, error: 'The element is not a <select>; click it and pick the option instead.' };
  const wanted = ${JSON.stringify(option)}.toLowerCase();
  const options = Array.from(el.options);
  const match = options.find((item) => item.value.toLowerCase() === wanted || item.text.trim().toLowerCase() === wanted) || options.find((item) => item.text.toLowerCase().includes(wanted));
  if (!match) return { found: true, error: 'No option matches. Options: ' + options.map((item) => item.text.trim()).slice(0, 30).join(' | ') };
  el.value = match.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { found: true, chosen: match.text.trim() };
})()`;
}

/**
 * Lets the user point at an element: hovering outlines it, a click reports it through the __arzenoPick binding,
 * Escape cancels. The page's own click handlers do not run for that click.
 */
export const PICKER_SCRIPT = `(() => {
  if (window.__arzenoPickerActive) return true;
  window.__arzenoPickerActive = true;
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #7c6cf6;background:rgba(124,108,246,.12);border-radius:3px;transition:all .05s;display:none';
  const tip = document.createElement('div');
  tip.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;font:12px/1.4 system-ui,sans-serif;color:#fff;background:#4b3fd6;padding:3px 7px;border-radius:4px;display:none;max-width:420px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
  const banner = document.createElement('div');
  banner.textContent = 'Arzeno: click an element to send it to the chat · Esc cancels';
  banner.style.cssText = 'position:fixed;z-index:2147483647;top:10px;left:50%;transform:translateX(-50%);font:13px system-ui,sans-serif;color:#fff;background:#1f1b3a;padding:7px 14px;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.35);pointer-events:none';
  document.documentElement.append(box, tip, banner);
  const cssPath = (el) => {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) { parts.unshift('#' + CSS.escape(node.id)); break; }
      const classes = Array.from(node.classList).filter((name) => !/^(is-|has-|active|hover|focus)/.test(name)).slice(0, 2);
      if (classes.length) part += '.' + classes.map((name) => CSS.escape(name)).join('.');
      const siblings = node.parentElement ? Array.from(node.parentElement.children).filter((item) => item.tagName === node.tagName) : [];
      if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  let current = null;
  const move = (event) => {
    const el = event.target;
    if (!(el instanceof Element) || el === box || el === tip) return;
    current = el;
    const rect = el.getBoundingClientRect();
    Object.assign(box.style, { display: 'block', left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
    tip.textContent = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + Array.from(el.classList).slice(0, 2).join('.') : '') + '  ' + Math.round(rect.width) + '×' + Math.round(rect.height);
    Object.assign(tip.style, { display: 'block', left: Math.max(4, rect.left) + 'px', top: (rect.top > 28 ? rect.top - 26 : rect.bottom + 4) + 'px' });
  };
  const stop = () => {
    window.__arzenoPickerActive = false;
    document.removeEventListener('mousemove', move, true);
    document.removeEventListener('click', click, true);
    document.removeEventListener('keydown', key, true);
    box.remove(); tip.remove(); banner.remove();
  };
  const click = (event) => {
    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
    const el = current || event.target;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const attributes = {};
    for (const attribute of Array.from(el.attributes).slice(0, 20)) if (attribute.name !== 'data-arzeno-ref') attributes[attribute.name] = attribute.value.slice(0, 200);
    stop();
    window.__arzenoPick(JSON.stringify({
      url: location.href, title: document.title, selector: cssPath(el), tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 500), attributes,
      html: el.outerHTML.slice(0, 2500),
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      style: { display: style.display, position: style.position, color: style.color, background: style.backgroundColor, font: style.fontSize + ' ' + style.fontFamily.split(',')[0], margin: style.margin, padding: style.padding }
    }));
  };
  const key = (event) => { if (event.key === 'Escape') { stop(); window.__arzenoPick(JSON.stringify({ cancelled: true })); } };
  document.addEventListener('mousemove', move, true);
  document.addEventListener('click', click, true);
  document.addEventListener('keydown', key, true);
  return true;
})()`;

export const STOP_PICKER_SCRIPT = `(() => { if (window.__arzenoPickerActive) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return true; })()`;

/** Interactive elements (already numbered by a snapshot) ranked by how many words of the query their text matches. */
export function findScript(query: string): string {
  return `(() => {
  const words = ${JSON.stringify(query)}.toLowerCase().split(/[^\\p{L}\\p{N}]+/u).filter((word) => word.length > 1);
  const clean = (text) => (text || '').replace(/\\s+/g, ' ').trim();
  const results = [];
  for (const el of document.querySelectorAll('[data-arzeno-ref]')) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? 'input[' + (el.getAttribute('type') || 'text') + ']' : tag);
    const label = clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.value);
    const haystack = (label + ' ' + role + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('name') || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('href') || '')).toLowerCase();
    const score = words.reduce((total, word) => total + (haystack.includes(word) ? 1 : 0), 0);
    if (score > 0) results.push({ score, line: '[' + el.getAttribute('data-arzeno-ref') + '] ' + role + (label ? ' "' + label.slice(0, 80) + '"' : '') });
  }
  return results.sort((a, b) => b.score - a.score).slice(0, 15).map((item) => item.line);
})()`;
}

/**
 * Draws the ref number of every visible interactive element in the viewport over the page ("set of marks"), so a
 * model that sees the screenshot can name an element by its number. Returns the legend; UNMARK_SCRIPT removes it.
 */
export const MARKS_SCRIPT = `(() => {
  const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[onclick]';
  document.getElementById('__arzeno_marks')?.remove();
  const layer = document.createElement('div');
  layer.id = '__arzeno_marks';
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
  let next = window.__arzenoNextRef || 1;
  const legend = [];
  for (const el of document.querySelectorAll(INTERACTIVE)) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2 || rect.bottom < 0 || rect.right < 0 || rect.top > innerHeight || rect.left > innerWidth) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    let ref = el.getAttribute('data-arzeno-ref');
    if (!ref) { ref = String(next++); el.setAttribute('data-arzeno-ref', ref); }
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:2px solid #e11d74;border-radius:3px;left:' + rect.left + 'px;top:' + rect.top + 'px;width:' + rect.width + 'px;height:' + rect.height + 'px';
    const tag = document.createElement('div');
    tag.textContent = ref;
    tag.style.cssText = 'position:fixed;font:bold 11px/14px monospace;color:#fff;background:#e11d74;padding:0 3px;border-radius:3px;left:' + Math.max(0, rect.left - 2) + 'px;top:' + Math.max(0, rect.top - 15) + 'px';
    layer.append(box, tag);
    const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    legend.push('[' + ref + '] ' + el.tagName.toLowerCase() + (label ? ' "' + label + '"' : ''));
    if (legend.length >= 120) break;
  }
  window.__arzenoNextRef = next;
  document.documentElement.append(layer);
  return legend;
})()`;

export const UNMARK_SCRIPT = `(() => { document.getElementById('__arzeno_marks')?.remove(); return true; })()`;

/**
 * Shows the user what the agent is doing in the page: an "Arzeno" cursor that glides to where it acts, a pulse on
 * clicks, a frame around the element it types into or picks from, and a short caption. Everything is
 * pointer-events:none (clicks go through), lives in #__arzeno_fx (skipped by snapshots, removed before
 * screenshots) and fades out by itself. Built with DOM calls only, so pages with strict CSP or Trusted Types allow it.
 */
export function fxScript(effect: { kind: 'click' | 'move' | 'type' | 'key' | 'scroll' | 'info'; x?: number; y?: number; label: string; rect?: { left: number; top: number; width: number; height: number } }): string {
  return `(() => {
  const effect = ${JSON.stringify(effect)};
  const ACCENT = '#7c5cff';
  let layer = document.getElementById('__arzeno_fx');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = '__arzeno_fx';
    layer.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;overflow:hidden';
    document.documentElement.appendChild(layer);
  }
  const make = (css) => { const el = document.createElement('div'); el.style.cssText = 'position:fixed;pointer-events:none;' + css; layer.appendChild(el); return el; };
  const fadeOut = (el, delay) => setTimeout(() => {
    const animation = el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, fill: 'forwards' });
    animation.onfinish = () => el.remove();
  }, delay);
  const hasPoint = typeof effect.x === 'number' && typeof effect.y === 'number';
  const x = hasPoint ? effect.x : innerWidth / 2;
  const y = hasPoint ? effect.y : 56;

  // The cursor: one per page, it glides from its last position.
  let cursor = document.getElementById('__arzeno_cursor');
  if (hasPoint) {
    if (!cursor) {
      cursor = make('left:' + x + 'px;top:' + y + 'px;width:22px;height:22px;transition:left .28s cubic-bezier(.2,.8,.2,1),top .28s cubic-bezier(.2,.8,.2,1);filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))');
      cursor.id = '__arzeno_cursor';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', '22');
      svg.setAttribute('height', '22');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M4 2l15 9-6.5 1.6L9.6 19z');
      path.setAttribute('fill', ACCENT);
      path.setAttribute('stroke', '#fff');
      path.setAttribute('stroke-width', '1.6');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      cursor.appendChild(svg);
    }
    cursor.style.left = (x - 3) + 'px';
    cursor.style.top = (y - 2) + 'px';
    clearTimeout(window.__arzenoCursorTimer);
    cursor.style.opacity = '1';
    window.__arzenoCursorTimer = setTimeout(() => { if (cursor) cursor.animate([{ opacity: 1 }, { opacity: 0.25 }], { duration: 600, fill: 'forwards' }); }, 2500);
  }

  if (effect.rect) {
    const r = effect.rect;
    const frame = make('left:' + (r.left - 4) + 'px;top:' + (r.top - 4) + 'px;width:' + (r.width + 8) + 'px;height:' + (r.height + 8) + 'px;border:2px solid ' + ACCENT + ';border-radius:7px;box-shadow:0 0 0 4px rgba(124,92,255,.18)');
    frame.animate([{ opacity: 0, transform: 'scale(1.06)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 220, easing: 'ease-out' });
    fadeOut(frame, 1300);
  }

  if (effect.kind === 'click' && hasPoint) {
    for (const delay of [0, 140]) {
      const ring = make('left:' + x + 'px;top:' + y + 'px;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:3px solid ' + ACCENT + ';background:rgba(124,92,255,.22)');
      ring.animate([{ transform: 'scale(.3)', opacity: 0.95 }, { transform: 'scale(1.9)', opacity: 0 }], { duration: 650, delay, easing: 'ease-out', fill: 'both' }).onfinish = () => ring.remove();
    }
  }

  if (effect.label) {
    const caption = make('max-width:360px;padding:5px 10px;border-radius:8px;background:rgba(24,20,46,.92);color:#fff;font:600 12px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 6px 18px rgba(0,0,0,.3)');
    caption.textContent = effect.label;
    const left = Math.min(Math.max(8, x + 16), innerWidth - 370);
    const top = hasPoint ? Math.min(Math.max(8, y + 18), innerHeight - 40) : 14;
    caption.style.left = left + 'px';
    caption.style.top = top + 'px';
    caption.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 180, easing: 'ease-out' });
    fadeOut(caption, 1500);
  }
  return true;
})()`;
}

/** Removes the agent's animations at once (before a screenshot, so the model sees the page as it is). */
export const CLEAR_FX_SCRIPT = `(() => { document.getElementById('__arzeno_fx')?.remove(); return true; })()`;

/**
 * A soft pulsing frame around the page and a small badge, so it is obvious that Arzeno controls this tab. Only in
 * the top window; pointer-events:none; skipped by snapshots (id __arzeno_*) and hidden during screenshots.
 */
const FRAME_BODY = `
  if (window.top !== window || document.getElementById('__arzeno_frame')) {
    const existing = document.getElementById('__arzeno_frame');
    if (existing) existing.style.visibility = 'visible';
    return true;
  }
  const root = document.documentElement;
  if (!root) return false;
  const frame = document.createElement('div');
  frame.id = '__arzeno_frame';
  frame.style.cssText = 'position:fixed;inset:0;z-index:2147483645;pointer-events:none';
  const glow = document.createElement('div');
  glow.style.cssText = 'position:absolute;inset:0;border-radius:2px;box-shadow:inset 0 0 0 3px rgba(124,92,255,.95),inset 0 0 26px 2px rgba(124,92,255,.45)';
  glow.animate([
    { boxShadow: 'inset 0 0 0 3px rgba(124,92,255,.95), inset 0 0 26px 2px rgba(124,92,255,.45)' },
    { boxShadow: 'inset 0 0 0 3px rgba(56,189,248,.95), inset 0 0 34px 4px rgba(56,189,248,.35)' },
    { boxShadow: 'inset 0 0 0 3px rgba(124,92,255,.95), inset 0 0 26px 2px rgba(124,92,255,.45)' }
  ], { duration: 3200, iterations: Infinity, easing: 'ease-in-out' });
  const badge = document.createElement('div');
  badge.style.cssText = 'position:absolute;left:50%;bottom:10px;transform:translateX(-50%);display:flex;align-items:center;gap:7px;padding:5px 12px 5px 10px;border-radius:999px;background:rgba(24,20,46,.88);color:#fff;font:600 12px/1.2 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.28);white-space:nowrap';
  const dot = document.createElement('span');
  dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#7c5cff;box-shadow:0 0 0 3px rgba(124,92,255,.3)';
  dot.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0.35, transform: 'scale(.7)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 1600, iterations: Infinity });
  const text = document.createElement('span');
  text.textContent = 'Arzeno controls this tab';
  badge.append(dot, text);
  frame.append(glow, badge);
  root.appendChild(frame);
  return true;
`;

export const FRAME_SCRIPT = `(() => {${FRAME_BODY}})()`;

/** Installed with Page.addScriptToEvaluateOnNewDocument: runs before the page's own scripts, so waits for the DOM. */
export const FRAME_BOOT_SCRIPT = `(() => {
  const show = () => {${FRAME_BODY}};
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show, { once: true });
  else show();
})()`;

export const HIDE_FRAME_SCRIPT = `(() => { const frame = document.getElementById('__arzeno_frame'); if (frame) frame.style.visibility = 'hidden'; document.getElementById('__arzeno_fx')?.remove(); return true; })()`;
