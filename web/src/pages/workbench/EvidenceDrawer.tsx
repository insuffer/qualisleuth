import { useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  FileSearch,
  GitBranch,
  History,
  ShieldAlert,
} from 'lucide-react';
import type { Evidence, Hypothesis, InvestigationCase } from '../../types';
import {
  EVIDENCE_KIND_LABEL,
  EVIDENCE_STATUS_META,
} from '../../lib/labels';
import { cx, formatDateTime } from '../../lib/format';
import { useApp } from '../../store/AppStore';
import { Drawer } from '../../components/Overlays';

interface EvidenceDrawerProps {
  evidence: Evidence | null;
  caseItem: InvestigationCase;
  onClose: () => void;
  onViewTrace: (evidenceId: string) => void;
  onSelectHypothesis: (hypothesisId: string) => void;
}

function formatMaybeDate(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${formatDateTime(value)}（${value.includes('T') ? value.slice(0, 10) : value}）`;
}

export function EvidenceDrawer({
  evidence,
  caseItem,
  onClose,
  onViewTrace,
  onSelectHypothesis,
}: EvidenceDrawerProps) {
  const { pushToast } = useApp();
  const [copied, setCopied] = useState(false);
  const hypotheses: Hypothesis[] = caseItem.hypotheses;

  const handleCopy = async () => {
    if (!evidence) return;
    try {
      await navigator.clipboard.writeText(evidence.id);
      setCopied(true);
      pushToast(`已复制 ${evidence.id}`, 'info');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      pushToast(`Evidence ID：${evidence.id}`, 'info');
    }
  };

  return (
    <Drawer
      open={Boolean(evidence)}
      onClose={onClose}
      title="证据详情"
      subtitle={evidence ? `${evidence.id} · ${EVIDENCE_KIND_LABEL[evidence.kind]}` : ''}
      icon={<FileSearch size={18} />}
      headerExtra={
        evidence ? (
          <span className={cx('mini-pill', EVIDENCE_STATUS_META[evidence.status].className)}>
            <i className={EVIDENCE_STATUS_META[evidence.status].dot} aria-hidden="true" />
            {EVIDENCE_STATUS_META[evidence.status].label}
          </span>
        ) : null
      }
      footer={
        evidence ? (
          <>
            <button type="button" className="btn btn-ghost" onClick={handleCopy}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? '已复制' : '复制 ID'}
            </button>
            <button
              type="button"
              className="btn btn-primary-dark"
              onClick={() => onViewTrace(evidence.id)}
            >
              <History size={14} />
              在 Trace 中查看
            </button>
          </>
        ) : null
      }
    >
      {evidence && (
        <div className="evidence-drawer-content">
          {evidence.status === 'withdrawn' && (
            <div className="inline-notice notice-warning">
              <ShieldAlert size={15} />
              <div>
                该证据已撤回，不参与当前推断；保留在账本中用于审计与冲突追溯。
              </div>
            </div>
          )}

          <section className="ev-section">
            <div className="ev-claim-banner">
              <div className="ev-claim-top">
                <span className="ev-claim-id">{evidence.id}</span>
                <span className="ev-claim-source">{evidence.provenance.system}</span>
              </div>
              <p className="ev-claim-text">{evidence.claim}</p>
              {evidence.detail && <p className="ev-claim-detail">{evidence.detail}</p>}
            </div>
          </section>

          {evidence.payloadPreview && evidence.payloadPreview.length > 0 && (
            <section className="ev-section">
              <h3 className="ev-section-title">关键字段</h3>
              <div className="ev-kv-grid">
                {evidence.payloadPreview.map((row) => (
                  <div className="ev-kv" key={row.field}>
                    <span>{row.field}</span>
                    <strong className="mono">{row.value}</strong>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="ev-section">
            <h3 className="ev-section-title">来源与口径</h3>
            <dl className="ev-meta-list">
              <div>
                <dt>来源系统</dt>
                <dd>{evidence.provenance.system}</dd>
              </div>
              <div>
                <dt>Source ID</dt>
                <dd className="mono">{evidence.provenance.sourceId}</dd>
              </div>
              <div>
                <dt>查询 ID</dt>
                <dd className="mono">{evidence.provenance.queryId}</dd>
              </div>
              <div>
                <dt>记录 ID</dt>
                <dd className="ev-record-ids">
                  {evidence.provenance.recordIds.map((recordId) => (
                    <span key={recordId} className="mono">
                      {recordId}
                    </span>
                  ))}
                </dd>
              </div>
              <div>
                <dt>观测时间</dt>
                <dd>{formatMaybeDate(evidence.provenance.observedAt)}</dd>
              </div>
              <div>
                <dt>数据截止</dt>
                <dd>{evidence.provenance.asOf ? formatMaybeDate(evidence.provenance.asOf) : '—'}</dd>
              </div>
              <div>
                <dt>样本量</dt>
                <dd>{evidence.provenance.sampleSize ?? '—'}</dd>
              </div>
              <div>
                <dt>单位 / 时区</dt>
                <dd>
                  {[evidence.provenance.units, evidence.provenance.timezone].filter(Boolean).join(' · ') || '—'}
                </dd>
              </div>
              {evidence.freshness && (
                <div>
                  <dt>新鲜度</dt>
                  <dd>{evidence.freshness}</dd>
                </div>
              )}
            </dl>
          </section>

          <section className="ev-section">
            <h3 className="ev-section-title">
              <AlertCircle size={14} />
              限制与解释边界
            </h3>
            <ul className="ev-limitations">
              {evidence.limitations.map((limitation, index) => (
                <li key={index}>{limitation}</li>
              ))}
            </ul>
          </section>

          <section className="ev-section">
            <h3 className="ev-section-title">
              <GitBranch size={14} />
              关联假设
            </h3>
            {hypotheses.filter(
              (h) =>
                h.supportingEvidenceIds.includes(evidence.id) ||
                h.refutingEvidenceIds.includes(evidence.id),
            ).length === 0 ? (
              <p className="ev-no-link">尚未有假设引用此证据。证据由账本统一管理，可被后续假设新增引用。</p>
            ) : (
              <div className="ev-linked-list">
                {hypotheses
                  .filter(
                    (h) =>
                      h.supportingEvidenceIds.includes(evidence.id) ||
                      h.refutingEvidenceIds.includes(evidence.id),
                  )
                  .map((h) => {
                    const supports = h.supportingEvidenceIds.includes(evidence.id);
                    return (
                      <button
                        key={h.id}
                        type="button"
                        className="ev-linked-item"
                        onClick={() => {
                          onSelectHypothesis(h.id);
                          onClose();
                        }}
                      >
                        <span className="ev-linked-id">{h.id}</span>
                        <span className={cx('ev-linked-rel', supports ? 'support' : 'refute')}>
                          {supports ? '支持' : '反驳'}
                        </span>
                        <span className="ev-linked-text">{h.statement}</span>
                      </button>
                    );
                  })}
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
