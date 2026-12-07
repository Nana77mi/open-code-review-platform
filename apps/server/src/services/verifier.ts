import fs from 'node:fs';
import path from 'node:path';
import {
  VerifierJsonSchema,
  buildDefaultDetailedMarkdown,
  normalizeVerifierResult,
  type DiffStat,
  type LlmEndpointConfig,
  type ReviewFindingItem,
  type SeverityCounts,
  type Verdict,
  type VerifierBackend,
} from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import { scrubSecrets } from '../utils/crypto.js';
import { buildSafeChildEnv, killChildGracefully, spawnSafeProcess } from '../utils/process.js';
import { runGit } from './git.js';
import {
  callChatCompletion,
  normalizeOpenAiBaseUrl,
  type ChatMessage,
  type ChatToolDefinition,
  type TokenUsage,
} from './llm.js';
import type { OcrRawFinding } from './ocr-runner.js';

export interface VerifyReviewParams {
  config: ServerConfig;
  endpoint: LlmEndpointConfig;
  backend: VerifierBackend;
  roundId: string;
  repoName: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  mergeBaseSha: string;
  diffStat: DiffStat;
  changedFiles: string[];
  commitSummaries: string[];
  mrDescription: string;
  extractedContext: string;
  worktreePath: string;
  ocrFindings: OcrRawFinding[];
  mode: 'verify_ocr' | 'direct_agent';
  signal?: AbortSignal;
  onLog: (line: string) => void;
}

export interface VerifyReviewResult {
  verdict: Verdict;
  summary: string;
  items: ReviewFindingItem[];
  counts: SeverityCounts;
  detailedMarkdown: string;
  usage: TokenUsage;
}

function parsePositiveLine(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.trunc(n));
}

function validateRepoRelativePath(relPath: string): string {
  if (relPath.includes('\0')) {
    throw new Error(`路径包含非法空字节: ${relPath}`);
  }
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.includes('..') || segments[0] === '.git') {
    throw new Error(`路径越界或访问受限目录被拒绝: ${relPath}`);
  }
  return normalized;
}

/**
 * Resolve a path within the review worktree and enforce both lexical and symlink (`realpath`)
 * containment so malicious symlinks inside an audited repository cannot read host files
 * (such as `/data/.secrets.json` or `/data/.initial-admin-password`).
 */
export function safeResolveWorktreePath(worktreePath: string, relPath: string): string {
  const normalized = validateRepoRelativePath(relPath);
  const absRoot = path.resolve(worktreePath);
  const resolved = path.resolve(absRoot, normalized);
  const rootWithSep = absRoot.endsWith(path.sep) ? absRoot : `${absRoot}${path.sep}`;
  if (resolved !== absRoot && !resolved.startsWith(rootWithSep)) {
    throw new Error(`路径越界被拒绝: ${relPath}`);
  }

  const realRoot = fs.realpathSync(absRoot);
  const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

  // Walk upward to the closest existing path component and check its realpath
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const realProbe = fs.realpathSync(probe);
  if (realProbe !== realRoot && !realProbe.startsWith(realRootWithSep)) {
    throw new Error(`符号链接越界被拒绝: ${relPath}`);
  }

  if (fs.existsSync(resolved)) {
    const realTarget = fs.realpathSync(resolved);
    if (realTarget !== realRoot && !realTarget.startsWith(realRootWithSep)) {
      throw new Error(`符号链接越界被拒绝: ${relPath}`);
    }
    return realTarget;
  }

  return resolved;
}

