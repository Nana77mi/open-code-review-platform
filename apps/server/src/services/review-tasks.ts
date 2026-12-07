import crypto from 'node:crypto';
import type { EngineMode, TaskStatus } from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { validateGitRef } from './git.js';
import { getDecryptedSettings } from './settings.js';

export const RUNNING_STATUSES: readonly TaskStatus[] = [
  'queued',
  'preparing',
  'extracting_context',
  'ocr_running',
  'verifying',
];

export const RUNNING_STATUS_SQL =
  "('queued', 'preparing', 'extracting_context', 'ocr_running', 'verifying')";

export function isTerminalStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseClampedInt(
  raw: string | number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export class ReviewTaskError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface CreatedTaskEntry {
  taskId: string;
  roundId: string;
  roundNo: number;
  repo: string;
  sourceBranch: string;
  targetBranch: string;
  status: TaskStatus;
  statusUrl: string;
  markdownUrl: string;
  webUrl: string;
}

export interface BatchCreateResult {
  deduplicated: boolean;
  createdCount: number;
  task?: CreatedTaskEntry;
  tasks: CreatedTaskEntry[];
}

export function createReviewTasksBatch(
  db: AppDb,
  config: ServerConfig,
  params: {
    repoId: string;
    repoName: string;
    creatorId: string;
    sourceBranches: string[];
    targetBranch: string;
    mrDescription: string;
    engineMode?: EngineMode;
    baseCommitOverride?: string;
    idempotencyKey?: string;
  },
): BatchCreateResult {
  const uniqueBranches = [
    ...new Set(params.sourceBranches.map((b) => b.trim()).filter(Boolean)),
  ];
  if (uniqueBranches.length === 0) {
    throw new ReviewTaskError('请至少提供一个非空源分支', 400);
  }

  let validatedBranches: string[];
  let validatedTarget: string;
  let validatedBaseCommit: string;
  try {
    validatedBranches = uniqueBranches.map((b) => validateGitRef(b, '源分支'));
    validatedTarget = validateGitRef(params.targetBranch, '目标分支');
    validatedBaseCommit = params.baseCommitOverride?.trim()
      ? validateGitRef(params.baseCommitOverride.trim(), '基线提交')
      : '';
  } catch (err) {
    throw new ReviewTaskError(err instanceof Error ? err.message : '分支参数无效', 400);
  }

  const settings = getDecryptedSettings(db, config);
  const engineMode: EngineMode = params.engineMode || settings.defaultEngineMode;
  const mrDescription = params.mrDescription.trim();
  const idempotencyHash = params.idempotencyKey
    ? crypto
        .createHash('sha256')
        .update(`${params.creatorId}:${params.idempotencyKey}`)
        .digest('hex')
    : null;

  const now = new Date().toISOString();
  const created: CreatedTaskEntry[] = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    if (idempotencyHash) {
      const existing = db
        .prepare('SELECT response_json FROM agent_idempotency WHERE key_hash = ?')
        .get(idempotencyHash) as { response_json: string } | undefined;
      if (existing) {
        db.exec('COMMIT');
        const cached = safeParseJson<Omit<BatchCreateResult, 'deduplicated'>>(
          existing.response_json,
          { createdCount: 0, tasks: [] },
        );
        return {
          ...cached,
          deduplicated: true,
        };
      }
    }

    const insertTask = db.prepare(
      `INSERT INTO review_tasks (
         id, repo_id, creator_id, source_branch, target_branch, mr_description,
         engine_mode, base_commit_override, status, current_stage, latest_round_no,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', 1, ?, ?)`,
    );
    const insertRound = db.prepare(
      `INSERT INTO review_rounds (
         id, task_id, round_no, status, current_stage, base_commit_override,
         mr_description, engine_mode, created_at
       ) VALUES (?, ?, 1, 'queued', 'queued', ?, ?, ?, ?)`,
    );

    for (const sourceBranch of validatedBranches) {
      const taskId = crypto.randomUUID();
      const roundId = crypto.randomUUID();
      insertTask.run(
        taskId,
        params.repoId,
        params.creatorId,
        sourceBranch,
        validatedTarget,
        mrDescription,
        engineMode,
        validatedBaseCommit,
        now,
        now,
      );
      insertRound.run(
        roundId,
        taskId,
        validatedBaseCommit,
        mrDescription,
        engineMode,
        now,
      );
      created.push({
        taskId,
        roundId,
        roundNo: 1,
        repo: params.repoName,
        sourceBranch,
        targetBranch: validatedTarget,
        status: 'queued',
        statusUrl: `/api/agent/v1/reviews/${taskId}`,
        markdownUrl: `/api/agent/v1/reviews/${taskId}/markdown`,
        webUrl: `/tasks/${taskId}`,
      });
    }

    const responseBody = {
      createdCount: created.length,
      task: created.length === 1 ? created[0] : undefined,
      tasks: created,
    };

    if (idempotencyHash) {
      db.prepare(
        `INSERT INTO agent_idempotency (key_hash, user_id, response_json, created_at)
         VALUES (?, ?, ?, ?)`,
      ).run(idempotencyHash, params.creatorId, JSON.stringify(responseBody), now);
    }

    db.exec('COMMIT');
    return {
      ...responseBody,
      deduplicated: false,
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure if transaction not active
    }
    throw err;
  }
}

