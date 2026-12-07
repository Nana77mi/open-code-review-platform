import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import Fastify from 'fastify';
import { loadOrCreateSecrets, type ServerConfig } from '../config.js';
import { createDatabase } from '../db/index.js';
import { registerAgentRoutes } from '../routes/agent.js';
import { registerAuthRoutes } from '../routes/auth.js';
import { registerRepoRoutes } from '../routes/repos.js';
import { registerSettingsRoutes } from '../routes/settings.js';
import { registerTaskRoutes } from '../routes/tasks.js';
import { scrubSecrets } from '../utils/crypto.js';
import { buildSafeChildEnv } from '../utils/process.js';
import {
  parseAndValidateExtraHeaders,
  sameUrlOrigin,
  validateHttpUrl,
} from '../utils/url.js';
import { runGit, validateGitRef, validateGitUrl } from './git.js';
import {
  callChatCompletion,
  closeLlmDispatchers,
  isReasonerModelName,
} from './llm.js';
import { createNextReviewRound, parseClampedInt, ReviewTaskError } from './review-tasks.js';
import { executeReadOnlyTool, safeResolveWorktreePath } from './verifier.js';
import { ReviewWorkerPool } from './worker.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestConfig(dataDir: string): ServerConfig {
  const secrets = loadOrCreateSecrets(dataDir);
  const reposDir = path.join(dataDir, 'repos');
  const worktreesDir = path.join(dataDir, 'worktrees');
  const runsDir = path.join(dataDir, 'runs');
  fs.mkdirSync(reposDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    dbPath: path.join(dataDir, 'test.sqlite'),
    reposDir,
    worktreesDir,
    runsDir,
    webDistDir: path.join(dataDir, 'nonexistent-web'),
    jwtSecret: secrets.jwtSecret,
    encryptionKey: Buffer.from(secrets.encryptionKeyHex, 'hex'),
    adminUsername: 'admin',
    adminPassword: 'TestAdminPassword!123',
    ocrBin: 'ocr',
    opencodeBin: 'opencode',
    defaultLlmBaseUrl: 'https://api.deepseek.com/v1',
    defaultLlmApiKey: 'sk-test-stage1-secret-key-9999',
    defaultLlmModel: 'deepseek-chat',
    maxWorkerConcurrency: 1,
    cookieSecure: false,
    corsAllowedOrigins: [],
  };
}

test('validateGitUrl blocks option injection, file://, ext::, and local paths', () => {
  assert.equal(
    validateGitUrl('https://user:pass@gitlab.internal/team/app.git'),
    'https://gitlab.internal/team/app.git',
  );
  assert.equal(
    validateGitUrl('git@gitlab.internal:team/app.git'),
    'git@gitlab.internal:team/app.git',
  );
  assert.equal(
    validateGitUrl('ssh://git@gitlab.internal:2222/team/app.git'),
    'ssh://git@gitlab.internal:2222/team/app.git',
  );

  for (const bad of [
    '--upload-pack=sh -c id',
    '-u=foo',
    'file:///etc/passwd',
    'ext::sh -c id',
    '/data/repos/secret.git',
    'C:\\Users\\secret\\repo',
    'https://example.com/repo.git\n--upload-pack=id',
  ]) {
    assert.throws(() => validateGitUrl(bad), `Expected rejection for: ${bad}`);
  }
});

test('validateGitRef blocks leading dashes and traversal/injection patterns', () => {
  assert.equal(validateGitRef('feature/login-fix_1.0'), 'feature/login-fix_1.0');
  assert.equal(validateGitRef('e281645f39abcdef'), 'e281645f39abcdef');

  for (const bad of [
    '--glob=*',
    '-n',
    'main..HEAD',
    'main@{0}',
    'feat branch',
    'foo~1',
    'foo:bar',
    'foo.lock',
  ]) {
    assert.throws(() => validateGitRef(bad), `Expected ref rejection for: ${bad}`);
  }
});

test('scrubSecrets redacts both raw and URL-encoded secrets', () => {
  const secret = 'glpat-a+b/c=12345';
  const raw = `error token=${secret} encoded=${encodeURIComponent(secret)}`;
  const scrubbed = scrubSecrets(raw, [secret]);
  assert.ok(!scrubbed.includes(secret));
  assert.ok(!scrubbed.includes(encodeURIComponent(secret)));
  assert.equal(scrubbed, 'error token=***REDACTED*** encoded=***REDACTED***');
});