export async function executeReadOnlyTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: {
    worktreePath: string;
    mergeBaseSha: string;
    headSha: string;
    signal?: AbortSignal;
  },
): Promise<string> {
  try {
    if (toolName === 'read_file') {
      const relPath = String(args.path || '');
      const fullPath = safeResolveWorktreePath(ctx.worktreePath, relPath);
      if (!fs.existsSync(fullPath)) {
        return `文件不存在: ${relPath}`;
      }
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        return `路径是目录而非文件: ${relPath}`;
      }
      if (stat.size > 2 * 1024 * 1024) {
        return `文件过大 (${stat.size} bytes)，请使用 search_code 精准定位。`;
      }
      const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
      const start = parsePositiveLine(args.start_line, 1);
      const requestedEnd = parsePositiveLine(args.end_line, start + 140);
      const end = Math.min(lines.length, Math.max(start, requestedEnd));
      const maxSpan = Math.min(end, start + 240);
      const slice = lines
        .slice(start - 1, maxSpan)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n');
      return `文件 ${relPath} (共 ${lines.length} 行，当前展示 ${start}-${maxSpan} 行):\n${slice}`;
    }

    if (toolName === 'get_file_at_base') {
      const relPath = validateRepoRelativePath(String(args.path || ''));
      if (!relPath) return '请提供非空文件路径。';
      try {
        const { stdout } = await runGit(['show', `${ctx.mergeBaseSha}:${relPath}`], {
          cwd: ctx.worktreePath,
          signal: ctx.signal,
          timeoutMs: 15_000,
        });
        const lines = stdout.split(/\r?\n/);
        const start = parsePositiveLine(args.start_line, 1);
        const requestedEnd = parsePositiveLine(args.end_line, start + 140);
        const end = Math.min(lines.length, Math.max(start, requestedEnd));
        const maxSpan = Math.min(end, start + 240);
        const slice = lines
          .slice(start - 1, maxSpan)
          .map((line, i) => `${start + i}: ${line}`)
          .join('\n');
        return `基线版本 (${ctx.mergeBaseSha.slice(0, 10)}) ${relPath} (${start}-${maxSpan}/${lines.length}):\n${slice}`;
      } catch (err) {
        if (ctx.signal?.aborted) throw err;
        return `基线版本 ${ctx.mergeBaseSha.slice(0, 10)} 中不存在文件 ${relPath}（属于本次新增文件）。`;
      }
    }

    if (toolName === 'get_file_diff') {
      const relPath = validateRepoRelativePath(String(args.path || ''));
      if (!relPath) return '请提供非空文件路径。';
      const { stdout } = await runGit(
        ['diff', '-U5', ctx.mergeBaseSha, ctx.headSha, '--', relPath],
        {
          cwd: ctx.worktreePath,
          signal: ctx.signal,
          timeoutMs: 20_000,
        },
      );
      if (!stdout.trim()) {
        return `文件 ${relPath} 在 ${ctx.mergeBaseSha.slice(0, 10)}..${ctx.headSha.slice(0, 10)} 区间内无变更。`;
      }
      return stdout.length > 20_000
        ? `${stdout.slice(0, 20_000)}\n... (diff 已截断，共 ${stdout.length} 字符)`
        : stdout;
    }

    if (toolName === 'search_code') {
      const query = String(args.query || '').trim();
      if (!query) return '请提供非空 query 参数。';
      const rawPrefix =
        typeof args.path_prefix === 'string' && args.path_prefix.trim()
          ? validateRepoRelativePath(args.path_prefix.trim())
          : '';
      const rawMax = Number(args.max_results);
      const maxResults = Number.isFinite(rawMax) ? Math.min(60, Math.max(5, Math.trunc(rawMax))) : 30;
      // Always precede query with `-e` so queries starting with `-` cannot inject git-grep options
      const gitArgs = ['grep', '-n', '-I', '-F', '-e', query, '--'];
      if (rawPrefix) {
        gitArgs.push(rawPrefix);
      }
      try {
        const { stdout } = await runGit(gitArgs, {
          cwd: ctx.worktreePath,
          signal: ctx.signal,
          timeoutMs: 20_000,
        });
        const lines = stdout.split(/\r?\n/).filter(Boolean);
        const limited = lines.slice(0, maxResults);
        return `搜索 "${query}" 命中 ${lines.length} 条（展示前 ${limited.length} 条）:\n${limited.join('\n')}`;
      } catch (err) {
        if (ctx.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('(exit 1)')) {
          return `未搜索到匹配 "${query}" 的代码。`;
        }
        return `代码搜索失败: ${msg}`;
      }
    }

    if (toolName === 'list_files') {
      const dir = String(args.dir || '');
      const fullDir = safeResolveWorktreePath(ctx.worktreePath, dir);
      if (!fs.existsSync(fullDir)) return `目录不存在: ${dir || '.'}`;
      const entries = fs
        .readdirSync(fullDir, { withFileTypes: true })
        .filter((e) => e.name !== '.git')
        .slice(0, 120);
      return entries
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .join('\n');
    }

    return `未知工具: ${toolName}`;
  } catch (err) {
    if (ctx.signal?.aborted) {
      throw err instanceof Error ? err : new Error('任务已取消');
    }
    return `工具执行异常 (${toolName}): ${err instanceof Error ? err.message : String(err)}`;
  }
}

