import { ListChecks, Search } from 'lucide-react';
import type { ActionItem, Approval, InvestigationCase } from '../types';
import { ACTION_CATEGORY_LABEL } from '../lib/labels';
import { cx, formatDateTime } from '../lib/format';
import { getCaseCauseInsight } from '../lib/case-insight';

export function ActionPlanList({
  actions,
  compact = false,
}: {
  actions: ActionItem[];
  compact?: boolean;
}) {
  return (
    <ol className={cx('plan-list', compact && 'is-compact')}>
      {actions.map((action) => (
        <li key={action.id} className="plan-item">
          <span className={cx('plan-cat', `plan-cat-${action.category}`)}>
            {ACTION_CATEGORY_LABEL[action.category]}
          </span>
          <span className="plan-desc" title={action.description}>
            {action.description}
          </span>
          <span
            className="plan-owner"
            title={`负责人：${action.owner} · 期限：${formatDateTime(action.dueAt)}`}
          >
            {compact ? action.owner : `${action.owner} · ${formatDateTime(action.dueAt)}`}
          </span>
        </li>
      ))}
    </ol>
  );
}

function formatEvidenceIds(ids: readonly string[]): string {
  if (ids.length === 0) return '';
  return ids.length > 4 ? `${ids.slice(0, 4).join(' / ')} 等 ${ids.length} 条` : ids.join(' / ');
}

/**
 * 审批卡上下文：把「为什么调查 / 原因」「Agent 打算怎么处置」放在摘要下方，
 * 让审批人先看懂事实与处置，再做决定。
 */
export function ApprovalContext({
  approval,
  caseItem,
}: {
  approval: Approval;
  caseItem?: InvestigationCase;
}) {
  const targetHypothesis =
    approval.kind === 'root_cause' &&
    caseItem &&
    approval.target?.type === 'hypothesis'
      ? caseItem.hypotheses.find((item) => item.id === approval.target?.hypothesisId)
      : undefined;
  const cause = caseItem ? getCaseCauseInsight(caseItem) : null;
  const plan = caseItem?.actionPlan;
  const hasPlan = Boolean(plan && plan.actions.length > 0);

  let causeMain: string;
  let causeSub = '';
  if (approval.kind === 'scope' && caseItem) {
    causeMain = `${caseItem.defect} 异常 · ${caseItem.product} / ${caseItem.line}`;
    const scope = caseItem.scope;
    causeSub = `范围草稿：${scope.productBatch} · ${scope.units} 片 · 设备 ${scope.equipment} · 时间窗 ${scope.window}${
      scope.exclusions && scope.exclusions !== '无' ? ` · 排除 ${scope.exclusions}` : ''
    }`;
  } else if (approval.kind === 'root_cause' && targetHypothesis) {
    causeMain = `候选根因 ${targetHypothesis.id}：${targetHypothesis.statement}`;
    const parts = [`支持 ${targetHypothesis.supportingEvidenceIds.length} 条证据`];
    const supportIds = formatEvidenceIds(targetHypothesis.supportingEvidenceIds);
    if (supportIds) parts.push(`（${supportIds}）`);
    if (targetHypothesis.refutingEvidenceIds.length > 0) {
      parts.push(` · 反证 ${targetHypothesis.refutingEvidenceIds.length} 条`);
      const refuteIds = formatEvidenceIds(targetHypothesis.refutingEvidenceIds);
      if (refuteIds) parts.push(`（${refuteIds}）`);
    }
    causeSub = parts.join('');
  } else if (cause) {
    causeMain = cause.title;
    causeSub = cause.detail;
  } else {
    causeMain = '案件数据不可见或已归档';
  }

  const causeLabel =
    approval.kind === 'root_cause'
      ? '调查原因 · 候选根因'
      : approval.kind === 'scope'
        ? '调查缘起 · 范围草稿'
        : '调查原因 · 已确认根因';
  const planLabel =
    approval.kind === 'scope'
      ? '下一步'
      : approval.kind === 'root_cause'
        ? '确认后的处置办法'
        : 'Agent 处置办法';

  return (
    <div className="approval-facts">
      <div className="approval-fact">
        <div className="approval-fact-label">
          <Search size={12} strokeWidth={2.1} />
          {causeLabel}
        </div>
        <p className="approval-fact-main">{causeMain}</p>
        {causeSub && <p className="approval-fact-sub">{causeSub}</p>}
      </div>

      <div className="approval-fact">
        <div className="approval-fact-label">
          <ListChecks size={12} strokeWidth={2.1} />
          {planLabel}
        </div>
        {hasPlan && plan ? (
          <>
            <ActionPlanList actions={plan.actions} />
            <p className="approval-fact-sub">
              {approval.kind === 'report'
                ? `措施清单 ${plan.version} 已批准；由责任人执行，不自动写回 QMS。`
                : `措施清单 ${plan.version} · 批准后由责任人执行，不自动写回 QMS。`}
            </p>
          </>
        ) : (
          <>
            <p className="approval-fact-main">
              {approval.kind === 'scope'
                ? '批准范围后进入 S3：生成 6M1E 假设 → 验证探针 → 根因确认；当前尚无处置措施。'
                : approval.kind === 'root_cause'
                  ? '确认根因后由 Agent 生成围堵与纠正措施草稿（隔离 / 工艺 / 设备），需再次人工审批。'
                  : '未记录结构化措施清单（历史案件）。'}
            </p>
            <p className="approval-fact-sub">
              {approval.kind === 'scope'
                ? 'Agent 只读取证，不自动扩大范围或执行措施。'
                : approval.kind === 'root_cause'
                  ? '批准前不执行任何动作，不自动写回 QMS。'
                  : '报告签核后结案，知识写回需另行审批。'}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
