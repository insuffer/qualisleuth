import { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock3,
  FileCheck2,
  TriangleAlert,
  UserCheck,
} from 'lucide-react';
import { useApp } from '../store/AppStore';
import { PageHeader } from '../components/PageHeader';
import { ApprovalStatusBadge, CountdownText } from '../components/StatusPills';
import { ApprovalContext } from '../components/ApprovalContext';
import { APPROVAL_KIND_LABEL, rolesLabel } from '../lib/labels';
import {
  approvalRuleSummary,
  describeApprovalRequirement,
  isApprovalActionable,
} from '../lib/case-insight';
import { cx, formatDateTime } from '../lib/format';
import { navigate } from '../lib/router';
import type { Approval } from '../types';

type Tab = 'pending' | 'decided' | 'all';

function targetLabel(target: NonNullable<Approval['target']>): string {
  switch (target.type) {
    case 'scope':
      return '范围草稿';
    case 'hypothesis':
      return `假设 ${target.hypothesisId ?? ''}`.trim();
    case 'action_plan':
      return `措施清单 ${target.version ?? ''}（${target.actionIds?.length ?? 0} 项）`;
    case 'report':
      return `8D 报告 ${target.version ?? ''}`.trim();
    default:
      return target.type;
  }
}

export function ApprovalsPage() {
  const { data, user, policy } = useApp();
  const [tab, setTab] = useState<Tab>('pending');
  const userRoles = user.roles as readonly string[];

  const pending = useMemo(
    () =>
      data.approvals
        .filter((item) => item.status === 'pending')
        .sort((a, b) => {
          // 当前身份可处理的排在最前，其余按到期时间升序
          const aMine = isApprovalActionable(a, user.userId, user.roles) ? 0 : 1;
          const bMine = isApprovalActionable(b, user.userId, user.roles) ? 0 : 1;
          return aMine - bMine || new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime();
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data.approvals, user.userId, userRoles.join(',')],
  );
  const decided = useMemo(
    () =>
      data.approvals
        .filter((item) => item.status !== 'pending')
        .sort(
          (a, b) =>
            new Date(b.decidedAt ?? b.requestedAt).getTime() -
            new Date(a.decidedAt ?? a.requestedAt).getTime(),
        ),
    [data.approvals],
  );

  const mineCount = pending.filter((item) => isApprovalActionable(item, user.userId, user.roles)).length;
  const list = tab === 'pending' ? pending : tab === 'decided' ? decided : [...pending, ...decided];

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="人工审批"
          description={`当前身份：${user.displayName}（${rolesLabel(user.roles)}）· 每张审批卡列明调查原因、Agent 处置办法与所需审批身份；每类审批 1 名合资格审批人通过即可，超时自动拒绝，决定只写入 Trace。`}
        />

        <div className="approval-toolbar">
          <div className="approval-tabs" role="tablist" aria-label="审批筛选">
            {(
              [
                { key: 'pending', label: '待处理', count: pending.length },
                { key: 'decided', label: '已处理', count: decided.length },
                { key: 'all', label: '全部', count: data.approvals.length },
              ] as Array<{ key: Tab; label: string; count: number }>
            ).map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={tab === item.key}
                className={cx('filter-tab', tab === item.key && 'active')}
                onClick={() => setTab(item.key)}
              >
                {item.label}
                <span>{item.count}</span>
              </button>
            ))}
          </div>
          <span className="approval-toolbar-hint">
            {mineCount > 0 ? `其中 ${mineCount} 项待你审批` : '当前无需你审批的待办'} · 写工具关闭 · 超时自动拒绝
          </span>
        </div>

        <div className="approval-rule-banner">
          <FileCheck2 size={13} />
          <span>
            <strong>审批身份路径：</strong>
            {approvalRuleSummary(policy)}
          </span>
        </div>

        {list.length === 0 ? (
          <div className="card empty-state approval-empty">
            <CheckCircle2 size={22} />
            <strong>当前没有待审批事项</strong>
            <p>新的审批请求会在需要人工确认范围、根因、措施或报告时出现在这里，并同时通知申请人。</p>
            <button type="button" className="btn btn-ghost" onClick={() => navigate('/cases')}>
              返回调查案件
            </button>
          </div>
        ) : (
          <div className="approval-list">
            {list.map((approval) => (
              <ApprovalListCard
                key={approval.id}
                approval={approval}
                actionable={isApprovalActionable(approval, user.userId, user.roles)}
              />
            ))}
          </div>
        )}

        <div className="card policy-footnote">
          <FileCheck2 size={15} />
          <span>
            审批只批准建议草稿 / 候选根因；围堵、返工、报废、放行、召回由现有质量流程责任人执行，Agent 不代批、不执行、不自动写回 QMS。
          </span>
        </div>
      </div>
    </div>
  );
}

