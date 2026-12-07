import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  EngineModeSchema,
  STATUS_LABELS,
  VERDICT_LABELS,
  buildReportFilename,
  type EngineMode,
  type RepoPlatform,
  type TaskStatus,
  type Verdict,
} from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { eventBus, type RoundStatusEvent } from '../services/event-bus.js';
import { listRemoteBranches, type GitRepoAuth } from '../services/git.js';
import { getDecryptedSettings } from '../services/settings.js';
import type { ReviewWorkerPool } from '../services/worker.js';
import { decryptSecret } from '../utils/crypto.js';
import { createAuthGuards } from './auth-middleware.js';

interface RepoRecord {
  id: string;
  name: string;
  platform: RepoPlatform;
  git_url: string;
  auth_type: 'token' | 'none';
  auth_username: string;
  encrypted_token: string;
  ssl_verify: number;
  default_target_branch: string;
}

const AgentCreateReviewSchema = z
  .object({
    repo: z.string().min(1, '请提供 repo（仓库名称或 ID）'),
    sourceBranch: z.string().min(1).optional(),
    sourceBranches: z.array(z.string().min(1)).max(50).optional(),
    targetBranch: z.string().min(1).max(200).optional(),
    mrDescription: z.string().max(10_000).optional().default(''),
    engineMode: EngineModeSchema.optional(),
    baseCommitOverride: z.string().max(120).optional().default(''),
    idempotencyKey: z.string().min(4).max(128).optional(),
  })
  .refine((d) => Boolean(d.sourceBranch?.trim() || (d.sourceBranches && d.sourceBranches.length > 0)), {
    message: '请提供 sourceBranch 或 sourceBranches',
  });

const AgentNextRoundSchema = z.object({
  mrDescription: z.string().max(10_000).optional(),
  engineMode: EngineModeSchema.optional(),
  baseCommitOverride: z.string().max(120).optional().default(''),
  incrementalFromPrevious: z.boolean().optional().default(false),
});

function resolveRepo(db: AppDb, repoRef: string): RepoRecord | undefined {
  const trimmed = repoRef.trim();
  return db
    .prepare('SELECT * FROM repositories WHERE id = ? OR name = ? LIMIT 1')
    .get(trimmed, trimmed) as unknown as RepoRecord | undefined;
}

function isTerminalStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function waitForStatusChange(roundId: string, waitSeconds: number): Promise<void> {
  const ms = Math.min(55_000, Math.max(0, Math.floor(waitSeconds * 1000)));
  if (ms <= 0) return Promise.resolve();

  return new Promise((resolve) => {
    const onStatus = (_ev: RoundStatusEvent) => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const cleanup = () => {
      clearTimeout(timer);
      eventBus.off(`round:${roundId}:status`, onStatus);
    };
    eventBus.on(`round:${roundId}:status`, onStatus);
  });
}

