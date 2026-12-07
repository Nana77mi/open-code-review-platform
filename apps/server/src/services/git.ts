import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DiffStat, RepoPlatform } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import { scrubSecrets } from '../utils/crypto.js';
import { buildSafeChildEnv, killChildGracefully, spawnSafeProcess } from '../utils/process.js';

export interface GitRepoAuth {
  id: string;
  name: string;
  platform: RepoPlatform;
  gitUrl: string;
  authType: 'token' | 'none';
  authUsername: string;
  token: string;
  sslVerify: boolean;
}

export interface RemoteBranchInfo {
  name: string;
  sha: string;
}

export interface PreparedWorktree {
  worktreePath: string;
  bareRepoPath: string;
  headSha: string;
  targetSha: string;
  mergeBaseSha: string;
  diffStat: DiffStat;
  changedFiles: string[];
  commitSummaries: string[];
}

const repoLocks = new Map<string, Promise<void>>();

async function withRepoLock<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
  const previous = repoLocks.get(repoId) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  repoLocks.set(repoId, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(repoId) === tail) {
      repoLocks.delete(repoId);
    }
  }
}

export function detectRepoPlatform(gitUrl: string): RepoPlatform {
  const lower = gitUrl.toLowerCase();
  if (lower.includes('gitee.com') || lower.includes('gitee.')) return 'gitee';
  if (lower.includes('github.com')) return 'github';
  if (lower.includes('gitea')) return 'gitea';
  if (lower.includes('gitlab') || lower.includes('code-') || lower.includes('/osc/')) return 'gitlab';
  return 'generic';
}

export function resolveTokenUsername(platform: RepoPlatform, authUsername: string): string {
  if (authUsername.trim()) return authUsername.trim();
  switch (platform) {
    case 'gitlab':
      return 'oauth2';
    case 'github':
      return 'x-access-token';
    case 'gitee':
      return 'oauth2';
    default:
      return 'oauth2';
  }
}

const SCP_SSH_URL_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9._/-]+$/;

/**
 * Validate and sanitize a Git remote URL.
 * Enforces an explicit protocol allowlist (http/https/ssh or SCP-style SSH) and strips
 * embedded userinfo so credentials are never persisted in `.git/config` or logs, while
 * blocking Git argument injection (`--upload-pack=...`), `file://`, `ext::`, and local paths.
 */
export function validateGitUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Git 仓库地址不能为空');
  }
  if (trimmed.startsWith('-')) {
    throw new Error('非法的 Git 仓库地址（禁止以 "-" 开头）');
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    throw new Error('Git 仓库地址不能包含空白或控制字符');
  }
  if (trimmed.toLowerCase().startsWith('ext::') || trimmed.toLowerCase().startsWith('fd::')) {
    throw new Error('不允许使用不安全的 Git 传输协议');
  }

  if (SCP_SSH_URL_RE.test(trimmed)) {
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Git 仓库地址格式无效，仅支持 http://、https:// 或标准 SSH 地址');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') {
    throw new Error(`不支持的 Git 协议 "${parsed.protocol}"，仅允许 http://、https://、ssh://`);
  }
  if (!parsed.hostname) {
    throw new Error('Git 仓库地址缺少有效主机名');
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  }
  return trimmed;
}

/**
 * Strip embedded userinfo from URLs so credentials are never stored in .git/config or logs.
 */
export function sanitizeGitUrl(rawUrl: string): string {
  return validateGitUrl(rawUrl);
}

/**
 * Validate branch names or commit refs supplied by users to prevent Git option/ref injection.
 */
export function validateGitRef(refName: string, label = '分支或引用'): string {
  const trimmed = refName.trim();
  if (!trimmed) {
    throw new Error(`${label}不能为空`);
  }
  if (trimmed.length > 250) {
    throw new Error(`${label}长度超出限制`);
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`非法的${label}（不能以 "-" 开头）`);
  }
  if (
    /[\x00-\x1f\x7f\s~^:?*\[\\]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.lock')
  ) {
    throw new Error(`非法的${label}: ${trimmed}`);
  }
  return trimmed;
}

