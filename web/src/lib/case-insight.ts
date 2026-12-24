import type { PolicyView, Principal } from '../api';
import type {
  ActionItem,
  ActionPlan,
  Approval,
  ApprovalKind,
  Hypothesis,
  InvestigationCase,
} from '../types';
import {
  ACTION_CATEGORY_LABEL,
  APPROVAL_KIND_LABEL,
  APPROVAL_KIND_SHORT,
  APPROVAL_STATUS_META,
  roleLabel,
  rolesLabel,
} from './labels';

export type InsightTone = 'green' | 'amber' | 'red' | 'blue' | 'gray';
export type IdentityTone = 'ok' | 'warn' | 'muted';

const DEFAULT_GATE_ROLES: Record<ApprovalKind, string[]> = {
  scope: ['qe', 'quality_supervisor'],
  root_cause: ['quality_lead'],
  actions: ['quality_lead'],
  report: ['quality_lead', 'customer_quality'],
};

export interface GateMeta {
  kind: ApprovalKind;
  label: string;
  roleText: string;
  anyOf: string[];
  requireSeparateApprover: boolean;
  ruleText: string;
}

export interface CaseCauseInsight {
  state: 'pending' | 'testing' | 'candidate' | 'confirmed' | 'unlocated' | 'archived';
  badge: string;
  tone: InsightTone;
  hypothesisId?: string;
  title: string;
  detail: string;
  /** 用于案件列表的单行摘要。 */
  brief: string;
}

export interface CaseDispositionInsight {
  state: 'not_ready' | 'draft' | 'pending' | 'approved' | 'returned' | 'rejected' | 'expired' | 'archived' | 'none';
  badge: string;
  tone: InsightTone;
  actions: ActionItem[];
  version?: string;
  headline: string;
  note: string;
}

export interface ApprovalRequirement {
  groups: string[][];
  singleGroup: boolean;
  rolesText: string;
  requirementText: string;
  peopleText: string;
  ruleNote: string;
}

export interface CaseApprovalInsight {
  mode: 'pending' | 'next' | 'done' | 'none';
  kind?: ApprovalKind;
  badge: string;
  tone: InsightTone;
  headline: string;
  requirement: string;
  people: string;
  rule: string;
  identity: string;
  identityTone: IdentityTone;
  note?: string;
  pending?: Approval;
  actionable?: boolean;
}

/* ------------------------------------------------------------------ */
/* Role / requirement formatting                                       */
/* ------------------------------------------------------------------ */

function groupRoleText(group: readonly string[]): string {
  return group.map(roleLabel).join(' / ');
}

function formatGroupPeople(group: readonly string[], users: readonly Principal[]): string {
  return group
    .map((role) => {
      const names = users.filter((u) => (u.roles as readonly string[]).includes(role)).map((u) => u.displayName);
      return names.length > 0 ? `${roleLabel(role)}（${names.join(' / ')}）` : roleLabel(role);
    })
    .join(' 或 ');
}

export function isApprovalActionable(approval: Approval, userId: string, roles: readonly string[]): boolean {
  if (approval.status !== 'pending') return false;
  const groups = approval.requiredApproverGroups ?? [];
  if (groups.length === 0) return false;
  const signatures = approval.signatures ?? [];
  if (signatures.some((signature) => signature.userId === userId)) return false;
  if (approval.requireSeparateApprover && approval.requestedBy?.userId === userId) return false;
  return groups.some(
    (group, index) =>
      !signatures.some((signature) => signature.groupIndex === index) &&
      group.some((role) => roles.includes(role)),
  );
}

export function describeApprovalRequirement(
  approval: Approval,
  users: readonly Principal[],
): ApprovalRequirement {
  const groups = approval.requiredApproverGroups ?? [];
  const singleGroup = groups.length === 1;
  const rolesText = groups.map(groupRoleText).join(' + ') || '待配置审批角色';
  const requirementText =
    groups.length === 0
      ? '待配置审批角色'
      : singleGroup
        ? `需 1 人：${groupRoleText(groups[0]!)}`
        : `需 ${groups.length} 组会签：${rolesText}`;
  const peopleText = groups.map((group) => formatGroupPeople(group, users)).join(' + ');
  return {
    groups,
    singleGroup,
    rolesText,
    requirementText,
    peopleText,
    ruleNote: approval.requireSeparateApprover ? '四眼原则：发起人不可自批' : '允许同一人批准',
  };
}

