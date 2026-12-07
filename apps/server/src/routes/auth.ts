import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { UserRole } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import {
  computePasswordVersion,
  hashPasswordAsync,
  verifyPasswordAsync,
} from '../utils/crypto.js';
import { signJwt } from '../utils/jwt.js';
import { generateApiToken } from '../services/api-tokens.js';
import { AUTH_COOKIE_NAME, createAuthGuards } from './auth-middleware.js';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

interface RateBucket {
  count: number;
  resetAt: number;
}

function createLoginRateLimiter() {
  const buckets = new Map<string, RateBucket>();

  const prune = (now: number) => {
    if (buckets.size < 200) return;
    for (const [k, b] of buckets.entries()) {
      if (b.resetAt <= now) buckets.delete(k);
    }
  };

  return {
    isBlocked(key: string): { blocked: boolean; retryAfterSec: number } {
      const now = Date.now();
      const b = buckets.get(key);
      if (!b || b.resetAt <= now) return { blocked: false, retryAfterSec: 0 };
      if (b.count >= LOGIN_MAX_FAILURES) {
        return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
      }
      return { blocked: false, retryAfterSec: 0 };
    },
    recordFailure(key: string): void {
      const now = Date.now();
      prune(now);
      const b = buckets.get(key);
      if (!b || b.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      } else {
        b.count += 1;
      }
    },
    clear(key: string): void {
      buckets.delete(key);
    },
  };
}

const LoginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(128),
});

const CreateUserSchema = z.object({
  username: z
    .string()
    .min(2)
    .max(32)
    .regex(/^[a-zA-Z0-9._-]+$/, '用户名仅支持字母、数字、点、下划线和连字符'),
  displayName: z.string().min(1).max(64),
  password: z.string().min(6).max(128),
  role: z.enum(['admin', 'member']).default('member'),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(6).max(128),
});

const CreateApiTokenSchema = z.object({
  name: z.string().min(1, '请填写令牌名称').max(64),
  expiresInDays: z.coerce.number().int().min(1).max(3650).nullable().optional(),
});

