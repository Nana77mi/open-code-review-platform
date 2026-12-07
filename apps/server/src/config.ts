import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  reposDir: string;
  worktreesDir: string;
  runsDir: string;
  webDistDir: string;
  jwtSecret: string;
  encryptionKey: Buffer;
  adminUsername: string;
  adminPassword: string;
  ocrBin: string;
  opencodeBin: string;
  defaultLlmBaseUrl: string;
  defaultLlmApiKey: string;
  defaultLlmModel: string;
  maxWorkerConcurrency: number;
  cookieSecure: boolean;
}

interface PersistedSecrets {
  jwtSecret: string;
  encryptionKeyHex: string;
}

function loadOrCreateSecrets(dataDir: string): PersistedSecrets {
  fs.mkdirSync(dataDir, { recursive: true });
  const secretsPath = path.join(dataDir, '.secrets.json');
  if (fs.existsSync(secretsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) as Partial<PersistedSecrets>;
      if (parsed.jwtSecret && parsed.encryptionKeyHex && parsed.encryptionKeyHex.length === 64) {
        return {
          jwtSecret: parsed.jwtSecret,
          encryptionKeyHex: parsed.encryptionKeyHex,
        };
      }
    } catch {
      // Fall through to regenerate
    }
  }
  const generated: PersistedSecrets = {
    jwtSecret: crypto.randomBytes(32).toString('hex'),
    encryptionKeyHex: crypto.randomBytes(32).toString('hex'),
  };
  fs.writeFileSync(secretsPath, JSON.stringify(generated, null, 2), { mode: 0o600 });
  return generated;
}

function deriveEncryptionKey(rawKey: string | undefined, fallbackHex: string): Buffer {
  if (!rawKey || !rawKey.trim()) {
    return Buffer.from(fallbackHex, 'hex');
  }
  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(trimmed).digest();
}

export function loadConfig(): ServerConfig {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
  const secrets = loadOrCreateSecrets(dataDir);

  const reposDir = path.join(dataDir, 'repos');
  const worktreesDir = path.join(dataDir, 'worktrees');
  const runsDir = path.join(dataDir, 'runs');
  fs.mkdirSync(reposDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const webDistDir = path.resolve(
    process.env.WEB_DIST_DIR || path.join(import.meta.dirname, '../../web/dist'),
  );

  return {
    host: process.env.HOST || '0.0.0.0',
    port: Number(process.env.PORT || 3000),
    dataDir,
    dbPath: path.join(dataDir, 'review-platform.sqlite'),
    reposDir,
    worktreesDir,
    runsDir,
    webDistDir,
    jwtSecret: process.env.JWT_SECRET?.trim() || secrets.jwtSecret,
    encryptionKey: deriveEncryptionKey(process.env.ENCRYPTION_KEY, secrets.encryptionKeyHex),
    adminUsername: process.env.ADMIN_USERNAME?.trim() || 'admin',
    adminPassword: process.env.ADMIN_PASSWORD?.trim() || 'admin123',
    ocrBin: process.env.OCR_BIN?.trim() || 'ocr',
    opencodeBin: process.env.OPENCODE_BIN?.trim() || 'opencode',
    defaultLlmBaseUrl: process.env.DEFAULT_LLM_BASE_URL?.trim() || 'https://api.deepseek.com/v1',
    defaultLlmApiKey: process.env.DEFAULT_LLM_API_KEY?.trim() || process.env.DEEPSEEK_API_KEY?.trim() || '',
    defaultLlmModel: process.env.DEFAULT_LLM_MODEL?.trim() || 'deepseek-chat',
    maxWorkerConcurrency: Math.max(1, Math.min(8, Number(process.env.MAX_WORKER_CONCURRENCY || 2))),
    cookieSecure: process.env.COOKIE_SECURE === 'true',
  };
}
