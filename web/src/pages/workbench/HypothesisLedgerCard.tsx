import type { KeyboardEvent } from 'react';
import {
  CircleDot,
  Cog,
  Layers,
  Package,
  Plus,
  RefreshCw,
  Ruler,
  Thermometer,
  Users,
} from 'lucide-react';
import type {
  Evidence,
  HypothesisCategory,
  InvestigationCase,
} from '../../types';
import {
  CATEGORY_META,
  EVIDENCE_KIND_LABEL,
  EVIDENCE_STATUS_META,
} from '../../lib/labels';
import { cx, formatNumber } from '../../lib/format';
import {
  EvidenceStatusBadge,
  HypothesisStatusBadge,
} from '../../components/StatusPills';

export type LedgerTab = 'hypotheses' | 'evidence' | 'facts';

interface HypothesisLedgerCardProps {
  caseItem: InvestigationCase;
  tab: LedgerTab;
  onTabChange: (tab: LedgerTab) => void;
  selectedHypothesisId: string | null;
  onSelectHypothesis: (id: string) => void;
  onAddHypothesis: () => void;
  onOpenEvidence: (evidence: Evidence) => void;
}

const CATEGORY_ICONS: Record<HypothesisCategory, typeof Cog> = {
  man: Users,
  machine: Cog,
  material: Package,
  method: Layers,
  measurement: Ruler,
  environment: Thermometer,
  change: RefreshCw,
  other: CircleDot,
};

