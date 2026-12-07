import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { X, RefreshCw, ChevronDown, ChevronRight, AlertCircle } from 'lucide-react';
import type { EngineMode } from '@review-platform/shared';
import { useAuth } from '../context/AuthContext';
import { api, type RemoteBranch, type RepoItem } from '../lib/api';

interface NewReviewModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}

export function NewReviewModal({ open, onClose, onCreated }: NewReviewModalProps) {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [repoId, setRepoId] = useState('');
  const [sourceBranchesText, setSourceBranchesText] = useState('');
  const [targetBranch, setTargetBranch] = useState('main');
  const [mrDescription, setMrDescription] = useState('');
  const [branchSearch, setBranchSearch] = useState('');
  const [branches, setBranches] = useState<RemoteBranch[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [branchError, setBranchError] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [engineMode, setEngineMode] = useState<EngineMode>('two_stage');
  const [baseCommitOverride, setBaseCommitOverride] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const branchReqSeqRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    setError('');
    let cancelled = false;
    void Promise.all([
      api.listRepos(),
      api.getPublicConfig().catch(() => null),
    ])
      .then(([res, pubCfg]) => {
        if (cancelled) return;
        setRepos(res.repos);
        if (pubCfg?.defaultEngineMode) {
          setEngineMode(pubCfg.defaultEngineMode);
        }
        if (res.repos.length === 0) {
          setRepoId('');
          return;
        }
        const currentExists = res.repos.some((r) => r.id === repoId);
        if (!repoId || !currentExists) {
          setRepoId(res.repos[0].id);
          setTargetBranch(res.repos[0].defaultTargetBranch || 'main');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载仓库列表失败');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const fetchBranches = async (id: string) => {
    if (!id) return;
    const seq = ++branchReqSeqRef.current;
    setLoadingBranches(true);
    setBranchError('');
    try {
      const res = await api.listRepoBranches(id);
      if (seq !== branchReqSeqRef.current) return;
      setBranches(res.branches);
      if (res.defaultTargetBranch) {
        setTargetBranch(res.defaultTargetBranch);
      }
    } catch (err) {
      if (seq !== branchReqSeqRef.current) return;
      setBranches([]);
      setBranchError(err instanceof Error ? err.message : '拉取远程分支失败');
    } finally {
      if (seq === branchReqSeqRef.current) {
        setLoadingBranches(false);
      }
    }
  };

  useEffect(() => {
    if (!open || !repoId) return;
    void fetchBranches(repoId);
  }, [open, repoId]);

  const filteredBranches = useMemo(() => {
    const q = branchSearch.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, branchSearch]);

  const handleSelectBranch = (branchName: string) => {
    if (!branchName) return;
    const existing = sourceBranchesText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!existing.includes(branchName)) {
      setSourceBranchesText([...existing, branchName].join('\n'));
    }
  };

  const parsedBranches = useMemo(
    () =>
      [
        ...new Set(
          sourceBranchesText
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ],
    [sourceBranchesText],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!repoId) {
      setError('请先选择仓库');
      return;
    }
    if (parsedBranches.length === 0) {
      setError('请至少填写或选择一个源分支');
      return;
    }
    if (!targetBranch.trim()) {
      setError('请填写目标分支');
      return;
    }

    setSubmitting(true);
    try {
      await api.createTasksBatch({
        repoId,
        sourceBranches: parsedBranches,
        targetBranch: targetBranch.trim(),
        mrDescription,
        engineMode,
        baseCommitOverride: baseCommitOverride.trim(),
      });
      setSourceBranchesText('');
      setMrDescription('');
      setBaseCommitOverride('');
      onCreated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建审核任务失败');
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-xl rounded-lg bg-white shadow-xl border border-slate-200 overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
          <h2 className="text-base font-semibold text-slate-900">新建审核任务</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="px-6 py-5 space-y-4 max-h-[82vh] overflow-y-auto">
          {error && (
            <div className="flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2.5 text-sm text-rose-700 border border-rose-200">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {repos.length === 0 ? (
            <div className="rounded-md bg-amber-50 border border-amber-200 p-4 text-sm text-amber-800">
              {isAdmin ? (
                <>
                  尚未配置任何 Git 仓库。请先前往{' '}
                  <Link to="/repos" onClick={onClose} className="font-semibold underline">
                    仓库管理
                  </Link>{' '}
                  添加 GitLab / Gitee 仓库与访问令牌。
                </>
              ) : (
                '尚未配置任何 Git 仓库，请联系管理员在「仓库管理」中添加仓库与访问令牌。'
              )}
            </div>
          ) : (
            <>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">仓库</label>
                <select
                  value={repoId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setRepoId(nextId);
                    const found = repos.find((r) => r.id === nextId);
                    if (found) setTargetBranch(found.defaultTargetBranch || 'main');
                  }}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                >
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.gitUrl})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-sm font-medium text-slate-700">
                    源分支（每行一个，可一次创建多个任务）
                  </label>
                  {parsedBranches.length > 0 && (
                    <span className="text-xs text-blue-600 font-medium">
                      已选 {parsedBranches.length} 个分支
                    </span>
                  )}
                </div>
                <textarea
                  rows={3}
                  value={sourceBranchesText}
                  onChange={(e) => setSourceBranchesText(e.target.value)}
                  placeholder={'feature/foo\nfix/bar'}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-mono text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />

                <div className="mt-2 grid grid-cols-12 gap-2 items-center">
                  <input
                    type="text"
                    value={branchSearch}
                    onChange={(e) => setBranchSearch(e.target.value)}
                    placeholder="搜索分支"
                    className="col-span-5 rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                  <select
                    value=""
                    onChange={(e) => handleSelectBranch(e.target.value)}
                    disabled={loadingBranches}
                    className="col-span-6 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-700 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 disabled:opacity-60"
                  >
                    <option value="">
                      {loadingBranches
                        ? '正在拉取远程分支...'
                        : `选择源分支 (${filteredBranches.length})`}
                    </option>
                    {filteredBranches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => void fetchBranches(repoId)}
                    disabled={loadingBranches}
                    title="刷新远程分支"
                    className="col-span-1 flex items-center justify-center rounded-md border border-slate-300 p-1.5 text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-4 h-4 ${loadingBranches ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                {branchError && (
                  <p className="mt-1.5 text-xs text-rose-600">
                    远程分支拉取失败：{branchError}（仍可手动输入分支名）
                  </p>
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">目标分支</label>
                <input
                  type="text"
                  list="target-branch-options"
                  value={targetBranch}
                  onChange={(e) => setTargetBranch(e.target.value)}
                  placeholder="main"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-mono text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
                <datalist id="target-branch-options">
                  {branches.map((b) => (
                    <option key={b.name} value={b.name} />
                  ))}
                </datalist>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  MR 说明（可选）
                </label>
                <textarea
                  rows={3}
                  value={mrDescription}
                  onChange={(e) => setMrDescription(e.target.value)}
                  placeholder="可填写本次改动背景、聚焦审核范围、已知约束或基线说明..."
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-800 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
                <p className="mt-1 text-xs text-slate-400">
                  审核前提取可识别的业务场景、适用环境和产品约定
                </p>
              </div>

              <div className="border-t border-slate-100 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-800 cursor-pointer"
                >
                  {showAdvanced ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                  高级选项（引擎模式 / 增量基线提交）
                </button>

                {showAdvanced && (
                  <div className="mt-3 space-y-3 rounded-md bg-slate-50 p-3 border border-slate-200/80">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        审查引擎模式
                      </label>
                      <select
                        value={engineMode}
                        onChange={(e) => setEngineMode(e.target.value as EngineMode)}
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
                      >
                        <option value="two_stage">
                          双阶段高精度（OCR 初审 + Agent 全仓核验去误报，推荐）
                        </option>
                        <option value="ocr_only">OCR 单阶段快速模式（跳过二阶段核验）</option>
                        <option value="agent_only">纯 Agent 深度审查模式（不调用 OCR CLI）</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        指定基线提交 SHA（可选，留空自动计算 merge-base）
                      </label>
                      <input
                        type="text"
                        value={baseCommitOverride}
                        onChange={(e) => setBaseCommitOverride(e.target.value)}
                        placeholder="如仅复审某提交之后的增量，可填入 commit hash"
                        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-mono"
                      />
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting || repos.length === 0}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
            >
              {submitting
                ? '提交中...'
                : parsedBranches.length > 1
                  ? `批量创建 ${parsedBranches.length} 个审核任务`
                  : '创建审核任务'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
