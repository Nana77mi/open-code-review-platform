import fs from 'node:fs';
import path from 'node:path';
import type { LlmEndpointConfig } from '@review-platform/shared';
import { callChatCompletion, type TokenUsage } from './llm.js';

export interface ExtractContextParams {
  endpoint: LlmEndpointConfig;
  repoName: string;
  sourceBranch: string;
  targetBranch: string;
  mrDescription: string;
  customGuidelines: string;
  worktreePath: string;
  changedFiles: string[];
  commitSummaries: string[];
  previousRoundSummary?: string;
  signal?: AbortSignal;
}

function readRepoGuidelineSnippet(worktreePath: string): string {
  const candidates = ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', '.github/CODE_REVIEW.md'];
  const snippets: string[] = [];
  for (const rel of candidates) {
    const full = path.join(worktreePath, rel);
    if (fs.existsSync(full)) {
      try {
        const content = fs.readFileSync(full, 'utf8').slice(0, 3000);
        snippets.push(`### ${rel}\n${content}`);
      } catch {
        // ignore unreadable file
      }
    }
  }
  return snippets.join('\n\n');
}

export async function extractReviewContext(
  params: ExtractContextParams,
): Promise<{ contextMarkdown: string; usage: TokenUsage }> {
  const repoDocs = readRepoGuidelineSnippet(params.worktreePath);
  const rawParts: string[] = [];

  if (params.mrDescription.trim()) {
    rawParts.push(`## 用户提供的 MR 说明 / 审核范围\n${params.mrDescription.trim()}`);
  }
  if (params.customGuidelines.trim()) {
    rawParts.push(`## 仓库自定义审核规范\n${params.customGuidelines.trim()}`);
  }
  if (params.previousRoundSummary?.trim()) {
    rawParts.push(`## 上一轮审核摘要（复审参考）\n${params.previousRoundSummary.trim()}`);
  }

  // If LLM is not configured or there is minimal info, return deterministic context
  if (!params.endpoint.apiKey && !params.endpoint.baseUrl) {
    return {
      contextMarkdown: rawParts.join('\n\n'),
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
  }

  const prompt = [
    `仓库：${params.repoName}`,
    `分支：${params.sourceBranch} -> ${params.targetBranch}`,
    '',
    `提交记录（最多 50 条）：`,
    params.commitSummaries.slice(0, 50).join('\n') || '(无)',
    '',
    `变更文件列表（共 ${params.changedFiles.length} 个，最多展示 120 个）：`,
    params.changedFiles.slice(0, 120).join('\n') || '(无)',
    '',
    rawParts.join('\n\n') || '(无额外 MR 说明)',
    repoDocs ? `\n仓库内置规范片段：\n${repoDocs}` : '',
  ].join('\n');

  const result = await callChatCompletion(
    params.endpoint,
    [
      {
        role: 'system',
        content: [
          '你是资深代码审核前置分析助手。请基于提供的 MR 说明、提交记录、变更文件与仓库规范，提炼一份简洁、客观的中文《审核背景上下文》（不超过 600 字），供后续代码审查引擎使用。',
          '请包含以下 4 个简短小节（若无信息可注明“未显式声明”）：',
          '1. 业务场景与本次改动目标',
          '2. 适用环境与兼容约束（如操作系统、数据库方言、内网/离线、多局点等）',
          '3. 产品约定与安全/架构基线',
          '4. 本次审核边界与重点关注项（严格遵守 MR 说明中指定的聚焦范围或基线说明）',
          '严禁编造输入中不存在的事实。',
        ].join('\n'),
      },
      { role: 'user', content: prompt },
    ],
    {
      temperature: 0.1,
      maxTokens: 1200,
      signal: params.signal,
    },
  );

  const combined = [
    result.content.trim(),
    params.mrDescription.trim()
      ? `\n---\n### 原始 MR 说明\n${params.mrDescription.trim()}`
      : '',
    params.customGuidelines.trim()
      ? `\n---\n### 仓库审核规范\n${params.customGuidelines.trim()}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    contextMarkdown: combined,
    usage: result.usage,
  };
}
