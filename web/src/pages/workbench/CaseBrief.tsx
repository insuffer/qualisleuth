import { ArrowDownRight, ListChecks, Search, ShieldCheck, UserCheck } from 'lucide-react';
import type { Approval, InvestigationCase } from '../../types';
import {
  approvalRuleSummary,
  getCaseApprovalInsight,
  getCaseCauseInsight,
  getCaseDispositionInsight,
} from '../../lib/case-insight';
import { cx } from '../../lib/format';
import { useApp } from '../../store/AppStore';
import { ActionPlanList } from '../../components/ApprovalContext';

/**
 * 工作台顶部「案件要点」条：一屏回答三个问题——
 * 1) 为什么调查 / 根因是什么；2) Agent 打算怎么处置；3) 当前需要什么身份审批。
 */
export function CaseBrief({
  caseItem,
  approvals,
  onFocusApproval,
}: {
  caseItem: InvestigationCase;
  approvals: Approval[];
  onFocusApproval?: () => void;
}) {
  const { user, users, policy } = useApp();
  const cause = getCaseCauseInsight(caseItem);
  const disposition = getCaseDispositionInsight(caseItem, approvals);
  const approval = getCaseApprovalInsight(caseItem, approvals, user, users, policy);

  return (
    <section className="case-brief" aria-label="案件要点：原因、处置办法与审批身份">
      <div className="case-brief-grid">
        <article className="brief-cell brief-cause" data-testid="brief-cause">
          <div className="brief-head">
            <span className="brief-kicker">
              <Search size={12} strokeWidth={2.2} />
              调查原因 / 根因
            </span>
            <span className={cx('brief-badge', `tone-${cause.tone}`)}>{cause.badge}</span>
          </div>
          <p className="brief-main" title={cause.title}>
            {cause.title}
          </p>
          <p className="brief-sub" title={cause.detail}>
            {cause.detail}
          </p>
        </article>

        <article className="brief-cell brief-plan" data-testid="brief-plan">
          <div className="brief-head">
            <span className="brief-kicker">
              <ListChecks size={12} strokeWidth={2.2} />
              Agent 处置办法
            </span>
            <span className={cx('brief-badge', `tone-${disposition.tone}`)}>{disposition.badge}</span>
          </div>
          {disposition.actions.length > 0 ? (
            <ActionPlanList actions={disposition.actions} compact />
          ) : (
            <p className="brief-main">{disposition.headline}</p>
          )}
          <p className="brief-sub" title={disposition.note}>
            {disposition.note}
          </p>
        </article>

        <article className="brief-cell brief-approval" data-testid="brief-approval">
          <div className="brief-head">
            <span className="brief-kicker">
              <UserCheck size={12} strokeWidth={2.2} />
              当前由谁审批
            </span>
            <span className={cx('brief-badge', `tone-${approval.tone}`)}>{approval.badge}</span>
          </div>
          <p className="brief-main">{approval.headline}</p>
          <p className="brief-req">
            <strong>{approval.requirement}</strong>
            {approval.people && <span>可审批人：{approval.people}</span>}
          </p>
          <div className="brief-approval-foot">
            <span className={cx('brief-identity', `is-${approval.identityTone}`)}>
              {approval.identity}
            </span>
            {approval.mode === 'pending' && onFocusApproval && (
              <button type="button" className="brief-link" onClick={onFocusApproval}>
                定位审批卡
                <ArrowDownRight size={12} strokeWidth={2.2} />
              </button>
            )}
          </div>
          <p className="brief-sub" title={approval.rule}>
            {approval.rule}
            {approval.note ? ` · ${approval.note}` : ''}
          </p>
        </article>
      </div>

      <div className="case-brief-rules">
        <ShieldCheck size={12} strokeWidth={2.1} />
        <span>
          <strong>审批身份路径：</strong>
          {approvalRuleSummary(policy)}
        </span>
      </div>
    </section>
  );
}