const VERIFIER_TOOLS: ChatToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取当前待审核分支（HEAD）工作区内的文件内容，带行号。用于查证问题涉及的代码上下文与调用链。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对仓库根目录的文件路径' },
          start_line: { type: 'integer', description: '起始行号（从 1 开始）' },
          end_line: { type: 'integer', description: '结束行号（每次建议最多读 200 行）' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_file_at_base',
      description: '读取 merge-base 基线版本的旧文件内容，用于对比旧实现判断是否属于行为回归。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对仓库根目录的文件路径' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_file_diff',
      description: '获取指定文件在 merge-base..HEAD 之间的 unified diff。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对仓库根目录的文件路径' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: '在当前仓库中精确搜索符号、函数名、变量名或配置键，用于追踪调用方、权限守卫、测试覆盖等。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '精确字面量搜索关键字' },
          path_prefix: { type: 'string', description: '可选：限定子目录或文件路径前缀' },
          max_results: { type: 'integer', description: '最多返回条目数，默认 30' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '列出指定目录下的文件与子目录。',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: '相对仓库根目录的路径，留空表示根目录' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_review_report',
      description: '在完成全部代码查证后调用此工具提交最终结构化审核结果与详细 Markdown 报告。',
      parameters: {
        type: 'object',
        properties: {
          verdict: {
            type: 'string',
            enum: ['approve', 'approve_with_changes', 'reject'],
            description: '最终合并建议：approve=建议合并, approve_with_changes=修改后合并, reject=不建议合并',
          },
          summary: {
            type: 'string',
            description: '2~4 句高度凝练的中文审核总结（概括核验情况、核心风险与合并结论）。',
          },
          items: {
            type: 'array',
            description: '全部核验条目（既包含成立的问题 valid=true，也包含被排除的误报 valid=false）。',
            items: {
              type: 'object',
              properties: {
                ocr_ids: {
                  type: 'array',
                  items: { type: 'integer' },
                  description: '对应的 OCR 原始意见编号数组（可合并重复意见，如 [7, 10]；直接审查模式可为 []）',
                },
                valid: { type: 'boolean', description: '经代码查证是否成立；误报请设为 false' },
                severity: {
                  type: 'string',
                  enum: ['blocker', 'major', 'minor', 'info'],
                  description: 'blocker=阻断合并(必现崩溃/打包失败/高危漏洞), major=合并前应修复(明确回归/逻辑缺陷/越权), minor=一般缺陷/可维护性, info=提示建议',
                },
                file: { type: 'string' },
                start_line: { type: 'integer' },
                end_line: { type: 'integer' },
                title: { type: 'string', description: '简明准确的中文问题标题' },
                description: { type: 'string', description: '结合具体代码路径分析根因、触发条件与实际后果' },
                suggestion: { type: 'string', description: '具体可执行的修复方案与测试建议' },
                suggested_code: { type: 'string', description: '可选：简短修复代码片段（不含 markdown 围栏）' },
                reason: { type: 'string', description: '当 valid=false 时必填：结合代码证据详细说明为何判定为误报' },
              },
              required: ['ocr_ids', 'valid', 'severity', 'file', 'start_line', 'end_line', 'title', 'description', 'suggestion'],
            },
          },
          detailed_markdown: {
            type: 'string',
            description: '完整中文详细审核报告 Markdown（包含 # OpenCodeReview 审核报告、## 总体结论、## 问题说明、## 误报意见、## 合并前需要处理的事项）。',
          },
        },
        required: ['verdict', 'summary', 'items', 'detailed_markdown'],
      },
    },
  },
];

