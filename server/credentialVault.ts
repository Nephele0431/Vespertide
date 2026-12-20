import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountProfile } from '../src/types.ts';

export interface PersistedHostSessionEntry {
  tokenHash: string; // sha256 hex of opaque session token
  expiresAt: number;
}

export interface PersistedRoomCredentials {
  bilibiliCookie?: string;
  neteaseCookie?: string;
  qqmusicCookie?: string;
  kugouCookie?: string;
  foliaToken?: string;
  accounts?: {
    bilibili?: AccountProfile;
    netease?: AccountProfile;
    qqmusic?: AccountProfile;
    kugou?: AccountProfile;
  };
  hostSessions?: PersistedHostSessionEntry[];
}

export interface PersistedVaultPayload {
  schemaVersion: 1;
  lastActiveRoomCode?: string;
  rooms: Record<string, PersistedRoomCredentials>;
}

export interface VaultLoadResult {
  status: 'fresh' | 'ok' | 'corrupt' | 'io_error' | 'key_unavailable';
  payload: PersistedVaultPayload;
  error?: string;
}

const VAULT_FILE_NAME = '.credentials.enc';
const VAULT_KEY_FILE_NAME = '.vault-key';
const VAULT_ALGO = 'aes-256-gcm';

let cachedVaultKey: Buffer | null = null;
let cachedVaultKeyDir = '';

function ensureInsideDataDir(dataDir: string, targetPath: string): boolean {
  const resolvedDir = path.resolve(dataDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedDir + path.sep);
}

function deriveKeyBuffer(rawSecret: string): Buffer {
  const trimmed = rawSecret.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(`syncbeat-vault-v1:${trimmed}`).digest();
}

function getVaultKey(
  dataDir: string,
  options: { createIfMissing: boolean },
): Buffer | null {
  const envKey = (process.env.SYNCBEAT_VAULT_KEY || '').trim();
  if (envKey) {
    return deriveKeyBuffer(envKey);
  }
  if (process.env.SYNCBEAT_VAULT_KEY_UNAVAILABLE === '1') {
    return null;
  }

  const resolvedDir = path.resolve(dataDir);

  try {
    const keyPath = path.resolve(resolvedDir, VAULT_KEY_FILE_NAME);
    if (!ensureInsideDataDir(resolvedDir, keyPath)) {
      return null;
    }
    if (fs.existsSync(keyPath)) {
      const raw = fs.readFileSync(keyPath, 'utf8').trim();
      if (raw.length >= 32) {
        return deriveKeyBuffer(raw);
      }
      // Existing key file is unreadable/truncated — NEVER overwrite it!
      return null;
    }

    if (!options.createIfMissing) {
      return null;
    }

    // Refuse to generate a brand-new key if an encrypted vault already exists without a readable key
    const vaultPath = path.resolve(resolvedDir, VAULT_FILE_NAME);
    if (fs.existsSync(vaultPath)) {
      return null;
    }

    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true });
    }
    const generated = crypto.randomBytes(32).toString('hex');
    const tmpKeyPath = `${keyPath}.tmp`;
    fs.writeFileSync(tmpKeyPath, generated, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpKeyPath, keyPath);
    return Buffer.from(generated, 'hex');
  } catch {
    return null;
  }
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function loadEncryptedVaultDetailed(dataDir: string): VaultLoadResult {
  const empty: PersistedVaultPayload = { schemaVersion: 1, rooms: {} };
  const resolvedDir = path.resolve(dataDir);
  const vaultPath = path.resolve(resolvedDir, VAULT_FILE_NAME);
  if (!ensureInsideDataDir(resolvedDir, vaultPath)) {
    return { status: 'io_error', payload: empty, error: '凭证库路径无效' };
  }
  if (!fs.existsSync(vaultPath)) {
    if (process.env.SYNCBEAT_VAULT_KEY_UNAVAILABLE === '1' && !process.env.SYNCBEAT_VAULT_KEY) {
      return {
        status: 'key_unavailable',
        payload: empty,
        error: '桌面系统安全密钥暂时不可用，已暂停覆盖写入以保护账号凭据。',
      };
    }
    return { status: 'fresh', payload: empty };
  }

  const key = getVaultKey(resolvedDir, { createIfMissing: false });
  if (!key) {
    return {
      status: 'key_unavailable',
      payload: empty,
      error: '检测到已有加密凭证库，但当前密钥不可用或无法解密；已阻止覆盖写入以防账号与 Token 丢失。',
    };
  }

  let raw = '';
  try {
    raw = fs.readFileSync(vaultPath, 'utf8').trim();
  } catch (err) {
    return {
      status: 'io_error',
      payload: empty,
      error: err instanceof Error ? `读取凭证库失败：${err.message}` : '读取凭证库失败',
    };
  }

  if (!raw) {
    return {
      status: 'corrupt',
      payload: empty,
      error: '凭证库文件为空或被截断，已阻止覆盖写入。',
    };
  }

  try {
    const envelope = JSON.parse(raw) as {
      v?: number;
      iv?: string;
      tag?: string;
      data?: string;
    };
    if (envelope.v !== 1 || !envelope.iv || !envelope.tag || !envelope.data) {
      return {
        status: 'corrupt',
        payload: empty,
        error: '凭证库封装格式损坏，已阻止覆盖写入。',
      };
    }

    const decipher = crypto.createDecipheriv(
      VAULT_ALGO,
      key,
      Buffer.from(envelope.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');

    const parsed = JSON.parse(decrypted) as Partial<PersistedVaultPayload>;
    if (!parsed || typeof parsed !== 'object') {
      return {
        status: 'corrupt',
        payload: empty,
        error: '凭证库内容结构损坏，已阻止覆盖写入。',
      };
    }
    return {
      status: 'ok',
      payload: {
        schemaVersion: 1,
        lastActiveRoomCode:
          typeof parsed.lastActiveRoomCode === 'string' ? parsed.lastActiveRoomCode : undefined,
        rooms: parsed.rooms && typeof parsed.rooms === 'object' ? parsed.rooms : {},
      },
    };
  } catch {
    return {
      status: 'corrupt',
      payload: empty,
      error: '凭证库解密失败（密钥不匹配或文件损坏），已阻止覆盖写入以保护原有数据。',
    };
  }
}

export function loadEncryptedVault(dataDir: string): PersistedVaultPayload {
  return loadEncryptedVaultDetailed(dataDir).payload;
}

export function saveEncryptedVault(dataDir: string, payload: PersistedVaultPayload): boolean {
  try {
    const resolvedDir = path.resolve(dataDir);
    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true });
    }
    const vaultPath = path.resolve(resolvedDir, VAULT_FILE_NAME);
    if (!ensureInsideDataDir(resolvedDir, vaultPath)) return false;

    const key = getVaultKey(resolvedDir, { createIfMissing: true });
    if (!key) return false;

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(VAULT_ALGO, key, iv);
    const plaintext = JSON.stringify(payload);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelope = JSON.stringify({
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    });

    const tmpPath = `${vaultPath}.tmp`;
    fs.writeFileSync(tmpPath, envelope, { encoding: 'utf8', mode: 0o600 });
    const verified = JSON.parse(fs.readFileSync(tmpPath, 'utf8')) as {
      v?: number;
      iv?: string;
      tag?: string;
      data?: string;
    };
    if (verified.v !== 1 || !verified.iv || !verified.tag || !verified.data) {
      throw new Error('Vault temp verification failed');
    }
    fs.renameSync(tmpPath, vaultPath);
    return true;
  } catch {
    return false;
  }
}
