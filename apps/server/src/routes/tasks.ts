import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  EngineModeSchema,
  TriageStatusSchema,
  buildReportFilename,
} from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { eventBus, type RoundLogEvent, type RoundStatusEvent } from '../services/event-bus.js';
import {
  RUNNING_STATUS_SQL,
  ReviewTaskError,
  createNextReviewRound,
  createReviewTasksBatch,
  parseClampedInt,
  safeParseJson,
} from '../services/review-tasks.js';
import type { ReviewWorkerPool } from '../services/worker.js';
import { createAuthGuards } from './auth-middleware.js';

const BatchCreateTasksSchema = z.object({
  repoId: z.string().min(1, '请选择仓库'),
  sourceBranches: z.array(z.string().min(1)).min(1, '请至少填写一个源分支').max(50),
  targetBranch: z.string().min(1, '请填写目标分支').max(200),
  mrDescription: z.string().max(10_000).optional().default(''),
  engineMode: EngineModeSchema.optional(),
  baseCommitOverride: z.string().max(120).optional().default(''),
});

const NextRoundSchema = z.object({
  mrDescription: z.string().max(10_000).optional(),
  engineMode: EngineModeSchema.optional(),
  baseCommitOverride: z.string().max(120).optional().default(''),
});

export function registerTaskRoutes(
  app: FastifyInstance,
  db: AppDb,
  config: ServerConfig,
  worker: ReviewWorkerPool,
): void {
  const { requireAuth, requireAdmin } = createAuthGuards(config, db);

  // List review tasks (supports search, status, verdict, repo filter, pagination)
  app.get('/api/tasks', { preHandler: requireAuth }, async (req) => {
    const query = req.query as {
      q?: string;
      status?: string;
      verdict?: string;
      repoId?: string;
      page?: string;
      pageSize?: string;
    };

    const page = parseClampedInt(query.page, 1, 1, 10_000);
    const pageSize = parseClampedInt(query.pageSize, 20, 10, 100);
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.q && query.q.trim()) {
      const like = `%${query.q.trim()}%`;
      conditions.push(
        '(r.name LIKE ? OR rt.source_branch LIKE ? OR rt.target_branch LIKE ? OR rt.mr_description LIKE ? OR rt.latest_head_sha LIKE ?)',
      );
      params.push(like, like, like, like, like);
    }

    if (query.status && query.status !== 'all') {
      if (query.status === 'running') {
        conditions.push(`rt.status IN ${RUNNING_STATUS_SQL}`);
      } else {
        conditions.push('rt.status = ?');
        params.push(query.status);
      }
    }

    if (query.verdict && query.verdict !== 'all') {
      conditions.push('rt.latest_verdict = ?');
      params.push(query.verdict);
    }

    if (query.repoId && query.repoId !== 'all') {
      conditions.push('rt.repo_id = ?');
      params.push(query.repoId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM review_tasks rt
         JOIN repositories r ON r.id = rt.repo_id
         ${whereClause}`,
      )
      .get(...params) as { total: number };

    const rows = db
      .prepare(
        `SELECT
           rt.*,
           r.name AS repo_name,
           r.platform AS repo_platform,
           r.git_url AS repo_url,
           u.username AS creator_username,
           u.display_name AS creator_display_name,
           lr.id AS latest_round_id,
           lr.started_at AS latest_started_at,
           lr.finished_at AS latest_finished_at,
           lr.error_message AS latest_error_message
         FROM review_tasks rt
         JOIN repositories r ON r.id = rt.repo_id
         JOIN users u ON u.id = rt.creator_id
         LEFT JOIN review_rounds lr
           ON lr.task_id = rt.id AND lr.round_no = rt.latest_round_no
         ${whereClause}
         ORDER BY rt.updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as Array<Record<string, unknown>>;

    return {
      total: totalRow.total,
      page,
      pageSize,
      tasks: rows.map((row) => ({
        id: row.id,
        repoId: row.repo_id,
        repoName: row.repo_name,
        repoPlatform: row.repo_platform,
        repoUrl: row.repo_url,
        creatorId: row.creator_id,
        creatorUsername: row.creator_username,
        creatorDisplayName: row.creator_display_name,
        sourceBranch: row.source_branch,
        targetBranch: row.target_branch,
        mrDescription: row.mr_description,
        engineMode: row.engine_mode,
        status: row.status,
        currentStage: row.current_stage,
        latestVerdict: row.latest_verdict,
        latestRoundNo: row.latest_round_no,
        latestRoundId: row.latest_round_id,
        latestHeadSha: row.latest_head_sha,
        counts: {
          blocker: row.blocker_count,
          major: row.major_count,
          minor: row.minor_count,
          info: row.info_count,
        },
        latestDurationMs: row.latest_duration_ms,
        latestStartedAt: row.latest_started_at,
        latestFinishedAt: row.latest_finished_at,
        latestErrorMessage: row.latest_error_message,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    };
  });

  // Batch create review tasks (one per source branch)
  app.post('/api/tasks/batch', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = BatchCreateTasksSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }

    const { repoId, sourceBranches, targetBranch, mrDescription, engineMode, baseCommitOverride } =
      parsed.data;
    const repo = db.prepare('SELECT id, name FROM repositories WHERE id = ?').get(repoId) as
      | { id: string; name: string }
      | undefined;
    if (!repo) {
      return reply.code(404).send({ error: '所选仓库不存在' });
    }

    try {
      const result = createReviewTasksBatch(db, config, {
        repoId: repo.id,
        repoName: repo.name,
        creatorId: req.authUser!.sub,
        sourceBranches,
        targetBranch,
        mrDescription,
        engineMode,
        baseCommitOverride,
      });

      worker.kick();
      return reply.code(201).send({
        createdCount: result.createdCount,
        tasks: result.tasks.map((t) => ({
          taskId: t.taskId,
          roundId: t.roundId,
          sourceBranch: t.sourceBranch,
        })),
      });
    } catch (err) {
      if (err instanceof ReviewTaskError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  // Get task detail with all rounds and selected round's findings & logs
  app.get('/api/tasks/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { round } = req.query as { round?: string };

    const taskRow = db
      .prepare(
        `SELECT
           rt.*,
           r.name AS repo_name,
           r.platform AS repo_platform,
           r.git_url AS repo_url,
           u.username AS creator_username,
           u.display_name AS creator_display_name
         FROM review_tasks rt
         JOIN repositories r ON r.id = rt.repo_id
         JOIN users u ON u.id = rt.creator_id
         WHERE rt.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;

    if (!taskRow) {
      return reply.code(404).send({ error: '审核任务不存在' });
    }

    const roundRows = db
      .prepare(`SELECT * FROM review_rounds WHERE task_id = ? ORDER BY round_no DESC`)
      .all(id) as Array<Record<string, unknown>>;

    const latestNo = Number(taskRow.latest_round_no || 1);
    const targetRoundNo = parseClampedInt(round, latestNo, 1, 10_000);
    const activeRoundRow =
      roundRows.find((r) => Number(r.round_no) === targetRoundNo) || roundRows[0];

    let findings: Array<Record<string, unknown>> = [];
    let logs: Array<Record<string, unknown>> = [];

    if (activeRoundRow) {
      findings = db
        .prepare(`SELECT * FROM review_findings WHERE round_id = ? ORDER BY sort_order ASC`)
        .all(String(activeRoundRow.id)) as Array<Record<string, unknown>>;

      logs = db
        .prepare(
          `SELECT id, ts, level, stage, message FROM round_logs WHERE round_id = ? ORDER BY id ASC`,
        )
        .all(String(activeRoundRow.id)) as Array<Record<string, unknown>>;
    }

    return {
      task: {
        id: taskRow.id,
        repoId: taskRow.repo_id,
        repoName: taskRow.repo_name,
        repoPlatform: taskRow.repo_platform,
        repoUrl: taskRow.repo_url,
        creatorUsername: taskRow.creator_username,
        creatorDisplayName: taskRow.creator_display_name,
        sourceBranch: taskRow.source_branch,
        targetBranch: taskRow.target_branch,
        mrDescription: taskRow.mr_description,
        engineMode: taskRow.engine_mode,
        status: taskRow.status,
        currentStage: taskRow.current_stage,
        latestVerdict: taskRow.latest_verdict,
        latestRoundNo: taskRow.latest_round_no,
        latestHeadSha: taskRow.latest_head_sha,
        counts: {
          blocker: taskRow.blocker_count,
          major: taskRow.major_count,
          minor: taskRow.minor_count,
          info: taskRow.info_count,
        },
        latestDurationMs: taskRow.latest_duration_ms,
        createdAt: taskRow.created_at,
        updatedAt: taskRow.updated_at,
      },
      rounds: roundRows.map((r) => ({
        id: r.id,
        roundNo: r.round_no,
        status: r.status,
        currentStage: r.current_stage,
        verdict: r.verdict,
        headSha: r.head_sha,
        mergeBaseSha: r.merge_base_sha,
        baseCommitOverride: r.base_commit_override,
        engineMode: r.engine_mode,
        durationMs: r.duration_ms,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        createdAt: r.created_at,
      })),
      activeRound: activeRoundRow
        ? {
            id: activeRoundRow.id,
            roundNo: activeRoundRow.round_no,
            status: activeRoundRow.status,
            currentStage: activeRoundRow.current_stage,
            verdict: activeRoundRow.verdict,
            headSha: activeRoundRow.head_sha,
            mergeBaseSha: activeRoundRow.merge_base_sha,
            baseCommitOverride: activeRoundRow.base_commit_override,
            mrDescription: activeRoundRow.mr_description,
            engineMode: activeRoundRow.engine_mode,
            diffStat: safeParseJson(String(activeRoundRow.diff_stat_json || '{}'), {}),
            extractedContext: activeRoundRow.extracted_context,
            summary: activeRoundRow.summary,
            detailedMarkdown: activeRoundRow.detailed_markdown,
            renderedMarkdown: activeRoundRow.rendered_markdown,
            tokenUsage: safeParseJson(String(activeRoundRow.token_usage_json || '{}'), {}),
            durationMs: activeRoundRow.duration_ms,
            errorMessage: activeRoundRow.error_message,
            startedAt: activeRoundRow.started_at,
            finishedAt: activeRoundRow.finished_at,
            createdAt: activeRoundRow.created_at,
            findings: findings.map((f) => ({
              id: f.id,
              ocr_ids: safeParseJson(String(f.ocr_ids_json || '[]'), []),
              valid: Boolean(f.valid),
              severity: f.severity,
              file: f.file_path,
              start_line: f.start_line,
              end_line: f.end_line,
              title: f.title,
              description: f.description,
              suggestion: f.suggestion,
              suggested_code: f.suggested_code,
              reason: f.fp_reason,
              triage_status: f.triage_status,
            })),
            logs,
          }
        : null,
    };
  });

  // Trigger a new review round (re-review or incremental review)
  app.post('/api/tasks/:id/rounds', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = NextRoundSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '参数无效' });
    }

    try {
      const { roundId, roundNo } = createNextReviewRound(db, {
        taskId: id,
        mrDescription: parsed.data.mrDescription,
        engineMode: parsed.data.engineMode,
        baseCommitOverride: parsed.data.baseCommitOverride,
      });
      worker.kick();
      return reply.code(201).send({ roundId, roundNo });
    } catch (err) {
      if (err instanceof ReviewTaskError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  // Cancel a running/queued round (admin only)
  app.post(
    '/api/tasks/:id/rounds/:roundId/cancel',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { id, roundId } = req.params as { id: string; roundId: string };
      const ownsRound = db
        .prepare('SELECT id FROM review_rounds WHERE id = ? AND task_id = ?')
        .get(roundId, id);
      if (!ownsRound) {
        return reply.code(404).send({ error: '审核轮次不存在' });
      }
      const cancelled = worker.cancelRound(roundId);
      if (!cancelled) {
        return reply.code(400).send({ error: '该轮次当前不可取消' });
      }
      return { ok: true };
    },
  );

  // Delete a task (admin only)
  app.delete('/api/tasks/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const exists = db.prepare('SELECT id FROM review_tasks WHERE id = ?').get(id);
    if (!exists) {
      return reply.code(404).send({ error: '任务不存在' });
    }
    await worker.cancelAndWaitForTask(id);
    db.prepare('DELETE FROM review_tasks WHERE id = ?').run(id);
    return { ok: true };
  });

  // Export exact reference-format Markdown report
  app.get(
    '/api/tasks/:id/rounds/:roundId/export',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { id, roundId } = req.params as { id: string; roundId: string };
      const row = db
        .prepare(
          `SELECT rr.rendered_markdown, rr.round_no, rt.source_branch, r.name AS repo_name
           FROM review_rounds rr
           JOIN review_tasks rt ON rt.id = rr.task_id
           JOIN repositories r ON r.id = rt.repo_id
           WHERE rr.id = ? AND rr.task_id = ?`,
        )
        .get(roundId, id) as
        | {
            rendered_markdown: string;
            round_no: number;
            source_branch: string;
            repo_name: string;
          }
        | undefined;

      if (!row || !row.rendered_markdown) {
        return reply.code(404).send({ error: '该轮次尚未生成可导出的审核报告' });
      }

      const filename = buildReportFilename(row.repo_name, row.source_branch, row.round_no);
      reply.header('Content-Type', 'text/markdown; charset=utf-8');
      reply.header(
        'Content-Disposition',
        `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );
      return reply.send(row.rendered_markdown);
    },
  );

  // Update finding triage status
  app.patch('/api/findings/:findingId/triage', { preHandler: requireAuth }, async (req, reply) => {
    const { findingId } = req.params as { findingId: string };
    const parsed = z.object({ triageStatus: TriageStatusSchema }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '无效的处理状态' });
    }
    const res = db
      .prepare('UPDATE review_findings SET triage_status = ? WHERE id = ?')
      .run(parsed.data.triageStatus, findingId);
    if (res.changes === 0) {
      return reply.code(404).send({ error: '问题条目不存在' });
    }
    return { ok: true, triageStatus: parsed.data.triageStatus };
  });

  // SSE stream for real-time round logs & stage transitions
  app.get(
    '/api/tasks/:id/rounds/:roundId/stream',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { id, roundId } = req.params as { id: string; roundId: string };
      const ownsRound = db
        .prepare('SELECT id FROM review_rounds WHERE id = ? AND task_id = ?')
        .get(roundId, id);
      if (!ownsRound) {
        return reply.code(404).send({ error: '审核轮次不存在' });
      }

      reply.hijack();
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      const sseHeaders: Record<string, string> = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      };
      if (origin && config.corsAllowedOrigins.includes(origin)) {
        sseHeaders['Access-Control-Allow-Origin'] = origin;
        sseHeaders['Access-Control-Allow-Credentials'] = 'true';
        sseHeaders.Vary = 'Origin';
      }
      reply.raw.writeHead(200, sseHeaders);

      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        eventBus.off(`round:${roundId}:log`, onLog);
        eventBus.off(`round:${roundId}:status`, onStatus);
      };

      const safeWrite = (chunk: string) => {
        if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
          cleanup();
          return;
        }
        try {
          reply.raw.write(chunk);
        } catch {
          cleanup();
        }
      };

      const sendEvent = (event: string, data: unknown) => {
        safeWrite(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const onLog = (ev: RoundLogEvent) => sendEvent('log', ev);
      const onStatus = (ev: RoundStatusEvent) => sendEvent('status', ev);

      eventBus.on(`round:${roundId}:log`, onLog);
      eventBus.on(`round:${roundId}:status`, onStatus);

      const heartbeat = setInterval(() => {
        safeWrite(': heartbeat\n\n');
      }, 15_000);

      req.raw.once('close', cleanup);
      reply.raw.once('error', cleanup);
      reply.raw.once('close', cleanup);
    },
  );
}
