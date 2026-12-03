export const window = {
  createOutputChannel: () => ({
    appendLine: () => undefined,
    dispose: () => undefined
  }),
  showErrorMessage: async () => undefined,
  showInformationMessage: async () => undefined,
  showWarningMessage: async () => undefined
};

export const workspace = {
  workspaceFolders: [],
  asRelativePath: (value: { fsPath?: string } | string) => typeof value === 'string' ? value : value.fsPath || ''
};

export const Uri = {
  file: (fsPath: string) => ({ fsPath }),
  joinPath: (...parts: Array<{ fsPath?: string } | string>) => ({
    fsPath: parts.map((part) => typeof part === 'string' ? part : part.fsPath || '').join('/')
  })
};

export const commands = {
  executeCommand: async () => undefined
};