function buildVerifierSystemPrompt(mode: 'verify_ocr' | 'direct_agent'): string {
  const roleDesc =
    mode === 'verify_ocr'
      ? '你是一名顶级资深架构师与安全代码审查专家，正在执行「双阶段高精度代码审查」的第二阶段：逐条查证 Stage 1（OpenCodeReview / OCR）提交的初审意见。'
      : '你是一名顶级资深架构师与安全代码审查专家，正在对指定分支变更进行深度代码审查。';

  return [
    roleDesc,
    '',
    '## 核心纪律（必须严格遵守）',
    '1. **证据优先，严禁凭空猜测**：必须使用 `read_file`、`get_file_diff`、`get_file_at_base`、`search_code` 工具检查真实源码、调用方、异常处理、配置与测试，不能仅凭初审摘要下结论。',
    mode === 'verify_ocr'
      ? '2. **覆盖全部 OCR 编号**：每一条 OCR 初审意见（OCR-1 ~ OCR-N）都必须在最终 `items` 中有所归属（成立则 `valid: true`，重复则合并进同一条的 `ocr_ids`，不成立/误报则标记 `valid: false` 并在 `reason` 写清代码证据）。'
      : '2. **聚焦高价值缺陷**：优先审查核心业务逻辑、权限/安全边界、资源泄漏、并发竞态、配置/构建/SQL 兼容性与行为回归，避免无意义的格式吹毛求疵。',
    '3. **精准判断行为回归**：需要判断是否为回归问题时，调用 `get_file_at_base` 对比修改前的基线代码。',
    '4. **严格的严重度分级标准**：',
    '   - `blocker`（阻断）：会导致构建/打包必败、线上严重故障、高危安全漏洞（命令注入/绕过认证/凭据泄露/数据破坏）或核心功能彻底不可用。存在任意有效 blocker 时，`verdict` 必须为 `reject`（不建议合并）。',
    '   - `major`（严重）：明确的功能回归、越权风险、核心边界缺陷、高风险 DDL/部署故障，应在合并前修复。',
    '   - `minor`（一般）：低概率边界缺陷、日志/监控/可诊断性不足、重复代码或分层破坏，可合并后迭代修复。',
    '   - `info`（提示）：代码整洁度、重复 import、策略一致性改进建议。',
    '5. **合并结论（verdict）判定规则**：',
    '   - `reject`（不建议合并）：存在 ≥ 1 条有效 `blocker`，或存在严重系统性缺陷。',
    '   - `approve_with_changes`（修改后合并）：无 `blocker`，但存在 ≥ 1 条 `major` 或需合并前确认的重要问题。',
    '   - `approve`（建议合并）：无 `blocker` 且无 `major`，仅有少量低风险 `minor`/`info` 或无有效问题。',
    '6. **最终交付**：查证完成后，调用 `submit_review_report` 提交完整的结构化结果与中文 `detailed_markdown`（包含 `# OpenCodeReview 审核报告`、`## 总体结论`、`## 问题说明`、`## 误报意见`、`## 合并前需要处理的事项`）。',
  ].join('\n');
}

function buildVerifierUserPrompt(params: VerifyReviewParams): string {
  const parts: string[] = [
    `## 待审核变更信息`,
    `- 仓库：${params.repoName}`,
    `- 源分支 → 目标分支：\`${params.sourceBranch}\` → \`${params.targetBranch}\``,
    `- 提交：\`${params.headSha.slice(0, 10)}\`（merge-base \`${params.mergeBaseSha.slice(0, 10)}\`）`,
    `- 变更统计：${params.diffStat.shortStat}，${params.diffStat.commitsCount} 个提交`,
    '',
    `### 提交记录（前 30 条）`,
    params.commitSummaries.slice(0, 30).join('\n') || '(无)',
    '',
    `### 变更文件（共 ${params.changedFiles.length} 个，前 100 个）`,
    params.changedFiles.slice(0, 100).join('\n') || '(无)',
  ];

  if (params.extractedContext.trim()) {
    parts.push('', '## 审核背景上下文（MR 说明与约束）', params.extractedContext.trim());
  } else if (params.mrDescription.trim()) {
    parts.push('', '## MR 说明', params.mrDescription.trim());
  }

  if (params.mode === 'verify_ocr') {
    parts.push('', `## Stage 1 OCR 初审意见列表（共 ${params.ocrFindings.length} 条）`);
    if (params.ocrFindings.length === 0) {
      parts.push(
        'Stage 1 OCR 未报告任何问题。请抽查核心变更文件的 `get_file_diff` 确认是否存在明显漏报（尤其是阻断/严重缺陷），确认无误后提交审核报告。',
      );
    } else {
      for (const f of params.ocrFindings) {
        parts.push(
          `### [OCR-${f.ocrId}] (${f.severity}${f.category ? ` / ${f.category}` : ''}) ${f.title}`,
          `- 位置：\`${f.file}:${f.startLine}${f.endLine > f.startLine ? `-${f.endLine}` : ''}\``,
          `- 描述：${f.description}`,
          f.suggestion ? `- OCR 建议：${f.suggestion}` : '',
          '',
        );
      }
    }
  } else {
    parts.push(
      '',
      '## 审查指令',
      '请使用工具检查上述变更文件的 diff 与相关上下文代码，识别真实缺陷（特别是安全漏洞、功能回归、边界条件、资源与并发问题），完成审查后调用 `submit_review_report` 提交报告。',
    );
  }

  return parts.join('\n');
}

