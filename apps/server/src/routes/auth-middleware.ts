import type { FastifyReply, FastifyRequest } from 'fastify';
import type { UserRole } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { API_TOKEN_PREFIX, verifyPersonalApiToken } from '../services/api-tokens.js';
import { computePasswordVersion } from '../utils/crypto.js';
import { verifyJwt, type AuthTokenPayload } from '../utils/jwt.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthTokenPayload;
  }
}

export const AUTH_COOKIE_NAME = 'rp_session';

export interface AuthGuardOptions {
  /**
   * Explicitly allow `crk_...` personal API tokens.
   * Defaults to `false` so session-only endpoints (settings, password, tokens, deletions)
   * can never accidentally accept API tokens even when `db` is passed for live user lookup.
   */
  allowApiToken?: boolean;
}

export function extractAuthPayload(
  req: FastifyRequest,
  config: ServerConfig,
  db: AppDb,
  options: AuthGuardOptions = {},
): AuthTokenPayload | null {
  const allowApiToken = Boolean(options.allowApiToken);
  const cookieToken = req.cookies?.[AUTH_COOKIE_NAME];
  const authHeader = req.headers.authorization;
  const bearerToken =
    authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const apiKeyHeader =
    typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';

  const candidateApiKey =
    apiKeyHeader || (bearerToken.startsWith(API_TOKEN_PREFIX) ? bearerToken : '');

  if (candidateApiKey) {
    if (!allowApiToken) {
      return null;
    }
    return verifyPersonalApiToken(db, candidateApiKey);
  }

  const jwtToken = cookieToken || bearerToken;
  if (!jwtToken) return null;

  const claims = verifyJwt(jwtToken, config.jwtSecret);
  if (!claims) return null;

  // Verify the user still exists, check password version (invalidates sessions on password change),
  // and reflect live DB role / displayName rather than trusting stale JWT claims.
  const userRow = db
    .prepare('SELECT id, username, display_name, password_hash, role FROM users WHERE id = ?')
    .get(claims.sub) as
    | {
        id: string;
        username: string;
        display_name: string;
        password_hash: string;
        role: UserRole;
      }
    | undefined;

  if (!userRow) return null;

  const currentPv = computePasswordVersion(userRow.password_hash, config.jwtSecret);
  if (!claims.pv || claims.pv !== currentPv) {
    return null;
  }

  return {
    sub: userRow.id,
    username: userRow.username,
    displayName: userRow.display_name,
    role: userRow.role,
    pv: claims.pv,
    exp: claims.exp,
  };
}

export function createAuthGuards(
  config: ServerConfig,
  db: AppDb,
  options: AuthGuardOptions = {},
) {
  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const payload = extractAuthPayload(req, config, db, options);
    if (!payload) {
      return reply.code(401).send({ error: '未登录或访问凭据无效/已过期' });
    }
    req.authUser = payload;
  };

  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    const payload = extractAuthPayload(req, config, db, options);
    if (!payload) {
      return reply.code(401).send({ error: '未登录或访问凭据无效/已过期' });
    }
    if (payload.role !== 'admin') {
      return reply.code(403).send({ error: '仅管理员可执行此操作' });
    }
    req.authUser = payload;
  };

  return { requireAuth, requireAdmin };
}
