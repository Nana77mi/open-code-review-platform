import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import type { LlmEndpointConfig } from '@review-platform/shared';

export interface ChatToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ChatCompletionResult {
  content: string;
  reasoningContent?: string;
  toolCalls: ChatToolCall[];
  finishReason: string;
  usage: TokenUsage;
}

export function normalizeOpenAiBaseUrl(rawUrl: string): string {
  let trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return 'https://api.deepseek.com/v1';
  }
  if (trimmed.endsWith('/chat/completions')) {
    trimmed = trimmed.slice(0, -'/chat/completions'.length);
  }
  if (!/\/v\d+$/i.test(trimmed) && !trimmed.includes('/openai/deployments/')) {
    trimmed = `${trimmed}/v1`;
  }
  return trimmed;
}

export function resolveChatCompletionsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${normalizeOpenAiBaseUrl(trimmed)}/chat/completions`;
}

function parseExtraHeaders(jsonStr?: string): Record<string, string> {
  if (!jsonStr || !jsonStr.trim()) return {};
  try {
    const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function createDispatcher(allowInsecureTls: boolean, timeoutMs: number): Dispatcher | undefined {
  return new Agent({
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
    connect: allowInsecureTls ? { rejectUnauthorized: false } : undefined,
  });
}

export async function callChatCompletion(
  endpoint: LlmEndpointConfig,
  messages: ChatMessage[],
  options: {
    tools?: ChatToolDefinition[];
    toolChoice?: 'auto' | 'none' | { type: 'function'; function: { name: string } };
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    maxRetries?: number;
  } = {},
): Promise<ChatCompletionResult> {
  if (!endpoint.baseUrl) {
    throw new Error('未配置 LLM Base URL');
  }
  if (!endpoint.model) {
    throw new Error('未配置 LLM 模型名称');
  }

  const url = resolveChatCompletionsUrl(endpoint.baseUrl);
  const timeoutMs = Math.max(30_000, (endpoint.timeoutSec || 300) * 1000);
  const maxRetries = options.maxRetries ?? 3;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...parseExtraHeaders(endpoint.extraHeadersJson),
  };
  if (endpoint.apiKey) {
    headers.Authorization = `Bearer ${endpoint.apiKey}`;
  }

  const isReasonerModel = /reasoner|r1|o1|o3/i.test(endpoint.model);

  const buildBody = (includeTemperature: boolean): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model: endpoint.model,
      messages,
      stream: false,
    };
    if (includeTemperature && !isReasonerModel && options.temperature !== undefined) {
      body.temperature = options.temperature;
    }
    if (options.maxTokens) {
      body.max_tokens = options.maxTokens;
    }
    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools;
      if (options.toolChoice) {
        body.tool_choice = options.toolChoice;
      }
    }
    return body;
  };

  let includeTemperature = true;
  let lastError: Error | null = null;
  const dispatcher = createDispatcher(endpoint.allowInsecureTls, timeoutMs);

  try {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (options.signal?.aborted) {
        throw new Error('任务已取消');
      }

      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
      const onParentAbort = () => timeoutController.abort();
      options.signal?.addEventListener('abort', onParentAbort, { once: true });

      try {
        const res = await undiciFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildBody(includeTemperature)),
          signal: timeoutController.signal,
          dispatcher,
        });

        const text = await res.text();
        if (!res.ok) {
          // Graceful retry without temperature if a reasoning/internal model rejects it
          if (res.status === 400 && includeTemperature && /temperature/i.test(text)) {
            includeTemperature = false;
            continue;
          }
          const retryable = [408, 429, 500, 502, 503, 504].includes(res.status);
          lastError = new Error(`LLM HTTP ${res.status}: ${text.slice(0, 600)}`);
          if (retryable && attempt < maxRetries) {
            await sleep(Math.min(15_000, 1500 * attempt * attempt), options.signal);
            continue;
          }
          throw lastError;
        }

        const data = JSON.parse(text) as {
          choices?: Array<{
            message?: {
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: ChatToolCall[];
            };
            finish_reason?: string;
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
          };
        };

        const choice = data.choices?.[0];
        if (!choice?.message) {
          throw new Error(`LLM 响应缺少 choices[0].message: ${text.slice(0, 400)}`);
        }

        return {
          content: choice.message.content ?? '',
          reasoningContent: choice.message.reasoning_content ?? undefined,
          toolCalls: Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : [],
          finishReason: choice.finish_reason || 'stop',
          usage: {
            promptTokens: data.usage?.prompt_tokens || 0,
            completionTokens: data.usage?.completion_tokens || 0,
            totalTokens: data.usage?.total_tokens || 0,
          },
        };
      } catch (err) {
        if (options.signal?.aborted) {
          throw new Error('任务已取消');
        }
        const errorObj = err instanceof Error ? err : new Error(String(err));
        lastError = errorObj;
        const isTransient =
          errorObj.name === 'AbortError' ||
          /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|network/i.test(errorObj.message);
        if (isTransient && attempt < maxRetries) {
          await sleep(Math.min(15_000, 2000 * attempt), options.signal);
          continue;
        }
        throw errorObj;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onParentAbort);
      }
    }

    throw lastError || new Error('LLM 调用失败');
  } finally {
    if (dispatcher && 'close' in dispatcher && typeof dispatcher.close === 'function') {
      await dispatcher.close().catch(() => {});
    }
  }
}

export async function testLlmEndpoint(
  endpoint: LlmEndpointConfig,
): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }> {
  const started = Date.now();
  try {
    const result = await callChatCompletion(
      { ...endpoint, timeoutSec: Math.min(endpoint.timeoutSec || 60, 60) },
      [
        { role: 'system', content: 'Reply concisely with OK.' },
        { role: 'user', content: 'Connectivity test. Reply with OK.' },
      ],
      { maxTokens: 32, temperature: 0, maxRetries: 1 },
    );
    return {
      ok: true,
      latencyMs: Date.now() - started,
      reply: result.content.trim().slice(0, 120),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('任务已取消'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('任务已取消'));
      },
      { once: true },
    );
  });
}
