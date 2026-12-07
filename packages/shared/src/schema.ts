import { z } from 'zod';
import { SEVERITY_ORDER, type Severity, type SeverityCounts, type Verdict } from './types.js';

export const SeveritySchema = z.enum(['blocker', 'major', 'minor', 'info']);
export const VerdictSchema = z.enum(['approve', 'approve_with_changes', 'reject']);
export const EngineModeSchema = z.enum(['two_stage', 'ocr_only', 'agent_only']);
export const VerifierBackendSchema = z.enum(['builtin_agent', 'opencode_cli']);
export const OcrEffortSchema = z.enum(['low', 'medium', 'high']);
export const RepoPlatformSchema = z.enum(['gitlab', 'gitee', 'github', 'gitea', 'generic']);
export const TriageStatusSchema = z.enum(['open', 'fixed', 'wont_fix', 'false_positive']);

export const FindingItemSchema = z.object({
  ocr_ids: z.array(z.number().int().nonnegative()).default([]),
  valid: z.boolean(),
  severity: SeveritySchema,
  file: z.string().min(1),
  start_line: z.coerce.number().int().min(0).default(1),
  end_line: z.coerce.number().int().min(0).default(1),
  title: z.string().min(1),
  description: z.string().default(''),
  suggestion: z.string().default(''),
  suggested_code: z.string().optional().default(''),
  reason: z.string().optional().default(''),
});

export const VerifierJsonSchema = z.object({
  verdict: VerdictSchema,
  summary: z.string().min(1),
  items: z.array(FindingItemSchema).default([]),
});

export type VerifierJson = z.infer<typeof VerifierJsonSchema>;

/**
 * Normalize line numbers, sort valid items by severity, and enforce merge verdict guardrails.
 */
export function normalizeVerifierResult(raw: VerifierJson): {
  verdict: Verdict;
  summary: string;
  items: z.infer<typeof FindingItemSchema>[];
  counts: SeverityCounts;
} {
  const normalizedItems = raw.items.map((item) => {
    const start = Math.max(0, item.start_line || 0);
    const end = Math.max(start, item.end_line || start);
    return {
      ...item,
      start_line: start,
      end_line: end,
      suggested_code: item.suggested_code?.trim() || '',
      reason: item.reason?.trim() || '',
    };
  });

  // Sort valid items by severity (blocker -> major -> minor -> info), preserving relative order
  const validItems = normalizedItems
    .filter((i) => i.valid)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const invalidItems = normalizedItems.filter((i) => !i.valid);
  const items = [...validItems, ...invalidItems];

  const counts: SeverityCounts = { blocker: 0, major: 0, minor: 0, info: 0 };
  for (const item of validItems) {
    counts[item.severity as Severity] += 1;
  }

  // Verdict guardrail matching xbreview behavior
  let verdict: Verdict = raw.verdict;
  if (counts.blocker > 0) {
    verdict = 'reject';
  } else if (counts.major > 0 && verdict === 'approve') {
    verdict = 'approve_with_changes';
  }

  return {
    verdict,
    summary: raw.summary.trim(),
    items,
    counts,
  };
}
