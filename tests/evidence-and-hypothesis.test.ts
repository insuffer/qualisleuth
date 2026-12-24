import { describe, expect, it } from 'vitest';
import {
  EvidenceServiceError,
  assertEvidenceReference,
  assertEvidenceReferences,
  buildEvidenceRecord,
  buildWithdrawnEvidence,
  nextEvidenceId,
  normalizeEvidenceDraft,
  summarizeEvidence,
} from '../src/quality/investigation/evidence-service';
import {
  addRefutingEvidence,
  addSupportingEvidence,
  createHypothesis,
  markProbeDone,
  nextFactId,
  nextHypothesisId,
  supersedeHypothesis,
  validateHypothesisEvidence,
  withHypothesisStatus,
} from '../src/quality/investigation/hypothesis-ledger';
import { createCaseProjection, sampleEvidenceDraft } from './helpers';

function projectionWithEvidence() {
  const base = createCaseProjection();
  const ev1 = buildEvidenceRecord('QE-2025-0318', 'EV-001', sampleEvidenceDraft({ claim: '批次查询返回 38 个批次' }));
  const ev2 = buildEvidenceRecord(
    'QE-2025-0318',
    'EV-002',
    sampleEvidenceDraft({ kind: 'spc', claim: '第 5 温区峰值 238.1°C', status: 'verified' }),
  );
  const withdrawn = buildWithdrawnEvidence(
    buildEvidenceRecord('QE-2025-0318', 'EV-003', sampleEvidenceDraft({ claim: '来源冲突记录' })),
    '来源口径冲突',
  );
  return {
    ...base,
    evidence: { 'EV-001': ev1, 'EV-002': ev2 },
    withdrawnEvidence: { 'EV-003': withdrawn },
  };
}

describe('evidence service', () => {
  it('normalizes a draft and rejects missing provenance fields', () => {
    expect(normalizeEvidenceDraft(sampleEvidenceDraft()).claim).toBe('按批次查询 72h 生产记录返回 38 个批次');
    expect(() =>
      normalizeEvidenceDraft({
        ...sampleEvidenceDraft(),
        provenance: { system: 'MES', sourceId: 'mes' },
      }),
    ).toThrowError(EvidenceServiceError);
  });

  it('allocates the next evidence id across active and withdrawn evidence', () => {
    const projection = projectionWithEvidence();
    expect(nextEvidenceId(projection)).toBe('EV-004');
    expect(nextEvidenceId({ evidence: {}, withdrawnEvidence: {} })).toBe('EV-001');
  });

  it('forces reference-only material to observed and appends a limitation', () => {
    const record = buildEvidenceRecord(
      'QE-2025-0318',
      'EV-001',
      sampleEvidenceDraft({ trustLevel: 'reference-only', status: 'verified', limitations: [] }),
    );
    expect(record.status).toBe('observed');
    expect(record.limitations.join(' ')).toContain('不作为当前案件的直接根因证据');
  });

  it('defaults unspecified draft status to observed, never verified', () => {
    const draft = normalizeEvidenceDraft(sampleEvidenceDraft());
    const withoutStatus = { ...draft, status: undefined };
    const record = buildEvidenceRecord('QE-2025-0318', 'EV-001', withoutStatus as typeof draft);
    expect(record.status).toBe('observed');
  });

  it('validates evidence references: active / unknown / withdrawn / wrong case', () => {
    const projection = projectionWithEvidence();
    expect(assertEvidenceReference(projection, 'EV-001', 'test').claim).toContain('38 个批次');

    expect(() => assertEvidenceReference(projection, 'EV-999', 'test')).toThrowError(
      expect.objectContaining({ code: 'EVIDENCE_NOT_FOUND' }),
    );
    expect(() => assertEvidenceReference(projection, 'EV-003', 'test')).toThrowError(
      expect.objectContaining({ code: 'EVIDENCE_WITHDRAWN' }),
    );

    const crossCase = buildEvidenceRecord('QE-2025-9999', 'EV-010', sampleEvidenceDraft());
    const crossed = { ...projection, evidence: { ...projection.evidence, 'EV-010': crossCase } };
    expect(() => assertEvidenceReference(crossed, 'EV-010', 'test')).toThrowError(
      expect.objectContaining({ code: 'EVIDENCE_CASE_MISMATCH' }),
    );
  });

  it('rejects facts with no evidence unless explicitly allowed', () => {
    const projection = projectionWithEvidence();
    expect(() => assertEvidenceReferences(projection, [], '事实 F-01')).toThrowError(
      expect.objectContaining({ code: 'FACT_WITHOUT_EVIDENCE' }),
    );
    expect(assertEvidenceReferences(projection, [], '审批', { allowEmpty: true })).toEqual([]);
    expect(assertEvidenceReferences(projection, ['EV-001', 'EV-002'], '事实 F-01')).toHaveLength(2);
  });

  it('withdraws evidence without deleting its content and summarizes counts', () => {
    const projection = projectionWithEvidence();
    const withdrawn = buildWithdrawnEvidence(projection.evidence['EV-002']!, '来源冲突');
    expect(withdrawn.status).toBe('withdrawn');
    expect(withdrawn.limitations.at(-1)).toBe('已撤回：来源冲突');
    expect(withdrawn.claim).toBe('第 5 温区峰值 238.1°C');

    const summary = summarizeEvidence(projection);
    expect(summary).toMatchObject({
      activeCount: 2,
      withdrawnCount: 1,
      verifiedCount: 2,
      observedCount: 0,
      sourceSystems: ['MES'],
    });
  });
});