export function describeGate(kind: ApprovalKind, policy: PolicyView | null): GateMeta {
  const cfg = policy?.approvalPolicy?.eligibleRolesByKind?.[kind];
  const anyOf = cfg?.anyOf?.length ? cfg.anyOf : DEFAULT_GATE_ROLES[kind];
  const requireSeparateApprover = cfg?.requireSeparateApprover ?? kind !== 'scope';
  const roleText = anyOf.map(roleLabel).join(' / ');
  return {
    kind,
    label: APPROVAL_KIND_LABEL[kind],
    roleText,
    anyOf,
    requireSeparateApprover,
    ruleText: requireSeparateApprover
      ? '1 人通过 · 四眼原则（发起人不可自批）'
      : '1 人通过 · 允许同一人批准',
  };
}

export function nextApprovalGate(caseItem: InvestigationCase, policy: PolicyView | null): GateMeta {
  let kind: ApprovalKind = 'scope';
  if (caseItem.stage === 'hypothesis_generation' || caseItem.stage === 'hypothesis_testing') {
    kind = 'root_cause';
  } else if (caseItem.stage === 'actions') {
    kind = 'actions';
  } else if (caseItem.stage === 'reporting') {
    kind = 'report';
  }
  return describeGate(kind, policy);
}

/** 全流程审批身份路径（按当前策略渲染，不写死角色）。 */
export function approvalRuleSummary(policy: PolicyView | null): string {
  const parts: string[] = [];
  (['scope', 'root_cause', 'actions', 'report'] as ApprovalKind[]).forEach((kind) => {
    const gate = describeGate(kind, policy);
    const rule = gate.requireSeparateApprover ? '四眼' : '可同人';
    let text = `${APPROVAL_KIND_SHORT[kind]} ${gate.roleText}（${rule}）`;
    if (kind === 'actions' && policy?.approvalPolicy?.actionCountersignEnabled !== false) {
      text += ` + 按措施类别追加工艺 / 设备会签组`;
    }
    parts.push(text);
  });
  return parts.join(' → ');
}

function byEvidenceScore(a: Hypothesis, b: Hypothesis): number {
  return b.supportingEvidenceIds.length - a.supportingEvidenceIds.length || a.id.localeCompare(b.id);
}

/* ------------------------------------------------------------------ */
/* 1. 调查原因 / 根因                                                   */
/* ------------------------------------------------------------------ */

