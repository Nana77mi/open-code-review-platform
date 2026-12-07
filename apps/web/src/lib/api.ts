import type {
  DiffStat,
  EngineMode,
  OcrEffort,
  RepoPlatform,
  ReviewFindingItem,
  SeverityCounts,
  TaskStatus,
  TriageStatus,
  UserRole,
  Verdict,
  VerifierBackend,
} from '@review-platform/shared';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
}

export interface ApiTokenMeta {
  id: string;
  name: string;
  prefix: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface RepoItem {
  id: string;
  name: string;
  platform: RepoPlatform;
  gitUrl: string;
  authType: 'token' | 'none';
  authUsername: string;
  hasToken: boolean;
  tokenMasked: string;
  sslVerify: boolean;
  defaultTargetBranch: string;
  excludePatterns: string;
  customGuidelines: string;
  lastFetchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteBranch {
  name: string;
  sha: string;
}

export interface TaskListItem {
  id: string;
  repoId: string;
  repoName: string;
  repoPlatform: RepoPlatform;
  repoUrl: string;
  creatorUsername: string;
  creatorDisplayName: string;
  sourceBranch: string;
  targetBranch: string;
  mrDescription: string;
  engineMode: EngineMode;
  status: TaskStatus;
  currentStage: TaskStatus;
  latestVerdict: Verdict | null;
  latestRoundNo: number;
  latestRoundId: string;
  latestHeadSha: string;
  counts: SeverityCounts;
  latestDurationMs: number;
  latestStartedAt: string | null;
  latestFinishedAt: string | null;
  latestErrorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface RoundSummary {
  id: string;
  roundNo: number;
  status: TaskStatus;
  currentStage: TaskStatus;
  verdict: Verdict | null;
  headSha: string;
  mergeBaseSha: string;
  baseCommitOverride: string;
  engineMode: EngineMode;
  durationMs: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface RoundLogItem {
  id: number;
  ts: string;
  level: 'info' | 'warn' | 'error';
  stage: string;
  message: string;
}

export interface ActiveRoundDetail extends RoundSummary {
  mrDescription: string;
  diffStat: Partial<DiffStat>;
  extractedContext: string;
  summary: string;
  detailedMarkdown: string;
  renderedMarkdown: string;
  tokenUsage: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  errorMessage: string;
  findings: Array<ReviewFindingItem & { id: string; triage_status: TriageStatus }>;
  logs: RoundLogItem[];
}

export interface TaskDetailResponse {
  task: Omit<TaskListItem, 'latestRoundId' | 'latestStartedAt' | 'latestFinishedAt' | 'latestErrorMessage'>;
  rounds: RoundSummary[];
  activeRound: ActiveRoundDetail | null;
}

export interface MaskedEndpointSettings {
  providerName: string;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  model: string;
  timeoutSec: number;
  allowInsecureTls: boolean;
  extraHeadersJson?: string;
}

export interface SettingsResponse {
  settings: {
    stage1: MaskedEndpointSettings;
    stage2SameAsStage1: boolean;
    stage2: MaskedEndpointSettings;
    defaultEngineMode: EngineMode;
    verifierBackend: VerifierBackend;
    ocrEffort: OcrEffort;
    ocrConcurrency: number;
    ocrTimeoutMin: number;
    maxWorkerConcurrency: number;
    enableContextExtraction: boolean;
    webhookType: 'none' | 'feishu' | 'dingtalk' | 'wecom';
    webhookUrl: string;
  };
  runtime: {
    git: { available: boolean; version: string };
    ocr: { available: boolean; version: string };
    opencode: { available: boolean; version: string };
    node: string;
    platform: string;
  };
}

class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // non-json response
  }

  if (!res.ok) {
    const message =
      (typeof data.error === 'string' && data.error) ||
      (typeof data.message === 'string' && data.message) ||
      `请求失败 (${res.status})`;
    throw new ApiError(message, res.status);
  }

  return data as T;
}

export const api = {
  // Auth
  login: (username: string, password: string) =>
    request<{ user: AuthUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  me: () => request<{ user: AuthUser }>('/api/auth/me'),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  // Personal API Tokens
  listTokens: () => request<{ tokens: ApiTokenMeta[] }>('/api/tokens'),
  createToken: (name: string, expiresInDays: number | null) =>
    request<{ token: string; meta: ApiTokenMeta }>('/api/tokens', {
      method: 'POST',
      body: JSON.stringify({ name, expiresInDays }),
    }),
  revokeToken: (id: string) =>
    request<{ ok: boolean }>(`/api/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Users (admin)
  listUsers: () =>
    request<{ users: Array<AuthUser & { createdAt: string }> }>('/api/users'),
  createUser: (payload: {
    username: string;
    displayName: string;
    password: string;
    role: UserRole;
  }) =>
    request<{ user: AuthUser }>('/api/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteUser: (id: string) =>
    request<{ ok: boolean }>(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Repos
  listRepos: () => request<{ repos: RepoItem[] }>('/api/repos'),
  createRepo: (payload: Record<string, unknown>) =>
    request<{ repo: RepoItem }>('/api/repos', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateRepo: (id: string, payload: Record<string, unknown>) =>
    request<{ repo: RepoItem }>(`/api/repos/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteRepo: (id: string) =>
    request<{ ok: boolean }>(`/api/repos/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testRepoConnection: (payload: Record<string, unknown>) =>
    request<{ ok: boolean; branchCount: number; sampleBranches: RemoteBranch[] }>(
      '/api/repos/test-connection',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  listRepoBranches: (repoId: string, q?: string) => {
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';
    return request<{
      repoId: string;
      defaultTargetBranch: string;
      total: number;
      branches: RemoteBranch[];
    }>(`/api/repos/${encodeURIComponent(repoId)}/branches${qs}`);
  },

  // Tasks
  listTasks: (params: {
    q?: string;
    status?: string;
    verdict?: string;
    repoId?: string;
    page?: number;
    pageSize?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.status && params.status !== 'all') sp.set('status', params.status);
    if (params.verdict && params.verdict !== 'all') sp.set('verdict', params.verdict);
    if (params.repoId && params.repoId !== 'all') sp.set('repoId', params.repoId);
    if (params.page) sp.set('page', String(params.page));
    if (params.pageSize) sp.set('pageSize', String(params.pageSize));
    const qs = sp.toString();
    return request<{ total: number; page: number; pageSize: number; tasks: TaskListItem[] }>(
      `/api/tasks${qs ? `?${qs}` : ''}`,
    );
  },
  createTasksBatch: (payload: {
    repoId: string;
    sourceBranches: string[];
    targetBranch: string;
    mrDescription: string;
    engineMode?: EngineMode;
    baseCommitOverride?: string;
  }) =>
    request<{
      createdCount: number;
      tasks: Array<{ taskId: string; roundId: string; sourceBranch: string }>;
    }>('/api/tasks/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getTaskDetail: (taskId: string, roundNo?: number) => {
    const qs = roundNo ? `?round=${roundNo}` : '';
    return request<TaskDetailResponse>(`/api/tasks/${encodeURIComponent(taskId)}${qs}`);
  },
  triggerNextRound: (
    taskId: string,
    payload: { mrDescription?: string; engineMode?: EngineMode; baseCommitOverride?: string },
  ) =>
    request<{ roundId: string; roundNo: number }>(
      `/api/tasks/${encodeURIComponent(taskId)}/rounds`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
  cancelRound: (taskId: string, roundId: string) =>
    request<{ ok: boolean }>(
      `/api/tasks/${encodeURIComponent(taskId)}/rounds/${encodeURIComponent(roundId)}/cancel`,
      { method: 'POST' },
    ),
  deleteTask: (taskId: string) =>
    request<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' }),
  updateFindingTriage: (findingId: string, triageStatus: TriageStatus) =>
    request<{ ok: boolean; triageStatus: TriageStatus }>(
      `/api/findings/${encodeURIComponent(findingId)}/triage`,
      {
        method: 'PATCH',
        body: JSON.stringify({ triageStatus }),
      },
    ),

  // Settings
  getPublicConfig: () => request<{ defaultEngineMode: EngineMode }>('/api/config/public'),
  getSettings: () => request<SettingsResponse>('/api/settings'),
  updateSettings: (payload: Record<string, unknown>) =>
    request<{ settings: SettingsResponse['settings'] }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testLlm: (payload: Record<string, unknown>) =>
    request<{ ok: boolean; latencyMs: number; reply?: string; error?: string }>(
      '/api/settings/test-llm',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),
};

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min === 0) return `${sec}秒`;
  return `${min}分${String(sec).padStart(2, '0')}秒`;
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function isRunningStatus(status: TaskStatus): boolean {
  return (
    status === 'queued' ||
    status === 'preparing' ||
    status === 'extracting_context' ||
    status === 'ocr_running' ||
    status === 'verifying'
  );
}