interface AskpassHandle {
  env: Record<string, string>;
  cleanup: () => void;
}

function createAskpassHandle(auth: GitRepoAuth): AskpassHandle {
  if (auth.authType !== 'token' || !auth.token) {
    return {
      env: {
        GIT_TERMINAL_PROMPT: '0',
      },
      cleanup: () => {},
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-askpass-'));
  try {
    fs.chmodSync(tmpDir, 0o700);
  } catch {
    // chmod is best-effort on Windows
  }
  const username = resolveTokenUsername(auth.platform, auth.authUsername);
  const isWin = process.platform === 'win32';
  const scriptPath = path.join(tmpDir, isWin ? 'askpass.cmd' : 'askpass.sh');

  if (isWin) {
    // Delegate credential printing to a small Node script so cmd.exe never expands RP_GIT_PASS
    const helperPath = path.join(tmpDir, 'askpass.cjs');
    const helperScript = [
      'const prompt = String(process.env.RP_ASKPASS_PROMPT || "").toLowerCase();',
      'const val = prompt.includes("username") ? (process.env.RP_GIT_USER || "") : (process.env.RP_GIT_PASS || "");',
      'process.stdout.write(val + "\\n");',
      '',
    ].join('\n');
    fs.writeFileSync(helperPath, helperScript, 'utf8');

    const cmdScript = [
      '@echo off',
      'set "RP_ASKPASS_PROMPT=%~1"',
      '"%RP_NODE_BIN%" "%~dp0askpass.cjs"',
      '',
    ].join('\r\n');
    fs.writeFileSync(scriptPath, cmdScript, 'utf8');
  } else {
    const script = [
      '#!/bin/sh',
      'case "$1" in',
      '  *Username*|*username*) printf "%s\\n" "$RP_GIT_USER" ;;',
      '  *) printf "%s\\n" "$RP_GIT_PASS" ;;',
      'esac',
      '',
    ].join('\n');
    fs.writeFileSync(scriptPath, script, { mode: 0o700 });
  }

  return {
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: scriptPath,
      SSH_ASKPASS: scriptPath,
      GCM_INTERACTIVE: 'never',
      RP_NODE_BIN: process.execPath,
      RP_GIT_USER: username,
      RP_GIT_PASS: auth.token,
    },
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    },
  };
}

const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

export async function runGit(
  args: string[],
  options: {
    cwd?: string;
    auth?: GitRepoAuth;
    timeoutMs?: number;
    signal?: AbortSignal;
    onLog?: (line: string) => void;
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const askpass = options.auth
    ? createAskpassHandle(options.auth)
    : { env: { GIT_TERMINAL_PROMPT: '0' }, cleanup: () => {} };

  const prefixArgs = [
    '-c',
    'safe.directory=*',
    '-c',
    'protocol.file.allow=never',
    '-c',
    'protocol.ext.allow=never',
  ];
  if (options.auth && !options.auth.sslVerify) {
    prefixArgs.push('-c', 'http.sslVerify=false');
  }
  const fullArgs = [...prefixArgs, ...args];
  const secrets = options.auth?.token ? [options.auth.token] : [];

  try {
    return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawnSafeProcess('git', fullArgs, {
        cwd: options.cwd,
        env: buildSafeChildEnv({
          ...askpass.env,
          LC_ALL: 'C',
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let killedByTimeout = false;

      const timer = options.timeoutMs
        ? setTimeout(() => {
            killedByTimeout = true;
            killChildGracefully(child);
          }, options.timeoutMs)
        : null;

      const onAbort = () => {
        killChildGracefully(child);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes < MAX_GIT_OUTPUT_BYTES) {
          stdoutBytes += chunk.length;
          stdout += chunk.toString('utf8');
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const text = scrubSecrets(chunk.toString('utf8'), secrets);
        if (stderrBytes < MAX_GIT_OUTPUT_BYTES) {
          stderrBytes += chunk.length;
          stderr += text;
        }
        if (options.onLog) {
          for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed) options.onLog(trimmed);
          }
        }
      });

      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        reject(new Error(`Git 启动失败: ${err.message}`));
      });

      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (options.signal?.aborted) {
          reject(new Error('任务已取消'));
          return;
        }
        if (killedByTimeout) {
          reject(new Error(`Git 命令超时 (${Math.round((options.timeoutMs || 0) / 1000)}s)`));
          return;
        }
        if (code !== 0) {
          const cleanErr = scrubSecrets(stderr.trim() || stdout.trim(), secrets);
          reject(new Error(`Git 命令失败 (exit ${code}): ${cleanErr}`));
          return;
        }
        resolve({ stdout, stderr });
      });
    });
  } finally {
    askpass.cleanup();
  }
}