export function getCaseCauseInsight(caseItem: InvestigationCase): CaseCauseInsight {
  const hypotheses = caseItem.hypotheses ?? [];
  const confirmed = hypotheses.find((item) => item.status === 'confirmed');
  const supported = hypotheses
    .filter((item) => item.status === 'supported')
    .sort(byEvidenceScore)[0];

  const countDetail = (h: Hypothesis): string => {
    const parts = [`支持 ${h.supportingEvidenceIds.length} 条证据`];
    if (h.refutingEvidenceIds.length > 0) parts.push(`反证 ${h.refutingEvidenceIds.length} 条`);
    if (h.note) parts.push(h.note);
    return parts.join(' · ');
  };

  if (confirmed) {
    return {
      state: 'confirmed',
      badge: '已确认根因',
      tone: 'green',
      hypothesisId: confirmed.id,
      title: `${confirmed.id}：${confirmed.statement}`,
      detail: countDetail(confirmed),
      brief: `已确认根因 ${confirmed.id}：${confirmed.statement}`,
    };
  }

  if (caseItem.status === 'unlocated') {
    const candidate = supported ?? hypotheses[0];
    return {
      state: 'unlocated',
      badge: '未定位',
      tone: 'red',
      ...(candidate ? { hypothesisId: candidate.id } : {}),
      title: candidate ? `${candidate.id}：${candidate.statement}` : '现有证据不足以确认根因',
      detail: candidate
        ? `${countDetail(candidate)} · 根因准入规则未全部满足`
        : '不强行给出根因，证据与反证完整保留',
      brief: candidate
        ? `未定位 · ${candidate.id} 证据不足：${candidate.statement}`
        : '未定位 · 现有证据不足以确认根因',
    };
  }

  if (caseItem.stage === 'root_cause_review') {
    if (supported) {
      return {
        state: 'candidate',
        badge: '待确认候选根因',
        tone: 'amber',
        hypothesisId: supported.id,
        title: `${supported.id}：${supported.statement}`,
        detail: `${countDetail(supported)} · 待质量负责人确认`,
        brief: `候选根因 ${supported.id}：${supported.statement}（待质量负责人确认）`,
      };
    }
    return {
      state: 'candidate',
      badge: '待裁定 · 证据不足',
      tone: 'amber',
      title: '无达到准入规则的候选根因，待质量负责人裁定是否未定位',
      detail: `已登记 ${hypotheses.length} 条假设，均未满足根因准入规则`,
      brief: '证据不足 · 待质量负责人裁定是否未定位',
    };
  }

  if (caseItem.stage === 'hypothesis_testing') {
    if (supported) {
      return {
        state: 'testing',
        badge: '验证中 · 领先假设',
        tone: 'blue',
        hypothesisId: supported.id,
        title: `${supported.id}：${supported.statement}`,
        detail: `${countDetail(supported)} · 完成全部探针后提交根因确认`,
        brief: `验证中 · 领先假设 ${supported.id}：${supported.statement}`,
      };
    }
    const first = hypotheses.find((item) => item.status !== 'refuted');
    return {
      state: 'testing',
      badge: '验证中',
      tone: 'blue',
      ...(first ? { hypothesisId: first.id } : {}),
      title: hypotheses.length > 0 ? `已登记 ${hypotheses.length} 条假设，尚无领先候选` : '尚未登记可验证假设',
      detail: hypotheses.length > 0
        ? '执行验证探针（SPI / 炉温复测 / 相似案例）更新支持与反驳证据'
        : '需先人工添加至少一条可验证假设才能继续调查',
      brief: hypotheses.length > 0 ? `验证中 · 尚无领先假设（已登记 ${hypotheses.length} 条）` : '验证中 · 尚未登记假设',
    };
  }

  if (caseItem.stage === 'hypothesis_generation') {
    const first = hypotheses.find((item) => item.status !== 'refuted') ?? hypotheses[0];
    return {
      state: 'pending',
      badge: hypotheses.length > 0 ? '待验证' : '待生成假设',
      tone: 'blue',
      ...(first ? { hypothesisId: first.id } : {}),
      title: first ? `${first.id}：${first.statement}` : '尚未生成假设',
      detail:
        hypotheses.length > 0
          ? `已生成 ${hypotheses.length} 条 6M1E 假设，继续调查将进入 S4 验证`
          : '添加至少一条可验证假设后继续进入 S4 假设检验',
      brief:
        hypotheses.length > 0
          ? `待验证 · 已生成 ${hypotheses.length} 条假设（${first?.id ?? '—'}：${first?.statement ?? ''}）`
          : '待验证 · 尚未生成假设',
    };
  }

  if (caseItem.archived || caseItem.status === 'completed') {
    return {
      state: 'archived',
      badge: '历史归档',
      tone: 'gray',
      title: caseItem.conclusion?.text || '历史归档案件，未记录结构化根因',
      detail: '历史归档只作参考，不替代当前案件取证',
      brief: '历史归档 · 未记录结构化根因',
    };
  }

  const defectLine = `${caseItem.defect} 异常（${caseItem.product} / ${caseItem.line}）`;
  const hintByStage: Record<string, string> = {
    intake: '尚在 S0 受理：补充缺陷现象、批次与时间窗',
    fact_finding: 'S1 事实取证中：先确认关键事实与可追溯证据',
    scope: 'S2 范围界定中：批准调查范围后生成 6M1E 假设并验证根因',
  };
  return {
    state: 'pending',
    badge: '原因待定位',
    tone: 'gray',
    title: `缺陷现象：${defectLine}`,
    detail: hintByStage[caseItem.stage] ?? '根因尚待调查确认',
    brief: `待定位 · ${defectLine}`,
  };
}

