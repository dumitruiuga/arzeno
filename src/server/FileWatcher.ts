import * as path from 'path';
import { watch, FSWatcher } from 'chokidar';
import { IGNORED_DIRECTORIES } from './FileService';

export interface FsEvent { kind: 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir'; path: string }

/**
 * Watches one project folder while a browser tab shows it, so the file tree and open editors follow what the agent
 * (or anything else) changes. Dependency and build folders are not watched; events are sent in batches.
 * ARZENO_WATCH_POLLING=1 polls instead, for network volumes (NFS, SMB) where change notifications do not arrive.
 */
export class FileWatcher {
  private watcher?: FSWatcher;
  private pending: FsEvent[] = [];
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly root: string,
    private readonly onEvents: (events: FsEvent[]) => void,
    private readonly options: { polling?: boolean; batchMs?: number } = {}
  ) {}

  start(): void {
    if (this.watcher) return;
    const root = path.resolve(this.root);
    this.watcher = watch(root, {
      ignoreInitial: true,
      followSymlinks: false,
      depth: 30,
      usePolling: this.options.polling,
      interval: 1000,
      ignored: (target: string) => {
        const relative = path.relative(root, target);
        if (!relative) return false;
        return relative.split(path.sep).some((part) => IGNORED_DIRECTORIES.has(part));
      },
      awaitWriteFinish: false
    });
    for (const kind of ['add', 'change', 'unlink', 'addDir', 'unlinkDir'] as const) {
      this.watcher.on(kind, (target: string) => this.push({ kind, path: path.relative(root, target).replace(/\\/g, '/') }));
    }
    // A watch limit or a vanished folder must not take the server down; the tree still loads on demand.
    this.watcher.on('error', () => undefined);
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = [];
    const watcher = this.watcher;
    this.watcher = undefined;
    await watcher?.close();
  }

  private push(event: FsEvent): void {
    if (!event.path) return;
    this.pending.push(event);
    if (this.pending.length > 2000) this.pending = this.pending.slice(-2000);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        const batch = this.pending;
        this.pending = [];
        if (batch.length) this.onEvents(batch);
      }, this.options.batchMs ?? 150);
    }
  }
}
