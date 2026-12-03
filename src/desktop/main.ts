import * as fs from 'fs';
import * as path from 'path';
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import { ChatController } from '../agent/ChatController';
import { killAllBackgroundShells } from '../agent/arzeno/ArzenoAgent';
import { configureRipgrep, findBundledRipgrep } from '../agent/arzeno/Ripgrep';
import { closeBrowser } from '../agent/browser/BrowserSession';
import { WebviewMessage } from '../types';
import { configureLogger, log } from '../utils/Logger';
import { deleteStoredConversations } from '../settings';
import { DesktopHost, DesktopProjects } from './DesktopHost';
import { DesktopStorage } from './DesktopStorage';

/**
 * Arzeno desktop app (Windows, macOS, Linux): the same chat controller, agent and UI as the VS Code extension,
 * in its own window. Several project folders can be open: each has its own controller (and agent) that keeps
 * running in the background while another project is on screen.
 */

const LAST_FOLDER_KEY = 'desktop.lastFolder';
const PROJECTS_KEY = 'desktop.projects';
const WINDOW_BOUNDS_KEY = 'desktop.windowBounds';

let storage: DesktopStorage;
let mainWindow: BrowserWindow | undefined;
let currentFolder: string | undefined;
const controllers = new Map<string, ChatController>();

const projectKey = (folder: string) => {
  const resolved = path.resolve(folder);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
};
const activeController = () => (currentFolder ? controllers.get(projectKey(currentFolder)) : undefined);

function projectFolders(): string[] {
  return (storage.get<string[]>(PROJECTS_KEY) || []).filter(isDirectory);
}

const projects: DesktopProjects = {
  list: () => projectFolders().map((folder) => ({
    name: path.basename(folder),
    path: folder,
    active: Boolean(currentFolder && projectKey(folder) === projectKey(currentFolder)),
    working: controllers.get(projectKey(folder))?.isWorking() || false
  })),
  add: async () => {
    const folder = await chooseFolder(mainWindow);
    if (folder) await openFolder(folder);
  },
  switchTo: async (folder) => {
    if (isDirectory(folder)) await openFolder(folder);
  },
  remove: async (folder) => {
    const key = projectKey(folder);
    if (currentFolder && key === projectKey(currentFolder)) return;
    const running = controllers.get(key);
    if (running?.isWorking() && mainWindow) {
      const { response } = await dialog.showMessageBox(mainWindow, { type: 'warning', message: `An agent is still working in ${path.basename(folder)}.`, detail: 'Removing the project stops showing it here; the run continues until it ends.', buttons: ['Remove', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
      if (response !== 0) return;
    }
    if (running && !running.isWorking()) {
      running.onUiClosed();
      controllers.delete(key);
    }
    await storage.update(PROJECTS_KEY, projectFolders().filter((item) => projectKey(item) !== key));
  },
  openConversation: async (folder, workspaceId, conversationId) => {
    if (!isDirectory(folder)) {
      if (mainWindow) void dialog.showMessageBox(mainWindow, { type: 'warning', message: 'That project folder no longer exists.', detail: folder, noLink: true });
      return;
    }
    // A project that is already running shows the conversation itself; a new one starts on it (stored as active).
    [...controllers.values()].find((controller) => controller.workspaceId === workspaceId)?.openConversation(conversationId);
    await openFolder(folder);
  },
  deleteProject: async (workspaceId, folder) => {
    const live = [...controllers.entries()].find(([, controller]) => controller.workspaceId === workspaceId);
    if (live?.[1].isWorking()) {
      if (mainWindow) await dialog.showMessageBox(mainWindow, { type: 'warning', message: 'An agent is still working in that project.', detail: 'Stop it first, then delete the project.', noLink: true });
      return;
    }
    const keys = new Set([live?.[0], folder ? projectKey(folder) : undefined].filter(Boolean) as string[]);
    const wasActive = Boolean(currentFolder && keys.has(projectKey(currentFolder)));
    if (live) {
      live[1].dispose();
      controllers.delete(live[0]);
    }
    await storage.update(PROJECTS_KEY, projectFolders().filter((item) => !keys.has(projectKey(item))));
    await deleteStoredConversations(storage, workspaceId);
    log(`desktop: deleted the conversations of ${folder || workspaceId}`);
    if (!wasActive) {
      activeController()?.sendProjects();
      return;
    }
    // The project on screen is gone: show another one, or ask for a folder (cancelling reopens it, now empty).
    const next = projectFolders()[0] || await chooseFolder(mainWindow) || currentFolder;
    if (next) await openFolder(next);
  },
  backgroundActivity: () => activeController()?.sendProjects()
};

// The agent reads the user's project with fs. Electron's fs would treat any app.asar in it (an Electron project's
// build output) as a folder and keep the file open, so that project could no longer be rebuilt while Arzeno runs.
// The app's own files are bundled into main.js or loaded by Electron itself, so they need no asar support here.
process.noAsar = true;

app.setName('Arzeno');
const smokeTest = !!process.env.ARZENO_SMOKE_SCREENSHOT;
if (smokeTest) {
  // A smoke run must not collide with an Arzeno the user has open: separate profile, no single-instance lock.
  app.setPath('userData', path.join(app.getPath('temp'), 'arzeno-smoke'));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
}

function setupLogging(): void {
  const logFile = path.join(app.getPath('userData'), 'arzeno.log');
  configureLogger({
    appendLine: (line) => {
      try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, 'utf8'); } catch { /* best effort */ }
    }
  });
}

/** Reuses the ripgrep binary of a local VS Code install when there is one; otherwise search uses the JS walker. */
function setupRipgrep(): void {
  const candidates = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft VS Code'),
    '/Applications/Visual Studio Code.app/Contents/Resources/app',
    '/usr/share/code/resources/app'
  ].filter(Boolean) as string[];
  for (const base of candidates) {
    const roots = [path.join(base, 'resources', 'app'), base];
    try {
      for (const entry of fs.readdirSync(base)) roots.push(path.join(base, entry, 'resources', 'app'));
    } catch { /* not installed here */ }
    for (const root of roots) {
      const found = findBundledRipgrep(root);
      if (found) {
        configureRipgrep(found);
        log(`desktop: ripgrep ${found}`);
        return;
      }
    }
  }
  log('desktop: ripgrep not found, using the built-in search');
}