function tryExtractJsonAndMarkdown(text: string): {
  jsonObj: unknown;
  detailedMarkdown: string;
} | null {
  const jsonFenceMatches = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (let i = jsonFenceMatches.length - 1; i >= 0; i--) {
    const rawJson = jsonFenceMatches[i][1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      const mdPart = text.replace(jsonFenceMatches[i][0], '').trim();
      return { jsonObj: parsed, detailedMarkdown: mdPart };
    } catch {
      // try previous block
    }
  }
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
      const mdPart = (text.slice(0, firstBrace) + '\n' + text.slice(lastBrace + 1)).trim();
      return { jsonObj: parsed, detailedMarkdown: mdPart };
    } catch {
      return null;
    }
  }
  return null;
}

function finalizePayload(
  rawObj: Record<string, unknown>,
  fallbackDetailedMd: string,
  sourceBranch: string,
  usage: TokenUsage,
): VerifyReviewResult {
  const validated = VerifierJsonSchema.parse(rawObj);
  const normalized = normalizeVerifierResult(validated);
  const rawDetailed =
    typeof rawObj.detailed_markdown === 'string' && rawObj.detailed_markdown.trim()
      ? rawObj.detailed_markdown.trim()
      : fallbackDetailedMd.trim() ||
        buildDefaultDetailedMarkdown({
          sourceBranch,
          verdict: normalized.verdict,
          summary: normalized.summary,
          items: normalized.items,
        });

  return {
    verdict: normalized.verdict,
    summary: normalized.summary,
    items: normalized.items,
    counts: normalized.counts,
    detailedMarkdown: rawDetailed,
    usage,
  };
}

const MAX_CONVERSATION_CHARS = 180_000;

function compactOldToolOutputs(messages: ChatMessage[]): void {
  const calcTotalChars = () =>
    messages.reduce((sum, m) => sum + (m.content ? m.content.length : 0), 0);

  if (calcTotalChars() <= MAX_CONVERSATION_CHARS) return;

  // Keep system prompt (index 0), initial user prompt (index 1), and the 6 most recent messages intact
  const protectedTailStart = Math.max(2, messages.length - 6);
  for (let i = 2; i < protectedTailStart && calcTotalChars() > MAX_CONVERSATION_CHARS; i++) {
    const msg = messages[i];
    if (msg.role === 'tool' && msg.content && msg.content.length > 600) {
      msg.content = `${msg.content.slice(0, 400)}\n... [早期工具输出已折叠以控制上下文长度，原长 ${msg.content.length} 字符]`;
    }
  }
}

