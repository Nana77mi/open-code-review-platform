import crypto from 'node:crypto';
import type { UserRole } from '@review-platform/shared';
import type { AppDb } from '../db/index.js';
import type { AuthTokenPayload } from '../utils/jwt.js';

export const API_TOKEN_PREFIX = 'crk_';

export function hashApiToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function generateApiToken(): { rawToken: string; prefix: string; hash: string } {
  const secretHex = crypto.randomBytes(24).toString('hex');
  const rawToken = `${API_TOKEN_PREFIX}${secretHex}`;
  return {
    rawToken,
    prefix: rawToken.slice(0, 12),
    hash: hashApiToken(rawToken),
  };
}

export function verifyPersonalApiToken(db: AppDb, rawToken: string): AuthTokenPayload | null {
  if (!rawToken.startsWith(API_TOKEN_PREFIX) || rawToken.length < 24) {
    return null;
  }

  const hash = hashApiToken(rawToken);
  const row = db
    .prepare(
      `SELECT
         t.id AS token_id,
         t.expires_at,
         t.last_used_at,
         u.id AS user_id,
         u.username,
         u.display_name,
         u.role
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
    )
    .get(hash) as
    | {
        token_id: string;
        expires_at: string | null;
        last_used_at: string | null;
        user_id: string;
        username: string;
        display_name: string;
        role: UserRole;
      }
    | undefined;

  if (!row) return null;

  const nowMs = Date.now();
  if (row.expires_at) {
    const expMs = Date.parse(row.expires_at);
    if (!Number.isNaN(expMs) && expMs < nowMs) {
      return null;
    }
  }

  // Throttle last_used_at writes (at most once per 60s) to minimize SQLite write lock contention under polling
  const lastUsedMs = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (!lastUsedMs || Number.isNaN(lastUsedMs) || nowMs - lastUsedMs >= 60_000) {
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(
      new Date(nowMs).toISOString(),
      row.token_id,
    );
  }

  return {
    sub: row.user_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    exp: row.expires_at ? Math.floor(Date.parse(row.expires_at) / 1000) : Math.floor(nowMs / 1000) + 3600,
  };
}
