import type { LlmEndpointConfig, SystemSettingsPayload } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { decryptSecret, encryptSecret, maskSecret } from '../utils/crypto.js';

export interface DecryptedSystemSettings extends SystemSettingsPayload {
  stage1: LlmEndpointConfig;
  stage2: LlmEndpointConfig;
}

export interface MaskedSystemSettings extends Omit<SystemSettingsPayload, 'stage1' | 'stage2'> {
  stage1: Omit<LlmEndpointConfig, 'apiKey'> & { apiKeyMasked: string; hasApiKey: boolean };
  stage2: Omit<LlmEndpointConfig, 'apiKey'> & { apiKeyMasked: string; hasApiKey: boolean };
}

function readRawSettings(db: AppDb): SystemSettingsPayload {
  const row = db
    .prepare("SELECT value_json FROM app_settings WHERE key = 'system'")
    .get() as { value_json: string } | undefined;

  if (!row) {
    throw new Error('System settings not initialized');
  }
  return JSON.parse(row.value_json) as SystemSettingsPayload;
}

export function getDecryptedSettings(db: AppDb, config: ServerConfig): DecryptedSystemSettings {
  const raw = readRawSettings(db);
  const stage1Key = decryptSecret(raw.stage1.apiKey, config.encryptionKey);
  const stage2Key = decryptSecret(raw.stage2.apiKey, config.encryptionKey);
  const stage1: LlmEndpointConfig = { ...raw.stage1, apiKey: stage1Key };
  const stage2: LlmEndpointConfig = raw.stage2SameAsStage1
    ? { ...stage1 }
    : { ...raw.stage2, apiKey: stage2Key };

  return {
    ...raw,
    stage1,
    stage2,
  };
}

/**
 * Retrieve the raw stored endpoint (without aliasing stage2 to stage1) for connectivity testing.
 * Keeps `test-llm` behavior strictly consistent with `updateSystemSettings` when splitting Stage 2.
 */
export function getStoredEndpointForTest(
  db: AppDb,
  config: ServerConfig,
  stage: 'stage1' | 'stage2',
  stage2SameAsStage1?: boolean,
): LlmEndpointConfig {
  const raw = readRawSettings(db);
  const effectiveStage = stage === 'stage2' && stage2SameAsStage1 === true ? 'stage1' : stage;
  const endpoint = effectiveStage === 'stage2' ? raw.stage2 : raw.stage1;
  return {
    ...endpoint,
    apiKey: decryptSecret(endpoint.apiKey, config.encryptionKey),
  };
}

export function getMaskedSettings(db: AppDb, config: ServerConfig): MaskedSystemSettings {
  const raw = readRawSettings(db);
  const stage1Key = decryptSecret(raw.stage1.apiKey, config.encryptionKey);
  const stage2Key = decryptSecret(raw.stage2.apiKey, config.encryptionKey);

  const { apiKey: _k1, ...rest1 } = raw.stage1;
  const { apiKey: _k2, ...rest2 } = raw.stage2;

  return {
    ...raw,
    stage1: {
      ...rest1,
      apiKeyMasked: maskSecret(stage1Key),
      hasApiKey: Boolean(stage1Key),
    },
    stage2: {
      ...rest2,
      apiKeyMasked: maskSecret(stage2Key),
      hasApiKey: Boolean(stage2Key),
    },
  };
}

export interface UpdateSettingsInput {
  stage1: Omit<LlmEndpointConfig, 'apiKey'> & { apiKey?: string; clearApiKey?: boolean };
  stage2SameAsStage1: boolean;
  stage2: Omit<LlmEndpointConfig, 'apiKey'> & { apiKey?: string; clearApiKey?: boolean };
  defaultEngineMode: SystemSettingsPayload['defaultEngineMode'];
  verifierBackend: SystemSettingsPayload['verifierBackend'];
  ocrEffort: SystemSettingsPayload['ocrEffort'];
  ocrConcurrency: number;
  ocrTimeoutMin: number;
  maxWorkerConcurrency: number;
  enableContextExtraction: boolean;
  webhookType: SystemSettingsPayload['webhookType'];
  webhookUrl: string;
}

export function updateSystemSettings(
  db: AppDb,
  config: ServerConfig,
  input: UpdateSettingsInput,
): MaskedSystemSettings {
  const existing = readRawSettings(db);

  const resolveEncryptedKey = (
    incoming: string | undefined,
    clear: boolean | undefined,
    previousEncrypted: string,
  ): string => {
    if (clear) return '';
    if (incoming !== undefined && incoming.trim() !== '') {
      return encryptSecret(incoming.trim(), config.encryptionKey);
    }
    return previousEncrypted;
  };

  const next: SystemSettingsPayload = {
    stage1: {
      providerName: input.stage1.providerName.trim() || 'openai-compatible',
      baseUrl: input.stage1.baseUrl.trim(),
      apiKey: resolveEncryptedKey(input.stage1.apiKey, input.stage1.clearApiKey, existing.stage1.apiKey),
      model: input.stage1.model.trim(),
      timeoutSec: Math.max(30, Math.min(1800, Number(input.stage1.timeoutSec || 300))),
      allowInsecureTls: Boolean(input.stage1.allowInsecureTls),
      extraHeadersJson: input.stage1.extraHeadersJson?.trim() || '',
    },
    stage2SameAsStage1: Boolean(input.stage2SameAsStage1),
    stage2: {
      providerName: input.stage2.providerName.trim() || 'openai-compatible',
      baseUrl: input.stage2.baseUrl.trim(),
      apiKey: resolveEncryptedKey(input.stage2.apiKey, input.stage2.clearApiKey, existing.stage2.apiKey),
      model: input.stage2.model.trim(),
      timeoutSec: Math.max(30, Math.min(1800, Number(input.stage2.timeoutSec || 300))),
      allowInsecureTls: Boolean(input.stage2.allowInsecureTls),
      extraHeadersJson: input.stage2.extraHeadersJson?.trim() || '',
    },
    defaultEngineMode: input.defaultEngineMode,
    verifierBackend: input.verifierBackend,
    ocrEffort: input.ocrEffort,
    ocrConcurrency: Math.max(1, Math.min(16, Number(input.ocrConcurrency || 4))),
    ocrTimeoutMin: Math.max(5, Math.min(120, Number(input.ocrTimeoutMin || 20))),
    maxWorkerConcurrency: Math.max(1, Math.min(8, Number(input.maxWorkerConcurrency || 2))),
    enableContextExtraction: Boolean(input.enableContextExtraction),
    webhookType: input.webhookType,
    webhookUrl: input.webhookUrl.trim(),
  };

  db.prepare(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES ('system', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(next), new Date().toISOString());

  return getMaskedSettings(db, config);
}
