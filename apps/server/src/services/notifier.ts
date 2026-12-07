import { VERDICT_LABELS, type SeverityCounts, type Verdict } from '@review-platform/shared';
import { fetch as undiciFetch } from 'undici';

export interface NotificationPayload {
  webhookType: 'none' | 'feishu' | 'dingtalk' | 'wecom';
  webhookUrl: string;
  repoName: string;
  sourceBranch: string;
  targetBranch: string;
  roundNo: number;
  verdict: Verdict;
  counts: SeverityCounts;
  summary: string;
  creatorName: string;
  durationSec: number;
}

export async function sendReviewNotification(payload: NotificationPayload): Promise<void> {
  if (payload.webhookType === 'none' || !payload.webhookUrl.trim()) {
    return;
  }

  const verdictLabel = VERDICT_LABELS[payload.verdict];
  const issueLine = `阻断 ${payload.counts.blocker} | 严重 ${payload.counts.major} | 一般 ${payload.counts.minor} | 提示 ${payload.counts.info}`;
  const durationText = `${Math.floor(payload.durationSec / 60)}分${payload.durationSec % 60}秒`;
  const textBody = [
    `[代码审核完成] ${payload.repoName}`,
    `分支：${payload.sourceBranch} -> ${payload.targetBranch}（第 ${payload.roundNo} 轮）`,
    `结论：${verdictLabel}`,
    `问题：${issueLine}`,
    `发起人：${payload.creatorName} | 耗时：${durationText}`,
    `总结：${payload.summary}`,
  ].join('\n');

  let body: Record<string, unknown>;
  if (payload.webhookType === 'feishu') {
    body = {
      msg_type: 'text',
      content: { text: textBody },
    };
  } else if (payload.webhookType === 'dingtalk') {
    body = {
      msgtype: 'text',
      text: { content: textBody },
    };
  } else {
    body = {
      msgtype: 'text',
      text: { content: textBody },
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    await undiciFetch(payload.webhookUrl.trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    // Notification failure should never fail a completed review
  } finally {
    clearTimeout(timer);
  }
}
