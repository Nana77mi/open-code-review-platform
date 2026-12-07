import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, Loader2, Save, Cpu, Bell } from 'lucide-react';
import type { EngineMode, OcrEffort, VerifierBackend } from '@review-platform/shared';
import { useAuth } from '../context/AuthContext';
import { api, type SettingsResponse } from '../lib/api';

interface EndpointDraft {
  providerName: string;
  baseUrl: string;
  apiKey: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  model: string;
  timeoutSec: number;
  allowInsecureTls: boolean;
  extraHeadersJson: string;
}

export function SettingsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [runtime, setRuntime] = useState<SettingsResponse['runtime'] | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [stage1, setStage1] = useState<EndpointDraft>({
    providerName: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    apiKeyMasked: '',
    hasApiKey: false,
    model: 'deepseek-chat',
    timeoutSec: 300,
    allowInsecureTls: false,
    extraHeadersJson: '',
  });
  const [stage2SameAsStage1, setStage2SameAsStage1] = useState(true);
  const [stage2, setStage2] = useState<EndpointDraft>({
    providerName: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    apiKeyMasked: '',
    hasApiKey: false,
    model: 'deepseek-reasoner',
    timeoutSec: 300,
    allowInsecureTls: false,
    extraHeadersJson: '',
  });
  const [defaultEngineMode, setDefaultEngineMode] = useState<EngineMode>('two_stage');
  const [verifierBackend, setVerifierBackend] = useState<VerifierBackend>('builtin_agent');
  const [ocrEffort, setOcrEffort] = useState<OcrEffort>('medium');
  const [ocrConcurrency, setOcrConcurrency] = useState(4);
  const [ocrTimeoutMin, setOcrTimeoutMin] = useState(20);
  const [maxWorkerConcurrency, setMaxWorkerConcurrency] = useState(2);
  const [enableContextExtraction, setEnableContextExtraction] = useState(true);
  const [webhookType, setWebhookType] = useState<'none' | 'feishu' | 'dingtalk' | 'wecom'>('none');
  const [webhookUrl, setWebhookUrl] = useState('');

  const [testingStage, setTestingStage] = useState<'stage1' | 'stage2' | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; text: string } | undefined>
  >({});

  useEffect(() => {
    void api
      .getSettings()
      .then((res) => {
        setRuntime(res.runtime);
        const s = res.settings;
        setStage1({
          providerName: s.stage1.providerName,
          baseUrl: s.stage1.baseUrl,
          apiKey: '',
          apiKeyMasked: s.stage1.apiKeyMasked,
          hasApiKey: s.stage1.hasApiKey,
          model: s.stage1.model,
          timeoutSec: s.stage1.timeoutSec,
          allowInsecureTls: s.stage1.allowInsecureTls,
          extraHeadersJson: s.stage1.extraHeadersJson || '',
        });
        setStage2SameAsStage1(s.stage2SameAsStage1);
        setStage2({
          providerName: s.stage2.providerName,
          baseUrl: s.stage2.baseUrl,
          apiKey: '',
          apiKeyMasked: s.stage2.apiKeyMasked,
          hasApiKey: s.stage2.hasApiKey,
          model: s.stage2.model,
          timeoutSec: s.stage2.timeoutSec,
          allowInsecureTls: s.stage2.allowInsecureTls,
          extraHeadersJson: s.stage2.extraHeadersJson || '',
        });
        setDefaultEngineMode(s.defaultEngineMode);
        setVerifierBackend(s.verifierBackend);
        setOcrEffort(s.ocrEffort);
        setOcrConcurrency(s.ocrConcurrency);
        setOcrTimeoutMin(s.ocrTimeoutMin);
        setMaxWorkerConcurrency(s.maxWorkerConcurrency);
        setEnableContextExtraction(s.enableContextExtraction);
        setWebhookType(s.webhookType);
        setWebhookUrl(s.webhookUrl);
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : '加载系统设置失败，请刷新页面后重试');
      })
      .finally(() => setLoading(false));
  }, []);

  const applyPreset = (
    setter: React.Dispatch<React.SetStateAction<EndpointDraft>>,
    preset: 'deepseek-chat' | 'deepseek-reasoner' | 'internal-gateway',
  ) => {
    if (preset === 'deepseek-chat') {
      setter((p) => ({
        ...p,
        providerName: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        allowInsecureTls: false,
      }));
    } else if (preset === 'deepseek-reasoner') {
      setter((p) => ({
        ...p,
        providerName: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-reasoner',
        allowInsecureTls: false,
      }));
    } else {
      setter((p) => ({
        ...p,
        providerName: 'internal-gateway',
        baseUrl: 'http://llm-gateway.internal/v1',
        model: 'deepseek-v3',
      }));
    }
  };

  const handleTest = async (stage: 'stage1' | 'stage2') => {
    const draft = stage === 'stage1' ? stage1 : stage2;
    setTestingStage(stage);
    try {
      const res = await api.testLlm({
        stage,
        stage2SameAsStage1,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey || undefined,
        model: draft.model,
        timeoutSec: draft.timeoutSec,
        allowInsecureTls: draft.allowInsecureTls,
        extraHeadersJson: draft.extraHeadersJson,
      });
      setTestResults((prev) => ({
        ...prev,
        [stage]: { ok: true, text: `连通正常 (${res.latencyMs}ms)：${res.reply || 'OK'}` },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [stage]: { ok: false, text: err instanceof Error ? err.message : '连接失败' },
      }));
    } finally {
      setTestingStage(null);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loadError) return;
    const validateHeaders = (raw: string, label: string): string | null => {
      if (!raw.trim()) return null;
      try {
        const parsed = JSON.parse(raw.trim());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return `${label}自定义请求头必须是 JSON 对象`;
        }
        return null;
      } catch {
        return `${label}自定义请求头不是合法 JSON`;
      }
    };
    const hErr =
      validateHeaders(stage1.extraHeadersJson, 'Stage 1 ') ||
      validateHeaders(stage2.extraHeadersJson, 'Stage 2 ');
    if (hErr) {
      setMessage({ type: 'err', text: hErr });
      return;
    }

    setSaving(true);
    setMessage(null);
    try {
      const res = await api.updateSettings({
        stage1: {
          providerName: stage1.providerName,
          baseUrl: stage1.baseUrl,
          apiKey: stage1.apiKey || undefined,
          model: stage1.model,
          timeoutSec: stage1.timeoutSec,
          allowInsecureTls: stage1.allowInsecureTls,
          extraHeadersJson: stage1.extraHeadersJson,
        },
        stage2SameAsStage1,
        stage2: {
          providerName: stage2.providerName,
          baseUrl: stage2.baseUrl,
          apiKey: stage2.apiKey || undefined,
          model: stage2.model,
          timeoutSec: stage2.timeoutSec,
          allowInsecureTls: stage2.allowInsecureTls,
          extraHeadersJson: stage2.extraHeadersJson,
        },
        defaultEngineMode,
        verifierBackend,
        ocrEffort,
        ocrConcurrency,
        ocrTimeoutMin,
        maxWorkerConcurrency,
        enableContextExtraction,
        webhookType,
        webhookUrl,
      });
      setStage1((p) => ({
        ...p,
        apiKey: '',
        apiKeyMasked: res.settings.stage1.apiKeyMasked,
        hasApiKey: res.settings.stage1.hasApiKey,
      }));
      setStage2((p) => ({
        ...p,
        apiKey: '',
        apiKeyMasked: res.settings.stage2.apiKeyMasked,
        hasApiKey: res.settings.stage2.hasApiKey,
      }));
      setMessage({ type: 'ok', text: '系统设置已保存生效' });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="py-16 text-center text-slate-400">正在加载系统设置...</div>;
  }

  const renderEndpointForm = (
    stage: 'stage1' | 'stage2',
    title: string,
    draft: EndpointDraft,
    setter: React.Dispatch<React.SetStateAction<EndpointDraft>>,
  ) => (
    <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-slate-400">快速预设：</span>
          <button
            type="button"
            disabled={!isAdmin}
            onClick={() => applyPreset(setter, 'deepseek-chat')}
            className="rounded border border-slate-200 px-2 py-0.5 text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
          >
            DeepSeek Chat
          </button>
          <button
            type="button"
            disabled={!isAdmin}
            onClick={() => applyPreset(setter, 'deepseek-reasoner')}
            className="rounded border border-slate-200 px-2 py-0.5 text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
          >
            DeepSeek Reasoner
          </button>
          <button
            type="button"
            disabled={!isAdmin}
            onClick={() => applyPreset(setter, 'internal-gateway')}
            className="rounded border border-slate-200 px-2 py-0.5 text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
          >
            内网 OpenAI 网关
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">
            OpenAI 兼容 API Base URL
          </label>
          <input
            type="text"
            disabled={!isAdmin}
            value={draft.baseUrl}
            onChange={(e) => setter((p) => ({ ...p, baseUrl: e.target.value }))}
            placeholder="https://api.deepseek.com/v1"
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono disabled:bg-slate-50"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">模型名称 (Model ID)</label>
          <input
            type="text"
            disabled={!isAdmin}
            value={draft.model}
            onChange={(e) => setter((p) => ({ ...p, model: e.target.value }))}
            placeholder="deepseek-chat / deepseek-reasoner / 内网模型名"
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono disabled:bg-slate-50"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">
            API Key（{draft.hasApiKey ? `已配置: ${draft.apiKeyMasked}` : '未配置'}）
          </label>
          <input
            type="password"
            disabled={!isAdmin}
            value={draft.apiKey}
            onChange={(e) => setter((p) => ({ ...p, apiKey: e.target.value }))}
            placeholder={draft.hasApiKey ? '留空保持原 API Key 不变' : 'sk-...'}
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono disabled:bg-slate-50"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">单请求超时（秒）</label>
          <input
            type="number"
            min={30}
            max={1800}
            disabled={!isAdmin}
            value={draft.timeoutSec}
            onChange={(e) => setter((p) => ({ ...p, timeoutSec: Number(e.target.value || 300) }))}
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm disabled:bg-slate-50"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">
            自定义请求头 JSON（可选，适用于企业网关透传 Header）
          </label>
          <input
            type="text"
            disabled={!isAdmin}
            value={draft.extraHeadersJson}
            onChange={(e) => setter((p) => ({ ...p, extraHeadersJson: e.target.value }))}
            placeholder='{"X-App-Id": "review-platform"}'
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-xs font-mono disabled:bg-slate-50"
          />
        </div>
        <label className="flex items-center gap-2 text-xs text-slate-600 pt-6 cursor-pointer">
          <input
            type="checkbox"
            disabled={!isAdmin}
            checked={draft.allowInsecureTls}
            onChange={(e) => setter((p) => ({ ...p, allowInsecureTls: e.target.checked }))}
          />
          忽略内网网关自签名 TLS 证书校验
        </label>
      </div>

      <div className="flex items-center gap-3 pt-1">
        <button
          type="button"
          disabled={testingStage === stage}
          onClick={() => void handleTest(stage)}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
        >
          {testingStage === stage && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          测试模型连通性
        </button>
        {testResults[stage] && (
          <span
            className={`inline-flex items-center gap-1 text-xs ${
              testResults[stage]!.ok ? 'text-emerald-700' : 'text-rose-600'
            }`}
          >
            {testResults[stage]!.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <XCircle className="w-4 h-4 shrink-0" />
            )}
            {testResults[stage]!.text}
          </span>
        )}
      </div>
    </div>
  );

  return (
    <form onSubmit={(e) => void handleSave(e)} className="space-y-5 w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">模型与审查引擎设置</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            支持 DeepSeek 与任意内网 OpenAI 兼容网关，支持一阶段 OCR 与二阶段核验分别指定模型
          </p>
        </div>
        {isAdmin && (
          <button
            type="submit"
            disabled={saving || Boolean(loadError)}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-4 h-4" />
            {saving ? '保存中...' : '保存设置'}
          </button>
        )}
      </div>

      {loadError && (
        <div className="rounded-md px-4 py-3 text-sm border bg-rose-50 border-rose-200 text-rose-700">
          加载系统设置失败：{loadError}（已禁用保存以防覆盖现有配置，请刷新重试）
        </div>
      )}

      {message && (
        <div
          className={`rounded-md px-4 py-2.5 text-sm border ${
            message.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
              : 'bg-rose-50 border-rose-200 text-rose-700'
          }`}
        >
          {message.text}
        </div>
      )}

      {/* Runtime CLI health */}
      {runtime && (
        <div className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 mb-2.5">
            <Cpu className="w-4 h-4 text-slate-500" />
            容器 / 宿主机运行环境检测
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            {[
              { name: 'Git', info: runtime.git },
              { name: 'Alibaba OCR CLI', info: runtime.ocr },
              { name: 'OpenCode CLI', info: runtime.opencode },
              { name: `Node (${runtime.platform})`, info: { available: true, version: runtime.node } },
            ].map((item) => (
              <div
                key={item.name}
                className="rounded border border-slate-200/80 bg-slate-50/70 px-3.5 py-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700">{item.name}</span>
                  {item.info.available ? (
                    <span className="text-emerald-600 font-medium">就绪</span>
                  ) : (
                    <span className="text-amber-600 font-medium">未安装</span>
                  )}
                </div>
                <div className="text-[11px] font-mono text-slate-500 truncate mt-1">
                  {item.info.version || 'Docker 镜像中自动内置'}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <div className="xl:col-span-7 space-y-5">
          {renderEndpointForm(
            'stage1',
            'Stage 1 模型配置（OCR 初审 & 业务上下文提取）',
            stage1,
            setStage1,
          )}

          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <label className="flex items-center gap-2 text-sm font-medium text-slate-800 cursor-pointer">
              <input
                type="checkbox"
                disabled={!isAdmin}
                checked={stage2SameAsStage1}
                onChange={(e) => setStage2SameAsStage1(e.target.checked)}
              />
              Stage 2 高精度核验 Agent 复用 Stage 1 模型配置（取消勾选可单独指定推理模型，如 deepseek-reasoner）
            </label>
          </div>

          {!stage2SameAsStage1 &&
            renderEndpointForm(
              'stage2',
              'Stage 2 模型配置（深度核验去误报与综合裁决）',
              stage2,
              setStage2,
            )}
        </div>

        <div className="xl:col-span-5 space-y-5">
          {/* Engine & Concurrency */}
          <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900">审查策略与并发控制</h2>
            <div className="space-y-3.5">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">默认审查引擎模式</label>
                <select
                  disabled={!isAdmin}
                  value={defaultEngineMode}
                  onChange={(e) => setDefaultEngineMode(e.target.value as EngineMode)}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
                >
                  <option value="two_stage">双阶段高精度（OCR 初审 + Agent 核验，推荐）</option>
                  <option value="ocr_only">OCR 单阶段快速模式</option>
                  <option value="agent_only">纯 Agent 深度审查</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Stage 2 核验执行器</label>
                <select
                  disabled={!isAdmin}
                  value={verifierBackend}
                  onChange={(e) => setVerifierBackend(e.target.value as VerifierBackend)}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
                >
                  <option value="builtin_agent">内置全仓只读工具核验 Agent（兼容任意网关，推荐）</option>
                  <option value="opencode_cli">OpenCode CLI (opencode run --agent plan)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">OCR 审查深度 (Effort)</label>
                <select
                  disabled={!isAdmin}
                  value={ocrEffort}
                  onChange={(e) => setOcrEffort(e.target.value as OcrEffort)}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
                >
                  <option value="low">Low（1 轮，快速）</option>
                  <option value="medium">Medium（2 轮，均衡推荐）</option>
                  <option value="high">High（3 轮，深度）</option>
                </select>
              </div>

              <div className="grid grid-cols-3 gap-3 pt-1">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    全局任务并发 (1~8)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={8}
                    disabled={!isAdmin}
                    value={maxWorkerConcurrency}
                    onChange={(e) => setMaxWorkerConcurrency(Number(e.target.value || 2))}
                    className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    OCR 分组并发
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={16}
                    disabled={!isAdmin}
                    value={ocrConcurrency}
                    onChange={(e) => setOcrConcurrency(Number(e.target.value || 4))}
                    className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    OCR 超时(分)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={120}
                    disabled={!isAdmin}
                    value={ocrTimeoutMin}
                    onChange={(e) => setOcrTimeoutMin(Number(e.target.value || 20))}
                    className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  />
                </div>
              </div>
            </div>

            <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer pt-1">
              <input
                type="checkbox"
                disabled={!isAdmin}
                checked={enableContextExtraction}
                onChange={(e) => setEnableContextExtraction(e.target.checked)}
                className="mt-0.5"
              />
              <span>审核前自动提取可识别的业务场景、适用环境和产品约定（注入 Stage 1 与 Stage 2）</span>
            </label>
          </div>

          {/* Webhook notification */}
          <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3.5">
            <div className="flex items-center gap-2">
              <Bell className="w-4 h-4 text-slate-500" />
              <h2 className="text-sm font-semibold text-slate-900">审核完成通知（可选）</h2>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">通知渠道</label>
                <select
                  disabled={!isAdmin}
                  value={webhookType}
                  onChange={(e) =>
                    setWebhookType(e.target.value as 'none' | 'feishu' | 'dingtalk' | 'wecom')
                  }
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
                >
                  <option value="none">关闭通知</option>
                  <option value="feishu">飞书机器人 Webhook</option>
                  <option value="dingtalk">钉钉机器人 Webhook</option>
                  <option value="wecom">企业微信机器人 Webhook</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Webhook URL</label>
                <input
                  type="text"
                  disabled={!isAdmin || webhookType === 'none'}
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono disabled:bg-slate-50"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </form>
  );
}
