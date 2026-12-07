import crypto from 'node:crypto';
import type { UserRole } from '@review-platform/shared';

export interface AuthTokenPayload {
  sub: string;
  username: string;
  displayName: string;
  role: UserRole;
  /** Password version fingerprint so password changes invalidate existing sessions. */
  pv?: string;
  exp: number;
}

function base64UrlEncode(data: string | Buffer): string {
  return Buffer.from(data)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str: string): Buffer {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, 'base64');
}

export function signJwt(
  payload: Omit<AuthTokenPayload, 'exp'>,
  secret: string,
  expiresInSec = 60 * 60 * 24 * 7,
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      exp: Math.floor(Date.now() / 1000) + expiresInSec,
    }),
  );
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest(),
  );
  return `${header}.${body}.${sig}`;
}

export function verifyJwt(token: string, secret: string): AuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest(),
  );
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  try {
    const parsedHeader = JSON.parse(base64UrlDecode(header).toString('utf8')) as {
      alg?: unknown;
      typ?: unknown;
    };
    if (parsedHeader.alg !== 'HS256') {
      return null;
    }
    const parsed = JSON.parse(base64UrlDecode(body).toString('utf8')) as Partial<AuthTokenPayload>;
    if (
      typeof parsed.sub !== 'string' ||
      !parsed.sub ||
      typeof parsed.username !== 'string' ||
      (parsed.role !== 'admin' && parsed.role !== 'member') ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return {
      sub: parsed.sub,
      username: parsed.username,
      displayName: typeof parsed.displayName === 'string' ? parsed.displayName : parsed.username,
      role: parsed.role,
      pv: typeof parsed.pv === 'string' ? parsed.pv : undefined,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}
