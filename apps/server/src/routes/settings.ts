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
  getMaskedSettings,
  getStoredEndpointForTest,
  updateSystemSettings,
} from '../services/settings.js';
import type { ReviewWorkerPool } from '../services/worker.js';
import { buildSafeChildEnv, killChildGracefully, spawnSafeProcess } from '../utils/process.js';
import {
  parseAndValidateExtraHeaders,
  sameUrlOrigin,
  validateHttpUrl,
} from '../utils/url.js';
import { createAuthGuards } from './auth-middleware.js';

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

async function checkBinaryVersion(
  bin: string,
  args: string[],
): Promise<{ available: boolean; version: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: { available: boolean; version: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const child = spawnSafeProcess(bin, args, {
        env: buildSafeChildEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        killChildGracefully(child, 1000);
        finish({ available: false, version: '' });
      }, 5000);

      child.stdout?.on('data', (b: Buffer) => {
        if (stdout.length < 4096) stdout += b.toString('utf8');
      });
      child.stderr?.on('data', (b: Buffer) => {
        if (stderr.length < 4096) stderr += b.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        finish({ available: false, version: '' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          finish({ available: false, version: '' });
          return;
        }
        const text = (stdout || stderr).trim().split(/\r?\n/)[0] || 'installed';
        finish({ available: true, version: text.slice(0, 100) });
      });
    } catch {
      finish({ available: false, version: '' });
    }
  });
}

export function registerSettingsRoutes(
  app: FastifyInstance,
  db: AppDb,
  config: ServerConfig,
  worker: ReviewWorkerPool,
): void {
  const { requireAuth, requireAdmin } = createAuthGuards(config, db);

  // Lightweight non-secret defaults exposed to all logged-in users (e.g. NewReviewModal)
  app.get('/api/config/public', { preHandler: requireAuth }, async () => {
    const settings = getMaskedSettings(db, config);
    return {
      defaultEngineMode: settings.defaultEngineMode,
    };
  });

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

    const data = parsed.data;
    try {
      validateHttpUrl(data.stage1.baseUrl, 'Stage 1 Base URL');
      if (!data.stage2SameAsStage1 || data.stage2.baseUrl.trim()) {
        validateHttpUrl(data.stage2.baseUrl, 'Stage 2 Base URL');
      }
      if (data.webhookType !== 'none' && data.webhookUrl.trim()) {
        validateHttpUrl(data.webhookUrl, 'Webhook URL');
      }
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : 'URL 格式无效' });
    }

    const h1 = parseAndValidateExtraHeaders(data.stage1.extraHeadersJson);
    if (!h1.ok) return reply.code(400).send({ error: `Stage 1 ${h1.error}` });
    const h2 = parseAndValidateExtraHeaders(data.stage2.extraHeadersJson);
    if (!h2.ok) return reply.code(400).send({ error: `Stage 2 ${h2.error}` });

    const updated = updateSystemSettings(db, config, data);
    worker.kick();
    return { settings: updated };
  });

  app.post('/api/settings/test-llm', { preHandler: requireAdmin }, async (req, reply) => {
    const schema = z.object({
      stage: z.enum(['stage1', 'stage2']).default('stage1'),
      stage2SameAsStage1: z.boolean().optional(),
      baseUrl: z.string().min(1),
      apiKey: z.string().optional(),
      model: z.string().min(1),
      timeoutSec: z.coerce.number().int().min(5).max(1800).optional().default(60),
      allowInsecureTls: z.boolean().optional().default(false),
      extraHeadersJson: z.string().max(2000).optional().default(''),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '请填写完整的模型地址与模型名称' });
    }

    try {
      validateHttpUrl(parsed.data.baseUrl, 'API Base URL');
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof Error ? err.message : 'API Base URL 格式无效',
      });
    }

    const headersCheck = parseAndValidateExtraHeaders(parsed.data.extraHeadersJson);
    if (!headersCheck.ok) {
      return reply.code(400).send({ ok: false, error: headersCheck.error });
    }

    let apiKey = parsed.data.apiKey?.trim() || '';
    if (!apiKey) {
      const stored = getStoredEndpointForTest(
        db,
        config,
        parsed.data.stage,
        parsed.data.stage2SameAsStage1,
      );
      if (stored.apiKey) {
        if (!sameUrlOrigin(parsed.data.baseUrl, stored.baseUrl)) {
          return reply.code(400).send({
            ok: false,
            error: '模型网关主机地址已变更，为防止密钥泄漏，请重新填写 API Key 后再测试',
          });
        }
        apiKey = stored.apiKey;
      }
    }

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
