/**
 * src/quality/investigation/evidence-service.ts
 *
 * 证据规范化、编号、引用归属校验与撤回规则（纯函数）。
 * 所有写入 / 查询路径必须通过这里验证 Evidence 引用，防止跨案件引用、悬空引用和引用已撤回证据。
 */
import {
  evidenceDraftSchema,
  evidenceSchema,
  type CaseProjection,
  type Evidence,
  type EvidenceDraft,
  type EvidenceStatus,
} from '../../../shared/quality-contract';

export type EvidenceServiceErrorCode =
  | 'INVALID_EVIDENCE_DRAFT'
  | 'DUPLICATE_EVIDENCE_ID'
  | 'EVIDENCE_NOT_FOUND'
  | 'EVIDENCE_WITHDRAWN'
  | 'EVIDENCE_CASE_MISMATCH'
  | 'FACT_WITHOUT_EVIDENCE';

export class EvidenceServiceError extends Error {
  readonly code: EvidenceServiceErrorCode;
  readonly evidenceId?: string;

  constructor(code: EvidenceServiceErrorCode, message: string, evidenceId?: string) {
    super(message);
    this.name = 'EvidenceServiceError';
    this.code = code;
    this.evidenceId = evidenceId;
  }
}

/** 规范化并校验来自工具 / 人工验证的 Evidence 草稿。 */
export function normalizeEvidenceDraft(input: unknown): EvidenceDraft {
  const parsed = evidenceDraftSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new EvidenceServiceError('INVALID_EVIDENCE_DRAFT', `Evidence 草稿不合法：${detail}`);
  }
  return parsed.data;
}

/** 计算下一个案件内 Evidence 编号（考虑有效与已撤回证据，避免复用 ID）。 */
export function nextEvidenceId(projection: Pick<CaseProjection, 'evidence' | 'withdrawnEvidence'>): string {
  const ids = [
    ...Object.keys(projection.evidence),
    ...Object.keys(projection.withdrawnEvidence),
  ];
  let max = 0;
  for (const id of ids) {
    const match = /^EV-(\d+)$/.exec(id);
    if (match?.[1]) max = Math.max(max, Number(match[1]));
  }
  return `EV-${String(max + 1).padStart(3, '0')}`;
}

/**
 * 把 EvidenceDraft 变成可登记的 Evidence。
 * - 参考材料（reference-only）强制 observed，并补充限制说明，防止被当作根因证据；
 * - 未显式提供 status 时默认为 observed（只有显式验证过才可为 verified）。
 */
export function buildEvidenceRecord(caseId: string, id: string, draft: EvidenceDraft): Evidence {
  const normalized = normalizeEvidenceDraft(draft);
  const limitations = [...normalized.limitations];
  let status: EvidenceStatus = normalized.status ?? 'observed';

  if (normalized.trustLevel === 'reference-only') {
    status = 'observed';
    const note = '参考材料，仅作方向参考，不作为当前案件的直接根因证据';
    if (!limitations.includes(note)) limitations.push(note);
  }

  const candidate: Evidence = {
    id,
    caseId,
    kind: normalized.kind,
    claim: normalized.claim.trim(),
    ...(normalized.detail ? { detail: normalized.detail } : {}),
    ...(normalized.payloadPreview ? { payloadPreview: normalized.payloadPreview } : {}),
    provenance: normalized.provenance,
    status,
    limitations,
    ...(normalized.freshness ? { freshness: normalized.freshness } : {}),
    ...(normalized.trustLevel ? { trustLevel: normalized.trustLevel } : {}),
  };

  const parsed = evidenceSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new EvidenceServiceError(
      'INVALID_EVIDENCE_DRAFT',
      `生成的 Evidence ${id} 不合法：${parsed.error.issues[0]?.message ?? 'unknown'}`,
    );
  }
  return parsed.data;
}

/** 校验单个 Evidence 引用：必须属于当前案件、有效且未撤回。 */
export function assertEvidenceReference(
  projection: Pick<CaseProjection, 'id' | 'evidence' | 'withdrawnEvidence'>,
  evidenceId: string,
  contextLabel: string,
): Evidence {
  const active = projection.evidence[evidenceId];
  if (active) {
    if (active.caseId !== projection.id) {
      throw new EvidenceServiceError(
        'EVIDENCE_CASE_MISMATCH',
        `${contextLabel} 引用的证据 ${evidenceId} 属于案件 ${active.caseId}，不是 ${projection.id}。`,
        evidenceId,
      );
    }
    return active;
  }
  if (Object.prototype.hasOwnProperty.call(projection.withdrawnEvidence, evidenceId)) {
    throw new EvidenceServiceError(
      'EVIDENCE_WITHDRAWN',
      `${contextLabel} 引用的证据 ${evidenceId} 已撤回，不得用于推断。`,
      evidenceId,
    );
  }
  throw new EvidenceServiceError(
    'EVIDENCE_NOT_FOUND',
    `${contextLabel} 引用的证据 ${evidenceId} 不存在或不属于当前案件。`,
    evidenceId,
  );
}

export function assertEvidenceReferences(
  projection: Pick<CaseProjection, 'id' | 'evidence' | 'withdrawnEvidence'>,
  evidenceIds: string[],
  contextLabel: string,
  options: { allowEmpty?: boolean } = {},
): Evidence[] {
  if (evidenceIds.length === 0 && !options.allowEmpty) {
    throw new EvidenceServiceError(
      'FACT_WITHOUT_EVIDENCE',
      `${contextLabel} 必须至少绑定一条 Evidence。`,
    );
  }
  return evidenceIds.map((id) => assertEvidenceReference(projection, id, contextLabel));
}

/** 生成撤回后的证据副本（保留原内容与来源，追加撤回说明）。 */
export function buildWithdrawnEvidence(evidence: Evidence, reason: string): Evidence {
  return {
    ...evidence,
    status: 'withdrawn',
    limitations: [...evidence.limitations, `已撤回：${reason}`],
  };
}

/** 统计案件证据状态，便于在线观测“证据可追溯率 / 已撤回数”。 */
export function summarizeEvidence(projection: Pick<CaseProjection, 'evidence' | 'withdrawnEvidence'>): {
  activeCount: number;
  withdrawnCount: number;
  verifiedCount: number;
  observedCount: number;
  sourceSystems: string[];
} {
  const active = Object.values(projection.evidence);
  return {
    activeCount: active.length,
    withdrawnCount: Object.keys(projection.withdrawnEvidence).length,
    verifiedCount: active.filter((item) => item.status === 'verified').length,
    observedCount: active.filter((item) => item.status === 'observed').length,
    sourceSystems: Array.from(new Set(active.map((item) => item.provenance.system))).sort(),
  };
}
