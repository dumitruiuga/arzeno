import * as path from 'path';
import { ExtensionMessage } from '../../types';
import { HostAdapter } from '../../host/HostAdapter';
import { log } from '../../utils/Logger';
import { AgentStore } from '../AgentStore';
import { InstallScope, installFromPath, listInstalled, removeInstalled } from '../LocalInstaller';

/** Skills and agents: the online store, local installs and the list of what is installed. */
export class SkillsManager {
  constructor(
    private readonly host: HostAdapter,
    private readonly agentStore: AgentStore,
    private readonly postMessage: (message: ExtensionMessage) => void,
    private readonly sendCustomAgents: () => void
  ) {}

  /**
   * Installs skills (folders with SKILL.md) and agents (*.agent.md) from local paths. Without paths it asks for
   * folders or files first; then it asks whether to install for the user (every project) or only this project.
   */
  async installLocal(sources?: string[], pick: 'folder' | 'file' = 'folder'): Promise<void> {
    let paths = sources;
    if (!paths || paths.length === 0) {
      paths = await this.host.pickPaths({
        files: pick === 'file',
        folders: pick === 'folder',
        many: true,
        openLabel: 'Install',
        title: pick === 'file' ? 'Choose SKILL.md or *.agent.md files' : 'Choose skill folders, or a folder that contains skills and agents',
        filters: pick === 'file' ? { 'Skills and agents': ['md'] } : undefined
      });
      if (!paths || paths.length === 0) return;
    }
    const projectRoot = this.host.workspaceRoot();
    let scope: InstallScope = 'user';
    if (projectRoot) {
      const [choice] = await this.host.pickItems([
        { label: 'For me', description: '~/.arzeno · available in every project', scope: 'user' as const },
        { label: 'Only this project', description: `.arzeno in ${path.basename(projectRoot)} · can be committed and shared with the team`, scope: 'project' as const }
      ], { title: 'Where should the skills and agents be installed?' }) || [];
      if (!choice) return;
      scope = choice.scope;
    }
    const installed: string[] = [];
    const skipped: string[] = [];
    for (const sourcePath of paths) {
      try {
        const result = installFromPath(sourcePath, scope, projectRoot);
        installed.push(...result.installed.map((entry) => `${entry.kind} ${entry.name}${entry.updated ? ' (updated)' : ''}`));
        skipped.push(...result.skipped);
      } catch (error: any) {
        skipped.push(`${sourcePath}: ${error?.message || error}`);
      }
    }
    const where = scope === 'user' ? '~/.arzeno' : `${path.basename(projectRoot || '')}/.arzeno`;
    const summary = installed.length > 0
      ? `Installed in ${where}: ${installed.join(', ')}.${skipped.length > 0 ? ` Skipped: ${skipped.join(' | ')}` : ''}`
      : `Nothing was installed. ${skipped.join(' | ')}`;
    this.postMessage({ type: 'store-status', message: summary, error: installed.length === 0 });
    this.host.notify(installed.length > 0 ? 'info' : 'warning', `Arzeno: ${summary}`);
    this.sendCustomAgents();
    this.sendInstalledItems();
  }

  sendInstalledItems(): void {
    try {
      this.postMessage({ type: 'installed-items', items: listInstalled(this.host.workspaceRoot()) });
    } catch (error: any) {
      log(`Could not list installed skills and agents: ${error?.message || error}`);
    }
  }

  async removeInstalledItem(targetPath: string): Promise<void> {
    if (!await this.host.confirm(`Remove ${path.basename(targetPath)}?`, `This deletes ${targetPath}.`, 'Remove')) return;
    try {
      removeInstalled(targetPath, this.host.workspaceRoot());
      this.postMessage({ type: 'store-status', message: `Removed ${path.basename(targetPath)}.` });
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not remove: ${error?.message || error}`, error: true });
    }
    this.sendCustomAgents();
    this.sendInstalledItems();
  }

  async sendStoreItems(): Promise<void> {
    const localItems = this.agentStore.list();
    this.postMessage({ type: 'store-items', items: localItems });
    this.postMessage({ type: 'store-status', message: 'Local store loaded. Use the agent to search online skills with search_skills.' });
  }

  async installStoreItem(id: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: 'Installing store item...' });
      const item = await this.agentStore.install(id);
      this.postMessage({ type: 'store-status', message: `${item.name} installed in ~/.arzeno/${item.kind === 'skill' ? 'skills' : 'agents'}.` });
      this.sendCustomAgents();
      await this.sendStoreItems();
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not install store item: ${error?.message || error}`, error: true });
    }
  }

  async checkStoreUpdate(id: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: 'Checking the online skill version...' });
      const result = await this.agentStore.checkForUpdate(id);
      this.postMessage({ type: 'store-update-status', id, ...result });
      this.postMessage({ type: 'store-status', message: !result.installed ? 'Skill is not installed locally.' : result.updateAvailable ? 'A newer online version is available.' : 'The installed skill is up to date.' });
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not check for updates: ${error?.message || error}`, error: true });
    }
  }

  async uninstallStoreItem(id: string): Promise<void> {
    try {
      const removed = await this.agentStore.uninstall(id);
      this.postMessage({ type: 'store-status', message: removed ? 'Store item uninstalled.' : 'Store item was not installed.' });
      this.sendCustomAgents();
      await this.sendStoreItems();
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not uninstall store item: ${error?.message || error}`, error: true });
    }
  }

  async updateStoreItem(id: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: 'Checking before update...' });
      const item = await this.agentStore.update(id);
      if (!item) {
        this.postMessage({ type: 'store-status', message: 'The installed skill is already up to date.' });
        this.postMessage({ type: 'store-update-status', id, installed: true, updateAvailable: false });
        return;
      }
      this.postMessage({ type: 'store-status', message: `${item.name} updated in ~/.arzeno/skills.` });
      this.postMessage({ type: 'store-update-status', id, installed: true, updateAvailable: false });
      this.sendCustomAgents();
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: `Could not update skill: ${error?.message || error}`, error: true });
    }
  }

  async searchStore(query: string): Promise<void> {
    try {
      this.postMessage({ type: 'store-status', message: `Searching online skills for "${query.trim()}"...` });
      const items = await this.agentStore.search(query);
      this.postMessage({ type: 'store-items', items });
      this.postMessage({ type: 'store-status', message: items.length > 0 ? `${items.length} online skill(s) found.` : 'No online skills matched that search.' });
    } catch (error: any) {
      this.postMessage({ type: 'store-status', message: error?.message || String(error), error: true });
    }
  }
}