export function createNextReviewRound(
  db: AppDb,
  params: {
    taskId: string;
    mrDescription?: string;
    engineMode?: EngineMode;
    baseCommitOverride?: string;
    incrementalFromPrevious?: boolean;
  },
): { roundId: string; roundNo: number; baseCommitOverride: string } {
  let explicitBaseCommit = '';
  if (params.baseCommitOverride?.trim()) {
    try {
      explicitBaseCommit = validateGitRef(params.baseCommitOverride.trim(), '基线提交');
    } catch (err) {
      throw new ReviewTaskError(err instanceof Error ? err.message : '基线提交无效', 400);
    }
  }

  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const task = db
      .prepare('SELECT * FROM review_tasks WHERE id = ?')
      .get(params.taskId) as Record<string, unknown> | undefined;
    if (!task) {
      throw new ReviewTaskError('审核任务不存在', 404);
    }

    const runningRound = db
      .prepare(
        `SELECT id FROM review_rounds
         WHERE task_id = ? AND status IN ${RUNNING_STATUS_SQL}
         LIMIT 1`,
      )
      .get(params.taskId);
    if (runningRound) {
      throw new ReviewTaskError('当前任务已有正在执行的轮次，请等待完成或先取消', 409);
    }

    const prevRoundNo = Number(task.latest_round_no || 0);
    let baseCommitOverride = explicitBaseCommit;
    if (!baseCommitOverride && params.incrementalFromPrevious && prevRoundNo > 0) {
      const prev = db
        .prepare('SELECT head_sha FROM review_rounds WHERE task_id = ? AND round_no = ?')
        .get(params.taskId, prevRoundNo) as { head_sha?: string } | undefined;
      if (prev?.head_sha) {
        baseCommitOverride = prev.head_sha;
      }
    }

    const nextRoundNo = prevRoundNo + 1;
    const roundId = crypto.randomUUID();
    const mrDescription =
      params.mrDescription !== undefined
        ? params.mrDescription.trim()
        : String(task.mr_description || '');
    const engineMode = (params.engineMode || task.engine_mode) as EngineMode;

    db.prepare(
      `INSERT INTO review_rounds (
         id, task_id, round_no, status, current_stage, base_commit_override,
         mr_description, engine_mode, created_at
       ) VALUES (?, ?, ?, 'queued', 'queued', ?, ?, ?, ?)`,
    ).run(roundId, params.taskId, nextRoundNo, baseCommitOverride, mrDescription, engineMode, now);

    db.prepare(
      `UPDATE review_tasks
       SET latest_round_no = ?, status = 'queued', current_stage = 'queued',
           mr_description = ?, engine_mode = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextRoundNo, mrDescription, engineMode, now, params.taskId);

    db.exec('COMMIT');
    return { roundId, roundNo: nextRoundNo, baseCommitOverride };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}
