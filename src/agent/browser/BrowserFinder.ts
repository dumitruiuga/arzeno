import * as fs from 'fs';
import * as path from 'path';

/**
 * Finds an installed Chromium-based browser: Chrome first, then Edge (always present on Windows), Brave and Chromium.
 * ARZENO_BROWSER (a path to the executable) overrides the search.
 */
export function findBrowser(): { name: string; executable: string } | undefined {
  const override = process.env.ARZENO_BROWSER;
  if (override && fs.existsSync(override)) return { name: path.basename(override, path.extname(override)), executable: override };
  for (const candidate of candidates()) {
    if (candidate.executable && fs.existsSync(candidate.executable)) return candidate;
  }
  return undefined;
}

function candidates(): Array<{ name: string; executable: string }> {
  const env = process.env;
  if (process.platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean) as string[];
    const at = (...parts: string[]) => roots.map((root) => path.join(root, ...parts));
    return [
      ...at('Google', 'Chrome', 'Application', 'chrome.exe').map((executable) => ({ name: 'Chrome', executable })),
      ...at('Microsoft', 'Edge', 'Application', 'msedge.exe').map((executable) => ({ name: 'Edge', executable })),
      ...at('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe').map((executable) => ({ name: 'Brave', executable })),
      ...at('Chromium', 'Application', 'chrome.exe').map((executable) => ({ name: 'Chromium', executable }))
    ];
  }
  if (process.platform === 'darwin') {
    const apps = ['/Applications', path.join(env.HOME || '', 'Applications')];
    const at = (app: string, binary: string) => apps.map((root) => path.join(root, `${app}.app`, 'Contents', 'MacOS', binary));
    return [
      ...at('Google Chrome', 'Google Chrome').map((executable) => ({ name: 'Chrome', executable })),
      ...at('Microsoft Edge', 'Microsoft Edge').map((executable) => ({ name: 'Edge', executable })),
      ...at('Brave Browser', 'Brave Browser').map((executable) => ({ name: 'Brave', executable })),
      ...at('Chromium', 'Chromium').map((executable) => ({ name: 'Chromium', executable }))
    ];
  }
  const dirs = (env.PATH || '').split(path.delimiter).concat(['/usr/bin', '/snap/bin', '/usr/local/bin']);
  const names: Array<[string, string]> = [
    ['Chrome', 'google-chrome'], ['Chrome', 'google-chrome-stable'], ['Chromium', 'chromium'], ['Chromium', 'chromium-browser'],
    ['Edge', 'microsoft-edge'], ['Edge', 'microsoft-edge-stable'], ['Brave', 'brave-browser']
  ];
  return names.flatMap(([name, binary]) => dirs.map((dir) => ({ name, executable: path.join(dir, binary) })));
}