export function HypothesisLedgerCard({
  caseItem,
  tab,
  onTabChange,
  selectedHypothesisId,
  onSelectHypothesis,
  onAddHypothesis,
  onOpenEvidence,
}: HypothesisLedgerCardProps) {
  const readOnly = caseItem.archived || caseItem.status === 'cancelled';
  const evidenceMap = new Map(caseItem.evidence.map((item) => [item.id, item]));

  const renderEvidenceRefs = (ids: string[], tone: 'support' | 'refute', withNote = false) => {
    if (!ids.length) return <span className="ev-empty">—</span>;
    return (
      <span className="ev-ref-list">
        {ids.map((id, index) => {
          const evidence = evidenceMap.get(id);
          return (
            <span key={id} className="ev-ref-wrap">
              {index > 0 && <span className="ev-sep">·</span>}
              <button
                type="button"
                className={cx('ev-ref', `ev-ref-${tone}`)}
                onClick={(event) => {
                  event.stopPropagation();
                  if (evidence) onOpenEvidence(evidence);
                }}
                title={evidence ? `${id} · ${evidence.claim}` : id}
              >
                {id}
              </button>
            </span>
          );
        })}
        {withNote && <span className="ev-note">（反证）</span>}
      </span>
    );
  };

  const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>, id: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectHypothesis(id);
    }
  };

  return (
    <section className="card ledger-card" aria-label="假设账本">
      <header className="card-head ledger-head">
        <div className="card-title-group">
          <h2 className="card-title">
            假设账本 <span className="title-divider">·</span>{' '}
            <span className="title-accent">6M1E</span>
          </h2>
        </div>
        {!readOnly && (
          <button type="button" className="btn btn-soft btn-xs" onClick={onAddHypothesis}>
            <Plus size={13} strokeWidth={2.3} />
            人工添加假设
          </button>
        )}
      </header>

      <div className="ledger-tabs" role="tablist" aria-label="假设账本视图">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'hypotheses'}
          className={cx('ledger-tab', tab === 'hypotheses' && 'active')}
          onClick={() => onTabChange('hypotheses')}
        >
          假设 <span className="tab-count">{caseItem.hypotheses.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'evidence'}
          className={cx('ledger-tab', tab === 'evidence' && 'active')}
          onClick={() => onTabChange('evidence')}
        >
          证据 <span className="tab-count">{caseItem.evidence.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'facts'}
          className={cx('ledger-tab', tab === 'facts' && 'active')}
          onClick={() => onTabChange('facts')}
        >
          事实清单
        </button>
      </div>

      <div className="ledger-scroll" role="tabpanel">
        {tab === 'hypotheses' && (
          <div className="hypothesis-list">
            {caseItem.hypotheses.length === 0 && (
              <div className="empty-state">
                <strong>尚无假设</strong>
                <p>完成范围确认后，Agent 会按 6M1E 生成可验证假设；也可以人工添加。</p>
              </div>
            )}
            {caseItem.hypotheses.map((hypothesis) => {
              const category = CATEGORY_META[hypothesis.category];
              const Icon = CATEGORY_ICONS[hypothesis.category];
              const selected = selectedHypothesisId === hypothesis.id;
              const showProbe = Boolean(hypothesis.verificationProbe) && (selected || hypothesis.verificationProbe?.status === 'done');
              return (
                <article
                  key={hypothesis.id}
                  className={cx(
                    'hyp-card',
                    selected && 'selected',
                    `hyp-${hypothesis.status}`,
                  )}
                  onClick={() => onSelectHypothesis(hypothesis.id)}
                  onKeyDown={(event) => handleCardKeyDown(event, hypothesis.id)}
                  tabIndex={0}
                  role="button"
                  aria-pressed={selected}
                  aria-label={`${hypothesis.id} ${category.zh} ${hypothesis.statement}，状态：${hypothesis.status}`}
                >
                  <div className="hyp-top">
                    <span className="hyp-id">{hypothesis.id}</span>
                    <span className="hyp-cat">
                      <Icon size={12.5} strokeWidth={2} />
                      {category.zh} <span className="hyp-cat-en">{category.en}</span>
                    </span>
                    <span className="hyp-status-wrap">
                      <HypothesisStatusBadge status={hypothesis.status} />
                    </span>
                  </div>
                  <h3 className="hyp-statement">{hypothesis.statement}</h3>

                  <div className="hyp-ev-row">
                    <span className="hyp-ev-label support">支持证据</span>
                    <div className="hyp-ev-value">
                      {renderEvidenceRefs(hypothesis.supportingEvidenceIds, 'support')}
                    </div>
                  </div>
                  <div className="hyp-ev-row">
                    <span className="hyp-ev-label refute">反驳证据</span>
                    <div className="hyp-ev-value">
                      {renderEvidenceRefs(
                        hypothesis.refutingEvidenceIds,
                        'refute',
                        hypothesis.status === 'supported' && hypothesis.refutingEvidenceIds.length > 0,
                      )}
                    </div>
                  </div>
                  <div className="hyp-ev-row">
                    <span className="hyp-ev-label missing">缺失证据</span>
                    <div className="hyp-ev-value">
                      {hypothesis.missingEvidence.length > 0 ? (
                        <span className="missing-text">{hypothesis.missingEvidence.join(' · ')}</span>
                      ) : (
                        <span className="ev-empty">—</span>
                      )}
                    </div>
                  </div>

                  {hypothesis.note && hypothesis.status !== 'open' && (
                    <div className="hyp-note">{hypothesis.note}</div>
                  )}

                  {showProbe && hypothesis.verificationProbe && (
                    <div className="hyp-probe">
                      <span className="probe-label">验证探针：</span>
                      <span className="probe-text">{hypothesis.verificationProbe.description}</span>
                      {hypothesis.verificationProbe.status === 'done' && (
                        <span className="probe-done">
                          <i aria-hidden="true">✓</i> 已完成
                          {hypothesis.verificationProbe.resultNote
                            ? ` · ${hypothesis.verificationProbe.resultNote}`
                            : ''}
                        </span>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {tab === 'evidence' && (
          <div className="evidence-list">
            <div className="ledger-summary">
              <span>
                {caseItem.evidence.length} 条有效证据 · 覆盖{' '}
                {new Set(caseItem.evidence.map((item) => item.provenance.system)).size} 个来源
              </span>
              <span className="summary-hint">点击可查看口径、限制与关联假设</span>
            </div>
            {caseItem.evidence.length === 0 && (
              <div className="empty-state">
                <strong>尚无证据</strong>
                <p>工具结果经 Harness 校验、去重并登记为 Evidence 后才会出现在这里。</p>
              </div>
            )}
            {caseItem.evidence.map((item) => (
              <EvidenceListItem key={item.id} item={item} onOpen={onOpenEvidence} />
            ))}
            {caseItem.withdrawnEvidence && caseItem.withdrawnEvidence.length > 0 && (
              <>
                <div className="withdrawn-divider">
                  <span>已撤回证据 · 不参与推断</span>
                </div>
                {caseItem.withdrawnEvidence.map((item) => (
                  <EvidenceListItem key={item.id} item={item} onOpen={onOpenEvidence} muted />
                ))}
              </>
            )}
          </div>
        )}

        {tab === 'facts' && (
          <div className="facts-list">
            <div className="ledger-summary">
              <span>{caseItem.facts.length} 条结构化事实</span>
              <span className="summary-hint">事实必须绑定 Evidence，未取证内容保留为待确认</span>
            </div>
            {caseItem.facts.length === 0 && (
              <div className="empty-state">
                <strong>尚无已登记事实</strong>
                <p>流式文本中的陈述不会直接写入事实清单；必须经过工具取证与 Evidence 引用校验。</p>
              </div>
            )}
            {caseItem.facts.map((fact) => (
              <article key={fact.id} className="fact-item">
                <div className="fact-top">
                  <span className="fact-id">{fact.id}</span>
                  <EvidenceStatusBadge status={fact.status} />
                </div>
                <p className="fact-claim">{fact.claim}</p>
                <div className="fact-ev">
                  {fact.evidenceIds.length > 0 ? (
                    fact.evidenceIds.map((id) => {
                      const evidence = evidenceMap.get(id);
                      return (
                        <button
                          key={id}
                          type="button"
                          className="ev-chip"
                          onClick={() => evidence && onOpenEvidence(evidence)}
                        >
                          {id}
                        </button>
                      );
                    })
                  ) : (
                    <span className="ev-empty">未绑定证据</span>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function EvidenceListItem({
  item,
  onOpen,
  muted,
}: {
  item: Evidence;
  onOpen: (evidence: Evidence) => void;
  muted?: boolean;
}) {
  const statusMeta = EVIDENCE_STATUS_META[item.status];
  return (
    <button
      type="button"
      className={cx('evidence-item', muted && 'is-muted')}
      onClick={() => onOpen(item)}
    >
      <div className="evi-top">
        <span className="evi-id">{item.id}</span>
        <span className="evi-source">{item.provenance.system}</span>
        <span className={cx('mini-pill', statusMeta.className)}>
          <i className={statusMeta.dot} aria-hidden="true" />
          {statusMeta.label}
        </span>
      </div>
      <p className="evi-claim">{item.claim}</p>
      <div className="evi-meta">
        <span>{EVIDENCE_KIND_LABEL[item.kind]}</span>
        <span>
          {item.provenance.sampleSize
            ? `样本 ${item.provenance.sampleSize}`
            : `${item.provenance.recordIds.length} 条记录`}
        </span>
        {item.limitations.length > 0 && <span>{item.limitations.length} 项限制</span>}
        {item.payloadPreview && item.payloadPreview.length > 0 && (
          <span>{formatNumber(item.payloadPreview.length)} 个字段</span>
        )}
      </div>
    </button>
  );
}
