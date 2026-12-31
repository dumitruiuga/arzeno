import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { AppSettings, Conversation, ConversationMessage, DEFAULT_SETTINGS } from './types';
import { HostStorage } from './host/HostAdapter';

const SETTINGS_KEY = 'arzeno.settings';
const APIKEYS_KEY = 'arzeno.apikeys';
const CONVERSATION_KEY = 'arzeno.conversation';
const CONVERSATIONS_KEY = 'arzeno.conversations';
const ACTIVE_CONVERSATION_KEY = 'arzeno.activeConversation';
const SETTINGS_FILE = 'settings.json';
const CONVERSATIONS_FILE = 'conversations.json';
/** Next to a project's conversations: which folder they belong to, so a global search can name and open it. */
const WORKSPACE_FILE = 'workspace.json';
const API_KEYS_FILE = 'api-keys.json';

const CONVERSATIONS_KEPT = 30;

/**
 * The conversations that are stored: the ones used last, and always those in `inUse` (open, or with a running agent),
 * however old. Their order stays as it is.
 */
export function conversationsToKeep(conversations: Conversation[], inUse: Iterable<string> = []): Conversation[] {
  if (conversations.length <= CONVERSATIONS_KEPT) return conversations;
  const kept = new Set(inUse);
  const recent = [...conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const { id } of recent) {
    if (kept.size >= CONVERSATIONS_KEPT) break;
    kept.add(id);
  }
  return conversations.filter((item) => kept.has(item.id));
}

/** Writes through a temporary file and a rename, so a crash never leaves half a file. */
function writeWhole(filePath: string, content: string): void {
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, 'utf8');
  try {
    fs.renameSync(temporary, filePath);
  } catch {
    // Windows refuses the rename while another program has the file open: write it in place.
    fs.writeFileSync(filePath, content, 'utf8');
    fs.rmSync(temporary, { force: true });
  }
}

/** ~/.arzeno/workspaces: one folder of conversations per project, named by workspaceIdFor(). */
export const workspacesDirectory = (): string => path.join(os.homedir(), '.arzeno', 'workspaces');

export function workspaceIdFor(workspaceRoot: string): string {
  return crypto.createHash('sha256').update(path.resolve(workspaceRoot)).digest('hex').slice(0, 16);
}

/** The conversations of one project as stored by any host (this host's storage first, then the shared file). */
export function readStoredConversations(storage: HostStorage, workspaceId: string): Conversation[] {
  const stored = storage.get<Conversation[]>(`${CONVERSATIONS_KEY}.${workspaceId}`);
  if (stored) return stored;
  try {
    const filePath = path.join(workspacesDirectory(), workspaceId, CONVERSATIONS_FILE);
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Conversation[];
  } catch { /* unreadable history counts as empty */ }
  return [];
}

/** Folder a project's stored conversations belong to, when it was recorded. */
export function readWorkspaceFolder(workspaceId: string): string | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(workspacesDirectory(), workspaceId, WORKSPACE_FILE), 'utf8')) as { path?: unknown };
    return typeof value.path === 'string' ? value.path : undefined;
  } catch {
    return undefined;
  }
}

/** Opens `conversationId` the next time that project's chat starts (another project, or a later start). */
export async function storeActiveConversation(storage: HostStorage, workspaceId: string, conversationId: string): Promise<void> {
  await storage.update(`${ACTIVE_CONVERSATION_KEY}.${workspaceId}`, conversationId);
}

/** Deletes every conversation of a project: this host's copy and the shared folder in ~/.arzeno/workspaces. */
export async function deleteStoredConversations(storage: HostStorage, workspaceId: string): Promise<void> {
  if (!/^[0-9a-f]{16}$/.test(workspaceId)) throw new Error(`Not a project id: ${workspaceId}`);
  await storage.update(`${CONVERSATIONS_KEY}.${workspaceId}`, undefined);
  await storage.update(`${CONVERSATION_KEY}.${workspaceId}`, undefined);
  await storage.update(`${ACTIVE_CONVERSATION_KEY}.${workspaceId}`, undefined);
  fs.rmSync(path.join(workspacesDirectory(), workspaceId), { recursive: true, force: true });
}