test('buildSafeChildEnv strips server secrets from child environment', () => {
  const prevJwt = process.env.JWT_SECRET;
  const prevEnc = process.env.ENCRYPTION_KEY;
  const prevPwd = process.env.ADMIN_PASSWORD;
  process.env.JWT_SECRET = 'super-secret-jwt';
  process.env.ENCRYPTION_KEY = 'super-secret-enc';
  process.env.ADMIN_PASSWORD = 'super-secret-admin';
  try {
    const childEnv = buildSafeChildEnv({ CUSTOM_SAFE: '1' });
    assert.equal(childEnv.JWT_SECRET, undefined);
    assert.equal(childEnv.ENCRYPTION_KEY, undefined);
    assert.equal(childEnv.ADMIN_PASSWORD, undefined);
    assert.equal(childEnv.CUSTOM_SAFE, '1');
  } finally {
    if (prevJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwt;
    if (prevEnc === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevEnc;
    if (prevPwd === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPwd;
  }
});

test('loadOrCreateSecrets refuses to overwrite a corrupted .secrets.json', () => {
  const dir = createTempDir('rp-secrets-');
  try {
    const secretsPath = path.join(dir, '.secrets.json');
    fs.writeFileSync(secretsPath, '{corrupted-json', 'utf8');
    assert.throws(() => loadOrCreateSecrets(dir), /无法解析持久化密钥文件/);
    assert.equal(fs.readFileSync(secretsPath, 'utf8'), '{corrupted-json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('url helpers enforce http(s) schemes, origin equality, and valid extra headers', () => {
  assert.equal(validateHttpUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1');
  assert.throws(() => validateHttpUrl('file:///etc/passwd'));
  assert.throws(() => validateHttpUrl('javascript:alert(1)'));

  assert.equal(sameUrlOrigin('https://gitlab.local/a/b.git', 'https://gitlab.local/c/d.git'), true);
  assert.equal(sameUrlOrigin('https://gitlab.local/a.git', 'https://attacker.local/a.git'), false);
  assert.equal(sameUrlOrigin('http://host:8000/v1', 'http://host:9000/v1'), false);

  assert.deepEqual(parseAndValidateExtraHeaders('{"X-App-Id":"rp"}'), {
    ok: true,
    headers: { 'X-App-Id': 'rp' },
  });
  assert.equal(parseAndValidateExtraHeaders('{bad json').ok, false);
  assert.equal(parseAndValidateExtraHeaders('{"Host":"evil.com"}').ok, false);
  assert.equal(parseAndValidateExtraHeaders('{"X-Test":"a\\r\\nInjected: 1"}').ok, false);
});

test('verifier sandbox blocks path traversal, .git access, symlink escape, and grep flag injection', async () => {
  const base = createTempDir('rp-sandbox-');
  const worktree = path.join(base, 'wt');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET_VALUE', 'utf8');
  fs.writeFileSync(path.join(worktree, 'hello.ts'), 'export const flag = "--no-index";\nline2\n', 'utf8');

  // Create a directory symlink/junction inside worktree pointing outside (works without admin on Windows)
  const linkPath = path.join(worktree, 'escape-dir');
  fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

  try {
    // Initialize git repo in worktree so search_code (`git grep`) can be tested end-to-end
    await runGit(['init'], { cwd: worktree });
    await runGit(['config', 'user.email', 'test@example.com'], { cwd: worktree });
    await runGit(['config', 'user.name', 'Test'], { cwd: worktree });
    await runGit(['add', 'hello.ts'], { cwd: worktree });
    await runGit(['commit', '-m', 'init'], { cwd: worktree });

    assert.throws(() => safeResolveWorktreePath(worktree, '../outside/secret.txt'), /越界/);
    assert.throws(() => safeResolveWorktreePath(worktree, '.git/config'), /受限/);
    assert.throws(() => safeResolveWorktreePath(worktree, 'escape-dir/secret.txt'), /符号链接越界/);

    const readEscaped = await executeReadOnlyTool(
      'read_file',
      { path: 'escape-dir/secret.txt' },
      { worktreePath: worktree, mergeBaseSha: 'HEAD', headSha: 'HEAD' },
    );
    assert.match(readEscaped, /符号链接越界被拒绝/);
    assert.ok(!readEscaped.includes('TOP_SECRET_VALUE'));

    // NaN start_line/end_line falls back cleanly instead of returning empty slice
    const readNan = await executeReadOnlyTool(
      'read_file',
      { path: 'hello.ts', start_line: 'not-a-number', end_line: 'also-nan' },
      { worktreePath: worktree, mergeBaseSha: 'HEAD', headSha: 'HEAD' },
    );
    assert.match(readNan, /1: export const flag = "--no-index";/);

    // Query starting with `-` must be treated as literal search term via `-e`, not a git-grep flag
    const grepRes = await executeReadOnlyTool(
      'search_code',
      { query: '--no-index' },
      { worktreePath: worktree, mergeBaseSha: 'HEAD', headSha: 'HEAD' },
    );
    assert.match(grepRes, /hello\.ts:1:/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('LLM client word-boundary reasoner detection and temperature fallback with maxRetries=1', async () => {
  assert.equal(isReasonerModelName('deepseek-reasoner'), true);
  assert.equal(isReasonerModelName('deepseek-r1'), true);
  assert.equal(isReasonerModelName('openai/o3-mini'), true);
  assert.equal(isReasonerModelName('qwen-coder1'), false);
  assert.equal(isReasonerModelName('gpt-4o1'), false);
  assert.equal(isReasonerModelName('llama-pro1'), false);

  let requestCount = 0;
  let sawTempOnFirst = false;
  let sawTempOnSecond = true;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      requestCount += 1;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (requestCount === 1) {
        sawTempOnFirst = 'temperature' in parsed;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temperature parameter is not supported' } }));
        return;
      }
      sawTempOnSecond = 'temperature' in parsed;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    const result = await callChatCompletion(
      {
        providerName: 'custom',
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: '',
        model: 'internal-thinking-v2',
        timeoutSec: 30,
        allowInsecureTls: false,
      },
      [{ role: 'user', content: 'ping' }],
      { temperature: 0.2, maxRetries: 1 },
    );
    assert.equal(result.content, 'OK');
    assert.equal(requestCount, 2);
    assert.equal(sawTempOnFirst, true);
    assert.equal(sawTempOnSecond, false);
  } finally {
    await closeLlmDispatchers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('HTTP integration: auth invalidation, API token isolation, CORS lockdown, SSRF protection, and atomic rounds', async () => {
  const dir = createTempDir('rp-http-');
  const config = makeTestConfig(dir);
  const db = createDatabase(config);
  const worker = new ReviewWorkerPool(db, config);
  const app = Fastify({ logger: false });

  await app.register(cookie);
  await app.register(cors, {
    origin: config.corsAllowedOrigins.length > 0 ? config.corsAllowedOrigins : false,
    credentials: config.corsAllowedOrigins.length > 0,
  });

  registerAuthRoutes(app, db, config);
  registerRepoRoutes(app, db, config, worker);
  registerTaskRoutes(app, db, config, worker);
  registerSettingsRoutes(app, db, config, worker);
  registerAgentRoutes(app, db, config, worker);

  try {
    // 1. CORS must NOT reflect arbitrary Origin when CORS_ALLOWED_ORIGINS is empty
    const corsProbe = await app.inject({
      method: 'GET',
      url: '/api/agent/v1/schema',
      headers: { origin: 'https://evil.company.internal' },
    });
    assert.equal(corsProbe.headers['access-control-allow-origin'], undefined);

    // 2. Login as admin and obtain session cookie
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: config.adminPassword },
    });
    assert.equal(loginRes.statusCode, 200);
    const setCookieHeader = String(loginRes.headers['set-cookie'] || '');
    const oldCookie = setCookieHeader.split(';')[0];
    assert.ok(oldCookie.startsWith('rp_session='));

    // 3. Create personal API token via session cookie
    const tokRes = await app.inject({
      method: 'POST',
      url: '/api/tokens',
      headers: { cookie: oldCookie },
      payload: { name: 'ci-agent', expiresInDays: 30 },
    });
    assert.equal(tokRes.statusCode, 201);
    const apiToken = (tokRes.json() as { token: string }).token;
    assert.ok(apiToken.startsWith('crk_'));

    // 4. API token works on /api/agent/v1/* but is strictly rejected on session-only routes
    const agentMe = await app.inject({
      method: 'GET',
      url: '/api/agent/v1/me',
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(agentMe.statusCode, 200);

    for (const restrictedPath of ['/api/auth/me', '/api/settings', '/api/tokens', '/api/tasks']) {
      const denied = await app.inject({
        method: 'GET',
        url: restrictedPath,
        headers: { authorization: `Bearer ${apiToken}` },
      });
      assert.equal(denied.statusCode, 401, `API token must be denied on ${restrictedPath}`);
    }

    // 5. Changing password immediately invalidates old cookie while newly issued cookie works
    const chgRes = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: oldCookie },
      payload: { currentPassword: config.adminPassword, newPassword: 'NewStrongPassword!456' },
    });
    assert.equal(chgRes.statusCode, 200);
    const newCookie = String(chgRes.headers['set-cookie'] || '').split(';')[0];

    const oldSessionCheck = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: oldCookie },
    });
    assert.equal(oldSessionCheck.statusCode, 401);

    const newSessionCheck = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: newCookie },
    });
    assert.equal(newSessionCheck.statusCode, 200);

    // 6. Create member user, log them in, delete them -> their existing JWT must immediately return 401
    const createUserRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: newCookie },
      payload: {
        username: 'tempuser',
        displayName: 'Temp User',
        password: 'TempPassword123',
        role: 'member',
      },
    });
    assert.equal(createUserRes.statusCode, 201);
    const tempUserId = (createUserRes.json() as { user: { id: string } }).user.id;

    const memberLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'tempuser', password: 'TempPassword123' },
    });
    const memberCookie = String(memberLogin.headers['set-cookie'] || '').split(';')[0];

    const delUserRes = await app.inject({
      method: 'DELETE',
      url: `/api/users/${tempUserId}`,
      headers: { cookie: newCookie },
    });
    assert.equal(delUserRes.statusCode, 200);

    const deletedMemberMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: memberCookie },
    });
    assert.equal(deletedMemberMe.statusCode, 401);

    // 7. Create a repo, verify SSRF credential reuse protection on test-connection & test-llm
    const createRepoRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers: { cookie: newCookie },
      payload: {
        name: 'demo-app',
        gitUrl: 'https://gitlab.company.internal/org/demo-app.git',
        authType: 'token',
        token: 'glpat-secret-token-xyz',
      },
    });
    assert.equal(createRepoRes.statusCode, 201);
    const repoId = (createRepoRes.json() as { repo: { id: string } }).repo.id;

    const exfilRepoTest = await app.inject({
      method: 'POST',
      url: '/api/repos/test-connection',
      headers: { cookie: newCookie },
      payload: {
        repoId,
        gitUrl: 'https://attacker.example.com/steal.git',
        authType: 'token',
      },
    });
    assert.equal(exfilRepoTest.statusCode, 400);
    assert.match(String((exfilRepoTest.json() as { error: string }).error), /主机地址已变更/);

    const exfilLlmTest = await app.inject({
      method: 'POST',
      url: '/api/settings/test-llm',
      headers: { cookie: newCookie },
      payload: {
        stage: 'stage1',
        baseUrl: 'https://attacker.example.com/v1',
        model: 'deepseek-chat',
      },
    });
    assert.equal(exfilLlmTest.statusCode, 400);
    assert.match(String((exfilLlmTest.json() as { error: string }).error), /主机地址已变更/);

    // 8. Public config endpoint & invalid extraHeadersJson rejection
    const badHeadersSave = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { cookie: newCookie },
      payload: {
        stage1: {
          providerName: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          extraHeadersJson: '{invalid',
        },
        stage2SameAsStage1: true,
        stage2: {
          providerName: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
        },
        defaultEngineMode: 'agent_only',
      },
    });
    assert.equal(badHeadersSave.statusCode, 400);

    const goodSave = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { cookie: newCookie },
      payload: {
        stage1: {
          providerName: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
        },
        stage2SameAsStage1: true,
        stage2: {
          providerName: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
        },
        defaultEngineMode: 'agent_only',
      },
    });
    assert.equal(goodSave.statusCode, 200);

    const pubCfg = await app.inject({
      method: 'GET',
      url: '/api/config/public',
      headers: { cookie: newCookie },
    });
    assert.equal(pubCfg.statusCode, 200);
    assert.equal((pubCfg.json() as { defaultEngineMode: string }).defaultEngineMode, 'agent_only');

    // 9. Agent API idempotency deduplication & active-round conflict & NaN query safety
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/agent/v1/reviews',
      headers: { authorization: `Bearer ${apiToken}` },
      payload: {
        repo: 'demo-app',
        sourceBranch: 'feature/test-branch',
        idempotencyKey: 'idem-key-001',
      },
    });
    assert.equal(r1.statusCode, 201);
    const taskId = (r1.json() as { task: { taskId: string } }).task.taskId;

    const r2 = await app.inject({
      method: 'POST',
      url: '/api/agent/v1/reviews',
      headers: { authorization: `Bearer ${apiToken}` },
      payload: {
        repo: 'demo-app',
        sourceBranch: 'feature/test-branch',
        idempotencyKey: 'idem-key-001',
      },
    });
    assert.equal(r2.statusCode, 200);
    assert.equal((r2.json() as { deduplicated: boolean }).deduplicated, true);

    assert.throws(
      () => createNextReviewRound(db, { taskId }),
      (err: unknown) => err instanceof ReviewTaskError && err.statusCode === 409,
    );

    const nanQueryTasks = await app.inject({
      method: 'GET',
      url: '/api/tasks?page=abc&pageSize=xyz',
      headers: { cookie: newCookie },
    });
    assert.equal(nanQueryTasks.statusCode, 200);
    const listBody = nanQueryTasks.json() as { page: number; pageSize: number };
    assert.equal(listBody.page, 1);
    assert.equal(listBody.pageSize, 20);
    assert.equal(parseClampedInt('NaN', 15, 0, 100), 15);

    // 10. Login brute-force rate limit (10 failures -> 429)
    for (let i = 0; i < 10; i++) {
      const fail = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'admin', password: 'wrong-password' },
      });
      assert.equal(fail.statusCode, 401);
    }
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'NewStrongPassword!456' },
    });
    assert.equal(blocked.statusCode, 429);
  } finally {
    await worker.stop();
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
