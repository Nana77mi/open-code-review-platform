import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowLeft,
  Download,
  RotateCw,
  XCircle,
  Copy,
  Check,
  Terminal,
  FileText,
  AlertTriangle,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  SEVERITY_LABELS,
  formatLineRange,
  type EngineMode,
  type Severity,
  type TaskStatus,
  type TriageStatus,
} from '@review-platform/shared';
import { SeverityPill, StatusBadge, VerdictBadge } from '../components/Badges';
import { useAuth } from '../context/AuthContext';
import {
  api,
  formatDuration,
  formatShortTime,
  isRunningStatus,
  type RoundLogItem,
  type TaskDetailResponse,
} from '../lib/api';

const PIPELINE_STEPS: Array<{ key: TaskStatus; label: string }> = [
  { key: 'preparing', label: '拉取代码' },
  { key: 'extracting_context', label: '提取上下文' },
  { key: 'ocr_running', label: 'OCR 初审' },
  { key: 'verifying', label: 'Agent 核验' },
  { key: 'completed', label: '生成报告' },
];

const TRIAGE_LABELS: Record<TriageStatus, string> = {
  open: '待处理',
  fixed: '已修复',
  wont_fix: '暂不修复',
  false_positive: '标记误报',
};

export function TaskDetailPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<TaskDetailResponse | null>(null);
  const [selectedRoundNo, setSelectedRoundNo] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'findings' | 'fp' | 'detailed' | 'markdown' | 'logs'>('findings');
  const [severityFilter, setSeverityFilter] = useState<'all' | Severity>('all');
  const [liveLogs, setLiveLogs] = useState<RoundLogItem[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [rerunOpen, setRerunOpen] = useState(false);
  const [rerunMrDesc, setRerunMrDesc] = useState('');
  const [rerunMode, setRerunMode] = useState<EngineMode>('two_stage');
  const [rerunIncremental, setRerunIncremental] = useState(false);
  const [rerunBaseCommit, setRerunBaseCommit] = useState('');
  const [rerunSubmitting, setRerunSubmitting] = useState(false);
  const logsContainerRef = useRef<HTMLDivElement | null>(null);
  const logsEndRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);

  useEffect(() => {
    setSelectedRoundNo(undefined);
    setSeverityFilter('all');
    setLiveLogs([]);
    shouldAutoScrollRef.current = true;
  }, [id]);

  const loadDetail = useCallback(
    async (roundNo?: number, silent = false) => {
      if (!id) return;
      if (!silent) setLoading(true);
      setError('');
      try {
        const res = await api.getTaskDetail(id, roundNo);
        setData(res);
        if (res.activeRound) {
          setLiveLogs((res.activeRound.logs || []).slice(-2000));
          if (isRunningStatus(res.activeRound.status) && !silent) {
            setActiveTab('logs');
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载任务详情失败');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    void loadDetail(selectedRoundNo);
  }, [loadDetail, selectedRoundNo]);

  const activeRound = data?.activeRound || null;
  const activeRoundId = activeRound?.id;
  const activeRunning = activeRound ? isRunningStatus(activeRound.status) : false;

  // Subscribe to SSE live logs & stage transitions while running, with periodic polling fallback
  useEffect(() => {
    if (!id || !activeRoundId || !activeRunning) return;

    const es = new EventSource(
      `/api/tasks/${encodeURIComponent(id)}/rounds/${encodeURIComponent(activeRoundId)}/stream`,
      { withCredentials: true },
    );

    es.addEventListener('log', (ev) => {
      try {
        const item = JSON.parse((ev as MessageEvent).data) as RoundLogItem;
        setLiveLogs((prev) => {
          if (prev.some((x) => x.id === item.id)) return prev;
          const next = [...prev, item];
          return next.length > 2000 ? next.slice(-2000) : next;
        });
      } catch {
        // ignore parse error
      }
    });

    es.addEventListener('status', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as { status: TaskStatus };
        if (
          payload.status === 'completed' ||
          payload.status === 'failed' ||
          payload.status === 'cancelled'
        ) {
          void loadDetail(selectedRoundNo, true).then(() => {
            if (payload.status === 'completed') setActiveTab('findings');
          });
        } else {
          void loadDetail(selectedRoundNo, true);
        }
      } catch {
        // ignore
      }
    });

    es.onerror = () => {
      void loadDetail(selectedRoundNo, true);
    };

    // Safety fallback poll in case status transitioned before SSE attached or proxy dropped frames
    const fallbackPoll = setInterval(() => {
      void loadDetail(selectedRoundNo, true);
    }, 5000);

    return () => {
      clearInterval(fallbackPoll);
      es.close();
    };
  }, [id, activeRoundId, activeRunning, loadDetail, selectedRoundNo]);

  useEffect(() => {
    if (activeTab === 'logs' && shouldAutoScrollRef.current) {
      logsEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [liveLogs.length, activeTab]);

  const validFindings = useMemo(
    () => (activeRound?.findings || []).filter((f) => f.valid),
    [activeRound],
  );
  const fpFindings = useMemo(
    () => (activeRound?.findings || []).filter((f) => !f.valid),
    [activeRound],
  );
  const filteredFindings = useMemo(() => {
    if (severityFilter === 'all') return validFindings;
    return validFindings.filter((f) => f.severity === severityFilter);
  }, [validFindings, severityFilter]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleTriageChange = async (findingId: string, triageStatus: TriageStatus) => {
    try {
      await api.updateFindingTriage(findingId, triageStatus);
      setData((prev) => {
        if (!prev?.activeRound) return prev;
        return {
          ...prev,
          activeRound: {
            ...prev.activeRound,
            findings: prev.activeRound.findings.map((f) =>
              f.id === findingId ? { ...f, triage_status: triageStatus } : f,
            ),
          },
        };
      });
    } catch (err) {
      alert(err instanceof Error ? err.message : '更新状态失败');
    }
  };

  const openRerunModal = () => {
    if (!data) return;
    setRerunMrDesc(activeRound?.mrDescription || data.task.mrDescription || '');
    setRerunMode(activeRound?.engineMode || data.task.engineMode || 'two_stage');
    setRerunIncremental(false);
    setRerunBaseCommit(activeRound?.headSha || '');
    setRerunOpen(true);
  };

  const handleRerunSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id) return;
    setRerunSubmitting(true);
    try {
      const res = await api.triggerNextRound(id, {
        mrDescription: rerunMrDesc,
        engineMode: rerunMode,
        baseCommitOverride: rerunIncremental ? rerunBaseCommit.trim() : '',
      });
      setRerunOpen(false);
      setActiveTab('logs');
      shouldAutoScrollRef.current = true;
      if (selectedRoundNo === res.roundNo) {
        await loadDetail(res.roundNo);
      } else {
        setSelectedRoundNo(res.roundNo);
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : '发起复审失败');
    } finally {
      setRerunSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!id || !activeRound) return;
    try {
      await api.cancelRound(id, activeRound.id);
      void loadDetail(selectedRoundNo, true);
    } catch (err) {
      alert(err instanceof Error ? err.message : '取消失败');
    }
  };

  if (loading && !data) {
    return <div className="py-16 text-center text-slate-400">正在加载审核报告...</div>;
  }

  if (error || !data) {
    return (
      <div className="space-y-4">
        <Link to="/" className="inline-flex items-center gap-1 text-sm text-blue-600 hover:underline">
          <ArrowLeft className="w-4 h-4" /> 返回审核任务列表
        </Link>
        <div className="rounded-lg bg-rose-50 border border-rose-200 p-4 text-sm text-rose-700">
          {error || '未找到该审核任务'}
        </div>
      </div>
    );
  }

  const { task, rounds } = data;
  const activeStepIdx = activeRound
    ? PIPELINE_STEPS.findIndex((s) => s.key === activeRound.status)
    : -1;

  const counts = {
    blocker: validFindings.filter((f) => f.severity === 'blocker').length,
    major: validFindings.filter((f) => f.severity === 'major').length,
    minor: validFindings.filter((f) => f.severity === 'minor').length,
    info: validFindings.filter((f) => f.severity === 'info').length,
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link
            to="/"
            className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            返回列表
          </Link>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-lg font-bold text-slate-900">{task.repoName}</h1>
              <span className="font-mono text-sm text-slate-700 bg-slate-200/70 px-2 py-0.5 rounded">
                {task.sourceBranch} → {task.targetBranch}
              </span>
              {activeRound && <StatusBadge status={activeRound.status} />}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {rounds.length > 0 && (
            <select
              value={activeRound?.roundNo ?? task.latestRoundNo}
              onChange={(e) => setSelectedRoundNo(Number(e.target.value))}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-700"
            >
              {rounds.map((r) => (
                <option key={r.id} value={r.roundNo}>
                  第 {r.roundNo} 轮 ({formatShortTime(r.createdAt)})
                </option>
              ))}
            </select>
          )}

          {activeRound?.status === 'completed' && (
            <a
              href={`/api/tasks/${encodeURIComponent(task.id)}/rounds/${encodeURIComponent(activeRound.id)}/export`}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <Download className="w-4 h-4" />
              导出 Markdown
            </a>
          )}

          {activeRunning ? (
            isAdmin ? (
              <button
                type="button"
                onClick={() => void handleCancel()}
                className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-700 cursor-pointer"
              >
                <XCircle className="w-4 h-4" />
                取消本轮
              </button>
            ) : null
          ) : (
            <button
              type="button"
              onClick={openRerunModal}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
            >
              <RotateCw className="w-4 h-4" />
              发起新一轮复审
            </button>
          )}
        </div>
      </div>

      {/* Overview summary card */}
      {activeRound && (
        <div className="rounded-lg bg-white border border-slate-200 p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5 text-xs text-slate-600">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                <span>
                  提交：
                  <code className="font-mono text-slate-800 bg-slate-100 px-1.5 py-0.5 rounded">
                    {activeRound.headSha ? activeRound.headSha.slice(0, 10) : '-'}
                  </code>
                  {activeRound.mergeBaseSha && (
                    <span className="ml-1.5 text-slate-500">
                      （merge-base{' '}
                      <code className="font-mono text-slate-700">
                        {activeRound.mergeBaseSha.slice(0, 10)}
                      </code>
                      ）
                    </span>
                  )}
                </span>
                <span>发起人：{task.creatorUsername}</span>
                <span>第 {activeRound.roundNo} 轮</span>
                <span>耗时：{activeRound.durationMs ? formatDuration(activeRound.durationMs) : '-'}</span>
                {activeRound.tokenUsage?.totalTokens ? (
                  <span>Tokens：{activeRound.tokenUsage.totalTokens.toLocaleString()}</span>
                ) : null}
              </div>

              {activeRound.diffStat?.shortStat && (
                <div>
                  变更：
                  <span className="font-mono text-slate-700">{activeRound.diffStat.shortStat}</span>
                  {activeRound.diffStat.commitsCount !== undefined && (
                    <span>，{activeRound.diffStat.commitsCount} 个提交</span>
                  )}
                </div>
              )}

              {activeRound.mrDescription && (
                <div className="text-slate-500">MR 说明：{activeRound.mrDescription}</div>
              )}
            </div>

            <div className="flex items-center gap-3">
              <VerdictBadge verdict={activeRound.verdict} size="lg" />
            </div>
          </div>

          {/* Pipeline stepper when running */}
          {activeRunning && (
            <div className="pt-2 border-t border-slate-100">
              <div className="flex items-center gap-2 overflow-x-auto pb-1">
                {PIPELINE_STEPS.map((step, idx) => {
                  const isDone = activeStepIdx > idx;
                  const isCurrent = activeStepIdx === idx;
                  return (
                    <div key={step.key} className="flex items-center gap-2 shrink-0">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${
                          isCurrent
                            ? 'bg-blue-600 text-white'
                            : isDone
                              ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                              : 'bg-slate-100 text-slate-400'
                        }`}
                      >
                        {idx + 1}. {step.label}
                      </span>
                      {idx < PIPELINE_STEPS.length - 1 && (
                        <span className="text-slate-300">→</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {activeRound.status === 'failed' && activeRound.errorMessage && (
            <div className="rounded-md bg-rose-50 border border-rose-200 px-3.5 py-2.5 text-sm text-rose-700">
              <strong>失败原因：</strong>
              {activeRound.errorMessage}
            </div>
          )}

          {activeRound.summary && (
            <div className="rounded-md bg-slate-50 border border-slate-200/80 px-4 py-3 text-sm text-slate-800 leading-relaxed">
              <span className="font-semibold text-slate-900 mr-1.5">总结：</span>
              {activeRound.summary}
            </div>
          )}
        </div>
      )}

      {/* Tabs */}
      {activeRound && (
        <div className="rounded-lg bg-white border border-slate-200 overflow-hidden">
          <div className="flex items-center gap-1 border-b border-slate-200 px-4 bg-slate-50/60 overflow-x-auto">
            {[
              {
                key: 'findings' as const,
                label: `问题列表 (${validFindings.length})`,
                icon: AlertTriangle,
              },
              {
                key: 'fp' as const,
                label: `疑似误报 (${fpFindings.length})`,
                icon: ShieldCheck,
              },
              {
                key: 'detailed' as const,
                label: '详细报告',
                icon: FileText,
              },
              {
                key: 'markdown' as const,
                label: '完整导出预览 (.md)',
                icon: FileText,
              },
              {
                key: 'logs' as const,
                label: `执行日志 (${liveLogs.length})`,
                icon: Terminal,
              },
            ].map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setActiveTab(tab.key)}
                  className={`flex items-center gap-1.5 px-3.5 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'border-blue-600 text-blue-600'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="p-5">
            {activeTab === 'findings' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  {(
                    [
                      ['all', `全部 (${validFindings.length})`],
                      ['blocker', `阻断 (${counts.blocker})`],
                      ['major', `严重 (${counts.major})`],
                      ['minor', `一般 (${counts.minor})`],
                      ['info', `提示 (${counts.info})`],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setSeverityFilter(key)}
                      className={`rounded-full px-3 py-1 text-xs font-medium cursor-pointer transition-colors ${
                        severityFilter === key
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {filteredFindings.length === 0 ? (
                  <div className="py-12 text-center text-sm text-slate-400">
                    {activeRunning ? '审查正在进行中，结果生成后将自动展示...' : '当前筛选下无有效问题'}
                  </div>
                ) : (
                  <div className="space-y-3.5">
                    {filteredFindings.map((item, index) => {
                      const loc = formatLineRange(item.file, item.start_line, item.end_line);
                      return (
                        <div
                          key={item.id}
                          className="rounded-lg border border-slate-200 bg-white p-4 space-y-2.5"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-mono text-slate-400">#{index + 1}</span>
                              <SeverityPill severity={item.severity} />
                              <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
                              {item.ocr_ids?.length > 0 && (
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-mono text-slate-500">
                                  OCR-{item.ocr_ids.join(', ')}
                                </span>
                              )}
                            </div>

                            <select
                              value={item.triage_status || 'open'}
                              onChange={(e) =>
                                void handleTriageChange(item.id, e.target.value as TriageStatus)
                              }
                              className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700"
                            >
                              {Object.entries(TRIAGE_LABELS).map(([k, v]) => (
                                <option key={k} value={k}>
                                  {v}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="flex items-center gap-2">
                            <code className="text-xs font-mono text-blue-700 bg-blue-50 px-2 py-0.5 rounded break-all">
                              {loc}
                            </code>
                            <button
                              type="button"
                              onClick={() => void copyText(item.id, loc)}
                              className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-700 cursor-pointer"
                            >
                              {copiedId === item.id ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                                  已复制
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" />
                                  复制路径
                                </>
                              )}
                            </button>
                          </div>

                          {item.description && (
                            <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-wrap">
                              {item.description}
                            </p>
                          )}

                          {item.suggestion && (
                            <div className="rounded-md bg-emerald-50/70 border border-emerald-200/70 px-3.5 py-2.5 text-sm text-emerald-950">
                              <span className="font-semibold">建议：</span>
                              {item.suggestion}
                            </div>
                          )}

                          {item.suggested_code && (
                            <pre className="rounded-md bg-slate-900 text-slate-100 p-3 text-xs font-mono overflow-x-auto leading-relaxed">
                              <code>{item.suggested_code}</code>
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {activeTab === 'fp' && (
              <div className="space-y-3">
                {fpFindings.length === 0 ? (
                  <div className="py-12 text-center text-sm text-slate-400">
                    本轮未判定出误报意见
                  </div>
                ) : (
                  fpFindings.map((fp) => {
                    const loc = formatLineRange(fp.file, fp.start_line, fp.end_line);
                    return (
                      <div
                        key={fp.id}
                        className="rounded-lg border border-slate-200 bg-slate-50/60 p-4 space-y-1.5"
                      >
                        <div className="flex items-center gap-2 flex-wrap">
                          {fp.ocr_ids?.length > 0 && (
                            <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] font-mono text-slate-700">
                              OCR-{fp.ocr_ids.join(', ')}
                            </span>
                          )}
                          <span className="text-sm font-medium text-slate-800">{fp.title}</span>
                          <span className="text-xs text-slate-400">
                            （原分级：{SEVERITY_LABELS[fp.severity]}）
                          </span>
                        </div>
                        <code className="block text-xs font-mono text-slate-600">{loc}</code>
                        <p className="text-sm text-slate-700 leading-relaxed">
                          <span className="font-semibold text-slate-900">排除理由：</span>
                          {fp.reason || fp.description}
                        </p>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {activeTab === 'detailed' && (
              <div className="markdown-body">
                {activeRound.detailedMarkdown ? (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {activeRound.detailedMarkdown}
                  </ReactMarkdown>
                ) : (
                  <p className="text-sm text-slate-400 py-8 text-center">暂无详细报告内容</p>
                )}
              </div>
            )}

            {activeTab === 'markdown' && (
              <div className="space-y-3">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void copyText('full-md', activeRound.renderedMarkdown || '')}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    {copiedId === 'full-md' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                        已复制全文
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        复制 Markdown 原文
                      </>
                    )}
                  </button>
                </div>
                <pre className="rounded-lg bg-slate-950 text-slate-100 p-4 text-xs font-mono overflow-x-auto leading-relaxed max-h-[68vh]">
                  <code>{activeRound.renderedMarkdown || '尚未生成报告'}</code>
                </pre>
              </div>
            )}

            {activeTab === 'logs' && (
              <div
                ref={logsContainerRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  shouldAutoScrollRef.current =
                    el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                }}
                className="rounded-lg bg-slate-950 text-slate-200 p-4 font-mono text-xs space-y-1.5 max-h-[65vh] overflow-y-auto"
              >
                {liveLogs.length === 0 ? (
                  <div className="text-slate-500">等待任务日志输出...</div>
                ) : (
                  liveLogs.map((log) => (
                    <div key={log.id} className="flex gap-2.5 leading-relaxed">
                      <span className="text-slate-500 shrink-0">
                        {new Date(log.ts).toLocaleTimeString('zh-CN', { hour12: false })}
                      </span>
                      <span className="text-blue-400 shrink-0 w-24 truncate">[{log.stage}]</span>
                      <span
                        className={
                          log.level === 'error'
                            ? 'text-rose-400 break-all'
                            : log.level === 'warn'
                              ? 'text-amber-300 break-all'
                              : 'text-slate-200 break-all'
                        }
                      >
                        {log.message}
                      </span>
                    </div>
                  ))
                )}
                <div ref={logsEndRef} />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Next round re-review modal */}
      {rerunOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4">
          <div className="w-full max-w-lg rounded-lg bg-white shadow-xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
              <h2 className="text-base font-semibold text-slate-900">
                发起第 {task.latestRoundNo + 1} 轮复审
              </h2>
              <button
                type="button"
                onClick={() => setRerunOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={(e) => void handleRerunSubmit(e)} className="p-5 space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">引擎模式</label>
                <select
                  value={rerunMode}
                  onChange={(e) => setRerunMode(e.target.value as EngineMode)}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="two_stage">双阶段高精度（OCR 初审 + Agent 核验）</option>
                  <option value="ocr_only">OCR 单阶段快速模式</option>
                  <option value="agent_only">纯 Agent 深度审查模式</option>
                </select>
              </div>

              <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={rerunIncremental}
                  onChange={(e) => setRerunIncremental(e.target.checked)}
                  className="mt-1"
                />
                <span>仅复审增量提交（基于指定基线提交，而非整个目标分支 merge-base）</span>
              </label>

              {rerunIncremental && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    增量基线提交 SHA（默认填入上一轮提交）
                  </label>
                  <input
                    type="text"
                    value={rerunBaseCommit}
                    onChange={(e) => setRerunBaseCommit(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm font-mono"
                  />
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  本轮 MR / 复审说明（可选）
                </label>
                <textarea
                  rows={3}
                  value={rerunMrDesc}
                  onChange={(e) => setRerunMrDesc(e.target.value)}
                  placeholder="可说明本轮修复了上一轮的哪些问题..."
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRerunOpen(false)}
                  className="rounded-md border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={rerunSubmitting}
                  className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
                >
                  {rerunSubmitting ? '提交中...' : '开始复审'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
