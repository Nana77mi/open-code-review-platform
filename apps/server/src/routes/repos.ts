import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RepoPlatformSchema, type RepoPlatform } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import {
  detectRepoPlatform,
  listRemoteBranches,
  validateGitUrl,
  type GitRepoAuth,
} from '../services/git.js';
import type { ReviewWorkerPool } from '../services/worker.js';
import { decryptSecret, encryptSecret, maskSecret } from '../utils/crypto.js';
import { sameUrlOrigin } from '../utils/url.js';
import { createAuthGuards } from './auth-middleware.js';

interface RepoRow {
  id: string;
  name: string;
  platform: RepoPlatform;
  git_url: string;
  auth_type: 'token' | 'none';
  auth_username: string;
  encrypted_token: string;
  ssl_verify: number;
  default_target_branch: string;
  exclude_patterns: string;
  custom_guidelines: string;
  last_fetched_at: string | null;
  created_at: string;
  updated_at: string;
}

const RepoInputSchema = z.object({
  name: z.string().min(1, '请填写仓库名称').max(80),
  platform: RepoPlatformSchema.optional(),
  gitUrl: z.string().min(1, '请填写 Git 仓库地址').max(500),
  authType: z.enum(['token', 'none']).default('token'),
  authUsername: z.string().max(120).optional().default(''),
  token: z.string().max(500).optional(),
  clearToken: z.boolean().optional(),
  sslVerify: z.boolean().default(true),
  defaultTargetBranch: z.string().min(1).max(120).default('main'),
  excludePatterns: z.string().max(1000).optional().default(''),
  customGuidelines: z.string().max(10000).optional().default(''),
});

const TestConnectionSchema = z.object({
  repoId: z.string().optional(),
  platform: RepoPlatformSchema.optional(),
  gitUrl: z.string().min(1),
  authType: z.enum(['token', 'none']).default('token'),
  authUsername: z.string().optional().default(''),
  token: z.string().optional(),
  sslVerify: z.boolean().default(true),
});

function toPublicRepo(row: RepoRow, config: ServerConfig) {
  const plainToken = decryptSecret(row.encrypted_token, config.encryptionKey);
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    gitUrl: row.git_url,
    authType: row.auth_type,
    authUsername: row.auth_username,
    hasToken: Boolean(plainToken),
    tokenMasked: maskSecret(plainToken),
    sslVerify: Boolean(row.ssl_verify),
    defaultTargetBranch: row.default_target_branch,
    excludePatterns: row.exclude_patterns,
    customGuidelines: row.custom_guidelines,
    lastFetchedAt: row.last_fetched_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toGitAuth(row: RepoRow, config: ServerConfig): GitRepoAuth {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    gitUrl: row.git_url,
    authType: row.auth_type,
    authUsername: row.auth_username,
    token: decryptSecret(row.encrypted_token, config.encryptionKey),
    sslVerify: Boolean(row.ssl_verify),
  };
}

