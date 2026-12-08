import { ChildProcess, execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';
import { LspServerConfig } from '../../types';
import { agentEnv } from '../AgentRuntime';

/** Servers looked for on the PATH when settings.json does not name one. */
export const DEFAULT_LSP_SERVERS: Record<string, LspServerConfig> = {
  typescript: { command: 'typescript-language-server', args: ['--stdio'], extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'] },
  python: { command: 'pyright-langserver', args: ['--stdio'], extensions: ['.py', '.pyi'] },
  go: { command: 'gopls', args: [], extensions: ['.go'] },
  rust: { command: 'rust-analyzer', args: [], extensions: ['.rs'] },
  csharp: { command: 'csharp-ls', args: [], extensions: ['.cs'] }
};

const LANGUAGE_IDS: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript',
  '.mts': 'typescript', '.cts': 'typescript', '.py': 'python', '.pyi': 'python', '.go': 'go', '.rs': 'rust', '.cs': 'csharp'
};

export function commandExists(command: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** The server for a file: the user's own (settings.json) first, then the known ones that are installed. */
export function serverForFile(file: string, configured: Record<string, LspServerConfig> | undefined): { name: string; config: LspServerConfig } | undefined {
  const extension = path.extname(file).toLowerCase();
  for (const [name, config] of Object.entries(configured || {})) {
    if (config.extensions?.map((item) => item.toLowerCase()).includes(extension)) return { name, config };
  }
  for (const [name, config] of Object.entries(DEFAULT_LSP_SERVERS)) {
    if (config.extensions.includes(extension) && commandExists(config.command)) return { name, config };
  }
  return undefined;
}

interface Pending { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

/** A minimal Language Server Protocol client over stdio: just what navigation and diagnostics need. */
export class LspClient {
  private child?: ChildProcess;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly opened = new Map<string, number>();
  /** Servers spell the same file differently (file:///d%3A/x vs file:///D:/x): maps are keyed by this form. */
  static key(uri: string): string {
    try { return decodeURIComponent(uri).toLowerCase(); } catch { return uri.toLowerCase(); }
  }
  readonly diagnostics = new Map<string, any[]>();
  /** When each file's diagnostics were last published, to tell a settled result from the first (often empty) one. */
  readonly diagnosticsAt = new Map<string, number>();
  private ready?: Promise<void>;
  exited = false;

  constructor(private readonly config: LspServerConfig, private readonly root: string) {}

  start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = new Promise<void>((resolve, reject) => {
      try {
        // On Windows a bare name is usually an npm shim (.cmd), which only a shell starts; a full path runs directly.
        const viaShell = process.platform === 'win32' && (!/[\\/]/.test(this.config.command) || /\.(cmd|bat)$/i.test(this.config.command));
        const quote = (value: string) => viaShell && /\s/.test(value) ? `"${value}"` : value;
        this.child = spawn(quote(this.config.command), (this.config.args || []).map(quote), {
          cwd: this.root,
          env: agentEnv({ ...process.env }),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: viaShell
        });
      } catch (error: any) {
        reject(error);
        return;
      }
      const child = this.child;
      child.on('error', (error) => { this.exited = true; reject(error); this.failAll(error); });
      child.on('close', () => { this.exited = true; this.failAll(new Error('The language server stopped.')); });
      child.stderr?.on('data', () => { /* servers log here; not needed */ });
      child.stdin?.on('error', () => { /* the server is gone; its close event reports it */ });
      child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
      this.request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(this.root).toString(),
        workspaceFolders: [{ uri: pathToFileURL(this.root).toString(), name: path.basename(this.root) }],
        capabilities: {
          textDocument: {
            definition: { linkSupport: false }, references: {}, hover: { contentFormat: ['plaintext', 'markdown'] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true }, publishDiagnostics: {}, synchronization: {}
          },
          workspace: { symbol: {}, workspaceFolders: true }
        }
      }, 30000).then(() => { this.notify('initialized', {}); resolve(); }, (error) => {
        // A failed start must not leave a half-dead server cached: stop it so the next call starts a fresh one.
        this.exited = true;
        try { child.kill(); } catch { /* already gone */ }
        reject(error);
      });
    });
    return this.ready;
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) { clearTimeout(pending.timer); pending.reject(error); this.pending.delete(id); }
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = /Content-Length: *(\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString('ascii'));
      if (!length) { this.buffer = this.buffer.subarray(headerEnd + 4); continue; }
      const total = headerEnd + 4 + Number(length[1]);
      if (this.buffer.length < total) return;
      const body = this.buffer.subarray(headerEnd + 4, total).toString('utf8');
      this.buffer = this.buffer.subarray(total);
      try { this.onMessage(JSON.parse(body)); } catch { /* a message that is not JSON is ignored */ }
    }
  }

  private onMessage(message: any): void {
    if (message.id !== undefined && (message.result !== undefined || message.error)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || 'Language server error'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      this.diagnostics.set(LspClient.key(message.params.uri), message.params.diagnostics || []);
      this.diagnosticsAt.set(LspClient.key(message.params.uri), Date.now());
    } else if (message.id !== undefined && message.method) {
      // A request from the server (workspace/configuration, client/registerCapability…): answer that there is nothing.
      this.send({ jsonrpc: '2.0', id: message.id, result: message.method === 'workspace/configuration' ? (message.params?.items || []).map(() => null) : null });
    }
  }

  private send(payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    this.child?.stdin?.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
  }

  request(method: string, params: unknown, timeoutMs = 20000): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`The language server did not answer ${method} in ${Math.round(timeoutMs / 1000)}s.`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  /** Tells the server about the file's current text (again after every change on disk). */
  async open(file: string): Promise<string> {
    await this.start();
    const uri = pathToFileURL(file).toString();
    const text = fs.readFileSync(file, 'utf8');
    const version = (this.opened.get(uri) || 0) + 1;
    if (version === 1) {
      this.notify('textDocument/didOpen', { textDocument: { uri, languageId: this.config.languageId || LANGUAGE_IDS[path.extname(file).toLowerCase()] || 'plaintext', version, text } });
    } else {
      this.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
    }
    this.opened.set(uri, version);
    return uri;
  }

  stop(): void {
    try { this.notify('exit', null); } catch { /* gone */ }
    try { this.child?.kill(); } catch { /* gone */ }
  }
}

