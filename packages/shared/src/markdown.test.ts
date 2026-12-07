import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReportFilename,
  normalizeVerifierResult,
  renderReviewReportMarkdown,
} from './index.js';

test('buildReportFilename matches reference naming convention', () => {
  assert.equal(
    buildReportFilename('demo-client', 'feature/desktop-login-saved-accounts', 1),
    'review-demo-client-feature_desktop-login-saved-accounts-r1.md',
  );
  assert.equal(
    buildReportFilename('demo-platform', 'fix/sec-5-agenda-report', 2),
    'review-demo-platform-fix_sec-5-agenda-report-r2.md',
  );
});

test('normalizeVerifierResult sorts by severity and enforces verdict guardrails', () => {
  const normalized = normalizeVerifierResult({
    verdict: 'approve',
    summary: '发现 1 个阻断和 1 个提示',
    items: [
      {
        ocr_ids: [2],
        valid: true,
        severity: 'info',
        file: 'src/a.ts',
        start_line: 10,
        end_line: 10,
        title: '提示项',
        description: 'desc',
        suggestion: 'sug',
        suggested_code: '',
        reason: '',
      },
      {
        ocr_ids: [1],
        valid: true,
        severity: 'blocker',
        file: 'src/b.ts',
        start_line: 20,
        end_line: 25,
        title: '阻断项',
        description: 'desc2',
        suggestion: 'sug2',
        suggested_code: '',
        reason: '',
      },
      {
        ocr_ids: [3],
        valid: false,
        severity: 'major',
        file: 'src/c.ts',
        start_line: 30,
        end_line: 30,
        title: '误报项',
        description: 'desc3',
        suggestion: '',
        suggested_code: '',
        reason: '已有上层校验保护',
      },
    ],
  });

  assert.equal(normalized.verdict, 'reject');
  assert.deepEqual(normalized.counts, { blocker: 1, major: 0, minor: 0, info: 1 });
  assert.equal(normalized.items[0].severity, 'blocker');
  assert.equal(normalized.items[1].severity, 'info');
  assert.equal(normalized.items[2].valid, false);
});

test('renderReviewReportMarkdown renders exact reference structure', () => {
  const md = renderReviewReportMarkdown({
    repoName: 'demo-client',
    sourceBranch: 'feature/desktop-login-saved-accounts',
    targetBranch: 'main',
    verdict: 'approve_with_changes',
    headSha: 'e281645f39abcdef1234',
    mergeBaseSha: 'ed7d47ec2eabcdef1234',
    diffStat: {
      filesChanged: 10,
      insertions: 1394,
      deletions: 72,
      commitsCount: 3,
      shortStat: '10 files changed, 1394 insertions(+), 72 deletions(-)',
    },
    counts: { blocker: 0, major: 1, minor: 0, info: 0 },
    roundNo: 1,
    generatedAt: new Date(2026, 11, 4, 0, 21, 37),
    summary: '总体可用，需修复 1 处严重问题。',
    items: [
      {
        ocr_ids: [7],
        valid: true,
        severity: 'major',
        file: 'apps/desktop/LoginPage.tsx',
        start_line: 725,
        end_line: 725,
        title: '旧密码不会被清除',
        description: '取消勾选时 savedAccount 为 null。',
        suggestion: '使用独立状态记录。',
        suggested_code: 'setRememberedUserId(userId);',
        reason: '',
      },
      {
        ocr_ids: [8],
        valid: false,
        severity: 'minor',
        file: 'apps/desktop/env.ts',
        start_line: 10,
        end_line: 12,
        title: 'env 可能为空',
        description: 'OCR 认为 env 为空',
        suggestion: '',
        suggested_code: '',
        reason: '上游已保证返回对象',
      },
    ],
    detailedMarkdown: '# 代码审核报告\n\n## 总体结论\n\n结论：修改后合并。',
  });

  assert.match(md, /# 代码审核报告：demo-client `feature\/desktop-login-saved-accounts` → `main`/);
  assert.match(md, /- 结论：\*\*修改后合并\*\*/);
  assert.match(md, /- 提交：`e281645f39`（merge-base `ed7d47ec2e`）/);
  assert.match(md, /- 变更：10 files changed, 1394 insertions\(\+\), 72 deletions\(-\)，3 个提交/);
  assert.match(md, /- 问题：阻断 0，严重 1，一般 0，提示 0/);
  assert.match(md, /- 第 1 轮，生成于 2026-12-04 00:21:37/);
  assert.match(md, /### 1\. \[严重\] 旧密码不会被清除/);
  assert.match(md, /`apps\/desktop\/LoginPage\.tsx:725`/);
  assert.match(md, /## 疑似误报/);
  assert.match(md, /`apps\/desktop\/env\.ts:10-12` env 可能为空（误报）：上游已保证返回对象/);
  assert.match(md, /## 详细报告/);
});
