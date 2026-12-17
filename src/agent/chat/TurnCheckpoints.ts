import { TurnSnapshots } from '../arzeno/TurnSnapshots';

/** The project snapshots taken before each turn, so a conversation can be rewound with the files it changed. */
export class TurnCheckpoints {
  private readonly checkpoints = new Map<string, Map<number, string>>();
  private snapshotStore?: { root: string; store: TurnSnapshots };

  constructor(private readonly isEnabled: () => boolean, private readonly getProjectRoot: () => string) {}

  snapshots(): TurnSnapshots | undefined {
    if (!this.isEnabled()) return undefined;
    const root = this.getProjectRoot();
    if (this.snapshotStore?.root !== root) this.snapshotStore = { root, store: new TurnSnapshots(root) };
    return this.snapshotStore.store;
  }

  /** Saves the project's files before a turn runs (bounded wait; a failure just means no checkpoint). */
  async take(conversationId: string, messageIndex: number): Promise<void> {
    const store = this.snapshots();
    if (!store) return;
    const id = await store.checkpoint(`before message ${messageIndex}`).catch(() => undefined);
    if (!id) return;
    const map = this.checkpoints.get(conversationId) || new Map<number, string>();
    map.set(messageIndex, id);
    this.checkpoints.set(conversationId, map);
  }

  get(conversationId: string, messageIndex: number): string | undefined {
    return this.checkpoints.get(conversationId)?.get(messageIndex);
  }
}
