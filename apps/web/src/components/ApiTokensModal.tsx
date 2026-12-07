import React, { useEffect, useState } from 'react';
import {
  X,
  Plus,
  Copy,
  Check,
  Trash2,
  Key,
  AlertCircle,
  Terminal,
  Sparkles,
} from 'lucide-react';
import { api, formatShortTime, type ApiTokenMeta } from '../lib/api';

interface ApiTokensModalProps {
  open: boolean;
  onClose: () => void;
}

export function ApiTokensModal({ open, onClose }: ApiTokensModalProps) {
  const [tokens, setTokens] = useState<ApiTokenMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState('');
  const [expiresInDays, setExpiresInDays] = useState<string>('90');
  const [creating, setCreating] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';

  const loadTokens = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.listTokens();
      setTokens(res.tokens);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载令牌列表失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setNewToken(null);
    setError('');
    void loadTokens();
  }, [open]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError('');
    try {
      const days = expiresInDays === 'never' ? null : Number(expiresInDays);
      const res = await api.createToken(name.trim(), days);
      setNewToken(res.token);
      setName('');
      await loadTokens();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建令牌失败');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (t: ApiTokenMeta) => {
    if (!confirm(`确定吊销令牌「${t.name}」吗？使用该令牌的 Agent 将立即失去访问权限。`)) return;
    try {
      await api.revokeToken(t.id);
      await loadTokens();
    } catch (err) {
      setError(err instanceof Error ? err.message : '吊销失败');
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // ignore clipboard failures
    }
  };

  const buildAgentPromptSnippet = (tokenValue: string) =>
    [
      `你可以使用以下 CodeReview 平台 Agent API 替我创建分支审查任务并跟踪审核结果：`,
      `- Base URL: ${origin}/api/agent/v1`,
      `- Auth Header: Authorization: Bearer ${tokenValue}`,
      `- 接口清单：GET ${origin}/api/agent/v1/schema`,
      `- 常用流程：`,
      `  1. 查仓库：GET /repos；查分支：GET /repos/<仓库名>/branches`,
      `  2. 发起审核：POST /reviews  body={"repo":"<仓库名>","sourceBranch":"<源分支>","targetBranch":"main","mrDescription":"..."}`,
      `  3. 轮询状态（支持长轮询）：GET /reviews/<taskId>?waitSeconds=30，关注 done / canMerge / verdict / counts / findings`,
      `  4. 获取完整 MD 报告：GET /reviews/<taskId>/markdown`,
      `  5. 修复后发起下一轮复审：POST /reviews/<taskId>/rounds  body={"mrDescription":"...","incrementalFromPrevious":false}`,
    ].join('\n');

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-2xl rounded-lg bg-white shadow-xl border border-slate-200 overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Key className="w-4 h-4 text-blue-600" />
            <h2 className="text-base font-semibold text-slate-900">Agent API 令牌管理</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-5 max-h-[82vh] overflow-y-auto">
          <p className="text-xs text-slate-500 leading-relaxed">
            个人 API 令牌用于让 AI Agent（如 Claude Code、Codex、OpenCode、Antigravity 或 CI 脚本）以你的身份调用{' '}
            <code className="font-mono bg-slate-100 px-1.5 py-0.5 rounded text-slate-700">
              /api/agent/v1/*
            </code>{' '}
            创建审核任务、长轮询检查状态、拉取结构化问题列表与 Markdown 报告，并严格遵循你的角色权限（不可修改系统设置或删除任务）。
          </p>

          {error && (
            <div className="flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 border border-rose-200">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Create form */}
          <form onSubmit={(e) => void handleCreate(e)} className="flex flex-wrap gap-2 items-end">
            <div className="flex-1 min-w-[200px]">
              <label className="block text-xs font-medium text-slate-600 mb-1">令牌名称</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：claude-code-laptop / codex-agent"
                className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
            <div className="w-32">
              <label className="block text-xs font-medium text-slate-600 mb-1">有效期</label>
              <select
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
              >
                <option value="30">30 天</option>
                <option value="90">90 天</option>
                <option value="365">365 天</option>
                <option value="never">永不过期</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={creating}
              className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              {creating ? '生成中...' : '生成令牌'}
            </button>
          </form>

          {/* Newly created token banner (shown once) */}
          {newToken && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-emerald-800">
                  令牌已生成（仅展示这一次，请立即复制保存）：
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void copyText('token', newToken)}
                    className="inline-flex items-center gap-1 rounded bg-white px-2.5 py-1 text-xs font-medium text-emerald-700 border border-emerald-300 hover:bg-emerald-50 cursor-pointer"
                  >
                    {copiedKey === 'token' ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        已复制令牌
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        复制令牌
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyText('prompt', buildAgentPromptSnippet(newToken))}
                    className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-700 cursor-pointer"
                  >
                    {copiedKey === 'prompt' ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        已复制 Agent 提示词
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-3.5 h-3.5" />
                        复制 Agent 接入提示词
                      </>
                    )}
                  </button>
                </div>
              </div>
              <code className="block w-full rounded bg-white border border-emerald-200 px-3 py-2 text-xs font-mono text-slate-900 break-all select-all">
                {newToken}
              </code>
            </div>
          )}

          {/* Existing token list */}
          <div className="rounded-lg border border-slate-200 overflow-hidden">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                  <th className="py-2.5 pl-4 pr-2 font-medium">名称</th>
                  <th className="py-2.5 px-2 font-medium">前缀</th>
                  <th className="py-2.5 px-2 font-medium">最近使用</th>
                  <th className="py-2.5 px-2 font-medium">到期时间</th>
                  <th className="py-2.5 pl-2 pr-4 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-400">
                      正在加载...
                    </td>
                  </tr>
                ) : tokens.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-400">
                      暂无 API 令牌，上方可快速生成
                    </td>
                  </tr>
                ) : (
                  tokens.map((t) => (
                    <tr key={t.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 pl-4 pr-2 font-medium text-slate-800">{t.name}</td>
                      <td className="py-2.5 px-2 font-mono text-slate-600">{t.prefix}...</td>
                      <td className="py-2.5 px-2 text-slate-500">{formatShortTime(t.lastUsedAt)}</td>
                      <td className="py-2.5 px-2 text-slate-500">
                        {t.expiresAt ? formatShortTime(t.expiresAt) : '永不过期'}
                      </td>
                      <td className="py-2.5 pl-2 pr-4 text-right">
                        <button
                          type="button"
                          onClick={() => void handleRevoke(t)}
                          title="吊销令牌"
                          className="inline-flex items-center gap-1 rounded px-2 py-1 text-rose-600 hover:bg-rose-50 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          吊销
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Quick curl example */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Terminal className="w-3.5 h-3.5 text-slate-500" />
                快速调用示例（支持 Authorization: Bearer 或 X-API-Key）
              </div>
              <a
                href="/api/agent/v1/schema"
                target="_blank"
                rel="noreferrer"
                className="text-xs text-blue-600 hover:underline"
              >
                查看完整 JSON Schema
              </a>
            </div>
            <pre className="rounded bg-slate-900 text-slate-100 p-3 text-[11px] font-mono overflow-x-auto leading-relaxed">
{`# 1. 创建分支审核任务（直接传仓库名即可，targetBranch 默认取仓库默认分支）
curl -X POST ${origin}/api/agent/v1/reviews \\
  -H "Authorization: Bearer crk_YOUR_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"repo":"my-app","sourceBranch":"fix/login","targetBranch":"main","mrDescription":"修复登录密码清除"}'

# 2. 长轮询检查任务状态与结构化问题（最多等待 30 秒，状态变更立即返回）
curl "${origin}/api/agent/v1/reviews/<taskId>?waitSeconds=30" \\
  -H "Authorization: Bearer crk_YOUR_TOKEN"

# 3. 直接拉取完整 Markdown 报告
curl "${origin}/api/agent/v1/reviews/<taskId>/markdown" \\
  -H "Authorization: Bearer crk_YOUR_TOKEN"`}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
