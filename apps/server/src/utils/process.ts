import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'NO_COLOR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_SSL_CAINFO',
]);

/**
 * Construct a minimal allowlisted environment for child processes (git, ocr, opencode)
 * so server secrets (JWT_SECRET, ENCRYPTION_KEY, ADMIN_PASSWORD, DEFAULT_LLM_API_KEY, etc.)
 * are never leaked into external CLIs operating on untrusted repositories.
 */
export function buildSafeChildEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SAFE_ENV_KEYS.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}

function resolveWindowsExecutable(bin: string): string | null {
  const hasPathSep = bin.includes('\\') || bin.includes('/');
  const pathext = (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean);
  const candidates: string[] = [];

  if (hasPathSep) {
    candidates.push(bin);
    if (!path.extname(bin)) {
      for (const ext of pathext) candidates.push(`${bin}${ext}`);
    }
  } else {
    const pathDirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      candidates.push(path.join(dir, bin));
      if (!path.extname(bin)) {
        for (const ext of pathext) {
          candidates.push(path.join(dir, `${bin}${ext}`));
        }
      }
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
}

function extractNodeScriptFromNpmCmdShim(cmdPath: string): string | null {
  try {
    const content = fs.readFileSync(cmdPath, 'utf8');
    // Standard npm .cmd shim references "%dp0%\node_modules\...\something.js"
    const match = content.match(/"%dp0%\\([^"\r\n]+?\.(?:c?m?js))"/i);
    if (!match?.[1]) return null;
    const scriptPath = path.resolve(path.dirname(cmdPath), match[1]);
    if (fs.existsSync(scriptPath) && fs.statSync(scriptPath).isFile()) {
      return scriptPath;
    }
  } catch {
    // ignore parse failure
  }
  return null;
}

/**
 * Spawn an external executable without shell interpolation.
 * On Windows, resolves `.exe` binaries directly and unwraps npm `.cmd` shims
 * to invoke `node` directly, preventing `cmd.exe` metacharacter injection.
 */
export function spawnSafeProcess(
  bin: string,
  args: string[],
  options: Omit<SpawnOptions, 'shell'> = {},
): ChildProcess {
  if (process.platform !== 'win32') {
    return spawn(bin, args, { ...options, shell: false });
  }

  const resolved = resolveWindowsExecutable(bin);
  if (resolved) {
    const ext = path.extname(resolved).toLowerCase();
    if (ext === '.cmd' || ext === '.bat') {
      const nodeScript = extractNodeScriptFromNpmCmdShim(resolved);
      if (nodeScript) {
        return spawn(process.execPath, [nodeScript, ...args], {
          ...options,
          shell: false,
        });
      }
      // Reject args with cmd.exe metacharacters if a non-Node batch script must be executed
      const unsafePattern = /[\r\n\0&|<>^%!"]/;
      if (args.some((a) => unsafePattern.test(a))) {
        throw new Error(
          `拒绝在 Windows 批处理脚本 (${path.basename(resolved)}) 中传递含特殊字符的参数`,
        );
      }
      return spawn(resolved, args, { ...options, shell: true });
    }
    return spawn(resolved, args, { ...options, shell: false });
  }

  return spawn(bin, args, { ...options, shell: false });
}

export function killChildGracefully(child: ChildProcess, graceMs = 3000): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, graceMs).unref();
}