export async function listRemoteBranches(
  auth: GitRepoAuth,
  query?: string,
): Promise<RemoteBranchInfo[]> {
  const cleanUrl = validateGitUrl(auth.gitUrl);
  const { stdout } = await runGit(['ls-remote', '--heads', '--', cleanUrl], {
    auth,
    timeoutMs: 30_000,
  });

  const branches: RemoteBranchInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ref] = trimmed.split(/\s+/);
    if (!sha || !ref || !ref.startsWith('refs/heads/')) continue;
    const name = ref.slice('refs/heads/'.length);
    branches.push({ name, sha });
  }

  const priority = (name: string): number => {
    if (name === 'main') return 0;
    if (name === 'master') return 1;
    if (name === 'develop' || name === 'dev') return 2;
    if (name.startsWith('release/')) return 3;
    return 10;
  };

  branches.sort((a, b) => {
    const pa = priority(a.name);
    const pb = priority(b.name);
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });

  if (query && query.trim()) {
    const q = query.trim().toLowerCase();
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }
  return branches;
}

export function parseShortStat(raw: string): Omit<DiffStat, 'commitsCount'> {
  const cleaned = raw.trim();
  const filesMatch = cleaned.match(/(\d+)\s+files?\s+changed/);
  const insMatch = cleaned.match(/(\d+)\s+insertions?\(\+\)/);
  const delMatch = cleaned.match(/(\d+)\s+deletions?\(-\)/);
  return {
    filesChanged: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: insMatch ? Number(insMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0,
    shortStat: cleaned || '0 files changed, 0 insertions(+), 0 deletions(-)',
  };
}

export async function prepareReviewWorktree(params: {
  config: ServerConfig;
  auth: GitRepoAuth;
  roundId: string;
  sourceBranch: string;
  targetBranch: string;
  baseCommitOverride?: string;
  signal?: AbortSignal;
  onLog?: (msg: string) => void;
}): Promise<PreparedWorktree> {
  const { config, auth, roundId, sourceBranch, targetBranch, baseCommitOverride, signal, onLog } = params;
  const bareRepoPath = path.join(config.reposDir, `${auth.id}.git`);
  const cleanUrl = validateGitUrl(auth.gitUrl);
  const safeSourceBranch = validateGitRef(sourceBranch, '源分支');
  const safeTargetBranch = validateGitRef(targetBranch, '目标分支');
  const safeBaseCommit = baseCommitOverride?.trim()
    ? validateGitRef(baseCommitOverride.trim(), '基线提交')
    : '';

  // Serialize bare mirror fetch per repo to avoid ref lock contention
  await withRepoLock(auth.id, async () => {
    if (!fs.existsSync(path.join(bareRepoPath, 'HEAD'))) {
      onLog?.(`初始化本地裸仓库缓存: ${auth.name}`);
      fs.mkdirSync(bareRepoPath, { recursive: true });
      await runGit(['init', '--bare'], { cwd: bareRepoPath, signal, timeoutMs: 30_000 });
      await runGit(['remote', 'add', '--', 'origin', cleanUrl], { cwd: bareRepoPath, signal, timeoutMs: 15_000 });
    } else {
      await runGit(['remote', 'set-url', '--', 'origin', cleanUrl], { cwd: bareRepoPath, signal, timeoutMs: 15_000 });
    }

    onLog?.(`拉取远程分支引用 (origin)...`);
    await runGit(
      ['fetch', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*'],
      {
        cwd: bareRepoPath,
        auth,
        timeoutMs: 180_000,
        signal,
        onLog,
      },
    );
  });

  const resolveRef = async (refName: string): Promise<string> => {
    const candidates = [`refs/remotes/origin/${refName}`, refName];
    for (const candidate of candidates) {
      try {
        const { stdout } = await runGit(
          ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`],
          {
            cwd: bareRepoPath,
            signal,
            timeoutMs: 15_000,
          },
        );
        const sha = stdout.trim();
        if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
      } catch {
        // try next candidate
      }
    }
    throw new Error(`找不到分支或提交引用: ${refName}`);
  };

  const headSha = await resolveRef(safeSourceBranch);
  const targetSha = await resolveRef(safeTargetBranch);

  let mergeBaseSha: string;
  if (safeBaseCommit) {
    mergeBaseSha = await resolveRef(safeBaseCommit);
    onLog?.(`使用指定增量基线提交: ${mergeBaseSha.slice(0, 10)}`);
  } else {
    const { stdout } = await runGit(['merge-base', targetSha, headSha], {
      cwd: bareRepoPath,
      signal,
      timeoutMs: 15_000,
    });
    mergeBaseSha = stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(mergeBaseSha)) {
      throw new Error(`无法计算 ${safeSourceBranch} 与 ${safeTargetBranch} 的 merge-base（可能无共同祖先）`);
    }
  }

  const [{ stdout: shortStatRaw }, { stdout: commitCountRaw }, { stdout: nameOnlyRaw }, { stdout: logRaw }] =
    await Promise.all([
      runGit(['diff', '--shortstat', mergeBaseSha, headSha], { cwd: bareRepoPath, signal, timeoutMs: 30_000 }),
      runGit(['rev-list', '--count', `${mergeBaseSha}..${headSha}`], {
        cwd: bareRepoPath,
        signal,
        timeoutMs: 30_000,
      }),
      runGit(['diff', '--name-only', mergeBaseSha, headSha], { cwd: bareRepoPath, signal, timeoutMs: 30_000 }),
      runGit(['log', '--oneline', '-n', '50', `${mergeBaseSha}..${headSha}`], {
        cwd: bareRepoPath,
        signal,
        timeoutMs: 30_000,
      }),
    ]);

  const parsedStat = parseShortStat(shortStatRaw);
  const diffStat: DiffStat = {
    ...parsedStat,
    commitsCount: Number(commitCountRaw.trim() || 0),
  };

  const changedFiles = nameOnlyRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const commitSummaries = logRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const worktreePath = path.join(config.worktreesDir, `${roundId}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  onLog?.(`创建隔离 worktree @ ${headSha.slice(0, 10)} (merge-base ${mergeBaseSha.slice(0, 10)})`);
  await withRepoLock(auth.id, async () => {
    await runGit(['worktree', 'add', '--detach', worktreePath, headSha], {
      cwd: bareRepoPath,
      signal,
      timeoutMs: 60_000,
    });
  });

  return {
    worktreePath,
    bareRepoPath,
    headSha,
    targetSha,
    mergeBaseSha,
    diffStat,
    changedFiles,
    commitSummaries,
  };
}

export async function cleanupWorktree(bareRepoPath: string, worktreePath: string, repoId: string): Promise<void> {
  try {
    await withRepoLock(repoId, async () => {
      if (fs.existsSync(bareRepoPath)) {
        await runGit(['worktree', 'remove', '--force', worktreePath], {
          cwd: bareRepoPath,
          timeoutMs: 30_000,
        }).catch(() => {});
        await runGit(['worktree', 'prune'], { cwd: bareRepoPath, timeoutMs: 15_000 }).catch(() => {});
      }
    });
  } finally {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
