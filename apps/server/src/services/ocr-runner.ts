import fs from 'node:fs';
import path from 'node:path';
import type { LlmEndpointConfig, OcrEffort, Severity } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import { scrubSecrets } from '../utils/crypto.js';
import { buildSafeChildEnv, killChildGracefully, spawnSafeProcess } from '../utils/process.js';
import { normalizeOpenAiBaseUrl } from './llm.js';

export interface OcrRawFinding {
  ocrId: number;
  file: string;
  startLine: number;
  endLine: number;
  severity: Severity;
  category: string;
  title: string;
  description: string;
  suggestion: string;
  raw: Record<string, unknown>;
}

export interface OcrRunResult {
  findings: OcrRawFinding[];
  rawJsonText: string;
  rawObject: Record<string, unknown>;
  warnings: string[];
  tokenUsage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

function mapOcrSeverity(raw: unknown): Severity {
  const s = String(raw || '').toLowerCase();
  if (s.includes('block') || s.includes('critical') || s.includes('p0') || s.includes('fatal')) {
    return 'blocker';
  }
  if (s.includes('major') || s.includes('high') || s.includes('error') || s.includes('p1')) {
    return 'major';
  }
  if (s.includes('info') || s.includes('nit') || s.includes('note') || s.includes('low') || s.includes('p3')) {
    return 'info';
  }
  return 'minor';
}

function extractTitle(item: Record<string, unknown>, description: string): string {
  const explicit = item.title || item.summary || item.rule_name || item.category;
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim().slice(0, 120);
  }
  const firstLine = description.split(/\r?\n/)[0]?.trim() || '代码审查问题';
  return firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine;
}

export function parseOcrOutputJson(rawJsonText: string): {
  findings: OcrRawFinding[];
  rawObject: Record<string, unknown>;
  warnings: string[];
  tokenUsage: { promptTokens: number; completionTokens: number; totalTokens: number };
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    // Some CLI versions may emit leading/trailing non-JSON lines; extract outermost JSON object
    const start = rawJsonText.indexOf('{');
    const end = rawJsonText.lastIndexOf('}');
    if (start === -1 || end <= start) {
      throw new Error(`OCR 输出不是合法 JSON: ${rawJsonText.slice(0, 400)}`);
    }
    parsed = JSON.parse(rawJsonText.slice(start, end + 1));
  }

  const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
  const rawList = (
    Array.isArray(obj.comments)
      ? obj.comments
      : Array.isArray(obj.findings)
        ? obj.findings
        : Array.isArray(obj.issues)
          ? obj.issues
          : Array.isArray(obj.results)
            ? obj.results
            : []
  ) as Array<Record<string, unknown>>;

  const findings: OcrRawFinding[] = rawList.map((item, idx) => {
    const file = String(
      item.file || item.file_path || item.path || item.filename || 'unknown',
    ).replace(/\\/g, '/');
    const startLine = Number(
      item.start_line ?? item.startLine ?? item.line ?? item.line_number ?? item.lineNumber ?? 1,
    );
    const endLine = Number(
      item.end_line ?? item.endLine ?? item.line_end ?? startLine,
    );
    const description = String(
      item.description || item.message || item.body || item.comment || item.content || '',
    ).trim();
    const suggestion = String(
      item.suggestion || item.fix || item.recommendation || item.advice || '',
    ).trim();
    const category = String(item.category || item.rule_id || item.rule || item.type || '').trim();

    return {
      ocrId: idx + 1,
      file,
      startLine: Number.isFinite(startLine) && startLine >= 0 ? Math.trunc(startLine) : 1,
      endLine:
        Number.isFinite(endLine) && endLine >= startLine
          ? Math.trunc(endLine)
          : Math.max(1, Math.trunc(startLine || 1)),
      severity: mapOcrSeverity(item.severity || item.level || item.priority),
      category,
      title: extractTitle(item, description),
      description,
      suggestion,
      raw: item,
    };
  });

  const warnings: string[] = Array.isArray(obj.warnings)
    ? obj.warnings.map((w) => (typeof w === 'string' ? w : JSON.stringify(w)))
    : [];

  const summaryObj = (obj.summary && typeof obj.summary === 'object'
    ? obj.summary
    : {}) as Record<string, unknown>;
  const usageObj = (summaryObj.token_usage ||
    summaryObj.usage ||
    obj.token_usage ||
    obj.usage ||
    {}) as Record<string, unknown>;

  const promptTokens = Number(usageObj.input_tokens ?? usageObj.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(usageObj.output_tokens ?? usageObj.completion_tokens ?? 0) || 0;
  const totalTokens =
    Number(usageObj.total_tokens ?? promptTokens + completionTokens) ||
    promptTokens + completionTokens;

  return {
    findings,
    rawObject: obj,
    warnings,
    tokenUsage: { promptTokens, completionTokens, totalTokens },
  };
}

