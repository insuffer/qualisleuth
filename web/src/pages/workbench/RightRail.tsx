import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock3,
  ClipboardList,
  History,
  RotateCcw,
  ShieldAlert,
  UserCheck,
  XCircle,
} from 'lucide-react';
import type {
  Approval,
  Evidence,
  InvestigationCase,
  NextStep,
} from '../../types';
import type { RoleCode } from '../../api';
import { APPROVAL_STATUS_META } from '../../lib/labels';
import { describeApprovalRequirement } from '../../lib/case-insight';
import { cx, formatCountdown, formatDateTime } from '../../lib/format';
import { useApp } from '../../store/AppStore';
import { useCountdown } from '../../components/StatusPills';

const ROLE_SHORT: Record<string, string> = {
  qe: 'QE',
  quality_supervisor: '质量主管',
  quality_lead: '质量负责人',
  process_engineer: '工艺工程师',
  equipment_engineer: '设备工程师',
  customer_quality: '客户质量',
  auditor: '审计员',
};

function targetLabel(target: NonNullable<Approval['target']>): string {
  switch (target.type) {
    case 'scope':
      return '范围草稿';
    case 'hypothesis':
      return `假设 ${target.hypothesisId ?? ''} · ${target.version ?? ''}`.trim();
    case 'action_plan':
      return `措施清单 ${target.version ?? ''}（${target.actionIds?.length ?? 0} 项）`;
    case 'report':
      return `8D 报告 ${target.version ?? ''}`;
    default:
      return target.type;
  }
}

/* ------------------------------------------------------------------ */
/* Approval card                                                       */
/* ------------------------------------------------------------------ */

interface ApprovalCardProps {
  caseItem: InvestigationCase;
  pendingApproval?: Approval;
  latestApproval?: Approval;
  highlight: boolean;
}