/* ------------------------------------------------------------------ */
/* 2. Agent 处置办法                                                    */
/* ------------------------------------------------------------------ */

export function getCaseDispositionInsight(
  caseItem: InvestigationCase,
  approvals: readonly Approval[],
): CaseDispositionInsight {
  const latestActions = [...approvals]
    .filter((item) => item.kind === 'actions')
    .sort(
      (a, b) =>
        Date.parse(b.requestedAt) - Date.parse(a.requestedAt) || b.id.localeCompare(a.id),
    )[0];
  const plan: ActionPlan | undefined = caseItem.actionPlan;

  if (plan && plan.actions.length > 0) {
    const base = {
      actions: plan.actions,
      version: plan.version,
    };
    if (latestActions?.status === 'pending') {
      return {
        ...base,
        state: 'pending',
        badge: '草稿待审批',
        tone: 'amber',
        headline: `措施草稿 ${plan.version}（${plan.actions.length} 项）`,
        note: '待人工审批；批准前不执行，Agent 不自动写回 QMS。',
      };
    }
    if (latestActions?.status === 'approved') {
      return {
        ...base,
        state: 'approved',
        badge: '已批准 · 待执行',
        tone: 'green',
        headline: `已批准措施 ${plan.version}（${plan.actions.length} 项）`,
        note: `已由 ${latestActions.decidedBy ?? '审批人'} 批准（${latestActions.id}）；由责任人执行，不自动写回 QMS。`,
      };
    }
    if (
      latestActions &&
      (latestActions.status === 'returned' ||
        latestActions.status === 'rejected' ||
        latestActions.status === 'expired')
    ) {
      const statusLabel = APPROVAL_STATUS_META[latestActions.status].label;
      return {
        ...base,
        state: latestActions.status,
        badge: `草稿${statusLabel}`,
        tone: latestActions.status === 'expired' ? 'amber' : 'red',
        headline: `上一版措施草稿 ${plan.version}（${plan.actions.length} 项）`,
        note: `${latestActions.id} 已${statusLabel}；需重新提交或修改后再次审批，当前不执行。`,
      };
    }
    return {
      ...base,
      state: 'draft',
      badge: '措施草稿',
      tone: 'blue',
      headline: `措施草稿 ${plan.version}（${plan.actions.length} 项）`,
      note: '待提交人工审批；批准前不执行。',
    };
  }

  if (caseItem.status === 'unlocated') {
    return {
      state: 'none',
      badge: '不生成措施',
      tone: 'gray',
      actions: [],
      headline: '根因未定位，不生成纠正措施草稿',
      note: '证据、反证与假设完整保留，等待补充验证或人工升级。',
    };
  }
  if (caseItem.status === 'cancelled') {
    return {
      state: 'none',
      badge: '已关闭',
      tone: 'gray',
      actions: [],
      headline: '案件已关闭，不生成新的处置措施',
      note: '已有证据、时间线与审批记录保留。',
    };
  }
  if (caseItem.status === 'completed' || caseItem.archived) {
    return {
      state: 'archived',
      badge: '历史归档',
      tone: 'gray',
      actions: [],
      headline: '历史案件未保留结构化措施清单',
      note: '可在报告与时间线中查看当年处置记录。',
    };
  }
  if (caseItem.stage === 'actions') {
    return {
      state: 'not_ready',
      badge: '待生成 · 待提交',
      tone: 'blue',
      actions: [],
      headline: '根因已确认，等待生成围堵与纠正措施草稿',
      note: '点击「继续调查」生成措施草稿并提交审批；批准前不执行任何动作。',
    };
  }
  if (caseItem.stage === 'root_cause_review') {
    return {
      state: 'not_ready',
      badge: '待根因确认后生成',
      tone: 'gray',
      actions: [],
      headline: '根因确认后由 Agent 生成围堵与纠正措施草稿',
      note: '包含隔离 / 工艺 / 设备三类措施；需人工审批，批准前不执行。',
    };
  }
  return {
    state: 'not_ready',
    badge: '待根因确认后生成',
    tone: 'gray',
    actions: [],
    headline: '先完成取证与根因确认，再生成处置措施',
    note: 'Agent 仅生成措施草稿，需人工审批且不自动写入 QMS。',
  };
}

