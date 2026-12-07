import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SystemSettingsPayload } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import { encryptSecret, generateStrongPassword, hashPassword } from '../utils/crypto.js';

export type AppDb = DatabaseSync;

export function createDatabase(config: ServerConfig): AppDb {
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 10000;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS repositories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL DEFAULT 'gitlab',
      git_url TEXT NOT NULL,
      auth_type TEXT NOT NULL DEFAULT 'token',
      auth_username TEXT NOT NULL DEFAULT '',
      encrypted_token TEXT NOT NULL DEFAULT '',
      ssl_verify INTEGER NOT NULL DEFAULT 1,
      default_target_branch TEXT NOT NULL DEFAULT 'main',
      exclude_patterns TEXT NOT NULL DEFAULT '',
      custom_guidelines TEXT NOT NULL DEFAULT '',
      last_fetched_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS review_tasks (
      id TEXT PRIMARY KEY,
      repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      creator_id TEXT NOT NULL REFERENCES users(id),
      source_branch TEXT NOT NULL,
      target_branch TEXT NOT NULL,
      mr_description TEXT NOT NULL DEFAULT '',
      engine_mode TEXT NOT NULL DEFAULT 'two_stage',
      base_commit_override TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      current_stage TEXT NOT NULL DEFAULT 'queued',
      latest_verdict TEXT,
      latest_round_no INTEGER NOT NULL DEFAULT 1,
      latest_head_sha TEXT NOT NULL DEFAULT '',
      blocker_count INTEGER NOT NULL DEFAULT 0,
      major_count INTEGER NOT NULL DEFAULT 0,
      minor_count INTEGER NOT NULL DEFAULT 0,
      info_count INTEGER NOT NULL DEFAULT 0,
      latest_duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON review_tasks(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON review_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_repo_id ON review_tasks(repo_id);

    CREATE TABLE IF NOT EXISTS review_rounds (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES review_tasks(id) ON DELETE CASCADE,
      round_no INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      current_stage TEXT NOT NULL DEFAULT 'queued',
      verdict TEXT,
      head_sha TEXT NOT NULL DEFAULT '',
      merge_base_sha TEXT NOT NULL DEFAULT '',
      base_commit_override TEXT NOT NULL DEFAULT '',
      mr_description TEXT NOT NULL DEFAULT '',
      engine_mode TEXT NOT NULL DEFAULT 'two_stage',
      diff_stat_json TEXT NOT NULL DEFAULT '{}',
      extracted_context TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      raw_ocr_json TEXT NOT NULL DEFAULT '',
      detailed_markdown TEXT NOT NULL DEFAULT '',
      rendered_markdown TEXT NOT NULL DEFAULT '',
      token_usage_json TEXT NOT NULL DEFAULT '{}',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error_message TEXT NOT NULL DEFAULT '',
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(task_id, round_no)
    );

    CREATE INDEX IF NOT EXISTS idx_rounds_task_id ON review_rounds(task_id, round_no DESC);
    CREATE INDEX IF NOT EXISTS idx_rounds_status ON review_rounds(status, created_at ASC);

    CREATE TABLE IF NOT EXISTS review_findings (
      id TEXT PRIMARY KEY,
      round_id TEXT NOT NULL REFERENCES review_rounds(id) ON DELETE CASCADE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      ocr_ids_json TEXT NOT NULL DEFAULT '[]',
      valid INTEGER NOT NULL DEFAULT 1,
      severity TEXT NOT NULL,
      file_path TEXT NOT NULL,
      start_line INTEGER NOT NULL DEFAULT 1,
      end_line INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      suggestion TEXT NOT NULL DEFAULT '',
      suggested_code TEXT NOT NULL DEFAULT '',
      fp_reason TEXT NOT NULL DEFAULT '',
      triage_status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_findings_round_id ON review_findings(round_id, sort_order ASC);

    CREATE TABLE IF NOT EXISTS round_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      round_id TEXT NOT NULL REFERENCES review_rounds(id) ON DELETE CASCADE,
      ts TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'info',
      stage TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_logs_round_id ON round_logs(round_id, id ASC);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT,
      last_used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_api_tokens_user_id ON api_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);

    CREATE TABLE IF NOT EXISTS agent_idempotency (
      key_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  seedInitialData(db, config);
  return db;
}

function seedInitialData(db: AppDb, config: ServerConfig): void {
  const now = new Date().toISOString();

  const existingUser = db.prepare('SELECT id FROM users LIMIT 1').get();
  if (!existingUser) {
    const generated = !config.adminPassword;
    const initialPassword = config.adminPassword || generateStrongPassword(20);

    db.prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', ?, ?)`,
    ).run(
      crypto.randomUUID(),
      config.adminUsername,
      '系统管理员',
      hashPassword(initialPassword),
      now,
      now,
    );

    if (generated) {
      const secretFile = path.join(config.dataDir, '.initial-admin-password');
      fs.writeFileSync(
        secretFile,
        `username: ${config.adminUsername}\npassword: ${initialPassword}\n`,
        { mode: 0o600 },
      );
      console.log(
        [
          '',
          '========================================================================',
          '[INIT] 首次启动已自动生成随机强管理员密码（修改密码后将自动清除本地备份）：',
          `  用户名: ${config.adminUsername}`,
          `  密  码: ${initialPassword}`,
          `  备  份: ${secretFile} (权限 0600)`,
          '  请尽快登录后在右上角「修改密码」中更换。',
          '========================================================================',
          '',
        ].join('\n'),
      );
    }
  }

  const existingSettings = db.prepare("SELECT key FROM app_settings WHERE key = 'system'").get();
  if (!existingSettings) {
    const encryptedDefaultKey = encryptSecret(config.defaultLlmApiKey, config.encryptionKey);
    const defaultSettings: SystemSettingsPayload = {
      stage1: {
        providerName: 'deepseek',
        baseUrl: config.defaultLlmBaseUrl,
        apiKey: encryptedDefaultKey,
        model: config.defaultLlmModel,
        timeoutSec: 300,
        allowInsecureTls: false,
        extraHeadersJson: '',
      },
      stage2SameAsStage1: true,
      stage2: {
        providerName: 'deepseek',
        baseUrl: config.defaultLlmBaseUrl,
        apiKey: encryptedDefaultKey,
        model: config.defaultLlmModel,
        timeoutSec: 300,
        allowInsecureTls: false,
        extraHeadersJson: '',
      },
      defaultEngineMode: 'two_stage',
      verifierBackend: 'builtin_agent',
      ocrEffort: 'medium',
      ocrConcurrency: 4,
      ocrTimeoutMin: 20,
      maxWorkerConcurrency: config.maxWorkerConcurrency,
      enableContextExtraction: true,
      webhookType: 'none',
      webhookUrl: '',
    };

    db.prepare(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('system', ?, ?)`,
    ).run(JSON.stringify(defaultSettings), now);
  }
}