/**
 * Persists settings and conversations in the host's storage (VS Code globalState, or a JSON file in the desktop
 * app) and mirrors them to ~/.arzeno, so the extension and the desktop app share providers and conversations.
 * API keys live only in the host's encrypted secret storage.
 */
export class SettingsStore {
  private readonly storagePath = path.join(os.homedir(), '.arzeno');
  private readonly workspaceStoragePath: string;
  private readonly conversationsKey: string;
  private readonly conversationKey: string;
  private readonly activeConversationKey: string;
  private apiKeys: Record<string, string> = {};
  private readonly secretsReady: Promise<void>;
  readonly workspaceId: string;

  constructor(private storage: HostStorage, private readonly workspaceRoot: string) {
    const workspaceId = workspaceIdFor(workspaceRoot);
    this.workspaceId = workspaceId;
    this.workspaceStoragePath = path.join(this.storagePath, 'workspaces', workspaceId);
    this.conversationsKey = `${CONVERSATIONS_KEY}.${workspaceId}`;
    this.conversationKey = `${CONVERSATION_KEY}.${workspaceId}`;
    this.activeConversationKey = `${ACTIVE_CONVERSATION_KEY}.${workspaceId}`;
    this.migrateStorage();
    this.secretsReady = this.loadApiKeysIntoSecretStorage();
  }

  private async loadApiKeysIntoSecretStorage(): Promise<void> {
    let legacyKeys: Record<string, string> = {};
    try {
      const apiKeysPath = path.join(this.storagePath, API_KEYS_FILE);
      if (fs.existsSync(apiKeysPath)) {
        legacyKeys = JSON.parse(fs.readFileSync(apiKeysPath, 'utf8')) as Record<string, string>;
      }
    } catch {
      // Continue with SecretStorage and the legacy globalState fallback below.
    }

    if (Object.keys(legacyKeys).length === 0) {
      legacyKeys = this.storage.get<Record<string, string>>(APIKEYS_KEY, {});
    }

    for (const [providerId, value] of Object.entries(legacyKeys)) {
      if (!value) continue;
      const secretKey = `arzeno.provider-api-key.${providerId}`;
      const existing = await this.storage.secrets.get(secretKey);
      if (!existing) {
        try {
          await this.storage.secrets.store(secretKey, value);
        } catch {
          // Encryption unavailable: keep the key in memory only; it will not persist.
        }
      }
    }

    const rawSettings = this.storage.get<Partial<AppSettings>>(SETTINGS_KEY);
    const providerIds = rawSettings?.providers?.map((provider) => provider.id) || [];
    for (const providerId of [...new Set([...Object.keys(legacyKeys), ...providerIds])]) {
      const value = await this.storage.secrets.get(`arzeno.provider-api-key.${providerId}`);
      if (value) this.apiKeys[providerId] = value;
    }

    if (Object.keys(legacyKeys).length > 0) {
      try { fs.rmSync(path.join(this.storagePath, API_KEYS_FILE), { force: true }); } catch { /* best effort cleanup */ }
      await this.storage.update(APIKEYS_KEY, undefined);
    }
  }

  async ready(): Promise<void> {
    await this.secretsReady;
  }

  private migrateStorage(): void {
    fs.mkdirSync(this.storagePath, { recursive: true });
    const legacyPath = this.storage.legacyStoragePath;
    if (!legacyPath) return;
    for (const fileName of [SETTINGS_FILE, CONVERSATIONS_FILE]) {
      const target = path.join(this.storagePath, fileName);
      const source = path.join(legacyPath, fileName);
      if (fs.existsSync(target) || !fs.existsSync(source)) continue;
      try {
        fs.renameSync(source, target);
      } catch {
        fs.copyFileSync(source, target);
      }
    }
  }

