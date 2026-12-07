import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Plus,
  Search,
  Download,
  RotateCw,
  Trash2,
  XCircle,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import { IssueCountsGroup, StatusBadge, VerdictBadge } from '../components/Badges';
import { NewReviewModal } from '../components/NewReviewModal';
import { useAuth } from '../context/AuthContext';
import {
  api,
  formatDuration,
  formatShortTime,
  isRunningStatus,
  type TaskListItem,
} from '../lib/api';

export function TasksPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [verdictFilter, setVerdictFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());
  const [error, setError] = useState('');

  const loadTasks = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError('');
      try {
        const res = await api.listTasks({
          q: q.trim() || undefined,
          status: statusFilter,
          verdict: verdictFilter,
          page,
          pageSize,
        });
        setTasks(res.tasks);
        setTotal(res.total);
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载任务列表失败');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [q, statusFilter, verdictFilter, page],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadTasks();
    }, 200);
    return () => clearTimeout(timer);
  }, [loadTasks]);

  const hasRunning = tasks.some((t) => isRunningStatus(t.status));

  useEffect(() => {
    if (!hasRunning) return;
    const poll = setInterval(() => void loadTasks(true), 4000);
    const tick = setInterval(() => setNowTick(Date.now()), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [hasRunning, loadTasks]);

  const handleRerun = async (task: TaskListItem) => {
    try {
      await api.triggerNextRound(task.id, {});
      void loadTasks(true);
    } catch (err) {
      alert(err instanceof Error ? err.message : '发起复审失败');
    }
  };

  const handleCancel = async (task: TaskListItem) => {
    if (!task.latestRoundId) return;
    try {
      await api.cancelRound(task.id, task.latestRoundId);
      void loadTasks(true);
    } catch (err) {
      alert(err instanceof Error ? err.message : '取消失败');
    }
  };

  const handleDelete = async (task: TaskListItem) => {
    if (!confirm(`确定删除审核任务 ${task.repoName} (${task.sourceBranch}) 吗？`)) return;
    try {
      await api.deleteTask(task.id);
      void loadTasks(true);
    } catch (err) {
      alert(err instanceof Error ? err.message : '删除失败');
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-bold text-slate-900">审核任务</h1>
          <span className="text-xs text-slate-500">共 {total} 条</span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
              placeholder="搜索仓库 / 分支 / 说明"
              className="w-60 rounded-md border border-slate-300 bg-white pl-9 pr-3 py-1.5 text-sm placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 focus:border-blue-500 focus:outline-none"
          >
            <option value="all">全部状态</option>
            <option value="running">进行中</option>
            <option value="completed">已完成</option>
            <option value="failed">失败</option>
            <option value="cancelled">已取消</option>
          </select>

          <select
            value={verdictFilter}
            onChange={(e) => {
              setVerdictFilter(e.target.value);
              setPage(1);
            }}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 focus:border-blue-500 focus:outline-none"
          >
            <option value="all">全部结论</option>
            <option value="approve">建议合并</option>
            <option value="approve_with_changes">修改后合并</option>
            <option value="reject">不建议合并</option>
          </select>

          <button
            type="button"
            onClick={() => void loadTasks()}
            title="刷新列表"
            className="rounded-md border border-slate-300 bg-white p-1.5 text-slate-600 hover:bg-slate-50 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-1.5 text-sm font-medium text-white shadow-xs hover:bg-blue-700 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            新建审核
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-md bg-rose-50 border border-rose-200 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      <div className="rounded-lg bg-white border border-slate-200 shadow-2xs overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
              <th className="py-3 pl-5 pr-3 min-w-[340px]">仓库 / 分支</th>
              <th className="py-3 px-3 whitespace-nowrap">创建人</th>
              <th className="py-3 px-3 whitespace-nowrap">状态</th>
              <th className="py-3 px-3 whitespace-nowrap">结论</th>
              <th className="py-3 px-3 whitespace-nowrap">问题</th>
              <th className="py-3 px-3 text-center whitespace-nowrap">轮次</th>
              <th className="py-3 px-3 whitespace-nowrap">耗时</th>
              <th className="py-3 px-3 whitespace-nowrap">更新</th>
              <th className="py-3 pl-3 pr-5 text-right whitespace-nowrap">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-sm">
            {loading && tasks.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-12 text-center text-slate-400">
                  正在加载审核任务...
                </td>
              </tr>
            ) : tasks.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-14 text-center">
                  <p className="text-slate-500 mb-3">暂无符合条件的审核任务</p>
                  <button
                    type="button"
                    onClick={() => setModalOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-blue-700 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    发起第一次代码审核
                  </button>
                </td>
              </tr>
            ) : (
              tasks.map((task) => {
                const running = isRunningStatus(task.status);
                const liveMs =
                  running && task.latestStartedAt
                    ? Math.max(0, nowTick - new Date(task.latestStartedAt).getTime())
                    : task.latestDurationMs;

                return (
                  <tr key={task.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="py-3.5 pl-5 pr-3 align-top">
                      <Link
                        to={`/tasks/${task.id}`}
                        className="font-semibold text-blue-600 hover:text-blue-700 hover:underline block"
                      >
                        {task.repoName}
                      </Link>
                      <div className="mt-0.5 font-mono text-xs text-slate-700 break-all">
                        {task.sourceBranch} → {task.targetBranch}
                        {task.latestHeadSha ? (
                          <span className="text-slate-500 ml-1">
                            @{task.latestHeadSha.slice(0, 8)}
                          </span>
                        ) : null}
                      </div>
                      {task.mrDescription ? (
                        <p
                          className="mt-1 text-xs text-slate-500 line-clamp-1 max-w-md"
                          title={task.mrDescription}
                        >
                          {task.mrDescription}
                        </p>
                      ) : null}
                      {task.status === 'failed' && task.latestErrorMessage ? (
                        <p
                          className="mt-1 text-xs text-rose-600 line-clamp-1 max-w-md"
                          title={task.latestErrorMessage}
                        >
                          错误：{task.latestErrorMessage}
                        </p>
                      ) : null}
                    </td>

                    <td className="py-3.5 px-3 align-top text-slate-700 whitespace-nowrap">
                      {task.creatorUsername}
                    </td>

                    <td className="py-3.5 px-3 align-top whitespace-nowrap">
                      <StatusBadge status={task.status} />
                    </td>

                    <td className="py-3.5 px-3 align-top whitespace-nowrap">
                      {task.status === 'failed' || task.status === 'cancelled' ? (
                        task.latestVerdict && task.latestRoundNo > 1 ? (
                          <div className="space-y-0.5 opacity-60" title="上一成功轮次结论">
                            <VerdictBadge verdict={task.latestVerdict} />
                            <div className="text-[10px] text-slate-400">历史轮次</div>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">-</span>
                        )
                      ) : (
                        <VerdictBadge verdict={task.latestVerdict} />
                      )}
                    </td>

                    <td className="py-3.5 px-3 align-top">
                      <IssueCountsGroup counts={task.counts} />
                    </td>

                    <td className="py-3.5 px-3 align-top text-center tabular-nums text-slate-700">
                      {task.latestRoundNo}
                    </td>

                    <td className="py-3.5 px-3 align-top text-xs text-slate-600 whitespace-nowrap tabular-nums">
                      {liveMs > 0 ? formatDuration(liveMs) : running ? '排队中' : '-'}
                    </td>

                    <td className="py-3.5 px-3 align-top text-xs text-slate-500 whitespace-nowrap tabular-nums">
                      {formatShortTime(task.updatedAt)}
                    </td>

                    <td className="py-3.5 pl-3 pr-5 align-top text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <Link
                          to={`/tasks/${task.id}`}
                          title="查看审核报告"
                          className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-blue-600"
                        >
                          <ExternalLink className="w-4 h-4" />
                        </Link>
                        {task.status === 'completed' && task.latestRoundId && (
                          <a
                            href={`/api/tasks/${encodeURIComponent(task.id)}/rounds/${encodeURIComponent(task.latestRoundId)}/export`}
                            title="下载 Markdown 报告"
                            className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-emerald-600"
                          >
                            <Download className="w-4 h-4" />
                          </a>
                        )}
                        {running ? (
                          isAdmin ? (
                            <button
                              type="button"
                              onClick={() => void handleCancel(task)}
                              title="取消审查"
                              className="rounded p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                            >
                              <XCircle className="w-4 h-4" />
                            </button>
                          ) : null
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleRerun(task)}
                            title="发起新一轮复审"
                            className="rounded p-1.5 text-slate-500 hover:bg-blue-50 hover:text-blue-600 cursor-pointer"
                          >
                            <RotateCw className="w-4 h-4" />
                          </button>
                        )}
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => void handleDelete(task)}
                            title="删除任务"
                            className="rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>

        {totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-xs text-slate-500">
            <span>
              第 {page} / {totalPages} 页（共 {total} 条）
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
              >
                上一页
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
              >
                下一页
              </button>
            </div>
          </div>
        )}
      </div>

      <NewReviewModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        onCreated={() => void loadTasks()}
      />
    </div>
  );
}
