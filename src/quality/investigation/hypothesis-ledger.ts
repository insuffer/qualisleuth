/**
 * src/quality/investigation/hypothesis-ledger.ts
 *
 * 假设账本的纯函数操作：
 * - 新假设 / 修订使用新版本（不覆盖旧 ID）；
 * - 加证据与探针完成都返回新对象，不修改入参；
 * - 每次写入都校验 Evidence 归属、未撤回与支持 / 反驳互斥。
 */
import {
  hypothesisSchema,
  type CaseFact,
  type CaseProjection,
  type Hypothesis,
  type HypothesisCategory,
  type HypothesisStatus,
  type VerificationProbe,
} from '../../../shared/quality-contract';
import { EvidenceServiceError, assertEvidenceReference } from './evidence-service';

export type HypothesisLedgerErrorCode =
  | 'INVALID_HYPOTHESIS'
  | 'UNKNOWN_HYPOTHESIS'
  | 'DUPLICATE_HYPOTHESIS'
  | 'SELF_SUPERSEDES'
  | 'INVALID_EVIDENCE_RELATION'
  | 'PROBE_NOT_DEFINED';

export class HypothesisLedgerError extends Error {
  readonly code: HypothesisLedgerErrorCode;

  constructor(code: HypothesisLedgerErrorCode, message: string) {
    super(message);
    this.name = 'HypothesisLedgerError';
    this.code = code;
  }
}

type EvidenceLookup = Pick<CaseProjection, 'id' | 'evidence' | 'withdrawnEvidence'>;
type HypothesisLookup = Pick<CaseProjection, 'hypotheses'>;

