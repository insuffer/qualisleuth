/**
 * src/quality/canonical.ts
 *
 * 确定性 JSON 序列化与 sha256 摘要：用于审批目标内容哈希与 Trace 链。
 */
import { createHash } from 'node:crypto';
import type { Hypothesis } from '../../shared/quality-contract';

export type HypothesisBindingFields = Pick<
  Hypothesis,
  | 'id'
  | 'caseId'
  | 'category'
  | 'statement'
  | 'supportingEvidenceIds'
  | 'refutingEvidenceIds'
  | 'missingEvidence'
  | 'verificationProbe'
  | 'supersedes'
>;

/**
 * 根因审批绑定的假设内容哈希：覆盖陈述、类别、支持 / 反驳证据、缺失证据与验证探针；
 * 不包含 status / confidence / note，因此“批准 → 人工确认”改变 status 不会破坏绑定，
 * 但修改证据关系或探针结果会使审批失效（必须重新审批）。
 */
export function hypothesisBindingHash(hypothesis: HypothesisBindingFields): string {
  return sha256Hex({
    id: hypothesis.id,
    caseId: hypothesis.caseId,
    category: hypothesis.category,
    statement: hypothesis.statement,
    supportingEvidenceIds: [...hypothesis.supportingEvidenceIds].sort(),
    refutingEvidenceIds: [...hypothesis.refutingEvidenceIds].sort(),
    missingEvidence: [...hypothesis.missingEvidence],
    verificationProbe: hypothesis.verificationProbe ?? null,
    supersedes: hypothesis.supersedes ?? null,
  });
}

export function canonicalStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item === undefined ? null : item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => typeof item !== 'undefined')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalStringify(item)}`).join(',')}}`;
  }
  return 'null';
}

/** 对字符串原文或对象（规范化 JSON）计算 sha256 hex。 */
export function sha256Hex(value: string | unknown): string {
  const payload = typeof value === 'string' ? value : canonicalStringify(value);
  return createHash('sha256').update(payload).digest('hex');
}