describe('hypothesis ledger', () => {
  it('allocates next hypothesis and fact ids', () => {
    expect(nextHypothesisId(['H1', 'H2'])).toBe('H3');
    expect(nextHypothesisId({ H1: {} as never, H4: {} as never })).toBe('H5');
    expect(nextFactId(['F-01', 'F-02'])).toBe('F-03');
  });

  it('creates a hypothesis with validated evidence and defaults to open', () => {
    const projection = projectionWithEvidence();
    const hypothesis = createHypothesis(projection, {
      category: 'machine',
      statement: 'RF-03 第 5 温区加热不足，峰值温度偏低',
      supportingEvidenceIds: ['EV-002'],
      refutingEvidenceIds: ['EV-001'],
      missingEvidence: ['热电偶校准记录'],
      confidence: 0.58,
    });
    expect(hypothesis).toMatchObject({
      id: 'H1',
      caseId: 'QE-2025-0318',
      status: 'open',
      supportingEvidenceIds: ['EV-002'],
      refutingEvidenceIds: ['EV-001'],
    });
  });

  it('rejects unknown, withdrawn, conflicting evidence or bad statements', () => {
    const projection = projectionWithEvidence();
    expect(() =>
      createHypothesis(projection, {
        category: 'machine',
        statement: '引用撤回证据',
        supportingEvidenceIds: ['EV-003'],
      }),
    ).toThrowError(expect.objectContaining({ code: 'EVIDENCE_WITHDRAWN' }));

    expect(() =>
      createHypothesis(projection, {
        category: 'machine',
        statement: '同一证据既支持又反驳',
        supportingEvidenceIds: ['EV-001'],
        refutingEvidenceIds: ['EV-001'],
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_EVIDENCE_RELATION' }));

    expect(() =>
      createHypothesis(projection, { category: 'machine', statement: '   ' }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_HYPOTHESIS' }));
  });

  it('adds supporting / refuting evidence immutably and blocks conflicts', () => {
    const projection = projectionWithEvidence();
    const original = createHypothesis(projection, {
      category: 'machine',
      statement: '温区加热不足',
      supportingEvidenceIds: ['EV-002'],
    });
    const enriched = addSupportingEvidence(projection, original, 'EV-001');
    expect(original.supportingEvidenceIds).toEqual(['EV-002']);
    expect(enriched.supportingEvidenceIds).toEqual(['EV-002', 'EV-001']);
    // idempotent
    expect(addSupportingEvidence(projection, enriched, 'EV-001')).toBe(enriched);

    const withRefute = addRefutingEvidence(projection, original, 'EV-001');
    expect(withRefute.refutingEvidenceIds).toEqual(['EV-001']);
    expect(() => addRefutingEvidence(projection, original, 'EV-002')).toThrowError(
      expect.objectContaining({ code: 'INVALID_EVIDENCE_RELATION' }),
    );
  });

  it('marks probes done, updates status, and revises via new version with supersedes', () => {
    const projection = projectionWithEvidence();
    const h1 = createHypothesis(projection, {
      category: 'machine',
      statement: '温区加热不足',
      verificationProbe: { toolIds: ['spc.get_profile'], description: '复测 9 点曲线', humanRequired: true, status: 'planned' },
    });
    const done = markProbeDone(h1, '峰值 237.6°C');
    expect(done.verificationProbe?.status).toBe('done');
    expect(done.verificationProbe?.resultNote).toBe('峰值 237.6°C');

    const confirmed = withHypothesisStatus(done, 'confirmed', { note: '人工确认', confidence: 0.82 });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confidence).toBe(0.82);

    const projectionWithH1 = { ...projection, hypotheses: { H1: confirmed } };
    const revised = supersedeHypothesis(projectionWithH1, 'H1', {
      category: 'measurement',
      statement: '热电偶读数偏低导致误判',
    });
    expect(revised.id).toBe('H2');
    expect(revised.supersedes).toBe('H1');
    expect(projectionWithH1.hypotheses['H1']?.status).toBe('confirmed');
  });

  it('validates hypothesis evidence and probe existence', () => {
    const projection = projectionWithEvidence();
    const hypothesis = createHypothesis(projection, {
      category: 'machine',
      statement: '温区加热不足',
      supportingEvidenceIds: ['EV-002'],
    });
    expect(() => validateHypothesisEvidence(projection, hypothesis)).not.toThrow();
    expect(() => markProbeDone(hypothesis, '无探针')).toThrowError(
      expect.objectContaining({ code: 'PROBE_NOT_DEFINED' }),
    );
    expect(() => supersedeHypothesis(projection, 'H99', { category: 'machine', statement: '修订' })).toThrowError(
      expect.objectContaining({ code: 'UNKNOWN_HYPOTHESIS' }),
    );
  });
});
