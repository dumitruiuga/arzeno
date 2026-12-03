import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import { compareVersions, includesPrereleases, RELEASES_PAGE } from '../update/Updates';

/**
 * Installing a new version from inside the app. electron-updater reads the release files that the release build
 * uploads (latest.yml, the installer and its block map) from GitHub. Only the installers it can replace are offered:
 * Windows setup and the Linux AppImage. The others get the release page.
 */

export function updateCapability(): { canInstall: boolean; installHint?: string } {
  if (!app.isPackaged) {
    return { canInstall: false, installHint: `Updates install from the packaged app. Download the new version from ${RELEASES_PAGE}.` };
  }
  if (process.platform === 'darwin') {
    return { canInstall: false, installHint: `The macOS app is not signed yet, so it cannot update itself. Download the new version from ${RELEASES_PAGE}.` };
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return { canInstall: false, installHint: `The portable version does not update itself. Download the new one from ${RELEASES_PAGE}.` };
  }
  if (process.platform === 'linux' && !process.env.APPIMAGE) {
    return { canInstall: false, installHint: `The .deb package updates through your package manager. Download the new .deb from ${RELEASES_PAGE}.` };
  }
  return { canInstall: true };
}

/** Downloads the newer version and restarts the app to install it. Resolves with what happened. */
export async function installUpdate(): Promise<string> {
  const current = app.getVersion();
  autoUpdater.autoDownload = false;
  autoUpdater.allowPrerelease = includesPrereleases(current);
  const check = await autoUpdater.checkForUpdates();
  const remote = check?.updateInfo?.version;
  if (!remote || compareVersions(remote, current) <= 0) return `You have the latest version (${current}).`;
  await autoUpdater.downloadUpdate();
  // After the reply has been sent: the install closes the app.
  setTimeout(() => autoUpdater.quitAndInstall(false, true), 500);
  return `Arzeno ${remote} is downloaded. Restarting to install it.`;
}