/* ------------------------------------------------------------------ */
/* 3. 需要什么身份审批                                                  */
/* ------------------------------------------------------------------ */

export function getCaseApprovalInsight(
  caseItem: InvestigationCase,
  approvals: readonly Approval[],
  user: Principal,
  users: readonly Principal[],
  policy: PolicyView | null,
): CaseApprovalInsight {
  const sorted = [...approvals].sort(
    (a, b) =>
      Date.parse(b.requestedAt) - Date.parse(a.requestedAt) || b.id.localeCompare(a.id),
  );
  const pending = sorted.find((item) => item.status === 'pending');
  const latest = sorted[0];

  if (pending) {
    const requirement = describeApprovalRequirement(pending, users);
    const actionable = isApprovalActionable(pending, user.userId, user.roles);
    const alreadySigned = (pending.signatures ?? []).some((signature) => signature.userId === user.userId);
    const selfConflict = Boolean(
      pending.requireSeparateApprover && pending.requestedBy?.userId === user.userId,
    );
    let identity = `当前：${user.displayName}（${rolesLabel(user.roles)}）· 需切换为${requirement.rolesText}`;
    let identityTone: IdentityTone = 'warn';
    if (actionable) {
      identity = `当前：${user.displayName}（${rolesLabel(user.roles)}）· 可审批`;
      identityTone = 'ok';
    } else if (alreadySigned) {
      identity = '当前身份已签名，等待其他会签角色组';
      identityTone = 'muted';
    } else if (selfConflict) {
      identity = `当前：${user.displayName} · 四眼原则下发起人不可自批`;
      identityTone = 'warn';
    }
    return {
      mode: 'pending',
      kind: pending.kind,
      badge: actionable ? '待你审批' : '待他人审批',
      tone: actionable ? 'amber' : 'gray',
      headline: `待审批：${pending.title}`,
      requirement: requirement.requirementText,
      people: requirement.peopleText,
      rule: requirement.ruleNote,
      identity,
      identityTone,
      pending,
      actionable,
    };
  }

  if (caseItem.status === 'completed') {
    const reportApproval =
      sorted.find((item) => item.kind === 'report' && item.status === 'approved') ?? latest;
    const signer =
      reportApproval?.decidedBy ??
      reportApproval?.signatures?.[0]?.name ??
      undefined;
    return {
      mode: 'done',
      kind: 'report',
      badge: '全部审批完成',
      tone: 'green',
      headline: '8D 报告已签核，案件已结案',
      requirement: '无需继续审批',
      people: '',
      rule: '已按审批责任矩阵完成签核',
      identity: signer ? `签核人：${signer}` : '历史归档案件（无结构化审批记录）',
      identityTone: 'muted',
      ...(reportApproval ? { note: `最后一单：${reportApproval.id}` } : {}),
    };
  }

  if (caseItem.status === 'cancelled') {
    return {
      mode: 'none',
      badge: '已关闭',
      tone: 'gray',
      headline: '案件已关闭，无需审批',
      requirement: '无需审批',
      people: '',
      rule: '待审批单已自动失效',
      identity: '当前不可再提交或批准审批',
      identityTone: 'muted',
      ...(latest ? { note: `最近记录：${latest.id}` } : {}),
    };
  }

  if (caseItem.status === 'unlocated') {
    const rootCauseApproval = sorted.find((item) => item.kind === 'root_cause');
    return {
      mode: 'none',
      badge: '未定位',
      tone: 'red',
      headline: '根因未定位，不进入措施 / 报告审批',
      requirement: '无后续审批',
      people: '',
      rule: '证据不足时保持未定位，不强行给出根因',
      identity: rootCauseApproval?.decidedBy
        ? `裁定人：${rootCauseApproval.decidedBy}`
        : '等待补充验证或人工升级',
      identityTone: 'muted',
      ...(latest ? { note: `最近记录：${latest.id}（${APPROVAL_KIND_LABEL[latest.kind]}）` } : {}),
    };
  }

  const gate = nextApprovalGate(caseItem, policy);
  const canEverApprove = gate.anyOf.some((role) => (user.roles as readonly string[]).includes(role));
  const rework =
    latest && ['returned', 'rejected', 'expired'].includes(latest.status) ? latest : undefined;
  const requirementText = `需 1 人：${gate.roleText}`;
  return {
    mode: 'next',
    kind: gate.kind,
    badge: rework ? '待重新提交' : '下一审批',
    tone: rework ? 'amber' : 'blue',
    headline: `下一步审批：${gate.label}`,
    requirement: requirementText,
    people: formatGroupPeople(gate.anyOf, users),
    rule: gate.ruleText,
    identity: canEverApprove
      ? `当前：${user.displayName}（${rolesLabel(user.roles)}）· 届时可审批`
      : `当前：${user.displayName}（${rolesLabel(user.roles)}）· 届时需切换为${gate.roleText}`,
    identityTone: canEverApprove ? 'ok' : 'muted',
    ...(rework
      ? {
          note: `上一审批单 ${rework.id} ${APPROVAL_STATUS_META[rework.status].label}，需重新提交后再审批`,
        }
      : { note: '当前阶段无待审批事项，到达门禁后由上述身份审批' }),
  };
}

