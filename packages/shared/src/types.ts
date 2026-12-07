export type UserRole = 'admin' | 'member';

export type RepoPlatform = 'gitlab' | 'gitee' | 'github' | 'gitea' | 'generic';

export type AuthType = 'token' | 'none';

export type EngineMode = 'two_stage' | 'ocr_only' | 'agent_only';

export type VerifierBackend = 'builtin_agent' | 'opencode_cli';

export type OcrEffort = 'low' | 'medium' | 'high';

export type Verdict = 'approve' | 'approve_with_changes' | 'reject';

export type Severity = 'blocker' | 'major' | 'minor' | 'info';

export type TaskStatus =
  | 'queued'
  | 'preparing'
  | 'extracting_context'
  | 'ocr_running'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TriageStatus = 'open' | 'fixed' | 'wont_fix' | 'false_positive';

export const VERDICT_LABELS: Record<Verdict, string> = {
  approve: '建议合并',
  approve_with_changes: '修改后合并',
  reject: '不建议合并',
};

export const SEVERITY_LABELS: Record<Severity, string> = {
  blocker: '阻断',
  major: '严重',
  minor: '一般',
  info: '提示',
};

export const SEVERITY_ORDER: Record<Severity, number> = {
  blocker: 0,
  major: 1,
  minor: 2,
  info: 3,
};

export const STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  preparing: '拉取代码',
  extracting_context: '提取上下文',
  ocr_running: 'OCR 初审中',
  verifying: 'Agent 核验中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export const PLATFORM_LABELS: Record<RepoPlatform, string> = {
  gitlab: 'GitLab',
  gitee: 'Gitee',
  github: 'GitHub',
  gitea: 'Gitea',
  generic: '通用 Git',
};

export interface DiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
  commitsCount: number;
  shortStat: string;
}

export interface SeverityCounts {
  blocker: number;
  major: number;
  minor: number;
  info: number;
}

export interface ReviewFindingItem {
  id?: string;
  ocr_ids: number[];
  valid: boolean;
  severity: Severity;
  file: string;
  start_line: number;
  end_line: number;
  title: string;
  description: string;
  suggestion: string;
  suggested_code?: string;
  reason: string;
  triage_status?: TriageStatus;
}

export interface VerifierReportOutput {
  verdict: Verdict;
  summary: string;
  items: ReviewFindingItem[];
  detailed_markdown: string;
}

export interface LlmEndpointConfig {
  providerName: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSec: number;
  allowInsecureTls: boolean;
  extraHeadersJson?: string;
}

export interface SystemSettingsPayload {
  stage1: LlmEndpointConfig;
  stage2SameAsStage1: boolean;
  stage2: LlmEndpointConfig;
  defaultEngineMode: EngineMode;
  verifierBackend: VerifierBackend;
  ocrEffort: OcrEffort;
  ocrConcurrency: number;
  ocrTimeoutMin: number;
  maxWorkerConcurrency: number;
  enableContextExtraction: boolean;
  webhookType: 'none' | 'feishu' | 'dingtalk' | 'wecom';
  webhookUrl: string;
}
