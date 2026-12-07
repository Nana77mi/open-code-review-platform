import {
  SEVERITY_LABELS,
  SEVERITY_ORDER,
  VERDICT_LABELS,
  type DiffStat,
  type ReviewFindingItem,
  type SeverityCounts,
  type Verdict,
} from './types.js';

export interface RenderReportParams {
  repoName: string;
  sourceBranch: string;
  targetBranch: string;
  verdict: Verdict;
  headSha: string;
  mergeBaseSha: string;
  diffStat: DiffStat;
  counts: SeverityCounts;
  roundNo: number;
  generatedAt: Date | string;
  summary: string;
  items: ReviewFindingItem[];
  detailedMarkdown: string;
}

export function formatLineRange(file: string, startLine: number, endLine: number): string {
  if (!startLine || startLine <= 0) {
    return file;
  }
  if (!endLine || endLine <= startLine) {
    return `${file}:${startLine}`;
  }
  return `${file}:${startLine}-${endLine}`;
}

export function formatLocalDateTime(input: Date | string): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return String(input);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatDiffStatLine(diffStat: DiffStat): string {
  const filesWord = diffStat.filesChanged === 1 ? 'file' : 'files';
  const base = `${diffStat.filesChanged} ${filesWord} changed, ${diffStat.insertions} insertions(+), ${diffStat.deletions} deletions(-)`;
  return `${base}，${diffStat.commitsCount} 个提交`;
}

