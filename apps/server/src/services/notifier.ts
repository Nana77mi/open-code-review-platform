import { VERDICT_LABELS, type SeverityCounts, type Verdict } from '@review-platform/shared';
import { fetch as undiciFetch } from 'undici';
import { validateHttpUrl } from '../utils/url.js';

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
  onWarn?: (msg: string) => void;
}

export async function sendReviewNotification(payload: NotificationPayload): Promise<void> {
  if (payload.webhookType === 'none' || !payload.webhookUrl.trim()) {
    return;
  }

  let safeUrl: string;
  try {
    safeUrl = validateHttpUrl(payload.webhookUrl, 'Webhook URL');
  } catch (err) {
    payload.onWarn?.(`Webhook URL 无效，跳过通知: ${err instanceof Error ? err.message : String(err)}`);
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

  const body: Record<string, unknown> =
    payload.webhookType === 'feishu'
      ? { msg_type: 'text', content: { text: textBody } }
      : { msgtype: 'text', text: { content: textBody } };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await undiciFetch(safeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const respText = (await res.text().catch(() => '')).slice(0, 200);
      const msg = `Webhook 通知返回 HTTP ${res.status}${respText ? `: ${respText}` : ''}`;
      payload.onWarn ? payload.onWarn(msg) : console.warn(`[notifier] ${msg}`);
    }
  } catch (err) {
    // Notification failure should never fail a completed review, but must remain diagnosable
    const msg = `Webhook 通知发送失败: ${err instanceof Error ? err.message : String(err)}`;
    payload.onWarn ? payload.onWarn(msg) : console.warn(`[notifier] ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}