  read(): AppSettings {
    let raw = this.storage.get<Partial<AppSettings>>(SETTINGS_KEY);
    if (!raw) try {
      const filePath = path.join(this.storagePath, SETTINGS_FILE);
      if (fs.existsSync(filePath)) {
        raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<AppSettings>;
      }
    } catch {
      // Fall back to globalState when the file is unavailable or invalid.
    }
    // Only known settings are kept: options of removed engines in an older settings file are dropped on load.
    const current = Object.fromEntries(Object.entries(raw || {}).filter(([key]) => key in DEFAULT_SETTINGS)) as Partial<AppSettings>;
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...current,
      providers: raw?.providers ?? DEFAULT_SETTINGS.providers
    };

    // Merge stored API keys back into provider list
    if (settings.providers.length > 0) {
      settings.providers = settings.providers.map((p) => ({
        ...p,
        apiKey: this.apiKeys[p.id] ?? ''
      }));
    }

    return settings;
  }

  async write(settings: AppSettings): Promise<void> {
    await this.secretsReady;
    const activeProviderIds = new Set<string>();
    for (const p of settings.providers) {
      activeProviderIds.add(p.id);
      if (p.apiKey) {
        this.apiKeys[p.id] = p.apiKey;
        await this.storage.secrets.store(`arzeno.provider-api-key.${p.id}`, p.apiKey);
      } else {
        delete this.apiKeys[p.id];
        await this.storage.secrets.delete(`arzeno.provider-api-key.${p.id}`);
      }
    }
    for (const providerId of Object.keys(this.apiKeys)) {
      if (!activeProviderIds.has(providerId)) {
        delete this.apiKeys[providerId];
        await this.storage.secrets.delete(`arzeno.provider-api-key.${providerId}`);
      }
    }
    // Strip API keys from what we store in globalState (non-secret)
    const safeProviders = settings.providers.map(({ apiKey, ...rest }) => ({ ...rest, apiKey: '' }));
    const safeSettings: AppSettings = { ...settings, providers: safeProviders };
    fs.mkdirSync(this.storagePath, { recursive: true });
    fs.writeFileSync(path.join(this.storagePath, SETTINGS_FILE), JSON.stringify(safeSettings, null, 2), 'utf8');
    await this.storage.update(SETTINGS_KEY, safeSettings);
  }

  readConversation(): ConversationMessage[] {
    return this.storage.get<ConversationMessage[]>(this.conversationKey, []);
  }

  async writeConversation(messages: ConversationMessage[]): Promise<void> {
    await this.storage.update(this.conversationKey, messages.slice(-200));
  }

  readConversations(): Conversation[] {
    return readStoredConversations(this.storage, this.workspaceId);
  }

  /** The conversation that was open last (or that a search result asked to open), if any. */
  readActiveConversationId(): string | undefined {
    return this.storage.get<string>(this.activeConversationKey);
  }

  async writeActiveConversationId(conversationId: string): Promise<void> {
    if (this.storage.get<string>(this.activeConversationKey) !== conversationId) await this.storage.update(this.activeConversationKey, conversationId);
  }

  /** `inUse`: conversations kept whatever their age (the open one, those with a running agent). */
  async writeConversations(conversations: Conversation[], inUse: Iterable<string> = []): Promise<void> {
    const stored = conversationsToKeep(conversations, inUse);
    fs.mkdirSync(this.workspaceStoragePath, { recursive: true });
    writeWhole(path.join(this.workspaceStoragePath, CONVERSATIONS_FILE), JSON.stringify(stored, null, 2));
    const workspaceFile = path.join(this.workspaceStoragePath, WORKSPACE_FILE);
    if (!fs.existsSync(workspaceFile)) {
      try { fs.writeFileSync(workspaceFile, JSON.stringify({ path: path.resolve(this.workspaceRoot) }, null, 2), 'utf8'); } catch { /* only names the project in searches */ }
    }
    await this.storage.update(this.conversationsKey, stored);
    await this.storage.update(this.conversationKey, conversations[conversations.length - 1]?.messages || []);
  }
}