export function registerRepoRoutes(
  app: FastifyInstance,
  db: AppDb,
  config: ServerConfig,
  worker: ReviewWorkerPool,
): void {
  const { requireAuth, requireAdmin } = createAuthGuards(config, db);

  app.get('/api/repos', { preHandler: requireAuth }, async (req) => {
    const rows = db
      .prepare('SELECT * FROM repositories ORDER BY name ASC')
      .all() as unknown as RepoRow[];
    const isAdmin = req.authUser?.role === 'admin';
    return {
      repos: rows.map((r) => {
        const pub = toPublicRepo(r, config);
        if (isAdmin) return pub;
        return {
          ...pub,
          authUsername: '',
          tokenMasked: '',
          excludePatterns: '',
          customGuidelines: '',
        };
      }),
    };
  });

  app.post('/api/repos', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = RepoInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }

    const data = parsed.data;
    let cleanUrl: string;
    try {
      cleanUrl = validateGitUrl(data.gitUrl);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : 'Git 仓库地址无效' });
    }
    const platform = data.platform || detectRepoPlatform(cleanUrl);
    const exists = db.prepare('SELECT id FROM repositories WHERE name = ?').get(data.name.trim());
    if (exists) {
      return reply.code(409).send({ error: `仓库名称 "${data.name}" 已存在` });
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const encryptedToken =
      data.authType === 'token' && data.token?.trim()
        ? encryptSecret(data.token.trim(), config.encryptionKey)
        : '';

    db.prepare(
      `INSERT INTO repositories (
         id, name, platform, git_url, auth_type, auth_username, encrypted_token,
         ssl_verify, default_target_branch, exclude_patterns, custom_guidelines,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      data.name.trim(),
      platform,
      cleanUrl,
      data.authType,
      data.authUsername.trim(),
      encryptedToken,
      data.sslVerify ? 1 : 0,
      data.defaultTargetBranch.trim() || 'main',
      data.excludePatterns.trim(),
      data.customGuidelines.trim(),
      now,
      now,
    );

    const created = db.prepare('SELECT * FROM repositories WHERE id = ?').get(id) as unknown as RepoRow;
    return reply.code(201).send({ repo: toPublicRepo(created, config) });
  });

  app.put('/api/repos/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.prepare('SELECT * FROM repositories WHERE id = ?').get(id) as
      | RepoRow
      | undefined;
    if (!existing) {
      return reply.code(404).send({ error: '仓库不存在' });
    }

    const parsed = RepoInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }

    const data = parsed.data;
    let cleanUrl: string;
    try {
      cleanUrl = validateGitUrl(data.gitUrl);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : 'Git 仓库地址无效' });
    }
    const platform = data.platform || detectRepoPlatform(cleanUrl);

    let encryptedToken = existing.encrypted_token;
    if (data.authType === 'none' || data.clearToken) {
      encryptedToken = '';
    } else if (data.token !== undefined && data.token.trim() !== '') {
      encryptedToken = encryptSecret(data.token.trim(), config.encryptionKey);
    }

    const now = new Date().toISOString();
    try {
      db.prepare(
        `UPDATE repositories
         SET name = ?, platform = ?, git_url = ?, auth_type = ?, auth_username = ?,
             encrypted_token = ?, ssl_verify = ?, default_target_branch = ?,
             exclude_patterns = ?, custom_guidelines = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        data.name.trim(),
        platform,
        cleanUrl,
        data.authType,
        data.authUsername.trim(),
        encryptedToken,
        data.sslVerify ? 1 : 0,
        data.defaultTargetBranch.trim() || 'main',
        data.excludePatterns.trim(),
        data.customGuidelines.trim(),
        now,
        id,
      );
    } catch (err) {
      return reply.code(409).send({
        error: err instanceof Error ? err.message : '更新仓库失败（可能名称重复）',
      });
    }

    const updated = db.prepare('SELECT * FROM repositories WHERE id = ?').get(id) as unknown as RepoRow;
    return { repo: toPublicRepo(updated, config) };
  });

  app.delete('/api/repos/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = db.prepare('SELECT id FROM repositories WHERE id = ?').get(id);
    if (!existing) {
      return reply.code(404).send({ error: '仓库不存在' });
    }
    await worker.cancelAndWaitForRepo(id);
    db.prepare('DELETE FROM repositories WHERE id = ?').run(id);
    const barePath = path.join(config.reposDir, `${id}.git`);
    fs.rmSync(barePath, { recursive: true, force: true });
    return { ok: true };
  });

  app.post('/api/repos/test-connection', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = TestConnectionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '请填写完整的仓库连接信息' });
    }

    const data = parsed.data;
    let cleanUrl: string;
    try {
      cleanUrl = validateGitUrl(data.gitUrl);
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'Git 仓库地址无效' });
    }
    let token = data.token?.trim() || '';
    if (!token && data.repoId) {
      const existing = db
        .prepare('SELECT git_url, encrypted_token FROM repositories WHERE id = ?')
        .get(data.repoId) as { git_url: string; encrypted_token: string } | undefined;
      if (existing && existing.encrypted_token) {
        if (!sameUrlOrigin(cleanUrl, existing.git_url)) {
          return reply.code(400).send({
            ok: false,
            error: '仓库主机地址已变更，为防止凭据泄漏，请重新填写访问令牌后再测试连接',
          });
        }
        token = decryptSecret(existing.encrypted_token, config.encryptionKey);
      }
    }

    const auth: GitRepoAuth = {
      id: data.repoId || 'test',
      name: 'test',
      platform: data.platform || detectRepoPlatform(cleanUrl),
      gitUrl: cleanUrl,
      authType: data.authType,
      authUsername: data.authUsername,
      token,
      sslVerify: data.sslVerify,
    };

    try {
      const branches = await listRemoteBranches(auth);
      return {
        ok: true,
        branchCount: branches.length,
        sampleBranches: branches.slice(0, 15),
      };
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/repos/:id/branches', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { q } = req.query as { q?: string };
    const row = db.prepare('SELECT * FROM repositories WHERE id = ?').get(id) as
      | RepoRow
      | undefined;
    if (!row) {
      return reply.code(404).send({ error: '仓库不存在' });
    }

    try {
      const branches = await listRemoteBranches(toGitAuth(row, config), q);
      return {
        repoId: row.id,
        defaultTargetBranch: row.default_target_branch,
        total: branches.length,
        branches,
      };
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : '拉取远程分支失败',
      });
    }
  });
}