function parseHypothesis(candidate: Hypothesis): Hypothesis {
  const parsed = hypothesisSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new HypothesisLedgerError(
      'INVALID_HYPOTHESIS',
      `假设不合法：${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  return parsed.data;
}

export function nextHypothesisId(hypotheses: Record<string, Hypothesis> | string[]): string {
  const ids = Array.isArray(hypotheses) ? hypotheses : Object.keys(hypotheses);
  let max = 0;
  for (const id of ids) {
    const match = /^H(\d+)$/.exec(id);
    if (match?.[1]) max = Math.max(max, Number(match[1]));
  }
  return `H${max + 1}`;
}

export function nextFactId(facts: Record<string, CaseFact> | string[]): string {
  const ids = Array.isArray(facts) ? facts : Object.keys(facts);
  let max = 0;
  for (const id of ids) {
    const match = /^F-(\d+)$/.exec(id);
    if (match?.[1]) max = Math.max(max, Number(match[1]));
  }
  return `F-${String(max + 1).padStart(2, '0')}`;
}

export interface NewHypothesisInput {
  category: HypothesisCategory;
  statement: string;
  supportingEvidenceIds?: string[];
  refutingEvidenceIds?: string[];
  missingEvidence?: string[];
  verificationProbe?: VerificationProbe;
  status?: HypothesisStatus;
  confidence?: number;
  note?: string;
  supersedes?: string;
}

function validateEvidenceRelations(
  evidenceLookup: EvidenceLookup,
  hypothesisId: string,
  statement: string,
  supportingEvidenceIds: string[],
  refutingEvidenceIds: string[],
): void {
  const label = `假设 ${hypothesisId}（${statement}）`;
  for (const id of supportingEvidenceIds) {
    assertEvidenceReference(evidenceLookup, id, `${label} 的支持证据`);
  }
  for (const id of refutingEvidenceIds) {
    assertEvidenceReference(evidenceLookup, id, `${label} 的反驳证据`);
  }
  const supporting = new Set(supportingEvidenceIds);
  const overlap = refutingEvidenceIds.filter((id) => supporting.has(id));
  if (overlap.length > 0) {
    throw new HypothesisLedgerError(
      'INVALID_EVIDENCE_RELATION',
      `${label} 不能把同一证据同时列为支持与反驳：${overlap.join(', ')}。`,
    );
  }
}

export function createHypothesis(
  projection: EvidenceLookup & HypothesisLookup,
  input: NewHypothesisInput,
): Hypothesis {
  const id = nextHypothesisId(projection.hypotheses);
  if (input.supersedes) {
    if (input.supersedes === id) {
      throw new HypothesisLedgerError('SELF_SUPERSEDES', `假设 ${id} 不能 supersedes 自身。`);
    }
    if (!Object.prototype.hasOwnProperty.call(projection.hypotheses, input.supersedes)) {
      throw new HypothesisLedgerError('UNKNOWN_HYPOTHESIS', `supersedes 指向不存在的假设 ${input.supersedes}。`);
    }
  }

  const supportingEvidenceIds = Array.from(new Set(input.supportingEvidenceIds ?? []));
  const refutingEvidenceIds = Array.from(new Set(input.refutingEvidenceIds ?? []));
  const statement = input.statement.trim();
  if (statement.length === 0) {
    throw new HypothesisLedgerError('INVALID_HYPOTHESIS', '假设陈述不能为空。');
  }

  validateEvidenceRelations(projection, id, statement, supportingEvidenceIds, refutingEvidenceIds);

  const candidate: Hypothesis = {
    id,
    caseId: projection.id,
    category: input.category,
    statement,
    supportingEvidenceIds,
    refutingEvidenceIds,
    missingEvidence: (input.missingEvidence ?? []).map((item) => item.trim()).filter(Boolean),
    ...(input.verificationProbe ? { verificationProbe: input.verificationProbe } : {}),
    status: input.status ?? 'open',
    ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {}),
    ...(input.note ? { note: input.note } : {}),
    ...(input.supersedes ? { supersedes: input.supersedes } : {}),
  };
  return parseHypothesis(candidate);
}

/** 修订假设：生成新版本 ID，并设置 supersedes；旧版本保留在账本中。 */
export function supersedeHypothesis(
  projection: EvidenceLookup & HypothesisLookup,
  previousId: string,
  input: Omit<NewHypothesisInput, 'supersedes'>,
): Hypothesis {
  const previous = projection.hypotheses[previousId];
  if (!previous) {
    throw new HypothesisLedgerError('UNKNOWN_HYPOTHESIS', `要修订的假设 ${previousId} 不存在。`);
  }
  return createHypothesis(projection, {
    ...input,
    supersedes: previousId,
    statement: input.statement.trim() || previous.statement,
  });
}

export function addSupportingEvidence(
  evidenceLookup: EvidenceLookup,
  hypothesis: Hypothesis,
  evidenceId: string,
): Hypothesis {
  assertEvidenceReference(evidenceLookup, evidenceId, `假设 ${hypothesis.id} 的支持证据`);
  if (hypothesis.refutingEvidenceIds.includes(evidenceId)) {
    throw new HypothesisLedgerError(
      'INVALID_EVIDENCE_RELATION',
      `证据 ${evidenceId} 已是假设 ${hypothesis.id} 的反驳证据。`,
    );
  }
  if (hypothesis.supportingEvidenceIds.includes(evidenceId)) return hypothesis;
  return parseHypothesis({
    ...hypothesis,
    supportingEvidenceIds: [...hypothesis.supportingEvidenceIds, evidenceId],
  });
}

export function addRefutingEvidence(
  evidenceLookup: EvidenceLookup,
  hypothesis: Hypothesis,
  evidenceId: string,
): Hypothesis {
  assertEvidenceReference(evidenceLookup, evidenceId, `假设 ${hypothesis.id} 的反驳证据`);
  if (hypothesis.supportingEvidenceIds.includes(evidenceId)) {
    throw new HypothesisLedgerError(
      'INVALID_EVIDENCE_RELATION',
      `证据 ${evidenceId} 已是假设 ${hypothesis.id} 的支持证据。`,
    );
  }
  if (hypothesis.refutingEvidenceIds.includes(evidenceId)) return hypothesis;
  return parseHypothesis({
    ...hypothesis,
    refutingEvidenceIds: [...hypothesis.refutingEvidenceIds, evidenceId],
  });
}

export function markProbeDone(hypothesis: Hypothesis, resultNote: string): Hypothesis {
  if (!hypothesis.verificationProbe) {
    throw new HypothesisLedgerError('PROBE_NOT_DEFINED', `假设 ${hypothesis.id} 没有定义验证探针。`);
  }
  return parseHypothesis({
    ...hypothesis,
    verificationProbe: {
      ...hypothesis.verificationProbe,
      status: 'done',
      resultNote: resultNote.trim() || '已完成',
    },
  });
}

export function withHypothesisStatus(
  hypothesis: Hypothesis,
  status: HypothesisStatus,
  options: { confidence?: number; note?: string; clearMissingEvidence?: boolean } = {},
): Hypothesis {
  return parseHypothesis({
    ...hypothesis,
    status,
    ...(typeof options.confidence === 'number' ? { confidence: options.confidence } : {}),
    ...(options.note ? { note: options.note } : {}),
    ...(options.clearMissingEvidence !== undefined
      ? { missingEvidence: options.clearMissingEvidence ? [] : hypothesis.missingEvidence }
      : {}),
  });
}

/** 校验 hypothesis 内全部 Evidence 引用（用于外部数据入场时）。 */
export function validateHypothesisEvidence(
  evidenceLookup: EvidenceLookup,
  hypothesis: Hypothesis,
): void {
  try {
    validateEvidenceRelations(
      evidenceLookup,
      hypothesis.id,
      hypothesis.statement,
      hypothesis.supportingEvidenceIds,
      hypothesis.refutingEvidenceIds,
    );
  } catch (error) {
    if (error instanceof EvidenceServiceError) {
      throw new HypothesisLedgerError('INVALID_EVIDENCE_RELATION', error.message);
    }
    throw error;
  }
}
