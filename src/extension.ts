import * as vscode from 'vscode';
import { ChatController } from './agent/ChatController';
import { killAllBackgroundShells } from './agent/arzeno/ArzenoAgent';
import { closeBrowser } from './agent/browser/BrowserSession';
import { configureRipgrep, findBundledRipgrep } from './agent/arzeno/Ripgrep';
import { configureLogger, disposeLogger, log, logError } from './utils/Logger';
import { ChatViewProvider } from './vscode/ChatViewProvider';
import { VsCodeHost } from './vscode/VsCodeHost';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Arzeno');
  configureLogger({
    appendLine: (line) => output.appendLine(line),
    notify: (level, message) => {
      if (level === 'error') void vscode.window.showErrorMessage(message);
      else if (level === 'warning') void vscode.window.showWarningMessage(message);
      else void vscode.window.showInformationMessage(message);
    },
    dispose: () => output.dispose()
  });
  log(`activate:start extensionPath=${context.extensionPath}`);

  try {
    // Arzeno's grep/glob tools use the ripgrep binary that ships with VS Code (falls back to a JS walker).
    const ripgrep = findBundledRipgrep(vscode.env.appRoot);
    configureRipgrep(ripgrep);
    log(`activate:ripgrep ${ripgrep || 'not found, using the built-in search'}`);

    const host = new VsCodeHost(context);
    const controller = new ChatController(host);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider('arzeno-chat', new ChatViewProvider(context, host, controller)));
    log('activate:chat view registered');

    const chatParticipant = vscode.chat.createChatParticipant('arzeno.chat', async (request, _context, response, token) => {
      const referencedPaths = request.references
        .map((reference) => {
          const value = reference.value;
          if (value instanceof vscode.Uri) return value;
          if (value && typeof value === 'object' && 'uri' in value && (value as { uri?: unknown }).uri instanceof vscode.Uri) return (value as { uri: vscode.Uri }).uri;
          return undefined;
        })
        .filter((uri): uri is vscode.Uri => !!uri && uri.scheme === 'file')
        .map((uri) => uri.fsPath);
      await controller.runExternalPrompt(request.prompt, referencedPaths, {
        markdown: (text) => response.markdown(text),
        progress: (text) => response.progress(text)
      }, {
        isCancelled: () => token.isCancellationRequested,
        onCancel: (listener) => {
          const subscription = token.onCancellationRequested(listener);
          return () => subscription.dispose();
        }
      });
    });
    chatParticipant.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'logo-mono.svg');
    context.subscriptions.push(chatParticipant);

    const showChat = () => vscode.commands.executeCommand('workbench.view.extension.arzeno-sidebar');
    context.subscriptions.push(
      vscode.commands.registerCommand('arzeno.openChat', showChat),
      vscode.commands.registerCommand('arzeno.addFileToChat', (uri: vscode.Uri) => {
        void controller.addFileToChat(uri.fsPath);
        return showChat();
      }),
      // From the Explorer: (clicked uri, all selected uris). From the palette: no arguments, so it asks for a folder.
      vscode.commands.registerCommand('arzeno.installSkillOrAgent', (uri?: vscode.Uri, selected?: vscode.Uri[]) => {
        const sources = (selected && selected.length > 0 ? selected : uri ? [uri] : []).filter((item) => item.scheme === 'file').map((item) => item.fsPath);
        return controller.installLocal(sources.length > 0 ? sources : undefined);
      }),
      vscode.commands.registerCommand('arzeno.addFolderToChat', (uri: vscode.Uri) => {
        controller.addFolderToChat(uri.fsPath);
        return showChat();
      })
    );
    log('activate:commands registered');
  } catch (error: unknown) {
    logError('activate:failed', error);
    void vscode.window.showErrorMessage('Arzeno failed to start. Open Output > Arzeno for details.');
  }
}

export function deactivate(): void {
  log('deactivate');
  // Background commands started with run_in_background would otherwise outlive VS Code (orphaned dev servers).
  killAllBackgroundShells();
  // The agent's browser window (it has a DevTools port open) must not outlive VS Code either.
  void closeBrowser();
  disposeLogger();
}
