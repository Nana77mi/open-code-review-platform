import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  EngineModeSchema,
  OcrEffortSchema,
  VerifierBackendSchema,
} from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { testLlmEndpoint } from '../services/llm.js';
import {
  getDecryptedSettings,
  getMaskedSettings,
  updateSystemSettings,
} from '../services/settings.js';
import type { ReviewWorkerPool } from '../services/worker.js';
import { createAuthGuards } from './auth-middleware.js';

const execFileAsync = promisify(execFile);

const LlmEndpointInputSchema = z.object({
  providerName: z.string().max(64).default('deepseek'),
  baseUrl: z.string().min(1, '请填写 API Base URL').max(500),
  apiKey: z.string().max(500).optional(),
  clearApiKey: z.boolean().optional(),
  model: z.string().min(1, '请填写模型名称').max(128),
  timeoutSec: z.coerce.number().int().min(30).max(1800).default(300),
  allowInsecureTls: z.boolean().default(false),
  extraHeadersJson: z.string().max(2000).optional().default(''),
});

const UpdateSettingsSchema = z.object({
  stage1: LlmEndpointInputSchema,
  stage2SameAsStage1: z.boolean().default(true),
  stage2: LlmEndpointInputSchema,
  defaultEngineMode: EngineModeSchema.default('two_stage'),
  verifierBackend: VerifierBackendSchema.default('builtin_agent'),
  ocrEffort: OcrEffortSchema.default('medium'),
  ocrConcurrency: z.coerce.number().int().min(1).max(16).default(4),
  ocrTimeoutMin: z.coerce.number().int().min(5).max(120).default(20),
  maxWorkerConcurrency: z.coerce.number().int().min(1).max(8).default(2),
  enableContextExtraction: z.boolean().default(true),
  webhookType: z.enum(['none', 'feishu', 'dingtalk', 'wecom']).default('none'),
  webhookUrl: z.string().max(500).optional().default(''),
});

async function checkBinaryVersion(bin: string, args: string[]): Promise<{ available: boolean; version: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: 5000,
      shell: process.platform === 'win32',
    });
    const text = (stdout || stderr).trim().split(/\r?\n/)[0] || 'installed';
    return { available: true, version: text.slice(0, 100) };
  } catch {
    return { available: false, version: '' };
  }
}

export function registerSettingsRoutes(
  app: FastifyInstance,
  db: AppDb,
  config: ServerConfig,
  worker: ReviewWorkerPool,
): void {
  const { requireAdmin } = createAuthGuards(config);

  app.get('/api/settings', { preHandler: requireAdmin }, async () => {
    const settings = getMaskedSettings(db, config);
    const [gitInfo, ocrInfo, opencodeInfo] = await Promise.all([
      checkBinaryVersion('git', ['--version']),
      checkBinaryVersion(config.ocrBin, ['version']),
      checkBinaryVersion(config.opencodeBin, ['--version']),
    ]);

    return {
      settings,
      runtime: {
        git: gitInfo,
        ocr: ocrInfo,
        opencode: opencodeInfo,
        node: process.version,
        platform: process.platform,
      },
    };
  });

  app.put('/api/settings', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = UpdateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '配置参数无效' });
    }
    const updated = updateSystemSettings(db, config, parsed.data);
    worker.kick();
    return { settings: updated };
  });

  app.post('/api/settings/test-llm', { preHandler: requireAdmin }, async (req, reply) => {
    const schema = z.object({
      stage: z.enum(['stage1', 'stage2']).default('stage1'),
      baseUrl: z.string().min(1),
      apiKey: z.string().optional(),
      model: z.string().min(1),
      timeoutSec: z.coerce.number().optional().default(60),
      allowInsecureTls: z.boolean().optional().default(false),
      extraHeadersJson: z.string().optional().default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '请填写完整的模型地址与模型名称' });
    }

    const saved = getDecryptedSettings(db, config);
    const fallbackKey = parsed.data.stage === 'stage2' ? saved.stage2.apiKey : saved.stage1.apiKey;
    const apiKey = parsed.data.apiKey?.trim() || fallbackKey;

    const result = await testLlmEndpoint({
      providerName: 'test',
      baseUrl: parsed.data.baseUrl,
      apiKey,
      model: parsed.data.model,
      timeoutSec: parsed.data.timeoutSec,
      allowInsecureTls: parsed.data.allowInsecureTls,
      extraHeadersJson: parsed.data.extraHeadersJson,
    });

    return reply.code(result.ok ? 200 : 400).send(result);
  });
}