function ApprovalListCard({ approval, actionable }: { approval: Approval; actionable: boolean }) {
  const { data, user, users } = useApp();
  const caseItem = data.cases[approval.caseId];
  const pending = approval.status === 'pending';
  const groups = approval.requiredApproverGroups ?? [];
  const signatures = approval.signatures ?? [];
  const singleSigner = groups.length === 1;
  const requiredText = groups.map((group) => rolesLabel(group)).join(' / ');
  const requirement = describeApprovalRequirement(approval, users);
  const alreadySigned = signatures.some((signature) => signature.userId === user.userId);
  const selfConflict = Boolean(
    approval.requireSeparateApprover && approval.requestedBy?.userId === user.userId,
  );
  const identityNote = actionable
    ? `当前身份 ${user.displayName}（${rolesLabel(user.roles)}）· 可审批`
    : alreadySigned
      ? '你已签名，等待其他会签角色组'
      : selfConflict
        ? '当前身份是发起人 · 四眼原则不可自批'
        : `当前身份 ${user.displayName}（${rolesLabel(user.roles)}）· 需切换为${requirement.rolesText}`;

  return (
    <article className={cx('card approval-item', pending && 'is-pending', pending && actionable && 'is-actionable')}>
      <div className="approval-item-main">
        <div className="approval-item-top">
          <span className="approval-kind">{APPROVAL_KIND_LABEL[approval.kind]}</span>
          <h2 className="approval-item-title">{approval.title}</h2>
          {pending ? (
            <span className={cx('approval-state-chip', actionable ? 'is-actionable' : 'is-waiting')}>
              {actionable ? '待你审批' : `等待${requiredText || '审批'}`}
            </span>
          ) : (
            <ApprovalStatusBadge status={approval.status} />
          )}
        </div>

        <p className="approval-item-summary">{approval.summary}</p>

        <ApprovalContext approval={approval} caseItem={caseItem} />

        {approval.risk && (
          <p className="approval-item-risk">
            <TriangleAlert size={12} strokeWidth={2.1} />
            <span>{approval.risk}</span>
          </p>
        )}

        <div className="approval-item-meta">
          <button
            type="button"
            className="case-inline-link"
            onClick={() => navigate(`/cases/${approval.caseId}`)}
          >
            {approval.caseId.replace(/-/g, ' ')} · {caseItem?.title ?? '未知案件'}
            <ArrowUpRight size={12} />
          </button>
          <span>发起：{approval.requestedBy?.name ?? caseItem?.owner ?? '—'}</span>
          {approval.evidenceIds.length > 0 && <span>证据：{approval.evidenceIds.join(' / ')}</span>}
          {approval.target && <span>绑定：{targetLabel(approval.target)}</span>}
          <span className="approval-id mono">{approval.id}</span>
        </div>

        {pending && groups.length > 0 && (
          <div className="approval-signers">
            {singleSigner ? (
              <span className={cx('approval-signer-chip', actionable && 'is-actionable')}>
                {signatures.length > 0 ? (
                  <>
                    <CheckCircle2 size={12} /> {rolesLabel(groups[0]!)} · {signatures[0]?.name}
                  </>
                ) : (
                  <>
                    <UserCheck size={12} /> 需 1 人：{rolesLabel(groups[0]!)}
                  </>
                )}
              </span>
            ) : (
              <>
                <span className="approval-req-pill">
                  会签 {signatures.length}/{groups.length}
                </span>
                {groups.map((group, index) => {
                  const signer = signatures.find((signature) => signature.groupIndex === index);
                  return (
                    <span key={index} className={cx('approval-req-chip', signer && 'is-signed')}>
                      {rolesLabel(group)}
                      {signer ? ` · ${signer.name}` : ''}
                    </span>
                  );
                })}
              </>
            )}
            {approval.requireSeparateApprover && <span className="approval-signers-note">四眼：发起人不可自批</span>}
          </div>
        )}

        {!pending && (
          <div className="approval-decision-line">
            <strong>{approval.decidedBy ?? '系统'}</strong>
            <span>{approval.decidedAt ? formatDateTime(approval.decidedAt) : '—'}</span>
            {groups.length > 0 && <span>审批身份：{requirement.rolesText}</span>}
            {approval.comment && <em>“{approval.comment}”</em>}
          </div>
        )}
      </div>

      <div className="approval-item-side">
        {pending ? (
          <>
            <div className="approval-side-timer">
              <Clock3 size={13} />
              <span>
                剩余 <CountdownText expiresAt={approval.expiresAt} />
              </span>
            </div>
            {groups.length > 0 && (
              <div className="approval-side-req">
                <span className="approval-side-req-label">
                  <UserCheck size={12} />
                  需要审批身份
                </span>
                <strong>
                  {singleSigner ? '1 人' : `${groups.length} 组会签`} · {requirement.rolesText}
                </strong>
                {requirement.peopleText && <small>可审批人：{requirement.peopleText}</small>}
              </div>
            )}
            <div className={cx('approval-side-note', actionable && 'is-actionable')}>
              {identityNote}
            </div>
            <button
              type="button"
              className={cx('btn btn-block', actionable ? 'btn-primary-dark' : 'btn-ghost')}
              onClick={() => navigate(`/cases/${approval.caseId}`)}
            >
              {actionable ? '去审批' : '查看案件'}
            </button>
          </>
        ) : (
          <>
            <div className="approval-side-decided">
              {approval.decidedAt ? formatDateTime(approval.decidedAt) : '—'}
            </div>
            {groups.length > 0 && (
              <div className="approval-side-role">审批身份：{requirement.rolesText}</div>
            )}
            <div className="approval-side-note">决定已写入只增 Trace</div>
            <button
              type="button"
              className="btn btn-ghost btn-block"
              onClick={() => navigate(`/cases/${approval.caseId}`)}
            >
              查看案件
            </button>
          </>
        )}
      </div>
    </article>
  );
}
