import * as vscode from 'vscode';
import { ChatController } from '../agent/ChatController';
import { WebviewMessage } from '../types';
import { log } from '../utils/Logger';
import { VsCodeHost } from './VsCodeHost';

/** Hosts the shared React chat UI in the VS Code sidebar and connects it to the chat controller. */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly host: VsCodeHost,
    private readonly controller: ChatController
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    log('resolveWebviewView:start');
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview')]
    };
    const scriptUri = view.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview', 'main.js'));
    view.webview.html = this.html(view.webview, scriptUri);
    this.host.attachUi((message) => { void view.webview.postMessage(message).then(undefined, () => undefined); });
    view.onDidDispose(() => {
      if (this.view !== view) return;
      this.view = undefined;
      this.host.attachUi(undefined);
      this.controller.onUiClosed();
    }, undefined, this.context.subscriptions);
    view.webview.onDidReceiveMessage((message: WebviewMessage) => this.controller.handleMessage(message), undefined, this.context.subscriptions);
    this.controller.onUiOpened();
    log('resolveWebviewView:ready');
  }

  private html(webview: vscode.Webview, scriptUri: vscode.Uri): string {
    const nonce = Array.from({ length: 32 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.charAt(Math.floor(Math.random() * 62))).join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: https:; script-src ${webview.cspSource} 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; background: var(--vscode-editor-background, #1e1e2e); color: var(--vscode-editor-foreground, #cdd6f4); font-size: 13px; }
    #root { width: 100%; height: 100vh; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
