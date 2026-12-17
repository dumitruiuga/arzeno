import { ExtensionMessage } from '../../types';
import { HostAdapter } from '../../host/HostAdapter';
import { APP_VERSION, CHECK_INTERVAL_MS, checkForUpdate, CheckResult, RELEASES_PAGE, toUpdateInfo } from '../../update/Updates';

/** The About section's update check and install, on top of the host (storage, notifications, installer). */
export class UpdateManager {
  private readonly updateCacheKey = 'arzeno.update.check';
  private readonly updateNotifiedKey = 'arzeno.update.notified';

  constructor(
    private readonly host: HostAdapter,
    private readonly postMessage: (message: ExtensionMessage) => void,
    private readonly isWorking: () => boolean
  ) {}

  private updateCapability(): { canInstall: boolean; installHint?: string } {
    if (this.host.updateCapability) return this.host.updateCapability();
    const where = this.host.kind === 'web'
      ? 'On the server, pull the new image and restart the container (docs/SELF_HOSTING.md).'
      : this.host.kind === 'vscode'
        ? 'The VS Code extension updates from the Marketplace. To install this one now, download the .vsix from the release page.'
        : 'Download the new version from the release page.';
    return { canInstall: false, installHint: where };
  }

  /** Sends the About section what is known: the last check (cached), plus the given changes. */
  private sendUpdate(extra: Partial<import('../../types').UpdateInfo> = {}, result?: CheckResult): void {
    const capability = this.updateCapability();
    const checked = result ?? this.host.storage.get<CheckResult>(this.updateCacheKey);
    const info = checked
      ? toUpdateInfo(checked, capability, { releasesUrl: RELEASES_PAGE, ...extra })
      : { current: APP_VERSION, available: false, canInstall: capability.canInstall, installHint: capability.installHint, releasesUrl: RELEASES_PAGE, ...extra };
    this.postMessage({ type: 'update-info', info });
  }

  /**
   * Looks for a newer release. Reuses a check from the last 12 hours unless forced. With `notify`, a version that
   * has not been announced yet gets one notice from the host (desktop notification, VS Code message, server banner).
   */
  async refreshUpdate(force: boolean, notify = false): Promise<void> {
    const cached = this.host.storage.get<CheckResult>(this.updateCacheKey);
    if (!force && cached && Date.now() - cached.checkedAt < CHECK_INTERVAL_MS) {
      this.sendUpdate({}, cached);
      return;
    }
    this.sendUpdate({ checking: true });
    try {
      const result = await checkForUpdate();
      await this.host.storage.update(this.updateCacheKey, result);
      this.sendUpdate({ checking: false, error: undefined }, result);
      if (notify && result.available && result.latest && this.host.storage.get<string>(this.updateNotifiedKey) !== result.latest.version) {
        await this.host.storage.update(this.updateNotifiedKey, result.latest.version);
        this.host.notify('info', `Arzeno ${result.latest.version} is available (you have ${result.current}). Open Settings, then About, to update.`);
      }
    } catch (error: any) {
      this.sendUpdate({ checking: false, error: `Could not check for updates (${error?.message || String(error)}). The releases are on ${RELEASES_PAGE}.` });
    }
  }

  /** Installs the new version where the host can; the agent must be idle, because the app restarts. */
  async installUpdate(): Promise<void> {
    const capability = this.updateCapability();
    if (!capability.canInstall || !this.host.installUpdate) {
      this.sendUpdate({ installMessage: capability.installHint });
      return;
    }
    if (this.isWorking()) {
      this.sendUpdate({ installMessage: 'Stop the agent first: installing the update restarts Arzeno.' });
      return;
    }
    this.sendUpdate({ installing: true, installMessage: undefined });
    try {
      const message = await this.host.installUpdate();
      this.sendUpdate({ installing: false, installMessage: message });
    } catch (error: any) {
      this.sendUpdate({ installing: false, installMessage: `The update failed (${error?.message || String(error)}). Download the new version from ${RELEASES_PAGE}.` });
    }
  }
}