export function registerAgentRoutes(
  app: FastifyInstance,
  db: AppDb,
  config: ServerConfig,
  worker: ReviewWorkerPool,
): void {
  const { requireAuth } = createAuthGuards(config, db);

  // Self-describing API manifest for LLM agents
  app.get('/api/agent/v1/schema', async () => ({
    name: 'CodeReview Platform Agent API',
    version: 'v1',
    auth: {
      headers: [
        'Authorization: Bearer crk_<your-personal-api-token>',
        'X-API-Key: crk_<your-personal-api-token>',
      ],
      note: 'Personal API tokens inherit the owning user role and create review tasks on behalf of that user.',
    },
    endpoints: [
      {
        method: 'GET',
        path: '/api/agent/v1/me',
        description: 'Verify token and inspect acting user identity & role',
      },
      {
        method: 'GET',
        path: '/api/agent/v1/repos',
        query: '?name=<optional substring>',
        description: 'List configured Git repositories (name, id, platform, defaultTargetBranch)',
      },
      {
        method: 'GET',
        path: '/api/agent/v1/repos/:repoRef/branches',
        query: '?q=<optional filter>',
        description: 'Fetch live remote branches. :repoRef accepts either repository name or UUID',
      },
      {
        method: 'POST',
        path: '/api/agent/v1/reviews',
        body: {
          repo: 'my-app (repo name or id)',
          sourceBranch: 'fix/my-branch (or sourceBranches: string[])',
          targetBranch: 'main (optional, defaults to repo defaultTargetBranch)',
          mrDescription: 'optional review background/scope',
          engineMode: 'two_stage | ocr_only | agent_only (optional)',
          baseCommitOverride: 'optional commit SHA for incremental review',
          idempotencyKey: 'optional unique string to deduplicate retries',
        },
        description: 'Create one or batch review tasks on behalf of the token owner',
      },
      {
        method: 'GET',
        path: '/api/agent/v1/reviews',
        query: '?repo=<name_or_id>&branch=<str>&status=<status>&verdict=<verdict>&mine=true&limit=20',
        description: 'List recent review tasks with compact status and verdict',
      },
      {
        method: 'GET',
        path: '/api/agent/v1/reviews/:taskId',
        query:
          '?round=<n>&waitSeconds=0..55&includeFindings=true&includeFalsePositives=false&includeMarkdown=false&includeLogs=15',
        description:
          'Poll task status and retrieve structured verdict, counts, summary, findings, and optional long-polling',
      },
      {
        method: 'GET',
        path: '/api/agent/v1/reviews/:taskId/markdown',
        query: '?round=<n>',
        description: 'Fetch full rendered Markdown report (text/markdown)',
      },
      {
        method: 'POST',
        path: '/api/agent/v1/reviews/:taskId/rounds',
        body: {
          mrDescription: 'optional notes about fixes applied',
          engineMode: 'two_stage | ocr_only | agent_only (optional)',
          incrementalFromPrevious: 'boolean (optional: review only commits since previous round HEAD)',
          baseCommitOverride: 'optional explicit base commit SHA',
        },
        description: 'Trigger next review round (r2, r3, ...) after pushing fixes',
      },
    ],
  }));

  app.get('/api/agent/v1/me', { preHandler: requireAuth }, async (req) => ({
    user: {
      id: req.authUser!.sub,
      username: req.authUser!.username,
      displayName: req.authUser!.displayName,
      role: req.authUser!.role,
    },
  }));

  app.get('/api/agent/v1/repos', { preHandler: requireAuth }, async (req) => {
    const { name } = req.query as { name?: string };
    const rows = db
      .prepare(
        `SELECT id, name, platform, git_url, default_target_branch, last_fetched_at
         FROM repositories ORDER BY name ASC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      platform: RepoPlatform;
      git_url: string;
      default_target_branch: string;
      last_fetched_at: string | null;
    }>;

    const filtered = name?.trim()
      ? rows.filter((r) => r.name.toLowerCase().includes(name.trim().toLowerCase()))
      : rows;

    return {
      repos: filtered.map((r) => ({
        id: r.id,
        name: r.name,
        platform: r.platform,
        gitUrl: r.git_url,
        defaultTargetBranch: r.default_target_branch,
        lastFetchedAt: r.last_fetched_at,
      })),
    };
  });

  app.get('/api/agent/v1/repos/:repoRef/branches', { preHandler: requireAuth }, async (req, reply) => {
    const { repoRef } = req.params as { repoRef: string };
    const { q } = req.query as { q?: string };
    const repo = resolveRepo(db, repoRef);
    if (!repo) {
      return reply.code(404).send({ error: `未找到仓库: ${repoRef}` });
    }

    const auth: GitRepoAuth = {
      id: repo.id,
      name: repo.name,
      platform: repo.platform,
      gitUrl: repo.git_url,
      authType: repo.auth_type,
      authUsername: repo.auth_username,
      token: decryptSecret(repo.encrypted_token, config.encryptionKey),
      sslVerify: Boolean(repo.ssl_verify),
    };

    try {
      const branches = await listRemoteBranches(auth, q);
      return {
        repo: repo.name,
        repoId: repo.id,
        defaultTargetBranch: repo.default_target_branch,
        total: branches.length,
        branches,
      };
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : '拉取远程分支失败',
      });
    }
  });

  app.post('/api/agent/v1/reviews', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = AgentCreateReviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '请求参数无效' });
    }

    const data = parsed.data;
    const repo = resolveRepo(db, data.repo);
    if (!repo) {
      return reply.code(404).send({ error: `未找到仓库: ${data.repo}` });
    }

    // Optional idempotency deduplication scoped per user
    const idempotencyHash = data.idempotencyKey
      ? crypto
          .createHash('sha256')
          .update(`${req.authUser!.sub}:${data.idempotencyKey}`)
          .digest('hex')
      : null;

    if (idempotencyHash) {
      const existing = db
        .prepare('SELECT response_json FROM agent_idempotency WHERE key_hash = ?')
        .get(idempotencyHash) as { response_json: string } | undefined;
      if (existing) {
        return reply.code(200).send({
          ...JSON.parse(existing.response_json),
          deduplicated: true,
        });
      }
    }

    const rawBranches = [
      ...(data.sourceBranch ? [data.sourceBranch] : []),
      ...(data.sourceBranches || []),
    ];
    const uniqueBranches = [...new Set(rawBranches.map((b) => b.trim()).filter(Boolean))];
    if (uniqueBranches.length === 0) {
      return reply.code(400).send({ error: '请至少提供一个非空源分支' });
    }

    const targetBranch = (data.targetBranch || repo.default_target_branch || 'main').trim();
    const settings = getDecryptedSettings(db, config);
    const engineMode: EngineMode = data.engineMode || settings.defaultEngineMode;
    const now = new Date().toISOString();
    const created: Array<{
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
    }> = [];

    db.exec('BEGIN IMMEDIATE');
    try {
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

      for (const sourceBranch of uniqueBranches) {
        const taskId = crypto.randomUUID();
        const roundId = crypto.randomUUID();
        insertTask.run(
          taskId,
          repo.id,
          req.authUser!.sub,
          sourceBranch,
          targetBranch,
          data.mrDescription.trim(),
          engineMode,
          data.baseCommitOverride.trim(),
          now,
          now,
        );
        insertRound.run(
          roundId,
          taskId,
          data.baseCommitOverride.trim(),
          data.mrDescription.trim(),
          engineMode,
          now,
        );
        created.push({
          taskId,
          roundId,
          roundNo: 1,
          repo: repo.name,
          sourceBranch,
          targetBranch,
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
        ).run(idempotencyHash, req.authUser!.sub, JSON.stringify(responseBody), now);
      }

      db.exec('COMMIT');
      worker.kick();
      return reply.code(201).send(responseBody);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  });

  app.get('/api/agent/v1/reviews', { preHandler: requireAuth }, async (req) => {
    const query = req.query as {
      repo?: string;
      branch?: string;
      status?: string;
      verdict?: string;
      mine?: string;
      limit?: string;
    };

    const limit = Math.min(50, Math.max(1, Number(query.limit || 20)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.repo?.trim()) {
      conditions.push('(r.id = ? OR r.name = ?)');
      params.push(query.repo.trim(), query.repo.trim());
    }
    if (query.branch?.trim()) {
      conditions.push('rt.source_branch LIKE ?');
      params.push(`%${query.branch.trim()}%`);
    }
    if (query.status && query.status !== 'all') {
      if (query.status === 'running') {
        conditions.push(
          "rt.status IN ('queued', 'preparing', 'extracting_context', 'ocr_running', 'verifying')",
        );
      } else {
        conditions.push('rt.status = ?');
        params.push(query.status);
      }
    }
    if (query.verdict && query.verdict !== 'all') {
      conditions.push('rt.latest_verdict = ?');
      params.push(query.verdict);
    }
    if (query.mine === 'true') {
      conditions.push('rt.creator_id = ?');
      params.push(req.authUser!.sub);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT rt.*, r.name AS repo_name, u.username AS creator_username
         FROM review_tasks rt
         JOIN repositories r ON r.id = rt.repo_id
         JOIN users u ON u.id = rt.creator_id
         ${where}
         ORDER BY rt.updated_at DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    return {
      count: rows.length,
      reviews: rows.map((row) => {
        const status = String(row.status) as TaskStatus;
        const verdict = (row.latest_verdict as Verdict | null) || null;
        return {
          taskId: row.id,
          repo: row.repo_name,
          sourceBranch: row.source_branch,
          targetBranch: row.target_branch,
          creator: row.creator_username,
          done: isTerminalStatus(status),
          canMerge: status === 'completed' && verdict === 'approve',
          status,
          stageLabel: STATUS_LABELS[status] || status,
          verdict,
          verdictLabel: verdict ? VERDICT_LABELS[verdict] : null,
          roundNo: row.latest_round_no,
          headSha: row.latest_head_sha,
          counts: {
            blocker: row.blocker_count,
            major: row.major_count,
            minor: row.minor_count,
            info: row.info_count,
          },
          durationSec: Math.round(Number(row.latest_duration_ms || 0) / 1000),
          updatedAt: row.updated_at,
          statusUrl: `/api/agent/v1/reviews/${row.id}`,
          markdownUrl: `/api/agent/v1/reviews/${row.id}/markdown`,
        };
      }),
    };
  });

  app.get('/api/agent/v1/reviews/:taskId', { preHandler: requireAuth }, async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const query = req.query as {
      round?: string;
      waitSeconds?: string;
      includeFindings?: string;
      includeFalsePositives?: string;
      includeMarkdown?: string;
      includeLogs?: string;
    };

    const loadSnapshot = () => {
      const taskRow = db
        .prepare(
          `SELECT rt.*, r.name AS repo_name, u.username AS creator_username
           FROM review_tasks rt
           JOIN repositories r ON r.id = rt.repo_id
           JOIN users u ON u.id = rt.creator_id
           WHERE rt.id = ?`,
        )
        .get(taskId) as Record<string, unknown> | undefined;
      if (!taskRow) return null;

      const targetRoundNo = query.round ? Number(query.round) : Number(taskRow.latest_round_no);
      const roundRow = db
        .prepare('SELECT * FROM review_rounds WHERE task_id = ? AND round_no = ?')
        .get(taskId, targetRoundNo) as Record<string, unknown> | undefined;
      if (!roundRow) return null;
      return { taskRow, roundRow };
    };

    let snap = loadSnapshot();
    if (!snap) {
      return reply.code(404).send({ error: '审核任务或指定轮次不存在' });
    }

    const waitSeconds = Math.min(55, Math.max(0, Number(query.waitSeconds || 0)));
    if (waitSeconds > 0 && !isTerminalStatus(String(snap.roundRow.status))) {
      await waitForStatusChange(String(snap.roundRow.id), waitSeconds);
      snap = loadSnapshot() || snap;
    }

    const { taskRow, roundRow } = snap;
    const status = String(roundRow.status) as TaskStatus;
    const verdict = (roundRow.verdict as Verdict | null) || null;
    const roundId = String(roundRow.id);

    const allFindings = db
      .prepare('SELECT * FROM review_findings WHERE round_id = ? ORDER BY sort_order ASC')
      .all(roundId) as Array<Record<string, unknown>>;

    const validFindings = allFindings.filter((f) => Boolean(f.valid));
    const fpFindings = allFindings.filter((f) => !f.valid);
    const counts = {
      blocker: validFindings.filter((f) => f.severity === 'blocker').length,
      major: validFindings.filter((f) => f.severity === 'major').length,
      minor: validFindings.filter((f) => f.severity === 'minor').length,
      info: validFindings.filter((f) => f.severity === 'info').length,
    };

    const includeFindings = query.includeFindings !== 'false';
    const includeFalsePositives = query.includeFalsePositives === 'true';
    const includeMarkdown = query.includeMarkdown === 'true';
    const logLimit = Math.min(100, Math.max(0, Number(query.includeLogs ?? 15)));

    const recentLogs =
      logLimit > 0
        ? (
            db
              .prepare(
                `SELECT ts, level, stage, message
                 FROM round_logs
                 WHERE round_id = ?
                 ORDER BY id DESC
                 LIMIT ?`,
              )
              .all(roundId, logLimit) as Array<Record<string, unknown>>
          ).reverse()
        : [];

    const elapsedMs =
      !isTerminalStatus(status) && roundRow.started_at
        ? Math.max(0, Date.now() - Date.parse(String(roundRow.started_at)))
        : Number(roundRow.duration_ms || 0);

    return {
      taskId: taskRow.id,
      roundId,
      roundNo: roundRow.round_no,
      repo: taskRow.repo_name,
      sourceBranch: taskRow.source_branch,
      targetBranch: taskRow.target_branch,
      creator: taskRow.creator_username,
      engineMode: roundRow.engine_mode,
      done: isTerminalStatus(status),
      canMerge: status === 'completed' && verdict === 'approve',
      status,
      stageLabel: STATUS_LABELS[status] || status,
      verdict,
      verdictLabel: verdict ? VERDICT_LABELS[verdict] : null,
      headSha: roundRow.head_sha,
      mergeBaseSha: roundRow.merge_base_sha,
      diffStat: safeParseJson(String(roundRow.diff_stat_json || '{}'), {}),
      counts,
      falsePositiveCount: fpFindings.length,
      durationSec: Math.round(elapsedMs / 1000),
      summary: roundRow.summary,
      errorMessage: roundRow.error_message || null,
      startedAt: roundRow.started_at,
      finishedAt: roundRow.finished_at,
      ...(includeFindings
        ? {
            findings: validFindings.map((f) => ({
              id: f.id,
              ocrIds: safeParseJson(String(f.ocr_ids_json || '[]'), []),
              severity: f.severity,
              file: f.file_path,
              startLine: f.start_line,
              endLine: f.end_line,
              title: f.title,
              description: f.description,
              suggestion: f.suggestion,
              suggestedCode: f.suggested_code || '',
              triageStatus: f.triage_status,
            })),
          }
        : {}),
      ...(includeFalsePositives
        ? {
            falsePositives: fpFindings.map((f) => ({
              ocrIds: safeParseJson(String(f.ocr_ids_json || '[]'), []),
              file: f.file_path,
              startLine: f.start_line,
              endLine: f.end_line,
              title: f.title,
              reason: f.fp_reason || f.description,
            })),
          }
        : {}),
      ...(includeMarkdown ? { markdown: roundRow.rendered_markdown } : {}),
      recentLogs,
      markdownUrl: `/api/agent/v1/reviews/${taskId}/markdown?round=${roundRow.round_no}`,
      webUrl: `/tasks/${taskId}`,
    };
  });

  app.get('/api/agent/v1/reviews/:taskId/markdown', { preHandler: requireAuth }, async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const { round } = req.query as { round?: string };

    const taskRow = db
      .prepare(
        `SELECT rt.latest_round_no, rt.source_branch, r.name AS repo_name
         FROM review_tasks rt
         JOIN repositories r ON r.id = rt.repo_id
         WHERE rt.id = ?`,
      )
      .get(taskId) as
      | { latest_round_no: number; source_branch: string; repo_name: string }
      | undefined;

    if (!taskRow) {
      return reply.code(404).send({ error: '审核任务不存在' });
    }

    const roundNo = round ? Number(round) : taskRow.latest_round_no;
    const roundRow = db
      .prepare('SELECT rendered_markdown, status FROM review_rounds WHERE task_id = ? AND round_no = ?')
      .get(taskId, roundNo) as { rendered_markdown: string; status: string } | undefined;

    if (!roundRow || !roundRow.rendered_markdown) {
      return reply.code(409).send({
        error: `第 ${roundNo} 轮尚未生成报告（当前状态: ${roundRow?.status || 'unknown'}）`,
      });
    }

    const filename = buildReportFilename(taskRow.repo_name, taskRow.source_branch, roundNo);
    reply.header('Content-Type', 'text/markdown; charset=utf-8');
    reply.header(
      'Content-Disposition',
      `inline; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    return reply.send(roundRow.rendered_markdown);
  });

  app.post('/api/agent/v1/reviews/:taskId/rounds', { preHandler: requireAuth }, async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const parsed = AgentNextRoundSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }

    const task = db
      .prepare('SELECT * FROM review_tasks WHERE id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    if (!task) {
      return reply.code(404).send({ error: '审核任务不存在' });
    }

    const runningRound = db
      .prepare(
        `SELECT id FROM review_rounds
         WHERE task_id = ? AND status IN ('queued', 'preparing', 'extracting_context', 'ocr_running', 'verifying')`,
      )
      .get(taskId);
    if (runningRound) {
      return reply.code(409).send({ error: '该任务已有正在执行的轮次，请等待完成' });
    }

    const prevRoundNo = Number(task.latest_round_no || 0);
    let baseCommitOverride = parsed.data.baseCommitOverride.trim();
    if (!baseCommitOverride && parsed.data.incrementalFromPrevious && prevRoundNo > 0) {
      const prev = db
        .prepare('SELECT head_sha FROM review_rounds WHERE task_id = ? AND round_no = ?')
        .get(taskId, prevRoundNo) as { head_sha?: string } | undefined;
      if (prev?.head_sha) {
        baseCommitOverride = prev.head_sha;
      }
    }

    const nextRoundNo = prevRoundNo + 1;
    const roundId = crypto.randomUUID();
    const now = new Date().toISOString();
    const mrDescription =
      parsed.data.mrDescription !== undefined
        ? parsed.data.mrDescription.trim()
        : String(task.mr_description || '');
    const engineMode = (parsed.data.engineMode || task.engine_mode) as EngineMode;

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO review_rounds (
           id, task_id, round_no, status, current_stage, base_commit_override,
           mr_description, engine_mode, created_at
         ) VALUES (?, ?, ?, 'queued', 'queued', ?, ?, ?, ?)`,
      ).run(roundId, taskId, nextRoundNo, baseCommitOverride, mrDescription, engineMode, now);

      db.prepare(
        `UPDATE review_tasks
         SET latest_round_no = ?, status = 'queued', current_stage = 'queued',
             mr_description = ?, engine_mode = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextRoundNo, mrDescription, engineMode, now, taskId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    worker.kick();
    return reply.code(201).send({
      taskId,
      roundId,
      roundNo: nextRoundNo,
      baseCommitOverride: baseCommitOverride || null,
      status: 'queued',
      statusUrl: `/api/agent/v1/reviews/${taskId}?round=${nextRoundNo}`,
      markdownUrl: `/api/agent/v1/reviews/${taskId}/markdown?round=${nextRoundNo}`,
    });
  });
}