// ===== Formatting of the answers =====

function rangeStart(range: any): { line: number; character: number } {
  return range?.start || { line: 0, character: 0 };
}

export function locationText(root: string, location: any): string {
  const uri = location?.uri || location?.targetUri;
  const range = location?.range || location?.targetSelectionRange || location?.targetRange;
  if (!uri) return '';
  let file = uri;
  try { file = path.relative(root, fileURLToPath(uri)).replace(/\\/g, '/') || uri; } catch { /* not a file URI */ }
  const start = rangeStart(range);
  return `${file}:${start.line + 1}:${start.character + 1}`;
}

const SYMBOL_KINDS = ['', 'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function', 'variable', 'constant', 'string', 'number', 'boolean', 'array', 'object', 'key', 'null', 'enum member', 'struct', 'event', 'operator', 'type parameter'];

export function symbolLines(root: string, symbols: any[], depth = 0): string[] {
  const lines: string[] = [];
  for (const symbol of symbols || []) {
    const kind = SYMBOL_KINDS[symbol.kind] || 'symbol';
    const where = symbol.location ? locationText(root, symbol.location) : `line ${rangeStart(symbol.selectionRange || symbol.range).line + 1}`;
    lines.push(`${'  '.repeat(depth)}${kind} ${symbol.name}${symbol.containerName ? ` (in ${symbol.containerName})` : ''}  ${where}`);
    if (Array.isArray(symbol.children)) lines.push(...symbolLines(root, symbol.children, depth + 1));
  }
  return lines;
}

export function hoverText(hover: any): string {
  const contents = hover?.contents;
  if (!contents) return '';
  const parts = Array.isArray(contents) ? contents : [contents];
  return parts.map((part: any) => typeof part === 'string' ? part : part?.value || '').filter(Boolean).join('\n\n');
}

const SEVERITY = ['', 'error', 'warning', 'info', 'hint'];

export function diagnosticLines(items: any[]): string[] {
  return (items || []).map((item) => `${SEVERITY[item.severity || 1]} ${rangeStart(item.range).line + 1}:${rangeStart(item.range).character + 1}  ${String(item.message || '').split('\n')[0]}${item.source ? ` [${item.source}${item.code ? ` ${item.code}` : ''}]` : ''}`);
}