const MAX_OCR_OUTPUT_BYTES = 32 * 1024 * 1024;

function runOcrCommand(
  ocrBin: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    secrets: string[];
    timeoutMs: number;
    signal?: AbortSignal;
    onLog?: (line: string) => void;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnSafeProcess(ocrBin, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new Error(`无法启动 OCR CLI (${ocrBin}): ${err instanceof Error ? err.message : String(err)}`));
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killChildGracefully(child, 5000);
    }, options.timeoutMs);

    const onAbort = () => {
      killChildGracefully(child, 5000);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (buf: Buffer) => {
      if (stdoutBytes < MAX_OCR_OUTPUT_BYTES) {
        stdoutBytes += buf.length;
        stdout += buf.toString('utf8');
      }
    });

    child.stderr?.on('data', (buf: Buffer) => {
      const clean = scrubSecrets(buf.toString('utf8'), options.secrets);
      if (stderrBytes < MAX_OCR_OUTPUT_BYTES) {
        stderrBytes += buf.length;
        stderr += clean;
      }
      if (options.onLog) {
        for (const line of clean.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) options.onLog(trimmed);
        }
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(new Error(`无法启动 OCR CLI (${ocrBin}): ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (options.signal?.aborted) {
        reject(new Error('任务已取消'));
        return;
      }
      if (timedOut) {
        reject(new Error(`OCR 执行超时 (${Math.round(options.timeoutMs / 60000)} 分钟)`));
        return;
      }
      resolve({
        code: code ?? 1,
        stdout: scrubSecrets(stdout, options.secrets),
        stderr: scrubSecrets(stderr, options.secrets),
      });
    });
  });
}

export async function runAlibabaOcrStage(params: {
  config: ServerConfig;
  endpoint: LlmEndpointConfig;
  roundId: string;
  worktreePath: string;
  mergeBaseSha: string;
  headSha: string;
  contextMarkdown?: string;
  excludePatterns?: string;
  effort: OcrEffort;
  concurrency: number;
  timeoutMin: number;
  signal?: AbortSignal;
  onLog: (line: string) => void;
}): Promise<OcrRunResult> {
  const runDir = path.join(params.config.runsDir, params.roundId);
  const ocrHome = path.join(runDir, 'ocr-home');
  const outputPath = path.join(runDir, 'ocr-result.json');
  fs.mkdirSync(ocrHome, { recursive: true });

  const providerKey = 'rp-gateway';
  const normalizedBaseUrl = normalizeOpenAiBaseUrl(params.endpoint.baseUrl);
  const secrets = params.endpoint.apiKey ? [params.endpoint.apiKey] : [];

  const env = buildSafeChildEnv({
    HOME: ocrHome,
    USERPROFILE: ocrHome,
    XDG_CONFIG_HOME: path.join(ocrHome, '.config'),
    OCR_LLM_TIMEOUT: String(Math.max(60, params.endpoint.timeoutSec || 300)),
    NO_COLOR: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
  });

  try {
    params.onLog(`配置隔离 OCR 运行环境 (model=${params.endpoint.model}, effort=${params.effort})`);
    if (params.endpoint.allowInsecureTls) {
      params.onLog(
        '提示：Stage 1 OCR CLI 为 Go 可执行程序，不支持跳过 TLS 校验；若内网网关使用自签证书，请将企业根证书 .crt 挂载至容器 /certs 目录。',
      );
    }

    const configPairs: Array<[string, string]> = [
      ['provider', providerKey],
      ['model', params.endpoint.model],
      ['language', 'zh-CN'],
      ['effort', params.effort],
      ['telemetry.enabled', 'false'],
      [`custom_providers.${providerKey}.url`, normalizedBaseUrl],
      [`custom_providers.${providerKey}.protocol`, 'openai'],
      [`custom_providers.${providerKey}.timeout_sec`, String(Math.max(60, params.endpoint.timeoutSec || 300))],
    ];
    if (params.endpoint.apiKey) {
      configPairs.push([`custom_providers.${providerKey}.api_key`, params.endpoint.apiKey]);
    }
    if (params.endpoint.extraHeadersJson?.trim()) {
      configPairs.push([`custom_providers.${providerKey}.extra_headers`, params.endpoint.extraHeadersJson.trim()]);
    }

    for (const [k, v] of configPairs) {
      const res = await runOcrCommand(params.config.ocrBin, ['config', 'set', k, v], {
        cwd: params.worktreePath,
        env,
        secrets,
        timeoutMs: 30_000,
        signal: params.signal,
      });
      if (res.code !== 0) {
        throw new Error(`ocr config set ${k} 失败: ${res.stderr || res.stdout}`);
      }
    }

    const reviewArgs = [
      'review',
      '--repo',
      params.worktreePath,
      '--from',
      params.mergeBaseSha,
      '--to',
      params.headSha,
      '--provider',
      providerKey,
      '--model',
      params.endpoint.model,
      '--effort',
      params.effort,
      '--concurrency',
      String(params.concurrency),
      '--timeout',
      String(params.timeoutMin),
      '--format',
      'json',
      '--audience',
      'human',
      '--color',
      'never',
      '--output',
      outputPath,
    ];

    if (params.contextMarkdown && params.contextMarkdown.trim()) {
      const bgFile = path.join(runDir, 'background-context.md');
      fs.writeFileSync(bgFile, params.contextMarkdown.trim(), 'utf8');
      reviewArgs.push('--background-file', bgFile);
    }

    if (params.excludePatterns && params.excludePatterns.trim()) {
      reviewArgs.push('--exclude', params.excludePatterns.trim());
    }

    params.onLog(`启动 Stage 1: ocr review --from ${params.mergeBaseSha.slice(0, 10)} --to ${params.headSha.slice(0, 10)}`);

    // Total wall-clock timeout accommodates effort multiplier (low=1x, medium=2x, high=3x) + buffer
    const effortMult = params.effort === 'high' ? 3 : params.effort === 'medium' ? 2 : 1;
    const wallTimeoutMs = (params.timeoutMin * effortMult + 5) * 60_000;

    const runRes = await runOcrCommand(params.config.ocrBin, reviewArgs, {
      cwd: params.worktreePath,
      env,
      secrets,
      timeoutMs: wallTimeoutMs,
      signal: params.signal,
      onLog: params.onLog,
    });

    if (runRes.code !== 0 && !fs.existsSync(outputPath)) {
      throw new Error(`OCR 审查执行失败 (exit ${runRes.code}): ${runRes.stderr || runRes.stdout}`);
    }

    const rawJsonText = fs.existsSync(outputPath)
      ? fs.readFileSync(outputPath, 'utf8')
      : runRes.stdout;

    if (!rawJsonText.trim()) {
      throw new Error(`OCR 未产出结果文件 (${runRes.stderr || '无输出'})`);
    }

    const parsed = parseOcrOutputJson(rawJsonText);
    params.onLog(`Stage 1 完成：OCR 共检出 ${parsed.findings.length} 条初审意见`);
    return {
      findings: parsed.findings,
      rawJsonText,
      rawObject: parsed.rawObject,
      warnings: parsed.warnings,
      tokenUsage: parsed.tokenUsage,
    };
  } finally {
    // Always remove ephemeral run directory containing OCR config & credentials
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}