async function chooseFolder(window?: BrowserWindow): Promise<string | undefined> {
  const options = { title: 'Open a project folder for Arzeno', properties: ['openDirectory' as const] };
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? undefined : result.filePaths[0];
}

/**
 * Shows a project: adds it to the list, creates its controller the first time, and reloads the UI, which
 * reconnects to that controller through "webview-ready". Other projects' controllers keep running.
 */
async function openFolder(folder: string): Promise<void> {
  if (!mainWindow) return;
  const window = mainWindow;
  const key = projectKey(folder);
  currentFolder = folder;
  await storage.update(LAST_FOLDER_KEY, folder);
  const known = projectFolders();
  if (!known.some((item) => projectKey(item) === key)) await storage.update(PROJECTS_KEY, [...known, folder]);
  if (!controllers.has(key)) {
    controllers.set(key, new ChatController(new DesktopHost(window, folder, storage, projects, () => Boolean(currentFolder && projectKey(currentFolder) === key))));
  }
  window.setTitle(`Arzeno — ${path.basename(folder)}`);
  app.addRecentDocument(folder);
  await mainWindow.loadFile(path.join(__dirname, 'index.html'));
  log(`desktop: opened ${folder}`);
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Folder…',
          accelerator: 'CmdOrCtrl+O',
          click: async () => {
            const folder = await chooseFolder(mainWindow);
            if (folder) await openFolder(folder);
          }
        },
        {
          label: 'Reveal Folder',
          click: () => { if (currentFolder) void shell.openPath(currentFolder); }
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }]
    },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow(): Promise<void> {
  const bounds = storage.get<{ width: number; height: number; x?: number; y?: number }>(WINDOW_BOUNDS_KEY);
  mainWindow = new BrowserWindow({
    width: bounds?.width || 1100,
    height: bounds?.height || 820,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 420,
    minHeight: 500,
    title: 'Arzeno',
    backgroundColor: '#151517',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  // Links in answers open in the browser; the app window never navigates away from the chat.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });
  mainWindow.on('close', () => {
    if (mainWindow) void storage.update(WINDOW_BOUNDS_KEY, mainWindow.getBounds());
  });
  mainWindow.on('closed', () => {
    for (const item of controllers.values()) item.onUiClosed();
    controllers.clear();
    mainWindow = undefined;
  });

  // A folder given on the command line ("arzeno D:\project") wins over the last one opened.
  const fromArgs = process.argv.slice(1).find((arg) => !arg.startsWith('-') && !arg.endsWith('.js') && isDirectory(arg));
  const remembered = storage.get<string>(LAST_FOLDER_KEY);
  const folder = fromArgs ? path.resolve(fromArgs) : remembered && isDirectory(remembered) ? remembered : await chooseFolder();
  if (!folder) {
    app.quit();
    return;
  }
  await openFolder(folder);
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

ipcMain.on('ui-message', (event, message: WebviewMessage) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const controller = activeController();
  if (message?.type === 'webview-ready') {
    log('desktop: UI connected');
    controller?.onUiOpened();
    scheduleSmokeScreenshot();
  }
  void controller?.handleMessage(message);
});

/** Development check: ARZENO_SMOKE_SCREENSHOT=<file.png> saves a capture of the loaded window and quits. */
function scheduleSmokeScreenshot(): void {
  const target = process.env.ARZENO_SMOKE_SCREENSHOT;
  if (!target || !mainWindow) return;
  const window = mainWindow;
  const width = Number(process.env.ARZENO_SMOKE_WIDTH);
  if (width > 0) window.setContentSize(width, Number(process.env.ARZENO_SMOKE_HEIGHT) || 860);
  setTimeout(async () => {
    // ARZENO_SMOKE_EVAL: JavaScript run in the UI first (open a panel, click a button) to capture that state.
    if (process.env.ARZENO_SMOKE_EVAL) {
      await window.webContents.executeJavaScript(process.env.ARZENO_SMOKE_EVAL).catch((error) => log(`desktop: smoke eval failed: ${error}`));
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    const image = await window.webContents.capturePage();
    fs.writeFileSync(target, image.toPNG());
    log(`desktop: smoke screenshot saved to ${target}`);
    app.quit();
  }, Number(process.env.ARZENO_SMOKE_DELAY_MS || 2500));
}

app.on('second-instance', () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.focus();
});

app.whenReady().then(async () => {
  storage = new DesktopStorage(app.getPath('userData'));
  setupLogging();
  setupRipgrep();
  buildMenu();
  await createWindow();
  if (!storage.encryptionAvailable && mainWindow) {
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      message: 'Arzeno: OS encryption unavailable',
      detail: 'Your operating system does not provide encryption (DPAPI / Keychain / libsecret). API keys will not be saved to disk and will be lost when you close the app. Enter them again on each start.',
      buttons: ['OK'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // Dev servers and watchers started by the agent must not outlive the app, nor its browser window.
  killAllBackgroundShells();
  void closeBrowser();
});
