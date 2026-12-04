import * as fs from 'fs';
import * as path from 'path';
import { safeStorage } from 'electron';
import { HostStorage } from '../host/HostAdapter';

/**
 * Desktop storage: state in <userData>/state.json, API keys in <userData>/secrets.json encrypted with the OS
 * keychain through Electron's safeStorage (DPAPI on Windows, Keychain on macOS, libsecret on Linux).
 */
export class DesktopStorage implements HostStorage {
  private readonly statePath: string;
  private readonly secretsPath: string;
  private state: Record<string, unknown>;
  private secretValues: Record<string, string>;
  readonly encryptionAvailable: boolean;

  constructor(userDataPath: string) {
    fs.mkdirSync(userDataPath, { recursive: true });
    this.statePath = path.join(userDataPath, 'state.json');
    this.secretsPath = path.join(userDataPath, 'secrets.json');
    this.state = readJson(this.statePath);
    this.secretValues = readJson(this.secretsPath) as Record<string, string>;
    this.encryptionAvailable = safeStorage.isEncryptionAvailable();
    if (!this.encryptionAvailable) {
      console.warn('desktop: OS encryption is unavailable; API keys will not persist across restarts.');
    }
  }

  get<T>(key: string, defaultValue?: T): T {
    return (key in this.state ? this.state[key] : defaultValue) as T;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) delete this.state[key];
    else this.state[key] = value;
    writeJson(this.statePath, this.state);
  }

  readonly secrets = {
    get: async (key: string): Promise<string | undefined> => {
      const stored = this.secretValues[key];
      if (!stored) return undefined;
      try {
        return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(stored, 'base64')) : undefined;
      } catch {
        return undefined;
      }
    },
    store: async (key: string, value: string): Promise<void> => {
      // Never write a key in plain text: without OS encryption the key is kept for this session only.
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('OS encryption is unavailable: the API key will not persist across restarts.');
      }
      this.secretValues[key] = safeStorage.encryptString(value).toString('base64');
      writeJson(this.secretsPath, this.secretValues);
    },
    delete: async (key: string): Promise<void> => {
      if (!(key in this.secretValues)) return;
      delete this.secretValues[key];
      writeJson(this.secretsPath, this.secretValues);
    }
  };
}

function readJson(filePath: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function writeJson(filePath: string, value: unknown): void {
  const temporary = `${filePath}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temporary, filePath);
}
