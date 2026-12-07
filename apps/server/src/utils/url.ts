/**
 * Validate that a URL uses an explicit http:// or https:// scheme.
 */
export function validateHttpUrl(rawUrl: string, label = 'URL'): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`${label} 不能为空`);
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    throw new Error(`${label} 不能包含空白或控制字符`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} 格式无效: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} 仅支持 http:// 或 https:// 协议`);
  }
  if (!parsed.hostname) {
    throw new Error(`${label} 缺少有效主机名`);
  }
  return trimmed;
}

/**
 * Compare two URLs by scheme + host + effective port to prevent credential exfiltration
 * when reusing stored secrets in connection/connectivity test endpoints.
 */
export function sameUrlOrigin(urlA: string, urlB: string): boolean {
  try {
    const a = new URL(urlA.trim());
    const b = new URL(urlB.trim());
    return a.origin === b.origin;
  } catch {
    return false;
  }
}

/**
 * Parse and validate an optional JSON string representing flat HTTP headers.
 */
export function parseAndValidateExtraHeaders(
  jsonStr?: string,
): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  if (!jsonStr || !jsonStr.trim()) {
    return { ok: true, headers: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr.trim());
  } catch {
    return { ok: false, error: '自定义请求头必须是合法的 JSON 对象，例如 {"X-App-Id": "demo"}' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '自定义请求头必须是键值 JSON 对象' };
  }
  const headers: Record<string, string> = {};
  const forbidden = new Set(['host', 'content-length', 'transfer-encoding']);
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || !/^[a-zA-Z0-9-]+$/.test(key)) {
      return { ok: false, error: `无效的 HTTP 请求头名称: ${k}` };
    }
    if (forbidden.has(key.toLowerCase())) {
      return { ok: false, error: `不允许覆盖保留请求头: ${key}` };
    }
    if (typeof v !== 'string') {
      return { ok: false, error: `请求头 "${key}" 的值必须为字符串` };
    }
    if (/[\r\n\0]/.test(v)) {
      return { ok: false, error: `请求头 "${key}" 包含非法换行或控制字符` };
    }
    headers[key] = v;
  }
  return { ok: true, headers };
}
