import {
  SEVERITY_LABELS,
  STATUS_LABELS,
  VERDICT_LABELS,
  type Severity,
  type SeverityCounts,
  type TaskStatus,
  type Verdict,
} from '@review-platform/shared';
import { isRunningStatus } from '../lib/api';

export function StatusBadge({ status }: { status: TaskStatus }) {
  const label = STATUS_LABELS[status] || status;
  if (status === 'completed') {
    return (
      <span className="inline-flex items-center rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200">
        {label}
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex items-center rounded bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700 ring-1 ring-inset ring-rose-200">
        {label}
      </span>
    );
  }
  if (status === 'cancelled') {
    return (
      <span className="inline-flex items-center rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600 ring-1 ring-inset ring-slate-200">
        {label}
      </span>
    );
  }
  const running = isRunningStatus(status);
  return (
    <span className="inline-flex items-center gap-1.5 rounded bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 ring-1 ring-inset ring-blue-200">
      {running && (
        <span className="relative flex h-2 w-2">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-blue-400 opacity-75" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-blue-600" />
        </span>
      )}
      {label}
    </span>
  );
}

export function VerdictBadge({
  verdict,
  size = 'sm',
}: {
  verdict: Verdict | null;
  size?: 'sm' | 'lg';
}) {
  if (!verdict) {
    return <span className="text-xs text-slate-400">-</span>;
  }
  const label = VERDICT_LABELS[verdict];
  const sizeCls = size === 'lg' ? 'px-3 py-1 text-sm font-semibold' : 'px-2 py-0.5 text-xs font-medium';

  if (verdict === 'approve') {
    return (
      <span
        className={`inline-flex items-center rounded bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200 ${sizeCls}`}
      >
        {label}
      </span>
    );
  }
  if (verdict === 'approve_with_changes') {
    return (
      <span
        className={`inline-flex items-center rounded bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-200 ${sizeCls}`}
      >
        {label}
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center rounded bg-rose-50 text-rose-700 ring-1 ring-inset ring-rose-200 ${sizeCls}`}
    >
      {label}
    </span>
  );
}

export function SeverityPill({ severity }: { severity: Severity }) {
  const label = SEVERITY_LABELS[severity];
  const map: Record<Severity, string> = {
    blocker: 'bg-rose-100 text-rose-800 ring-rose-300',
    major: 'bg-orange-100 text-orange-800 ring-orange-300',
    minor: 'bg-amber-50 text-amber-800 ring-amber-200',
    info: 'bg-slate-100 text-slate-700 ring-slate-200',
  };
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-xs font-semibold ring-1 ring-inset ${map[severity]}`}
    >
      {label}
    </span>
  );
}

export function IssueCountsGroup({ counts }: { counts: SeverityCounts }) {
  const pill = (label: string, value: number, activeCls: string) => (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums ${
        value > 0 ? activeCls : 'bg-slate-50 text-slate-400'
      }`}
    >
      {label} {value}
    </span>
  );

  return (
    <div className="flex flex-wrap gap-1 max-w-[190px]">
      {pill('阻断', counts.blocker, 'bg-rose-50 text-rose-700 ring-1 ring-inset ring-rose-200')}
      {pill('严重', counts.major, 'bg-orange-50 text-orange-700 ring-1 ring-inset ring-orange-200')}
      {pill('一般', counts.minor, 'bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-200')}
      {pill('提示', counts.info, 'bg-slate-100 text-slate-600 ring-1 ring-inset ring-slate-200')}
    </div>
  );
}
