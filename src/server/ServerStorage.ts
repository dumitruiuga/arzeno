import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { HostStorage } from '../host/HostAdapter';
import { readJsonFile, writeJsonFile, writePrivateFile } from './files';

/**
 * Server storage: state in <data>/state.json, provider API keys in <data>/secrets.enc.json encrypted with
 * AES-256-GCM. Electron's safeStorage (the desktop app) has no keychain on a headless server, so the key comes from
 * a file: a Docker secret (ARZENO_SECRET_KEY_FILE, kept off the data volume) or <data>/secrets/master.key.
 * A value that does not decrypt (wrong key, edited file) counts as missing; nothing is ever written in plain text.
 */
export class ServerStorage implements HostStorage {
  private readonly statePath: string;
  private readonly secretsPath: string;
  private readonly state: Record<string, unknown>;
  private readonly secretValues: Record<string, string>;
  private readonly key: Buffer;

  constructor(dataDir: string, secretKeyFile?: string) {
    this.statePath = path.join(dataDir, 'state.json');
    this.secretsPath = path.join(dataDir, 'secrets.enc.json');
    this.state = readJsonFile<Record<string, unknown>>(this.statePath, {});
    this.secretValues = readJsonFile<Record<string, string>>(this.secretsPath, {});
    this.key = loadKey(dataDir, secretKeyFile);
  }

  get<T>(key: string, defaultValue?: T): T {
    return (key in this.state ? this.state[key] : defaultValue) as T;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) delete this.state[key];
    else this.state[key] = value;
    writeJsonFile(this.statePath, this.state);
  }

  readonly secrets = {
    get: async (key: string): Promise<string | undefined> => {
      const stored = this.secretValues[key];
      return stored ? decrypt(this.key, stored, key) : undefined;
    },
    store: async (key: string, value: string): Promise<void> => {
      this.secretValues[key] = encrypt(this.key, value, key);
      writeJsonFile(this.secretsPath, this.secretValues);
    },
    delete: async (key: string): Promise<void> => {
      if (!(key in this.secretValues)) return;
      delete this.secretValues[key];
      writeJsonFile(this.secretsPath, this.secretValues);
    }
  };
}

/** A 32-byte key from the given file (any content, hashed), or a generated one kept in <data>/secrets/master.key. */
export function loadKey(dataDir: string, secretKeyFile?: string): Buffer {
  if (secretKeyFile) {
    const content = fs.readFileSync(secretKeyFile, 'utf8').trim();
    if (content.length < 16) throw new Error(`${secretKeyFile} is too short: use at least 32 random bytes (openssl rand -base64 32).`);
    return crypto.createHash('sha256').update(content).digest();
  }
  const keyPath = path.join(dataDir, 'secrets', 'master.key');
  try {
    const existing = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
    if (existing.length === 32) return existing;
  } catch { /* first start */ }
  const generated = crypto.randomBytes(32);
  writePrivateFile(keyPath, generated.toString('base64'));
  return generated;
}

/** iv.tag.ciphertext (base64url); the secret's name is authenticated too, so values cannot be swapped between keys. */
function encrypt(key: Buffer, value: string, name: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}

function decrypt(key: Buffer, stored: string, name: string): string | undefined {
  try {
    const [iv, tag, encrypted] = stored.split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(name, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}
