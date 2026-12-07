import test from 'node:test';
import assert from 'node:assert/strict';
import { detectRepoPlatform, parseShortStat, sanitizeGitUrl } from './git.js';
import { normalizeOpenAiBaseUrl, resolveChatCompletionsUrl } from './llm.js';
import { parseOcrOutputJson } from './ocr-runner.js';
import { generateStrongPassword } from '../utils/crypto.js';

test('generateStrongPassword enforces length and character classes', () => {
  const p1 = generateStrongPassword(20);
  const p2 = generateStrongPassword(20);
  assert.equal(p1.length, 20);
  assert.notEqual(p1, p2);
  assert.match(p1, /[A-Z]/);
  assert.match(p1, /[a-z]/);
  assert.match(p1, /[0-9]/);
  assert.match(p1, /[!@#$%^&*_\-+=]/);
});

test('git URL sanitization and platform detection', () => {
  assert.equal(
    sanitizeGitUrl('https://user:secret-token@gitee.com/org/repo.git'),
    'https://gitee.com/org/repo.git',
  );
  assert.equal(detectRepoPlatform('https://gitee.com/org/repo.git'), 'gitee');
  assert.equal(detectRepoPlatform('http://code-internal.company.local/osc/team/foo.git'), 'gitlab');
  assert.equal(detectRepoPlatform('https://gitlab.company.local/team/app.git'), 'gitlab');
  assert.deepEqual(
    parseShortStat(' 10 files changed, 1394 insertions(+), 72 deletions(-)'),
    {
      filesChanged: 10,
      insertions: 1394,
      deletions: 72,
      shortStat: '10 files changed, 1394 insertions(+), 72 deletions(-)',
    },
  );
});

test('OpenAI-compatible URL normalization for DeepSeek and internal gateways', () => {
  assert.equal(normalizeOpenAiBaseUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1');
  assert.equal(normalizeOpenAiBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1');
  assert.equal(
    resolveChatCompletionsUrl('http://10.0.0.8:8000/v1'),
    'http://10.0.0.8:8000/v1/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsUrl('http://10.0.0.8:8000/v1/chat/completions'),
    'http://10.0.0.8:8000/v1/chat/completions',
  );
});

test('parseOcrOutputJson normalizes Alibaba OCR JSON comments', () => {
  const sample = JSON.stringify({
    status: 'completed',
    summary: { token_usage: { input_tokens: 1200, output_tokens: 300 } },
    warnings: ['skipped binary file'],
    comments: [
      {
        file: 'src/auth.ts',
        line: 42,
        severity: 'critical',
        category: 'security',
        title: '明文密码未清理',
        message: '取消勾选后旧密码未清除',
        suggestion: '调用 forgetPassword',
      },
    ],
  });

  const parsed = parseOcrOutputJson(sample);
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].ocrId, 1);
  assert.equal(parsed.findings[0].severity, 'blocker');
  assert.equal(parsed.findings[0].file, 'src/auth.ts');
  assert.equal(parsed.findings[0].startLine, 42);
  assert.equal(parsed.tokenUsage.totalTokens, 1500);
  assert.deepEqual(parsed.warnings, ['skipped binary file']);
});