/* ------------------------------------------------------------------ */
/* 审批卡上下文字段（具体审批对象的“原因 / 处置”）                       */
/* ------------------------------------------------------------------ */

export function getActionPlanBrief(plan: ActionPlan | undefined): string {
  if (!plan || plan.actions.length === 0) return '';
  return plan.actions
    .map((action) => `${ACTION_CATEGORY_LABEL[action.category]}：${action.description}`)
    .join('；');
}

/** 案件列表中每行展示的三行摘要：原因 / 处置 / 审批。 */
export function getCaseListSummary(
  caseItem: InvestigationCase,
  approvals: readonly Approval[],
  user: Principal,
  users: readonly Principal[],
  policy: PolicyView | null,
): { cause: string; disposition: string; approval: string } {
  const caseApprovals = approvals.filter((item) => item.caseId === caseItem.id);
  const cause = getCaseCauseInsight(caseItem);
  const disposition = getCaseDispositionInsight(caseItem, caseApprovals);
  const approval = getCaseApprovalInsight(caseItem, caseApprovals, user, users, policy);

  const dispositionText =
    disposition.actions.length > 0
      ? `${disposition.badge} · ${getActionPlanBrief(caseItem.actionPlan)}`
      : disposition.headline;

  let approvalText: string;
  if (approval.mode === 'pending') {
    approvalText = `${approval.badge} · ${approval.requirement}`;
  } else if (approval.mode === 'next') {
    approvalText = `${approval.note?.startsWith('上一审批单') ? '待重新提交' : '下一审批'} · ${approval.requirement}`;
  } else if (approval.mode === 'done') {
    const report = caseApprovals
      .filter((item) => item.kind === 'report' && item.status === 'approved')
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))[0];
    const signer = report?.decidedBy ?? report?.signatures?.[0]?.name;
    approvalText = signer ? `已签核 · ${signer}` : '已结案 · 无需审批';
  } else if (caseItem.status === 'unlocated') {
    approvalText = '未定位 · 无后续审批';
  } else if (caseItem.status === 'cancelled') {
    approvalText = '已关闭 · 无需审批';
  } else {
    approvalText = approval.headline;
  }

  return { cause: cause.brief, disposition: dispositionText, approval: approvalText };
}
