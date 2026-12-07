import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DiffStat, RepoPlatform } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import { scrubSecrets } from '../utils/crypto.js';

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

/**
 * Strip embedded userinfo from URLs so credentials are never stored in .git/config or logs.
 */
export function sanitizeGitUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
  } catch {
    // SCP-like SSH URLs or local paths fall through unchanged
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
  const username = resolveTokenUsername(auth.platform, auth.authUsername);
  const isWin = process.platform === 'win32';
  const scriptPath = path.join(tmpDir, isWin ? 'askpass.cmd' : 'askpass.sh');

  if (isWin) {
    // Windows cmd askpass script: echoes username or password based on prompt text
    const script = [
      '@echo off',
      'echo %1 | findstr /I "username" >nul',
      'if %errorlevel%==0 (',
      '  echo %RP_GIT_USER%',
      ') else (',
      '  echo %RP_GIT_PASS%',
      ')',
      '',
    ].join('\r\n');
    fs.writeFileSync(scriptPath, script, 'utf8');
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

  const prefixArgs = ['-c', 'safe.directory=*'];
  if (options.auth && !options.auth.sslVerify) {
    prefixArgs.push('-c', 'http.sslVerify=false');
  }
  const fullArgs = [...prefixArgs, ...args];
  const secrets = options.auth?.token ? [options.auth.token] : [];

  try {
    return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('git', fullArgs, {
        cwd: options.cwd,
        env: {
          ...process.env,
          ...askpass.env,
          LC_ALL: 'C',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let killedByTimeout = false;

      const timer = options.timeoutMs
        ? setTimeout(() => {
            killedByTimeout = true;
            child.kill('SIGTERM');
          }, options.timeoutMs)
        : null;

      const onAbort = () => {
        child.kill('SIGTERM');
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = scrubSecrets(chunk.toString('utf8'), secrets);
        stderr += text;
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
  const cleanUrl = sanitizeGitUrl(auth.gitUrl);
  const { stdout } = await runGit(['ls-remote', '--heads', cleanUrl], {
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
  const cleanUrl = sanitizeGitUrl(auth.gitUrl);

  // Serialize bare mirror fetch per repo to avoid ref lock contention
  await withRepoLock(auth.id, async () => {
    if (!fs.existsSync(path.join(bareRepoPath, 'HEAD'))) {
      onLog?.(`初始化本地裸仓库缓存: ${auth.name}`);
      fs.mkdirSync(bareRepoPath, { recursive: true });
      await runGit(['init', '--bare'], { cwd: bareRepoPath, signal, timeoutMs: 30_000 });
      await runGit(['remote', 'add', 'origin', cleanUrl], { cwd: bareRepoPath, signal, timeoutMs: 15_000 });
    } else {
      await runGit(['remote', 'set-url', 'origin', cleanUrl], { cwd: bareRepoPath, signal, timeoutMs: 15_000 });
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
        const { stdout } = await runGit(['rev-parse', '--verify', `${candidate}^{commit}`], {
          cwd: bareRepoPath,
          signal,
          timeoutMs: 15_000,
        });
        const sha = stdout.trim();
        if (sha) return sha;
      } catch {
        // try next candidate
      }
    }
    throw new Error(`找不到分支或提交引用: ${refName}`);
  };

  const headSha = await resolveRef(sourceBranch);
  const targetSha = await resolveRef(targetBranch);

  let mergeBaseSha: string;
  if (baseCommitOverride && baseCommitOverride.trim()) {
    mergeBaseSha = await resolveRef(baseCommitOverride.trim());
    onLog?.(`使用指定增量基线提交: ${mergeBaseSha.slice(0, 10)}`);
  } else {
    const { stdout } = await runGit(['merge-base', targetSha, headSha], {
      cwd: bareRepoPath,
      signal,
      timeoutMs: 15_000,
    });
    mergeBaseSha = stdout.trim();
    if (!mergeBaseSha) {
      throw new Error(`无法计算 ${sourceBranch} 与 ${targetBranch} 的 merge-base（可能无共同祖先）`);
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