export function ApprovalCard({
  caseItem,
  pendingApproval,
  latestApproval,
  highlight,
}: ApprovalCardProps) {
  const { decideApproval, expireApproval, resubmitApproval, pushToast, user, users } = useApp();
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const expiredRef = useRef(false);
  const activeApproval = pendingApproval ?? latestApproval;
  const remaining = useCountdown(pendingApproval?.expiresAt);
  const closed =
    caseItem.status === 'cancelled' ||
    caseItem.status === 'completed' ||
    caseItem.status === 'unlocated';

  useEffect(() => {
    setComment('');
    setError('');
    expiredRef.current = false;
  }, [activeApproval?.id, activeApproval?.status, activeApproval?.expiresAt]);

  useEffect(() => {
    if (!pendingApproval) return;
    if (remaining > 0) {
      expiredRef.current = false;
      return;
    }
    if (!expiredRef.current) {
      expiredRef.current = true;
      // 客户端不再自行写过期决定：仅请求服务端执行超时策略（system actor 写入 Trace），结果由 SSE 投影。
      void expireApproval(pendingApproval.id).then((expired) => {
        if (expired) pushToast(`「${pendingApproval.title}」超时，已按 fail-closed 自动拒绝`, 'warning');
      });
    }
  }, [pendingApproval, remaining, expireApproval, pushToast]);

  const submitDecision = async (decision: 'approved' | 'returned' | 'rejected') => {
    if (!pendingApproval || submitting) return;
    const text = comment.trim();
    if (!text) {
      setError('审批意见为必填项，请填写后再提交。');
      textareaRef.current?.focus();
      return;
    }
    setError('');
    setSubmitting(true);
    const ok = await decideApproval(pendingApproval.id, decision, text);
    setSubmitting(false);
    if (!ok) return;
    if (decision === 'approved') {
      const stillPending = pendingApproval.requiredApproverGroups && pendingApproval.requiredApproverGroups.length > 1;
      pushToast(
        stillPending
          ? `已签名「${pendingApproval.title}」，会签结果与审批链已写入 Trace`
          : `已批准「${pendingApproval.title}」，审批结果已写入 Trace`,
        'success',
      );
    } else if (decision === 'returned') {
      pushToast(`已退回补充「${pendingApproval.title}」，案件保持当前阶段`, 'info');
    } else {
      pushToast(`已拒绝「${pendingApproval.title}」，未产生任何外部动作`, 'warning');
    }
  };

  if (pendingApproval) {
    const isOverdue = remaining <= 0;
    const signatures = pendingApproval.signatures ?? [];
    const signedByMe = signatures.some((signature) => signature.userId === user.userId);
    const selfConflict = Boolean(
      pendingApproval.requireSeparateApprover && pendingApproval.requestedBy?.userId === user.userId,
    );
    const canSign = (pendingApproval.requiredApproverGroups ?? []).some(
      (group, index) =>
        !signatures.some((signature) => signature.groupIndex === index) &&
        group.some((role) => user.roles.includes(role as RoleCode)),
    );
    const requirement = describeApprovalRequirement(pendingApproval, users);
    const roleHint = signedByMe
      ? '已签名，等待其他会签角色组'
      : selfConflict
        ? '四眼原则：发起人不可自批'
        : canSign
          ? `可审批（${user.roles.map((role) => ROLE_SHORT[role] ?? role).join(' / ')}）`
          : `不可审批，需切换为 ${requirement.rolesText}`;
    return (
      <section
        className={cx('approval-card', highlight && 'pulse-highlight')}
        aria-label="待审批"
        id="approval-card"
      >
        <div className="approval-head">
          <h2>待审批</h2>
          <span className="approval-count">1 项</span>
        </div>
        <div className="approval-body">
          <h3 className="approval-title">{pendingApproval.title}</h3>
          <p className="approval-summary">{pendingApproval.summary}</p>
          {requirement.groups.length > 0 && (
            <div className="approval-req-line">
              <UserCheck size={12} strokeWidth={2.2} />
              <span>
                <strong>需要审批身份：</strong>
                {requirement.requirementText}
                {requirement.peopleText ? ` · 可审批人：${requirement.peopleText}` : ''}
              </span>
            </div>
          )}
          {pendingApproval.requiredApproverGroups && (
            <div className="approval-groups" aria-label="审批责任矩阵与签名进度">
              {pendingApproval.requiredApproverGroups.map((group, index) => {
                const signer = signatures.find((signature) => signature.groupIndex === index);
                return (
                  <span key={index} className={cx('approval-group-chip', signer && 'is-signed')}>
                    {signer ? <Check size={11} /> : <Clock3 size={11} />}
                    {group.map((role) => ROLE_SHORT[role] ?? role).join(' / ')}
                    {signer ? ` · ${signer.name}` : ' · 待签'}
                  </span>
                );
              })}
            </div>
          )}
          {pendingApproval.target && (
            <div className="approval-policy-hint">
              <span>绑定对象：{targetLabel(pendingApproval.target)}</span>
              <span>{pendingApproval.requireSeparateApprover ? '四眼原则' : '允许同人'}</span>
              {pendingApproval.calendarId && <span>工作日历 {pendingApproval.calendarId}</span>}
            </div>
          )}
          <div className={cx('approval-timer', isOverdue && 'is-overdue')} role="timer">
            <Clock3 size={13} strokeWidth={2.1} />
            <span>
              剩余 <strong className="mono">{formatCountdown(remaining)}</strong>，超时将会自动拒绝
            </span>
          </div>
          <label htmlFor="approval-comment" className="sr-only">
            审批意见（必填）
          </label>
          <textarea
            id="approval-comment"
            ref={textareaRef}
            className={cx('approval-input', error && 'has-error')}
            value={comment}
            onChange={(event) => {
              setComment(event.target.value);
              if (error) setError('');
            }}
            placeholder="审批意见（必填）"
            rows={2}
            maxLength={300}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'approval-error' : undefined}
          />
          {error && (
            <div id="approval-error" className="approval-error" role="alert">
              {error}
            </div>
          )}
          <div className="approval-actions">
            <button
              type="button"
              className="apr-btn apr-approve"
              onClick={() => void submitDecision('approved')}
              disabled={isOverdue || submitting}
            >
              {pendingApproval.requiredApproverGroups && pendingApproval.requiredApproverGroups.length > 1 ? '签名同意' : '批准'}
            </button>
            <button
              type="button"
              className="apr-btn apr-return"
              onClick={() => void submitDecision('returned')}
              disabled={isOverdue || submitting}
            >
              退回补充
            </button>
            <button
              type="button"
              className="apr-btn apr-reject"
              onClick={() => void submitDecision('rejected')}
              disabled={isOverdue || submitting}
            >
              拒绝
            </button>
          </div>
          <p className="approval-role-hint">
            当前身份：{user.displayName} · {roleHint}
          </p>
        </div>
      </section>
    );
  }

  if (latestApproval) {
    const meta = APPROVAL_STATUS_META[latestApproval.status];
    const canResubmit =
      !closed &&
      (latestApproval.status === 'returned' ||
        latestApproval.status === 'rejected' ||
        latestApproval.status === 'expired');
    const DecisionIcon =
      latestApproval.status === 'approved'
        ? CheckCircle2
        : latestApproval.status === 'returned'
          ? RotateCcw
          : XCircle;
    return (
      <section
        className={cx('approval-card approval-decided', highlight && 'pulse-highlight')}
        aria-label="审批结果"
        id="approval-card"
      >
        <div className="approval-head">
          <h2>审批结果</h2>
          <span className={cx('approval-result-pill', `res-${latestApproval.status}`)}>{meta.label}</span>
        </div>
        <div className="approval-body">
          <h3 className="approval-title">{latestApproval.title}</h3>
          <p className="approval-summary">{latestApproval.summary}</p>
          <div className={cx('decision-banner', `decision-${latestApproval.status}`)}>
            <DecisionIcon size={16} />
            <div>
              <strong>
                {latestApproval.status === 'approved'
                  ? '已批准并写入只增 Trace'
                  : latestApproval.status === 'returned'
                    ? '已退回补充，案件保持当前阶段'
                    : latestApproval.status === 'expired'
                      ? '超时未处理，已自动拒绝（fail closed）'
                      : '已拒绝，未产生任何外部动作'}
              </strong>
              {latestApproval.comment && (
                <p className="decision-comment">“{latestApproval.comment}”</p>
              )}
              <span className="decision-meta">
                {latestApproval.decidedBy ?? '系统'} ·{' '}
                {latestApproval.decidedAt ? formatDateTime(latestApproval.decidedAt) : '—'}
              </span>
              {(latestApproval.requiredApproverGroups?.length ?? 0) > 0 && (
                <span className="decision-meta">
                  审批身份：{describeApprovalRequirement(latestApproval, users).rolesText}
                  {latestApproval.requiredApproverGroups!.length === 1 ? '（1 人通过）' : ''}
                </span>
              )}
              {(latestApproval.signatures?.length ?? 0) > 1 && (
                <span className="decision-meta">
                  会签：{latestApproval.signatures?.map((signature) => `${signature.name}（${signature.roles.map((role) => ROLE_SHORT[role] ?? role).join('/')}）`).join('、')}
                </span>
              )}
              {latestApproval.resubmits && (
                <span className="decision-meta">关联原审批单：{latestApproval.resubmits}</span>
              )}
            </div>
          </div>
          {canResubmit && (
            <div className="approval-resubmit">
              <button
                type="button"
                className="apr-btn apr-approve apr-resubmit-btn"
                onClick={() => {
                  void resubmitApproval(latestApproval.id).then((ok) => {
                    if (ok) pushToast(`已创建新的重提审批单（resubmits → ${latestApproval.id}），原审批记录保留`, 'info');
                  });
                }}
              >
                重新提交审批
              </button>
              <span className="resubmit-hint">创建新审批单并关联原单，旧记录保留</span>
            </div>
          )}
          {latestApproval.status === 'approved' && !pendingApproval && closed && (
            <div className="approval-closed-note">
              <Check size={13} />
              {caseItem.status === 'completed'
                ? '案件已结案，审批链完整留痕'
                : caseItem.status === 'unlocated'
                  ? '案件已标记为未定位，不强行给出根因'
                  : '案件已关闭，无后续自动动作'}
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="approval-card" aria-label="审批记录" id="approval-card">
      <div className="approval-head">
        <h2>审批记录</h2>
      </div>
      <div className="approval-body">
        <p className="approval-summary">
          本案件暂无审批请求。Harness 仅在范围、根因、措施或报告需要人工决策时创建审批。
        </p>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Scope card                                                          */
/* ------------------------------------------------------------------ */

export function ScopeCard({ caseItem, onEditScope }: { caseItem: InvestigationCase; onEditScope?: () => void }) {
  const { scope } = caseItem;
  const { submitScopeApproval, pushToast, data } = useApp();
  const riskPending = scope.customerRisk.includes('待确认');
  const pending = data.approvals.some((item) => item.caseId === caseItem.id && item.status === 'pending');
  const canDraft = !scope.confirmed && caseItem.stage === 'scope' && !pending && Boolean(scope.structured);
  const canAdvance =
    (caseItem.stage === 'intake' || caseItem.stage === 'fact_finding') &&
    caseItem.status !== 'cancelled' &&
    caseItem.status !== 'completed';
  return (
    <section className="card scope-card" aria-label="调查范围">
      <div className="scope-head">
        <h2 className="card-title">调查范围</h2>
        {scope.confirmed ? (
          <span className="mini-pill ev-verified">
            <i className="dot-green" aria-hidden="true" />
            已确认
          </span>
        ) : (
          <span className="mini-pill hyp-open">待确认</span>
        )}
      </div>
      <dl className="scope-rows">
        <div className="scope-row">
          <dt>产品/批次</dt>
          <dd>{scope.productBatch}</dd>
        </div>
        <div className="scope-row">
          <dt>设备</dt>
          <dd>{scope.equipment}</dd>
        </div>
        <div className="scope-row">
          <dt>时间窗</dt>
          <dd>{scope.window}</dd>
        </div>
        <div className="scope-row">
          <dt>客户风险</dt>
          <dd className={cx(riskPending && 'is-warning')}>{scope.customerRisk}</dd>
        </div>
      </dl>
      {canDraft && (
        <div className="scope-draft-actions">
          <button type="button" className="scope-draft-btn" onClick={onEditScope}>
            编辑范围草稿
          </button>
          <button
            type="button"
            className="scope-draft-btn is-primary"
            onClick={() => {
              void submitScopeApproval(caseItem.id).then((ok) => {
                if (ok) pushToast('已提交范围审批（绑定草稿哈希）；等待人工确认后进入 S3。', 'info');
              });
            }}
          >
            提交范围审批
          </button>
        </div>
      )}
      {canDraft && <p className="scope-draft-hint">待确认草稿数 {scope.structured?.batches ?? 0} 批 / {scope.structured?.lotIds.length ?? 0} 个批次；提交后草稿锁定。</p>}
      {canAdvance && <p className="scope-draft-hint">当前为 {caseItem.stage === 'intake' ? 'S0 受理' : 'S1 事实取证'}；点击右上「继续调查」推进到 S2 后填写范围草稿并提交审批。</p>}
      {!scope.confirmed && caseItem.stage === 'scope' && pending && (
        <p className="scope-draft-hint">范围审批处理中；待审批期间草稿不可修改（审批对象已绑定内容哈希）。</p>
      )}
      <div className="scope-banner" role="note">
        <AlertTriangle size={13} strokeWidth={2.1} />
        <span>Agent 无权自行扩大或缩小范围，变更需人工确认。</span>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Next steps card                                                     */
/* ------------------------------------------------------------------ */

interface NextStepsCardProps {
  caseItem: InvestigationCase;
  locked: boolean;
  lockedLabel: string;
  onAutoStep: (step: NextStep) => void;
  onFieldStep: (step: NextStep) => void;
  onOpenEvidence: (evidence: Evidence) => void;
}

const STEP_ICON_TONE: Record<NextStep['icon'], string> = {
  clipboard: 'tone-green',
  activity: 'tone-blue',
  history: 'tone-teal',
  search: 'tone-blue',
};

export function NextStepsCard({
  caseItem,
  locked,
  lockedLabel,
  onAutoStep,
  onFieldStep,
  onOpenEvidence,
}: NextStepsCardProps) {
  const [hint, setHint] = useState<string | null>(null);
  const steps = [...caseItem.nextSteps].sort((a, b) => b.gain - a.gain);
  const evidenceMap = new Map(caseItem.evidence.map((item) => [item.id, item]));
  const allDone = steps.length > 0 && steps.every((step) => step.status === 'done');
  const footerLabel =
    caseItem.status === 'completed'
      ? '全部探针已完成，8D 报告已签核'
      : caseItem.status === 'unlocated'
        ? '全部探针已完成，案件已标记为未定位'
        : caseItem.status === 'cancelled'
          ? '案件已关闭，全部探针记录已保留'
          : caseItem.stage === 'reporting'
            ? '全部探针已完成，8D 草稿待人工签核'
            : caseItem.stage === 'actions'
              ? '全部探针已完成，等待措施草稿审批'
              : '全部探针已完成，等待人工根因确认';

  const handleClick = (step: NextStep) => {
    if (locked) {
      setHint(lockedLabel);
      window.setTimeout(() => setHint(null), 3200);
      return;
    }
    if (step.mode === 'field') onFieldStep(step);
    else onAutoStep(step);
  };

  return (
    <section className="card next-card" aria-label="下一步建议">
      <div className="next-head">
        <h2 className="card-title">下一步建议</h2>
        <span className="next-sort">按信息增益排序</span>
      </div>

      {steps.length === 0 ? (
        <p className="next-empty">
          {caseItem.status === 'completed'
            ? '案件已结案，无待执行探针。'
            : caseItem.status === 'cancelled'
              ? '案件已关闭，无待执行探针。'
              : '当前阶段暂无待执行探针；继续推进后将在此生成建议。'}
        </p>
      ) : (
        <ol className="next-list">
          {steps.map((step) => {
            const Icon =
              step.status === 'done'
                ? Check
                : step.icon === 'clipboard'
                  ? ClipboardList
                  : step.icon === 'activity'
                    ? Activity
                    : step.icon === 'history'
                      ? History
                      : ClipboardList;
            const evidence = step.evidenceId ? evidenceMap.get(step.evidenceId) : undefined;
            const sub =
              step.subLabel ??
              `${step.mode === 'auto' ? 'Agent 只读查询' : '需现场人员执行'} · 信息增益 ${step.gain.toFixed(2)}`;
            return (
              <li key={step.id} className={cx('next-step', step.status === 'done' && 'done')}>
                <span
                  className={cx(
                    'next-icon',
                    step.status === 'done' ? 'tone-done' : STEP_ICON_TONE[step.icon],
                  )}
                  aria-hidden="true"
                >
                  <Icon size={16} strokeWidth={2} />
                </span>
                <div className="next-body">
                  <div className="next-title">{step.title}</div>
                  <div className="next-sub">
                    {step.status === 'done' ? step.doneSummary : sub}
                    {step.status === 'done' && evidence && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="next-ev-link"
                          onClick={() => onOpenEvidence(evidence)}
                        >
                          {evidence.id}
                        </button>
                      </>
                    )}
                  </div>
                  {step.status === 'done' ? (
                    <div className="next-done">
                      <CheckCircle2 size={12} />
                      已完成
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="next-action"
                      onClick={() => handleClick(step)}
                      title={locked ? lockedLabel : undefined}
                    >
                      {step.actionLabel}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {hint && (
        <div className="next-hint" role="status">
          <ShieldAlert size={13} />
          {hint}
        </div>
      )}

      {allDone && (
        <div className="next-footer">
          <CheckCircle2 size={13} />
          {footerLabel}
        </div>
      )}
    </section>
  );
}
