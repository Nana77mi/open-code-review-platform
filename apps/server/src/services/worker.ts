import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  renderReviewReportMarkdown,
  type EngineMode,
  type RepoPlatform,
  type TaskStatus,
} from '@review-platform/shared';
import type { ServerConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { decryptSecret } from '../utils/crypto.js';
import { extractReviewContext } from './context-extractor.js';
import { eventBus } from './event-bus.js';
import { cleanupWorktree, prepareReviewWorktree, type GitRepoAuth } from './git.js';
import { sendReviewNotification } from './notifier.js';
import { runAlibabaOcrStage } from './ocr-runner.js';
import { getDecryptedSettings } from './settings.js';
import { runStage2Verification, synthesizeOcrOnlyResult } from './verifier.js';

interface QueuedRoundRow {
  round_id: string;
  task_id: string;
  round_no: number;
  engine_mode: EngineMode;
  mr_description: string;
  base_commit_override: string;
  source_branch: string;
  target_branch: string;
  repo_id: string;
  repo_name: string;
  platform: RepoPlatform;
  git_url: string;
  auth_type: 'token' | 'none';
  auth_username: string;
  encrypted_token: string;
  ssl_verify: number;
  exclude_patterns: string;
  custom_guidelines: string;
  creator_username: string;
}

interface ActiveRunEntry {
  taskId: string;
  repoId: string;
  controller: AbortController;
  promise: Promise<void>;
}

export class ReviewWorkerPool {
  private activeRuns = new Map<string, ActiveRunEntry>();
  private pollingTimer: NodeJS.Timeout | null = null;
  private isDraining = false;
  private stopped = false;

  constructor(
    private readonly db: AppDb,
    private readonly config: ServerConfig,
  ) {}

  start(): void {
    this.stopped = false;
    this.recoverInterruptedRounds();
    this.kick();
    this.pollingTimer = setInterval(() => this.kick(), 3000);
    this.pollingTimer.unref();
  }

  async stop(timeoutMs = 10_000): Promise<void> {
    this.stopped = true;
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
    const pending: Promise<void>[] = [];
    for (const run of this.activeRuns.values()) {
      run.controller.abort();
      pending.push(run.promise);
    }
    if (pending.length > 0) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
      ]);
    }
    this.activeRuns.clear();
  }

  cancelRound(roundId: string): boolean {
    const active = this.activeRuns.get(roundId);
    if (active) {
      active.controller.abort();
      return true;
    }
    // If queued in DB, mark cancelled directly
    const row = this.db
      .prepare('SELECT id, task_id, status FROM review_rounds WHERE id = ?')
      .get(roundId) as { id: string; task_id: string; status: string } | undefined;

    if (row && row.status === 'queued') {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE review_rounds SET status = 'cancelled', current_stage = 'cancelled', finished_at = ? WHERE id = ?`,
        )
        .run(now, roundId);
      this.db
        .prepare(
          `UPDATE review_tasks SET status = 'cancelled', current_stage = 'cancelled', updated_at = ? WHERE id = ?`,
        )
        .run(now, row.task_id);
      eventBus.emitStatus({
        roundId,
        taskId: row.task_id,
        status: 'cancelled',
        currentStage: 'cancelled',
      });
      return true;
    }
    return false;
  }

  async cancelAndWaitForTask(taskId: string, timeoutMs = 5_000): Promise<void> {
    const rounds = this.db
      .prepare('SELECT id FROM review_rounds WHERE task_id = ?')
      .all(taskId) as Array<{ id: string }>;
    const waiting: Promise<void>[] = [];
    for (const r of rounds) {
      const active = this.activeRuns.get(r.id);
      if (active) {
        active.controller.abort();
        waiting.push(active.promise);
      } else {
        this.cancelRound(r.id);
      }
    }
    if (waiting.length > 0) {
      await Promise.race([
        Promise.allSettled(waiting),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
      ]);
    }
  }

  async cancelAndWaitForRepo(repoId: string, timeoutMs = 5_000): Promise<void> {
    const rounds = this.db
      .prepare(
        `SELECT rr.id FROM review_rounds rr
         JOIN review_tasks rt ON rt.id = rr.task_id
         WHERE rt.repo_id = ?`,
      )
      .all(repoId) as Array<{ id: string }>;
    const waiting: Promise<void>[] = [];
    for (const r of rounds) {
      const active = this.activeRuns.get(r.id);
      if (active) {
        active.controller.abort();
        waiting.push(active.promise);
      } else {
        this.cancelRound(r.id);
      }
    }
    if (waiting.length > 0) {
      await Promise.race([
        Promise.allSettled(waiting),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
      ]);
    }
  }

  kick(): void {
    if (this.isDraining || this.stopped) return;
    this.isDraining = true;
    try {
      const settings = getDecryptedSettings(this.db, this.config);
      const limit = Math.max(1, settings.maxWorkerConcurrency || this.config.maxWorkerConcurrency);
      while (this.activeRuns.size < limit && !this.stopped) {
        const next = this.claimNextQueuedRound();
        if (!next) break;
        const controller = new AbortController();
        const promise = this.executeRound(next, controller)
          .catch((err) => {
            console.error(`[worker] Unhandled error in round ${next.round_id}:`, err);
          })
          .finally(() => {
            this.activeRuns.delete(next.round_id);
            if (!this.stopped) {
              this.kick();
            }
          });
        this.activeRuns.set(next.round_id, {
          taskId: next.task_id,
          repoId: next.repo_id,
          controller,
          promise,
        });
      }
    } finally {
      this.isDraining = false;
    }
  }

  private recoverInterruptedRounds(): void {
    const now = new Date().toISOString();
    const stuck = this.db
      .prepare(
        `SELECT id, task_id FROM review_rounds
         WHERE status IN ('preparing', 'extracting_context', 'ocr_running', 'verifying')`,
      )
      .all() as Array<{ id: string; task_id: string }>;

    for (const row of stuck) {
      this.db
        .prepare(
          `UPDATE review_rounds
           SET status = 'failed', current_stage = 'failed', error_message = '服务重启导致审查中断，请点击重试', finished_at = ?
           WHERE id = ?`,
        )
        .run(now, row.id);
      this.db
        .prepare(
          `UPDATE review_tasks
           SET status = 'failed', current_stage = 'failed', updated_at = ?
           WHERE id = ?`,
        )
        .run(now, row.task_id);
    }

    // Sweep stale ephemeral worktrees and run dirs (which may hold OCR config from an abrupt SIGKILL)
    for (const dir of [this.config.worktreesDir, this.config.runsDir]) {
      try {
        if (!fs.existsSync(dir)) continue;
        for (const entry of fs.readdirSync(dir)) {
          fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
        }
      } catch {
        // best-effort cleanup
      }
    }
  }

  private claimNextQueuedRound(): QueuedRoundRow | null {
    const row = this.db
      .prepare(
        `SELECT
           rr.id AS round_id,
           rr.task_id,
           rr.round_no,
           rr.engine_mode,
           rr.mr_description,
           rr.base_commit_override,
           rt.source_branch,
           rt.target_branch,
           r.id AS repo_id,
           r.name AS repo_name,
           r.platform,
           r.git_url,
           r.auth_type,
           r.auth_username,
           r.encrypted_token,
           r.ssl_verify,
           r.exclude_patterns,
           r.custom_guidelines,
           u.username AS creator_username
         FROM review_rounds rr
         JOIN review_tasks rt ON rt.id = rr.task_id
         JOIN repositories r ON r.id = rt.repo_id
         JOIN users u ON u.id = rt.creator_id
         WHERE rr.status = 'queued'
         ORDER BY rr.created_at ASC
         LIMIT 1`,
      )
      .get() as QueuedRoundRow | undefined;

    if (!row) return null;

    const now = new Date().toISOString();
    const updated = this.db
      .prepare(
        `UPDATE review_rounds
         SET status = 'preparing', current_stage = 'preparing', started_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(now, row.round_id);

    if (updated.changes === 0) return null;

    this.db
      .prepare(
        `UPDATE review_tasks
         SET status = 'preparing', current_stage = 'preparing', updated_at = ?
         WHERE id = ?`,
      )
      .run(now, row.task_id);

    return row;
  }

  private roundExists(roundId: string): boolean {
    try {
      return Boolean(this.db.prepare('SELECT 1 FROM review_rounds WHERE id = ?').get(roundId));
    } catch {
      return false;
    }
  }

  private appendLog(
    roundId: string,
    taskId: string,
    stage: string,
    message: string,
    level: 'info' | 'warn' | 'error' = 'info',
  ): void {
    const ts = new Date().toISOString();
    try {
      const res = this.db
        .prepare(
          `INSERT INTO round_logs (round_id, ts, level, stage, message) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(roundId, ts, level, stage, message);

      eventBus.emitLog({
        id: Number(res.lastInsertRowid),
        roundId,
        taskId,
        ts,
        level,
        stage,
        message,
      });
    } catch {
      // Round/task may have been deleted or DB closed during graceful shutdown
    }
  }

  private updateStage(roundId: string, taskId: string, stage: TaskStatus): void {
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(`UPDATE review_rounds SET status = ?, current_stage = ? WHERE id = ?`)
        .run(stage, stage, roundId);
      this.db
        .prepare(`UPDATE review_tasks SET status = ?, current_stage = ?, updated_at = ? WHERE id = ?`)
        .run(stage, stage, now, taskId);
      eventBus.emitStatus({
        roundId,
        taskId,
        status: stage,
        currentStage: stage,
      });
    } catch {
      // Ignore if round/task was deleted mid-flight
    }
  }

  private async executeRound(job: QueuedRoundRow, controller: AbortController): Promise<void> {
    const startedMs = Date.now();
    const signal = controller.signal;
    const settings = getDecryptedSettings(this.db, this.config);

    let worktreePath = '';
    let bareRepoPath = '';

    try {
      this.appendLog(
        job.round_id,
        job.task_id,
        'preparing',
        `开始第 ${job.round_no} 轮审核：${job.repo_name} (${job.source_branch} -> ${job.target_branch})，模式=${job.engine_mode}`,
      );
      eventBus.emitStatus({
        roundId: job.round_id,
        taskId: job.task_id,
        status: 'preparing',
        currentStage: 'preparing',
      });

      const gitAuth: GitRepoAuth = {
        id: job.repo_id,
        name: job.repo_name,
        platform: job.platform,
        gitUrl: job.git_url,
        authType: job.auth_type,
        authUsername: job.auth_username,
        token: decryptSecret(job.encrypted_token, this.config.encryptionKey),
        sslVerify: Boolean(job.ssl_verify),
      };

      const prepared = await prepareReviewWorktree({
        config: this.config,
        auth: gitAuth,
        roundId: job.round_id,
        sourceBranch: job.source_branch,
        targetBranch: job.target_branch,
        baseCommitOverride: job.base_commit_override,
        signal,
        onLog: (msg) => this.appendLog(job.round_id, job.task_id, 'preparing', msg),
      });

      worktreePath = prepared.worktreePath;
      bareRepoPath = prepared.bareRepoPath;

      // Persist Git metadata immediately
      const fetchedAt = new Date().toISOString();
      this.db
        .prepare(`UPDATE repositories SET last_fetched_at = ?, updated_at = ? WHERE id = ?`)
        .run(fetchedAt, fetchedAt, job.repo_id);
      this.db
        .prepare(
          `UPDATE review_rounds
           SET head_sha = ?, merge_base_sha = ?, diff_stat_json = ?
           WHERE id = ?`,
        )
        .run(
          prepared.headSha,
          prepared.mergeBaseSha,
          JSON.stringify(prepared.diffStat),
          job.round_id,
        );
      this.db
        .prepare(`UPDATE review_tasks SET latest_head_sha = ?, updated_at = ? WHERE id = ?`)
        .run(prepared.headSha, fetchedAt, job.task_id);

      this.appendLog(
        job.round_id,
        job.task_id,
        'preparing',
        `代码准备完毕：${prepared.diffStat.shortStat}，共 ${prepared.diffStat.commitsCount} 个提交`,
      );

      // Check previous round summary for multi-round re-review context
      let previousRoundSummary = '';
      if (job.round_no > 1) {
        const prev = this.db
          .prepare(
            `SELECT summary FROM review_rounds WHERE task_id = ? AND round_no = ? AND status = 'completed'`,
          )
          .get(job.task_id, job.round_no - 1) as { summary?: string } | undefined;
        previousRoundSummary = prev?.summary || '';
      }

      // Optional pre-review context extraction
      let extractedContext = job.mr_description || '';
      const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

      if (settings.enableContextExtraction && prepared.changedFiles.length > 0) {
        this.updateStage(job.round_id, job.task_id, 'extracting_context');
        this.appendLog(
          job.round_id,
          job.task_id,
          'extracting_context',
          '正在提取业务场景、适用环境与产品约定...',
        );
        try {
          const ctxRes = await extractReviewContext({
            endpoint: settings.stage1,
            repoName: job.repo_name,
            sourceBranch: job.source_branch,
            targetBranch: job.target_branch,
            mrDescription: job.mr_description,
            customGuidelines: job.custom_guidelines,
            worktreePath,
            changedFiles: prepared.changedFiles,
            commitSummaries: prepared.commitSummaries,
            previousRoundSummary,
            signal,
          });
          extractedContext = ctxRes.contextMarkdown;
          totalUsage.promptTokens += ctxRes.usage.promptTokens;
          totalUsage.completionTokens += ctxRes.usage.completionTokens;
          totalUsage.totalTokens += ctxRes.usage.totalTokens;
          this.db
            .prepare(`UPDATE review_rounds SET extracted_context = ? WHERE id = ?`)
            .run(extractedContext, job.round_id);
          this.appendLog(job.round_id, job.task_id, 'extracting_context', '业务上下文提取完成');
        } catch (err) {
          this.appendLog(
            job.round_id,
            job.task_id,
            'extracting_context',
            `上下文提取失败，回退使用原始 MR 说明: ${err instanceof Error ? err.message : String(err)}`,
            'warn',
          );
        }
      }

      // Handle empty diff gracefully
      let finalResult;
      let rawOcrJsonText = '';

      if (prepared.changedFiles.length === 0) {
        this.appendLog(job.round_id, job.task_id, 'verifying', '两个分支之间无代码差异，直接通过');
        finalResult = synthesizeOcrOnlyResult({
          sourceBranch: job.source_branch,
          ocrFindings: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        });
        finalResult.summary = `分支 \`${job.source_branch}\` 相对 \`${job.target_branch}\` 无有效代码差异，无需修改。`;
      } else if (job.engine_mode === 'agent_only') {
        this.updateStage(job.round_id, job.task_id, 'verifying');
        this.appendLog(job.round_id, job.task_id, 'verifying', '启动 Agent 直接深度审查模式...');
        finalResult = await runStage2Verification({
          config: this.config,
          endpoint: settings.stage2,
          backend: settings.verifierBackend,
          roundId: job.round_id,
          repoName: job.repo_name,
          sourceBranch: job.source_branch,
          targetBranch: job.target_branch,
          headSha: prepared.headSha,
          mergeBaseSha: prepared.mergeBaseSha,
          diffStat: prepared.diffStat,
          changedFiles: prepared.changedFiles,
          commitSummaries: prepared.commitSummaries,
          mrDescription: job.mr_description,
          extractedContext,
          worktreePath,
          ocrFindings: [],
          mode: 'direct_agent',
          signal,
          onLog: (msg) => this.appendLog(job.round_id, job.task_id, 'verifying', msg),
        });
      } else {
        // Stage 1: Alibaba OpenCodeReview (ocr CLI)
        this.updateStage(job.round_id, job.task_id, 'ocr_running');
        const ocrResult = await runAlibabaOcrStage({
          config: this.config,
          endpoint: settings.stage1,
          roundId: job.round_id,
          worktreePath,
          mergeBaseSha: prepared.mergeBaseSha,
          headSha: prepared.headSha,
          contextMarkdown: extractedContext,
          excludePatterns: job.exclude_patterns,
          effort: settings.ocrEffort,
          concurrency: settings.ocrConcurrency,
          timeoutMin: settings.ocrTimeoutMin,
          signal,
          onLog: (msg) => this.appendLog(job.round_id, job.task_id, 'ocr_running', msg),
        });

        rawOcrJsonText = ocrResult.rawJsonText;
        totalUsage.promptTokens += ocrResult.tokenUsage.promptTokens;
        totalUsage.completionTokens += ocrResult.tokenUsage.completionTokens;
        totalUsage.totalTokens += ocrResult.tokenUsage.totalTokens;

        if (job.engine_mode === 'ocr_only') {
          finalResult = synthesizeOcrOnlyResult({
            sourceBranch: job.source_branch,
            ocrFindings: ocrResult.findings,
            // OCR usage was already accumulated into totalUsage above; pass zero stage-2 delta to avoid double-counting
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          });
        } else {
          // Stage 2: High-precision Verifier Agent
          this.updateStage(job.round_id, job.task_id, 'verifying');
          this.appendLog(
            job.round_id,
            job.task_id,
            'verifying',
            `启动 Stage 2 高精度逐条核验 (${settings.verifierBackend}, model=${settings.stage2.model})...`,
          );
          finalResult = await runStage2Verification({
            config: this.config,
            endpoint: settings.stage2,
            backend: settings.verifierBackend,
            roundId: job.round_id,
            repoName: job.repo_name,
            sourceBranch: job.source_branch,
            targetBranch: job.target_branch,
            headSha: prepared.headSha,
            mergeBaseSha: prepared.mergeBaseSha,
            diffStat: prepared.diffStat,
            changedFiles: prepared.changedFiles,
            commitSummaries: prepared.commitSummaries,
            mrDescription: job.mr_description,
            extractedContext,
            worktreePath,
            ocrFindings: ocrResult.findings,
            mode: 'verify_ocr',
            signal,
            onLog: (msg) => this.appendLog(job.round_id, job.task_id, 'verifying', msg),
          });
        }
      }

      totalUsage.promptTokens += finalResult.usage.promptTokens;
      totalUsage.completionTokens += finalResult.usage.completionTokens;
      totalUsage.totalTokens += finalResult.usage.totalTokens;

      const finishedAt = new Date();
      const durationMs = Date.now() - startedMs;

      const renderedMarkdown = renderReviewReportMarkdown({
        repoName: job.repo_name,
        sourceBranch: job.source_branch,
        targetBranch: job.target_branch,
        verdict: finalResult.verdict,
        headSha: prepared.headSha,
        mergeBaseSha: prepared.mergeBaseSha,
        diffStat: prepared.diffStat,
        counts: finalResult.counts,
        roundNo: job.round_no,
        generatedAt: finishedAt,
        summary: finalResult.summary,
        items: finalResult.items,
        detailedMarkdown: finalResult.detailedMarkdown,
      });

      // Persist results atomically
      const finishedIso = finishedAt.toISOString();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('DELETE FROM review_findings WHERE round_id = ?').run(job.round_id);
        const insertFinding = this.db.prepare(
          `INSERT INTO review_findings (
             id, round_id, sort_order, ocr_ids_json, valid, severity,
             file_path, start_line, end_line, title, description,
             suggestion, suggested_code, fp_reason, triage_status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        );

        finalResult.items.forEach((item, idx) => {
          insertFinding.run(
            crypto.randomUUID(),
            job.round_id,
            idx + 1,
            JSON.stringify(item.ocr_ids || []),
            item.valid ? 1 : 0,
            item.severity,
            item.file,
            item.start_line,
            item.end_line,
            item.title,
            item.description,
            item.suggestion,
            item.suggested_code || '',
            item.reason || '',
            finishedIso,
          );
        });

        this.db
          .prepare(
            `UPDATE review_rounds
             SET status = 'completed',
                 current_stage = 'completed',
                 verdict = ?,
                 summary = ?,
                 raw_ocr_json = ?,
                 detailed_markdown = ?,
                 rendered_markdown = ?,
                 token_usage_json = ?,
                 duration_ms = ?,
                 error_message = '',
                 finished_at = ?
             WHERE id = ?`,
          )
          .run(
            finalResult.verdict,
            finalResult.summary,
            rawOcrJsonText,
            finalResult.detailedMarkdown,
            renderedMarkdown,
            JSON.stringify(totalUsage),
            durationMs,
            finishedIso,
            job.round_id,
          );

        this.db
          .prepare(
            `UPDATE review_tasks
             SET status = 'completed',
                 current_stage = 'completed',
                 latest_verdict = ?,
                 latest_round_no = ?,
                 latest_head_sha = ?,
                 blocker_count = ?,
                 major_count = ?,
                 minor_count = ?,
                 info_count = ?,
                 latest_duration_ms = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            finalResult.verdict,
            job.round_no,
            prepared.headSha,
            finalResult.counts.blocker,
            finalResult.counts.major,
            finalResult.counts.minor,
            finalResult.counts.info,
            durationMs,
            finishedIso,
            job.task_id,
          );

        this.db.exec('COMMIT');
      } catch (txErr) {
        this.db.exec('ROLLBACK');
        throw txErr;
      }

      this.appendLog(
        job.round_id,
        job.task_id,
        'completed',
        `审核全部完成，耗时 ${Math.round(durationMs / 1000)} 秒`,
      );
      eventBus.emitStatus({
        roundId: job.round_id,
        taskId: job.task_id,
        status: 'completed',
        currentStage: 'completed',
        verdict: finalResult.verdict,
        durationMs,
      });

      await sendReviewNotification({
        webhookType: settings.webhookType,
        webhookUrl: settings.webhookUrl,
        repoName: job.repo_name,
        sourceBranch: job.source_branch,
        targetBranch: job.target_branch,
        roundNo: job.round_no,
        verdict: finalResult.verdict,
        counts: finalResult.counts,
        summary: finalResult.summary,
        creatorName: job.creator_username,
        durationSec: Math.round(durationMs / 1000),
        onWarn: (msg) => this.appendLog(job.round_id, job.task_id, 'completed', msg, 'warn'),
      });
    } catch (err) {
      const durationMs = Date.now() - startedMs;
      const now = new Date().toISOString();
      const isCancelled = signal.aborted;
      const finalStatus: TaskStatus = isCancelled ? 'cancelled' : 'failed';
      const errMsg = err instanceof Error ? err.message : String(err);

      // Skip DB state updates if task/round was deleted while this round was aborting
      if (this.roundExists(job.round_id)) {
        this.appendLog(
          job.round_id,
          job.task_id,
          finalStatus,
          isCancelled ? '任务已被用户取消' : `审核失败: ${errMsg}`,
          isCancelled ? 'warn' : 'error',
        );

        try {
          this.db
            .prepare(
              `UPDATE review_rounds
               SET status = ?, current_stage = ?, duration_ms = ?, error_message = ?, finished_at = ?
               WHERE id = ?`,
            )
            .run(finalStatus, finalStatus, durationMs, isCancelled ? '' : errMsg, now, job.round_id);

          this.db
            .prepare(
              `UPDATE review_tasks
               SET status = ?, current_stage = ?, latest_duration_ms = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(finalStatus, finalStatus, durationMs, now, job.task_id);
        } catch {
          // Ignore write errors if row was concurrently deleted or DB closed
        }
      }

      eventBus.emitStatus({
        roundId: job.round_id,
        taskId: job.task_id,
        status: finalStatus,
        currentStage: finalStatus,
        durationMs,
      });
    } finally {
      if (worktreePath && bareRepoPath) {
        await cleanupWorktree(bareRepoPath, worktreePath, job.repo_id).catch(() => {});
      }
    }
  }
}