export function registerAuthRoutes(app: FastifyInstance, db: AppDb, config: ServerConfig): void {
  const { requireAuth, requireAdmin } = createAuthGuards(config, db);
  const loginLimiter = createLoginRateLimiter();

  const setSessionCookie = (
    reply: { setCookie: (name: string, val: string, opts: Record<string, unknown>) => unknown },
    user: { id: string; username: string; display_name: string; role: UserRole; password_hash: string },
  ) => {
    const token = signJwt(
      {
        sub: user.id,
        username: user.username,
        displayName: user.display_name,
        role: user.role,
        pv: computePasswordVersion(user.password_hash, config.jwtSecret),
      },
      config.jwtSecret,
    );

    reply.setCookie(AUTH_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
  };

  app.post('/api/auth/login', async (req, reply) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '请输入用户名和密码' });
    }

    const username = parsed.data.username.trim();
    const { password } = parsed.data;
    const rateKey = `${req.ip}:${username.toLowerCase()}`;
    const limitState = loginLimiter.isBlocked(rateKey);
    if (limitState.blocked) {
      reply.header('Retry-After', String(limitState.retryAfterSec));
      return reply.code(429).send({
        error: `登录失败次数过多，请在 ${Math.ceil(limitState.retryAfterSec / 60)} 分钟后重试`,
      });
    }

    const user = db
      .prepare(
        `SELECT id, username, display_name, password_hash, role FROM users WHERE username = ?`,
      )
      .get(username) as
      | {
          id: string;
          username: string;
          display_name: string;
          password_hash: string;
          role: UserRole;
        }
      | undefined;

    if (!user || !(await verifyPasswordAsync(password, user.password_hash))) {
      loginLimiter.recordFailure(rateKey);
      return reply.code(401).send({ error: '用户名或密码错误' });
    }

    loginLimiter.clear(rateKey);
    setSessionCookie(reply, user);

    return {
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        role: user.role,
      },
    };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: requireAuth }, async (req) => {
    return {
      user: {
        id: req.authUser!.sub,
        username: req.authUser!.username,
        displayName: req.authUser!.displayName,
        role: req.authUser!.role,
      },
    };
  });

  app.post('/api/auth/change-password', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = ChangePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '新密码至少 6 位' });
    }

    const user = db
      .prepare('SELECT id, username, display_name, password_hash, role FROM users WHERE id = ?')
      .get(req.authUser!.sub) as
      | {
          id: string;
          username: string;
          display_name: string;
          password_hash: string;
          role: UserRole;
        }
      | undefined;

    if (!user || !(await verifyPasswordAsync(parsed.data.currentPassword, user.password_hash))) {
      return reply.code(400).send({ error: '当前密码不正确' });
    }

    const newHash = await hashPasswordAsync(parsed.data.newPassword);
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      newHash,
      new Date().toISOString(),
      req.authUser!.sub,
    );

    // Re-issue cookie with new password version so current session continues while all prior sessions are invalidated
    setSessionCookie(reply, { ...user, password_hash: newHash });

    if (user.role === 'admin') {
      const initFile = path.join(config.dataDir, '.initial-admin-password');
      fs.rmSync(initFile, { force: true });
    }

    return { ok: true };
  });

  app.get('/api/users', { preHandler: requireAdmin }, async () => {
    const rows = db
      .prepare(
        `SELECT id, username, display_name, role, created_at, updated_at
         FROM users ORDER BY created_at ASC`,
      )
      .all() as Array<{
      id: string;
      username: string;
      display_name: string;
      role: UserRole;
      created_at: string;
      updated_at: string;
    }>;

    return {
      users: rows.map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.display_name,
        role: u.role,
        createdAt: u.created_at,
      })),
    };
  });

  app.post('/api/users', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = CreateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }

    const exists = db
      .prepare('SELECT id FROM users WHERE username = ?')
      .get(parsed.data.username);
    if (exists) {
      return reply.code(409).send({ error: '用户名已存在' });
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = await hashPasswordAsync(parsed.data.password);
    db.prepare(
      `INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      parsed.data.username,
      parsed.data.displayName,
      passwordHash,
      parsed.data.role,
      now,
      now,
    );

    return reply.code(201).send({
      user: {
        id,
        username: parsed.data.username,
        displayName: parsed.data.displayName,
        role: parsed.data.role,
        createdAt: now,
      },
    });
  });

  app.delete('/api/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === req.authUser!.sub) {
      return reply.code(400).send({ error: '不能删除当前登录账号' });
    }
    const count = (db.prepare('SELECT COUNT(*) AS c FROM users WHERE role = ?').get('admin') as { c: number }).c;
    const target = db.prepare('SELECT role FROM users WHERE id = ?').get(id) as { role: string } | undefined;
    if (!target) {
      return reply.code(404).send({ error: '用户不存在' });
    }
    if (target.role === 'admin' && count <= 1) {
      return reply.code(400).send({ error: '至少保留一个管理员账号' });
    }

    const tasks = db.prepare('SELECT COUNT(*) AS c FROM review_tasks WHERE creator_id = ?').get(id) as { c: number };
    if (tasks.c > 0) {
      return reply.code(400).send({ error: '该用户有关联的审核任务，无法直接删除' });
    }

    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return { ok: true };
  });

  // Personal API Tokens for Agent / CLI integration (session JWT only, not callable via API token)
  app.get('/api/tokens', { preHandler: requireAuth }, async (req) => {
    const rows = db
      .prepare(
        `SELECT id, name, token_prefix, expires_at, last_used_at, created_at
         FROM api_tokens
         WHERE user_id = ?
         ORDER BY created_at DESC`,
      )
      .all(req.authUser!.sub) as Array<{
      id: string;
      name: string;
      token_prefix: string;
      expires_at: string | null;
      last_used_at: string | null;
      created_at: string;
    }>;

    return {
      tokens: rows.map((r) => ({
        id: r.id,
        name: r.name,
        prefix: r.token_prefix,
        expiresAt: r.expires_at,
        lastUsedAt: r.last_used_at,
        createdAt: r.created_at,
      })),
    };
  });

  app.post('/api/tokens', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = CreateApiTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }

    const { rawToken, prefix, hash } = generateApiToken();
    const id = crypto.randomUUID();
    const now = new Date();
    const expiresAt = parsed.data.expiresInDays
      ? new Date(now.getTime() + parsed.data.expiresInDays * 24 * 60 * 60 * 1000).toISOString()
      : null;

    db.prepare(
      `INSERT INTO api_tokens (id, user_id, name, token_prefix, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, req.authUser!.sub, parsed.data.name.trim(), prefix, hash, expiresAt, now.toISOString());

    return reply.code(201).send({
      token: rawToken,
      meta: {
        id,
        name: parsed.data.name.trim(),
        prefix,
        expiresAt,
        lastUsedAt: null,
        createdAt: now.toISOString(),
      },
    });
  });

  app.delete('/api/tokens/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = db
      .prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?')
      .run(id, req.authUser!.sub);
    if (res.changes === 0) {
      return reply.code(404).send({ error: 'API 令牌不存在' });
    }
    return { ok: true };
  });
}
