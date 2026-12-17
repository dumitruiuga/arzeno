import * as path from 'path';
import * as fs from 'fs';
import { ExtensionMessage } from '../../types';
import { HostAdapter, PickItem } from '../../host/HostAdapter';

type Post = (message: ExtensionMessage) => void;

/**
 * Opens a file from the chat. Accepts workspace-relative or absolute paths, an optional ":line" suffix,
 * and bare file names (resolved by searching the workspace; several matches show a picker).
 */
export async function openFileFromChat(host: HostAdapter, getProjectRoot: () => string, postMessage: Post, filePath: string, line?: number): Promise<void> {
  try {
    let target = String(filePath || '').trim().replace(/^["'`]|["'`]$/g, '');
    let lineNumber = line;
    const suffix = target.match(/^(.+?):(\d+)(?:[:-]\d+)?$/);
    if (suffix && !/^[A-Za-z]$/.test(suffix[1])) {
      target = suffix[1];
      lineNumber ??= Number(suffix[2]);
    }
    let fsPath = path.resolve(getProjectRoot(), target);
    if (!fs.existsSync(fsPath)) {
      const pattern = `**/${target.replace(/\\/g, '/').replace(/^\.?\//, '')}`;
      const matches = await host.findFiles(pattern, '**/{node_modules,.git,bin,obj,out,dist}/**', 20);
      if (matches.length === 0) {
        postMessage({ type: 'error', message: `File not found in the workspace: ${target}` });
        return;
      }
      if (matches.length === 1) {
        fsPath = matches[0];
      } else {
        const [pick] = await host.pickItems(
          matches.map((match) => ({ label: path.basename(match), description: host.relativePath(match), fsPath: match })),
          { title: `Several files match ${target}` }
        ) || [];
        if (!pick) return;
        fsPath = pick.fsPath;
      }
    }
    if (fs.statSync(fsPath).isDirectory()) {
      await host.revealFolder(fsPath);
      return;
    }
    await host.openFile(fsPath, lineNumber && lineNumber > 0 ? lineNumber : undefined);
  } catch (error: any) {
    postMessage({ type: 'error', message: `Could not open ${filePath}: ${error?.message || error}` });
  }
}

export async function openAgentFolder(host: HostAdapter, postMessage: Post): Promise<void> {
  try {
    const userProfile = process.env.USERPROFILE || process.env.HOME;
    if (!userProfile) throw new Error('User profile folder is unavailable.');
    const agentFolder = path.join(userProfile, '.arzeno');
    fs.mkdirSync(agentFolder, { recursive: true });
    await host.revealFolder(agentFolder);
  } catch (error: any) {
    postMessage({ type: 'error', message: `Could not open .arzeno folder: ${error?.message || error}` });
  }
}

/** Asks an ask_user question without the chat panel (chat participant): native QuickPick and input box. */
export async function askQuestionNatively(host: HostAdapter, question: string, options: Array<{ label: string; description?: string }>, multiSelect: boolean): Promise<string | undefined> {
  type Item = PickItem & { other?: boolean };
  const items: Item[] = [
    ...options.map((option) => ({ label: option.label, detail: option.description })),
    { label: 'Other...', description: 'Type a different answer', other: true }
  ];
  const typeAnswer = async () => (await host.inputText('Arzeno question', question))?.trim() || undefined;
  if (multiSelect) {
    const picked = await host.pickItems(items, { title: 'Arzeno question', placeHolder: question, canPickMany: true });
    if (!picked || picked.length === 0) return undefined;
    const answers = picked.filter((item) => !item.other).map((item) => item.label);
    if (picked.some((item) => item.other)) {
      const typed = await typeAnswer();
      if (typed) answers.push(typed);
    }
    return answers.join(', ') || undefined;
  }
  const [picked] = await host.pickItems(items, { title: 'Arzeno question', placeHolder: question }) || [];
  if (!picked) return undefined;
  return picked.other ? typeAnswer() : picked.label;
}