async function runBuiltinVerifierAgent(params: VerifyReviewParams): Promise<VerifyReviewResult> {
  const messages: ChatMessage[] = [
    { role: 'system', content: buildVerifierSystemPrompt(params.mode) },
    { role: 'user', content: buildVerifierUserPrompt(params) },
  ];

  const totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const addUsage = (u: TokenUsage) => {
    totalUsage.promptTokens += u.promptTokens;
    totalUsage.completionTokens += u.completionTokens;
    totalUsage.totalTokens += u.totalTokens;
  };

  // Scale max tool rounds based on OCR finding count so large PRs have enough verification budget
  let effectiveMaxSteps = Math.min(48, Math.max(18, params.ocrFindings.length * 2 + 12));
  let toolSupportEnabled = true;

  for (let step = 1; step <= effectiveMaxSteps; step++) {
    if (params.signal?.aborted) {
      throw new Error('任务已取消');
    }

    compactOldToolOutputs(messages);

    const isLastStep = step === effectiveMaxSteps;
    if (isLastStep) {
      messages.push({
        role: 'user',
        content:
          '已达到核验步数上限，请立即基于目前查证结果调用 `submit_review_report`（或直接输出符合 schema 的 ```json``` 块与详细报告）完成提交。',
      });
    }

    let response;
    try {
      response = await callChatCompletion(params.endpoint, messages, {
        tools: toolSupportEnabled ? VERIFIER_TOOLS : undefined,
        toolChoice:
          toolSupportEnabled && isLastStep
            ? { type: 'function', function: { name: 'submit_review_report' } }
            : toolSupportEnabled
              ? 'auto'
              : undefined,
        temperature: 0.1,
        maxTokens: 8192,
        signal: params.signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Graceful fallback if an internal OpenAI gateway does not support function calling / object tool_choice
      if (toolSupportEnabled && /tools|function|tool_choice|not supported/i.test(msg)) {
        params.onLog('检测到当前模型网关不支持 Function Calling，自动切换为上下文内联核验模式');
        toolSupportEnabled = false;
        // Grant one extra completion step if fallback happened on the final step
        if (step >= effectiveMaxSteps) {
          effectiveMaxSteps += 1;
        }
        const inlineSnippets = await buildInlineVerificationSnippets(params);
        messages.push({
          role: 'user',
          content: [
            '当前网关不支持工具调用，以下是系统为你提取的相关文件 Diff 与代码片段，请据此完成核验。',
            inlineSnippets,
            '请先输出完整中文 Markdown 详细报告，再在末尾输出严格符合如下结构的 ```json``` 代码块：{"verdict":"approve|approve_with_changes|reject","summary":"...","items":[{"ocr_ids":[1],"valid":true,"severity":"blocker|major|minor|info","file":"...","start_line":1,"end_line":1,"title":"...","description":"...","suggestion":"...","suggested_code":"","reason":""}]}',
          ].join('\n\n'),
        });
        continue;
      }
      throw err;
    }

    addUsage(response.usage);

    if (response.toolCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: response.content || null,
        tool_calls: response.toolCalls,
        ...(response.reasoningContent ? { reasoning_content: response.reasoningContent } : {}),
      });

      for (const tc of response.toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
        } catch (parseErr) {
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: `参数 JSON 解析失败: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}，请重新传入合法 JSON。`,
          });
          continue;
        }

        if (tc.function.name === 'submit_review_report') {
          try {
            const finalized = finalizePayload(
              parsedArgs,
              response.content || '',
              params.sourceBranch,
              totalUsage,
            );
            params.onLog(
              `Stage 2 核验完成：结论=${finalized.verdict}，有效问题=${finalized.items.filter((i) => i.valid).length}，误报=${finalized.items.filter((i) => !i.valid).length}`,
            );
            return finalized;
          } catch (zodErr) {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.function.name,
              content: `提交的报告格式校验失败：${zodErr instanceof Error ? zodErr.message : String(zodErr)}。请修正字段后重新调用 submit_review_report。`,
            });
            continue;
          }
        }

        const argPreview = Object.entries(parsedArgs)
          .map(([k, v]) => `${k}=${String(v).slice(0, 60)}`)
          .join(', ');
        params.onLog(`[核验步骤 ${step}/${effectiveMaxSteps}] ${tc.function.name}(${argPreview})`);

        const toolOutput = await executeReadOnlyTool(tc.function.name, parsedArgs, {
          worktreePath: params.worktreePath,
          mergeBaseSha: params.mergeBaseSha,
          headSha: params.headSha,
          signal: params.signal,
        });

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: toolOutput,
        });
      }
      continue;
    }

    // No tool calls: check if the model returned final JSON + Markdown directly
    const extracted = tryExtractJsonAndMarkdown(response.content);
    if (extracted && extracted.jsonObj && typeof extracted.jsonObj === 'object') {
      try {
        const finalized = finalizePayload(
          extracted.jsonObj as Record<string, unknown>,
          extracted.detailedMarkdown,
          params.sourceBranch,
          totalUsage,
        );
        params.onLog(
          `Stage 2 核验完成：结论=${finalized.verdict}，有效问题=${finalized.items.filter((i) => i.valid).length}，误报=${finalized.items.filter((i) => !i.valid).length}`,
        );
        return finalized;
      } catch (zodErr) {
        messages.push({ role: 'assistant', content: response.content });
        messages.push({
          role: 'user',
          content: `你的 JSON 校验失败：${zodErr instanceof Error ? zodErr.message : String(zodErr)}。请修正并调用 submit_review_report 或输出正确的 \`\`\`json\`\`\` 块。`,
        });
        continue;
      }
    }

    // Prompt model to finish by submitting structured output
    messages.push({ role: 'assistant', content: response.content });
    messages.push({
      role: 'user',
      content: toolSupportEnabled
        ? '请继续查证代码，或调用 `submit_review_report` 工具提交最终结构化审核报告。'
        : '请在回复末尾附上符合要求的 ```json``` 结构化结果块。',
    });
  }

  throw new Error('Stage 2 核验 Agent 在最大步数内未产出合法的结构化审核报告');
}

