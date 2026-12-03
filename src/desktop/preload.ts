import { contextBridge, ipcRenderer } from 'electron';

/**
 * Gives the shared chat UI the same API it has in VS Code: acquireVsCodeApi().postMessage() sends to the app,
 * and messages from the app arrive as window "message" events. The UI code does not know which host it runs in.
 */
let state: unknown;
contextBridge.exposeInMainWorld('acquireVsCodeApi', () => ({
  postMessage: (message: unknown) => ipcRenderer.send('ui-message', message),
  getState: () => state,
  setState: (next: unknown) => { state = next; return next; }
}));

ipcRenderer.on('host-message', (_event, message) => {
  window.postMessage(message, '*');
});

// Forward free-text input answers from the modal window to the main process.
ipcRenderer.on('desktop-input-answer', (_event, message) => {
  ipcRenderer.send('desktop-input-answer', message);
});
