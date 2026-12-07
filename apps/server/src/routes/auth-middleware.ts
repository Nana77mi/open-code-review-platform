import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { API_TOKEN_PREFIX, verifyPersonalApiToken } from '../services/api-tokens.js';
import { verifyJwt, type AuthTokenPayload } from '../utils/jwt.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthTokenPayload;
  }
}

export const AUTH_COOKIE_NAME = 'rp_session';

export function extractAuthPayload(
  req: FastifyRequest,
  config: ServerConfig,
  db?: AppDb,
): AuthTokenPayload | null {
  const cookieToken = req.cookies?.[AUTH_COOKIE_NAME];
  const authHeader = req.headers.authorization;
  const bearerToken =
    authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const apiKeyHeader =
    typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';

  const candidateApiKey =
    apiKeyHeader || (bearerToken.startsWith(API_TOKEN_PREFIX) ? bearerToken : '');

  if (candidateApiKey && db) {
    return verifyPersonalApiToken(db, candidateApiKey);
  }

  const jwtToken = cookieToken || bearerToken;
  if (!jwtToken) return null;
  return verifyJwt(jwtToken, config.jwtSecret);
}

export function createAuthGuards(config: ServerConfig, db?: AppDb) {
  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const payload = extractAuthPayload(req, config, db);
    if (!payload) {
      return reply.code(401).send({ error: '未登录或访问凭据无效/已过期' });
    }
    req.authUser = payload;
  };

  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    const payload = extractAuthPayload(req, config, db);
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
