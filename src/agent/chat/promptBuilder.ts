import { PromptAttachment } from '../../types';
import { HostAdapter } from '../../host/HostAdapter';

export function getActiveFileContext(host: HostAdapter): PromptAttachment | undefined {
  const editor = host.activeEditor();
  if (!editor) return undefined;
  const fullContent = editor.getText();
  let content: string;
  let rangeLabel = 'Full file';
  if (fullContent.length <= 50000) {
    content = fullContent;
  } else {
    const startLine = Math.max(0, (editor.visibleStartLine ?? editor.cursorLine) - 40);
    const endLine = Math.min(editor.lineCount - 1, (editor.visibleEndLine ?? editor.cursorLine) + 40);
    content = editor.getText(startLine, endLine);
    rangeLabel = `Lines ${startLine + 1}-${endLine + 1} of ${editor.lineCount}`;
  }
  return {
    path: host.relativePath(editor.absolutePath),
    kind: 'file',
    content: [
      `Language: ${editor.languageId}`,
      `Cursor: line ${editor.cursorLine + 1}, column ${editor.cursorColumn + 1}`,
      rangeLabel,
      editor.selectionText ? `Selected code:\n${editor.selectionText.slice(0, 20000)}` : '',
      `File content:\n${content}`
    ].filter(Boolean).join('\n')
  };
}

/**
 * The open editor is mentioned, not pasted. The agent must read_file before editing anyway, so re-sending
 * up to 50K characters of the active file with every message only filled the context. It gets the path,
 * cursor and selection, and reads the file itself when it is relevant.
 */
export function getActiveEditorReminder(host: HostAdapter): string {
  const editor = host.activeEditor();
  if (!editor) return '';
  const relativePath = host.relativePath(editor.absolutePath);
  const selection = editor.selectionText;
  const selectionText = selection
    ? ` The user selected lines ${editor.selectionStartLine + 1}-${editor.selectionEndLine + 1}:\n\`\`\`${editor.languageId}\n${selection.length > 8000 ? `${selection.slice(0, 8000)}\n[selection truncated]` : selection}\n\`\`\``
    : ` The cursor is on line ${editor.cursorLine + 1}.`;
  return `\n\n<system-reminder>The user has ${relativePath} open in the editor (${editor.lineCount} lines).${selectionText}\nThis may or may not be related to the request. Use read_file if you need the file's content.</system-reminder>`;
}

export function buildPrompt(host: HostAdapter, content: string, attachments: PromptAttachment[] = []): string {
  const editorReminder = getActiveEditorReminder(host);
  const contextAttachments = attachments.filter((attachment) => attachment.kind !== 'image' && attachment.kind !== 'pasted-text');
  if (contextAttachments.length === 0) return `${content}${editorReminder}`;
  const attachmentBudget = 48000;
  let remaining = attachmentBudget;
  const context = contextAttachments.map((attachment) => {
    const header = `\n\n--- Attached ${attachment.kind}: ${attachment.path} ---\n`;
    const attachmentContent = attachment.content || '(folder attached; inspect its files as needed)';
    if (remaining <= 0) return `${header}(Content omitted from initial context; inspect this path with tools.)`;
    const contentBudget = Math.max(0, remaining - header.length);
    const clipped = attachmentContent.length > contentBudget
      ? `${attachmentContent.slice(0, contentBudget)}\n[Remaining content omitted; continue with read_file chunks.]`
      : attachmentContent;
    remaining -= header.length + clipped.length;
    return `${header}${clipped}`;
  }).join('');
  return `${content}${context}${editorReminder}`;
}