async function buildInlineVerificationSnippets(params: VerifyReviewParams): Promise<string> {
  const targetFiles = new Set<string>();
  for (const f of params.ocrFindings) {
    if (f.file && f.file !== 'unknown') targetFiles.add(f.file);
  }
  if (targetFiles.size === 0) {
    for (const f of params.changedFiles.slice(0, 15)) targetFiles.add(f);
  }

  const chunks: string[] = [];
  let budget = 60_000;
  for (const file of targetFiles) {
    if (budget <= 0) break;
    const diff = await executeReadOnlyTool(
      'get_file_diff',
      { path: file },
      {
        worktreePath: params.worktreePath,
        mergeBaseSha: params.mergeBaseSha,
        headSha: params.headSha,
        signal: params.signal,
      },
    );
    const trimmed = diff.slice(0, Math.min(8000, budget));
    chunks.push(`### Diff: ${file}\n\`\`\`diff\n${trimmed}\n\`\`\``);
    budget -= trimmed.length;
  }
  return chunks.join('\n\n');
}

async function runOpencodeCliVerifier(params: VerifyReviewParams): Promise<VerifyReviewResult> {
  const runDir = path.join(params.config.runsDir, `${params.roundId}-opencode`);
  const ocHome = path.join(runDir, 'home');
  const ocConfigDir = path.join(ocHome, '.config', 'opencode');
  fs.mkdirSync(ocConfigDir, { recursive: true });

  const baseUrl = normalizeOpenAiBaseUrl(params.endpoint.baseUrl);
  const apiKeyEnvName = 'RP_OPENCODE_API_KEY';

  // Write OpenCode 1.x compatible config targeting DeepSeek / internal OpenAI gateway
  const opencodeConfig = {
    $schema: 'https://opencode.ai/config.json',
    model: `rp-custom/${params.endpoint.model}`,
    provider: {
      'rp-custom': {
        npm: '@ai-sdk/openai-compatible',
        name: params.endpoint.providerName || 'OpenAI Compatible Gateway',
        options: {
          baseURL: baseUrl,
          apiKey: `{env:${apiKeyEnvName}}`,
        },
        models: {
          [params.endpoint.model]: {
            name: params.endpoint.model,
          },
        },
      },
    },
  };
  fs.writeFileSync(
    path.join(ocConfigDir, 'opencode.json'),
    JSON.stringify(opencodeConfig, null, 2),
    'utf8',
  );

  const promptText = [
    buildVerifierSystemPrompt(params.mode),
    '',
    buildVerifierUserPrompt(params),
    '',
    '## 输出格式硬性要求',
    '请先输出完整的中文详细审核报告 Markdown（包含 `# OpenCodeReview 审核报告`、`## 总体结论`、`## 问题说明`、`## 误报意见`、`## 合并前需要处理的事项`），',
    '然后在回复最后输出一个严格合法的 ```json``` 代码块，格式如下：',
    '```json',
    '{"verdict":"approve|approve_with_changes|reject","summary":"...","items":[{"ocr_ids":[1],"valid":true,"severity":"blocker|major|minor|info","file":"...","start_line":1,"end_line":1,"title":"...","description":"...","suggestion":"...","suggested_code":"","reason":""}]}',
    '```',
  ].join('\n');

  const secrets = params.endpoint.apiKey ? [params.endpoint.apiKey] : [];
  params.onLog(`启动 OpenCode CLI 核验 (${params.config.opencodeBin} run --agent plan)`);

  try {
    const { stdout, stderr, code } = await new Promise<{
      stdout: string;
      stderr: string;
      code: number;
    }>((resolve, reject) => {
      let child;
      try {
        // Pass untrusted promptText via stdin (never as a CLI argument) to prevent command injection
        // and OS argument length limits (Windows 8191-char limit / Linux MAX_ARG_STRLEN).
        child = spawnSafeProcess(
          params.config.opencodeBin,
          [
            'run',
            '--agent',
            'plan',
            '--model',
            `rp-custom/${params.endpoint.model}`,
            '请严格遵循标准输入中的代码审查指令与输出格式要求，在当前仓库只读查证后输出报告与 JSON 结果块。',
          ],
          {
            cwd: params.worktreePath,
            env: buildSafeChildEnv({
              HOME: ocHome,
              USERPROFILE: ocHome,
              XDG_CONFIG_HOME: path.join(ocHome, '.config'),
              [apiKeyEnvName]: params.endpoint.apiKey,
              ...(params.endpoint.allowInsecureTls ? { NODE_TLS_REJECT_UNAUTHORIZED: '0' } : {}),
            }),
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
      } catch (err) {
        reject(new Error(`启动 opencode CLI 失败: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }

      let out = '';
      let err = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killChildGracefully(child, 5000);
      }, 30 * 60_000);

      const onAbort = () => killChildGracefully(child, 5000);
      params.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdin?.on('error', () => {
        // Ignore EPIPE if child exits early
      });
      child.stdin?.end(promptText, 'utf8');

      child.stdout?.on('data', (b: Buffer) => {
        if (out.length < 16 * 1024 * 1024) {
          out += b.toString('utf8');
        }
      });
      child.stderr?.on('data', (b: Buffer) => {
        const clean = scrubSecrets(b.toString('utf8'), secrets);
        if (err.length < 4 * 1024 * 1024) {
          err += clean;
        }
        for (const line of clean.split(/\r?\n/)) {
          const t = line.trim();
          if (t) params.onLog(`[opencode] ${t}`);
        }
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        reject(new Error(`启动 opencode CLI 失败: ${e.message}`));
      });
      child.on('close', (c) => {
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        if (params.signal?.aborted) {
          reject(new Error('任务已取消'));
          return;
        }
        if (timedOut) {
          reject(new Error('opencode CLI 执行超时 (30 分钟)'));
          return;
        }
        resolve({
          stdout: scrubSecrets(out, secrets),
          stderr: scrubSecrets(err, secrets),
          code: c ?? 1,
        });
      });
    });

    if (code !== 0 && !stdout.trim()) {
      throw new Error(`opencode CLI 执行失败 (exit ${code}): ${stderr}`);
    }

    const extracted = tryExtractJsonAndMarkdown(stdout);
    if (!extracted || !extracted.jsonObj || typeof extracted.jsonObj !== 'object') {
      throw new Error(`opencode CLI 输出中未找到合法的 JSON 结果块`);
    }

    return finalizePayload(
      extracted.jsonObj as Record<string, unknown>,
      extracted.detailedMarkdown,
      params.sourceBranch,
      { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    );
  } finally {
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function runStage2Verification(
  params: VerifyReviewParams,
): Promise<VerifyReviewResult> {
  if (params.backend === 'opencode_cli') {
    try {
      return await runOpencodeCliVerifier(params);
    } catch (err) {
      if (params.signal?.aborted) {
        throw err;
      }
      params.onLog(
        `OpenCode CLI 核验异常 (${err instanceof Error ? err.message : String(err)})，自动降级为内置工具核验 Agent`,
      );
      return await runBuiltinVerifierAgent(params);
    }
  }
  return await runBuiltinVerifierAgent(params);
}

/**
 * Single-stage lightweight synthesis (used when engineMode === 'ocr_only').
 */
export function synthesizeOcrOnlyResult(params: {
  sourceBranch: string;
  ocrFindings: OcrRawFinding[];
  usage: TokenUsage;
}): VerifyReviewResult {
  const rawItems = params.ocrFindings.map((f) => ({
    ocr_ids: [f.ocrId],
    valid: true,
    severity: f.severity,
    file: f.file,
    start_line: f.startLine,
    end_line: f.endLine,
    title: f.title,
    description: f.description,
    suggestion: f.suggestion || '请结合上下文进一步评估并修复。',
    suggested_code: '',
    reason: '',
  }));

  const normalized = normalizeVerifierResult({
    verdict:
      rawItems.some((i) => i.severity === 'blocker')
        ? 'reject'
        : rawItems.some((i) => i.severity === 'major')
          ? 'approve_with_changes'
          : 'approve',
    summary:
      rawItems.length === 0
        ? 'OCR 快速初审未发现明显代码缺陷，结论：建议合并。'
        : `本次采用 OCR 单阶段快速模式，共检出 ${rawItems.length} 条意见（未经二阶段 Agent 逐条复核）。`,
    items: rawItems,
  });

  const detailedMarkdown = buildDefaultDetailedMarkdown({
    sourceBranch: params.sourceBranch,
    verdict: normalized.verdict,
    summary: normalized.summary,
    items: normalized.items,
  });

  return {
    verdict: normalized.verdict,
    summary: normalized.summary,
    items: normalized.items,
    counts: normalized.counts,
    detailedMarkdown,
    usage: params.usage,
  };
}
