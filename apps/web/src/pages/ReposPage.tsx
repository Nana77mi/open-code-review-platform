import React, { useCallback, useEffect, useState } from 'react';
import {
  Plus,
  Edit2,
  Trash2,
  CheckCircle2,
  XCircle,
  Loader2,
  Shield,
  X,
  FolderGit2,
} from 'lucide-react';
import { PLATFORM_LABELS, type RepoPlatform } from '@review-platform/shared';
import { api, formatShortTime, type RepoItem } from '../lib/api';

interface RepoFormState {
  id?: string;
  name: string;
  platform: RepoPlatform;
  gitUrl: string;
  authType: 'token' | 'none';
  authUsername: string;
  token: string;
  hasExistingToken: boolean;
  sslVerify: boolean;
  defaultTargetBranch: string;
  excludePatterns: string;
  customGuidelines: string;
}

const EMPTY_FORM: RepoFormState = {
  name: '',
  platform: 'gitlab',
  gitUrl: '',
  authType: 'token',
  authUsername: '',
  token: '',
  hasExistingToken: false,
  sslVerify: true,
  defaultTargetBranch: 'main',
  excludePatterns: '',
  customGuidelines: '',
};

export function ReposPage() {
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<RepoFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    branches?: string[];
  } | null>(null);
  const [error, setError] = useState('');

  const loadRepos = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listRepos();
      setRepos(res.repos);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载仓库列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRepos();
  }, [loadRepos]);

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setTestResult(null);
    setError('');
    setModalOpen(true);
  };

  const openEdit = (repo: RepoItem) => {
    setForm({
      id: repo.id,
      name: repo.name,
      platform: repo.platform,
      gitUrl: repo.gitUrl,
      authType: repo.authType,
      authUsername: repo.authUsername,
      token: '',
      hasExistingToken: repo.hasToken,
      sslVerify: repo.sslVerify,
      defaultTargetBranch: repo.defaultTargetBranch,
      excludePatterns: repo.excludePatterns,
      customGuidelines: repo.customGuidelines,
    });
    setTestResult(null);
    setError('');
    setModalOpen(true);
  };

  const handleUrlChange = (url: string) => {
    const lower = url.toLowerCase();
    let detected: RepoPlatform = form.platform;
    if (lower.includes('gitee.com') || lower.includes('gitee.')) detected = 'gitee';
    else if (lower.includes('github.com')) detected = 'github';
    else if (lower.includes('gitlab')) detected = 'gitlab';
    else if (lower.includes('gitea')) detected = 'gitea';

    let nextName = form.name;
    if (!form.id && !form.name) {
      const match = url.trim().match(/\/([^/]+?)(?:\.git)?$/);
      if (match?.[1]) nextName = match[1];
    }
    setForm((prev) => ({ ...prev, gitUrl: url, platform: detected, name: nextName }));
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testRepoConnection({
        repoId: form.id,
        platform: form.platform,
        gitUrl: form.gitUrl,
        authType: form.authType,
        authUsername: form.authUsername,
        token: form.token || undefined,
        sslVerify: form.sslVerify,
      });
      setTestResult({
        ok: true,
        message: `连接成功！共检测到 ${res.branchCount} 个远程分支`,
        branches: res.sampleBranches.map((b) => b.name),
      });
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : '连接失败',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const payload = {
        name: form.name.trim(),
        platform: form.platform,
        gitUrl: form.gitUrl.trim(),
        authType: form.authType,
        authUsername: form.authUsername.trim(),
        token: form.token.trim() || undefined,
        sslVerify: form.sslVerify,
        defaultTargetBranch: form.defaultTargetBranch.trim() || 'main',
        excludePatterns: form.excludePatterns.trim(),
        customGuidelines: form.customGuidelines.trim(),
      };
      if (form.id) {
        await api.updateRepo(form.id, payload);
      } else {
        await api.createRepo(payload);
      }
      setModalOpen(false);
      await loadRepos();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存仓库失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (repo: RepoItem) => {
    if (!confirm(`确定删除仓库 "${repo.name}" 及其关联的全部审核记录和本地缓存吗？`)) return;
    try {
      await api.deleteRepo(repo.id);
      await loadRepos();
    } catch (err) {
      alert(err instanceof Error ? err.message : '删除失败');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-900">仓库管理</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            支持 GitLab（含内网自建 HTTP/自签 HTTPS）、Gitee、GitHub、Gitea 及任意标准 Git 仓库，令牌 AES-256 加密存储
          </p>
        </div>
        <button
          type="button"
          onClick={openCreate}
          className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          添加仓库
        </button>
      </div>

      <div className="rounded-lg bg-white border border-slate-200 overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
              <th className="py-3 pl-5 pr-3">仓库名称 / 地址</th>
              <th className="py-3 px-3">平台</th>
              <th className="py-3 px-3">认证方式</th>
              <th className="py-3 px-3">默认目标分支</th>
              <th className="py-3 px-3">最近拉取</th>
              <th className="py-3 pl-3 pr-5 text-right">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-sm">
            {loading ? (
              <tr>
                <td colSpan={6} className="py-12 text-center text-slate-400">
                  正在加载...
                </td>
              </tr>
            ) : repos.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-14 text-center text-slate-500">
                  <FolderGit2 className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                  尚未配置仓库，点击右上角「添加仓库」接入 GitLab / Gitee
                </td>
              </tr>
            ) : (
              repos.map((repo) => (
                <tr key={repo.id} className="hover:bg-slate-50/70">
                  <td className="py-3.5 pl-5 pr-3">
                    <div className="font-semibold text-slate-900">{repo.name}</div>
                    <div className="text-xs font-mono text-slate-500 break-all mt-0.5">
                      {repo.gitUrl}
                    </div>
                  </td>
                  <td className="py-3.5 px-3">
                    <span className="inline-flex items-center rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                      {PLATFORM_LABELS[repo.platform] || repo.platform}
                    </span>
                  </td>
                  <td className="py-3.5 px-3 text-xs text-slate-600">
                    {repo.authType === 'none' ? (
                      <span>公开 / 免认证</span>
                    ) : (
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-1">
                          <Shield className="w-3.5 h-3.5 text-emerald-600" />
                          <span>令牌：{repo.hasToken ? repo.tokenMasked : '未填写'}</span>
                        </div>
                        {repo.authUsername && (
                          <div className="text-slate-400">账号：{repo.authUsername}</div>
                        )}
                        {!repo.sslVerify && (
                          <div className="text-amber-600">已忽略 SSL 证书校验</div>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="py-3.5 px-3 font-mono text-xs text-slate-700">
                    {repo.defaultTargetBranch}
                  </td>
                  <td className="py-3.5 px-3 text-xs text-slate-500">
                    {formatShortTime(repo.lastFetchedAt)}
                  </td>
                  <td className="py-3.5 pl-3 pr-5 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => openEdit(repo)}
                      className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-blue-600 mr-1 cursor-pointer"
                      title="编辑仓库"
                    >
                      <Edit2 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(repo)}
                      className="rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                      title="删除仓库"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4">
          <div className="w-full max-w-xl rounded-lg bg-white shadow-xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
              <h2 className="text-base font-semibold text-slate-900">
                {form.id ? '编辑仓库' : '添加 Git 仓库'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="px-6 py-5 space-y-4 max-h-[82vh] overflow-y-auto"
            >
              {error && (
                <div className="rounded-md bg-rose-50 border border-rose-200 px-3 py-2 text-sm text-rose-700">
                  {error}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">仓库显示名称</label>
                  <input
                    type="text"
                    required
                    value={form.name}
                    onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                    placeholder="如 my-web-app"
                    className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">代码托管平台</label>
                  <select
                    value={form.platform}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, platform: e.target.value as RepoPlatform }))
                    }
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm"
                  >
                    <option value="gitlab">GitLab（含内网自建）</option>
                    <option value="gitee">Gitee 码云</option>
                    <option value="github">GitHub</option>
                    <option value="gitea">Gitea</option>
                    <option value="generic">通用 Git (HTTP/HTTPS)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Git 仓库地址（HTTP/HTTPS）
                </label>
                <input
                  type="text"
                  required
                  value={form.gitUrl}
                  onChange={(e) => handleUrlChange(e.target.value)}
                  placeholder="https://gitlab.example.com/group/project.git 或 https://gitee.com/org/repo.git"
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono"
                />
              </div>

              <div className="rounded-md bg-slate-50 border border-slate-200 p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-slate-800">访问令牌认证</span>
                  <select
                    value={form.authType}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, authType: e.target.value as 'token' | 'none' }))
                    }
                    className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                  >
                    <option value="token">使用访问令牌 (Personal/Project Token)</option>
                    <option value="none">公开仓库（无需令牌）</option>
                  </select>
                </div>

                {form.authType === 'token' && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          用户名（{form.platform === 'gitee' ? 'Gitee 私人令牌建议填用户名' : 'GitLab 留空默认 oauth2'}）
                        </label>
                        <input
                          type="text"
                          value={form.authUsername}
                          onChange={(e) => setForm((p) => ({ ...p, authUsername: e.target.value }))}
                          placeholder={form.platform === 'gitee' ? '你的 Gitee 用户名' : 'oauth2'}
                          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          访问令牌（Token）
                        </label>
                        <input
                          type="password"
                          value={form.token}
                          onChange={(e) => setForm((p) => ({ ...p, token: e.target.value }))}
                          placeholder={form.hasExistingToken ? '留空保持已保存令牌不变' : '粘贴 Token'}
                          className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-mono"
                        />
                      </div>
                    </div>

                    <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={!form.sslVerify}
                        onChange={(e) => setForm((p) => ({ ...p, sslVerify: !e.target.checked }))}
                      />
                      忽略 HTTPS 自签名证书校验（内网自建 GitLab 常见）
                    </label>
                  </>
                )}

                <div className="flex items-center gap-3 pt-1">
                  <button
                    type="button"
                    disabled={testing || !form.gitUrl.trim()}
                    onClick={() => void handleTestConnection()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
                  >
                    {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    测试连接并预览分支
                  </button>
                  {testResult && (
                    <span
                      className={`inline-flex items-center gap-1 text-xs ${
                        testResult.ok ? 'text-emerald-700' : 'text-rose-600'
                      }`}
                    >
                      {testResult.ok ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                      ) : (
                        <XCircle className="w-4 h-4 shrink-0" />
                      )}
                      {testResult.message}
                    </span>
                  )}
                </div>

                {testResult?.ok && testResult.branches && testResult.branches.length > 0 && (
                  <div className="text-xs text-slate-500 font-mono bg-white rounded border border-slate-200 p-2">
                    示例分支：{testResult.branches.slice(0, 8).join(', ')}
                    {testResult.branches.length > 8 ? ' ...' : ''}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">默认目标分支</label>
                  <input
                    type="text"
                    value={form.defaultTargetBranch}
                    onChange={(e) => setForm((p) => ({ ...p, defaultTargetBranch: e.target.value }))}
                    placeholder="main"
                    className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    忽略路径模式（逗号分隔，可选）
                  </label>
                  <input
                    type="text"
                    value={form.excludePatterns}
                    onChange={(e) => setForm((p) => ({ ...p, excludePatterns: e.target.value }))}
                    placeholder="**/generated/*,**/dist/*"
                    className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  仓库自定义审核规范（可选，每次审核自动注入上下文）
                </label>
                <textarea
                  rows={3}
                  value={form.customGuidelines}
                  onChange={(e) => setForm((p) => ({ ...p, customGuidelines: e.target.value }))}
                  placeholder="例如：需兼容 Oracle/达梦/MySQL 三种数据库方言；禁止明文 HTTP 提交凭据..."
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-md border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
                >
                  {saving ? '保存中...' : '保存仓库'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