export function buildReportFilename(repoName: string, sourceBranch: string, roundNo: number): string {
  const safeRepo = repoName.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const safeBranch = sourceBranch.replace(/\//g, '_').replace(/[^a-zA-Z0-9._-]+/g, '_');
  return `review-${safeRepo}-${safeBranch}-r${roundNo}.md`;
}

/**
 * Deterministic Markdown renderer strictly matching the reference review report format.
 */
export function renderReviewReportMarkdown(params: RenderReportParams): string {
  const lines: string[] = [];
  const headShort = params.headSha.slice(0, 10);
  const baseShort = params.mergeBaseSha.slice(0, 10);

  lines.push(`# 代码审核报告：${params.repoName} \`${params.sourceBranch}\` → \`${params.targetBranch}\``);
  lines.push('');
  lines.push(`- 结论：**${VERDICT_LABELS[params.verdict]}**`);
  lines.push(`- 提交：\`${headShort}\`（merge-base \`${baseShort}\`）`);
  lines.push(`- 变更：${formatDiffStatLine(params.diffStat)}`);
  lines.push(
    `- 问题：阻断 ${params.counts.blocker}，严重 ${params.counts.major}，一般 ${params.counts.minor}，提示 ${params.counts.info}`,
  );
  lines.push(`- 第 ${params.roundNo} 轮，生成于 ${formatLocalDateTime(params.generatedAt)}`);
  lines.push('');
  lines.push('## 总结');
  lines.push('');
  lines.push(params.summary.trim());
  lines.push('');
  lines.push('## 问题列表');
  lines.push('');

  const validItems = params.items
    .filter((item) => item.valid)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  if (validItems.length === 0) {
    lines.push('未发现需要修改的有效问题。');
    lines.push('');
  } else {
    validItems.forEach((item, idx) => {
      const sevLabel = SEVERITY_LABELS[item.severity];
      lines.push(`### ${idx + 1}. [${sevLabel}] ${item.title}`);
      lines.push('');
      lines.push(`\`${formatLineRange(item.file, item.start_line, item.end_line)}\``);
      lines.push('');
      if (item.description) {
        lines.push(item.description.trim());
        lines.push('');
      }
      if (item.suggestion) {
        lines.push(`**建议**：${item.suggestion.trim()}`);
        lines.push('');
      }
      if (item.suggested_code && item.suggested_code.trim()) {
        lines.push('```');
        lines.push(item.suggested_code.trimEnd());
        lines.push('```');
        lines.push('');
      }
    });
  }

  const falsePositives = params.items.filter((item) => !item.valid);
  if (falsePositives.length > 0) {
    lines.push('## 疑似误报');
    lines.push('');
    for (const fp of falsePositives) {
      const loc = formatLineRange(fp.file, fp.start_line, fp.end_line);
      const reason = fp.reason?.trim() || fp.description?.trim() || '经代码核验不成立';
      lines.push(`- \`${loc}\` ${fp.title}（误报）：${reason}`);
    }
    lines.push('');
  }

  if (params.detailedMarkdown && params.detailedMarkdown.trim()) {
    lines.push('## 详细报告');
    lines.push('');
    lines.push(params.detailedMarkdown.trim());
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Fallback deterministic detailed report generator when an engine only returns structured items.
 */
export function buildDefaultDetailedMarkdown(params: {
  sourceBranch: string;
  verdict: Verdict;
  summary: string;
  items: ReviewFindingItem[];
}): string {
  const lines: string[] = [];
  lines.push('# OpenCodeReview 审核报告');
  lines.push('');
  lines.push('## 总体结论');
  lines.push('');
  lines.push(`${params.summary.trim()} 结论：**${VERDICT_LABELS[params.verdict]}（${params.verdict}）**。`);
  lines.push('');

  const validItems = params.items
    .filter((i) => i.valid)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  const groups: Array<{ sev: 'blocker' | 'major' | 'minor' | 'info'; heading: string }> = [
    { sev: 'blocker', heading: 'Blocker（阻断合并，必须修复）' },
    { sev: 'major', heading: 'Major（合并前应修复）' },
    { sev: 'minor', heading: 'Minor（影响较小，可后续修复）' },
    { sev: 'info', heading: 'Info（提示性意见）' },
  ];

  lines.push('## 问题说明');
  lines.push('');

  let renderedAny = false;
  for (const g of groups) {
    const groupItems = validItems.filter((i) => i.severity === g.sev);
    if (groupItems.length === 0) continue;
    renderedAny = true;
    lines.push(`### ${g.heading}`);
    lines.push('');
    groupItems.forEach((item, idx) => {
      const ocrTag =
        item.ocr_ids.length > 0 ? `[OCR-${item.ocr_ids.join(', OCR-')}] ` : '';
      lines.push(`#### ${idx + 1}. ${ocrTag}${item.title}`);
      lines.push('');
      lines.push(`- **文件**：\`${formatLineRange(item.file, item.start_line, item.end_line)}\``);
      if (item.description) lines.push(`- **问题**：${item.description.trim()}`);
      if (item.suggestion) lines.push(`- **建议**：${item.suggestion.trim()}`);
      lines.push('');
    });
  }

  if (!renderedAny) {
    lines.push('未发现有效代码缺陷。');
    lines.push('');
  }

  const falsePositives = params.items.filter((i) => !i.valid);
  lines.push('## 误报意见');
  lines.push('');
  if (falsePositives.length === 0) {
    lines.push('无。所有初审意见均对应真实代码路径。');
  } else {
    for (const fp of falsePositives) {
      const tag = fp.ocr_ids.length > 0 ? `OCR-${fp.ocr_ids.join('/')}` : '初审意见';
      lines.push(`- **${tag}**（\`${formatLineRange(fp.file, fp.start_line, fp.end_line)}\`）${fp.title}：${fp.reason || fp.description}`);
    }
  }
  lines.push('');

  lines.push('## 合并前需要处理的事项');
  lines.push('');
  const mustFix = validItems.filter((i) => i.severity === 'blocker' || i.severity === 'major');
  if (mustFix.length === 0) {
    lines.push('无阻断或严重问题，可按团队流程直接合并或酌情跟进一般/提示项。');
  } else {
    mustFix.forEach((item, idx) => {
      lines.push(`${idx + 1}. **[${SEVERITY_LABELS[item.severity]}]** ${item.title}（\`${formatLineRange(item.file, item.start_line, item.end_line)}\`）`);
    });
  }

  return lines.join('\n').trim();
}
