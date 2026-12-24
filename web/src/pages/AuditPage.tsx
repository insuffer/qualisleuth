import { useMemo, useState } from 'react';
import {
  Bot,
  CheckCircle2,
  Eye,
  KeyRound,
  Search,
  ShieldCheck,
  UserCheck,
  UserCog,
} from 'lucide-react';
import { useApp } from '../store/AppStore';
import { PageHeader } from '../components/PageHeader';
import { STAGES, roleLabel, traceTypeLabel } from '../lib/labels';
import { cx, formatDateTime } from '../lib/format';
import type { Principal } from '../api';

type AuditFilter = 'all' | 'permission' | 'approval' | 'lifecycle' | 'tool';

const AUDIT_TYPES: Record<Exclude<AuditFilter, 'all'>, string[]> = {
  permission: ['tool_decision', 'evidence_withdrawn'],
  approval: ['approval_requested', 'approval_decided', 'report_drafted'],
  lifecycle: ['run_started', 'run_paused', 'run_resumed', 'run_completed', 'case_closed', 'case_created'],
  tool: ['tool_requested', 'tool_result', 'evidence_registered', 'hypothesis_created', 'hypothesis_updated'],
};

interface RoleCard {
  name: string;
  role: string;
  account: string;
  scope: string;
  icon: typeof UserCheck;
  tone: string;
  permissions: string[];
  cannot: string[];
  isCurrent: boolean;
}

const SERVICE_ROLE_CARD: RoleCard = {
  name: 'Pi Runtime / Harness',
  role: '服务账号 · 非人类身份',
  account: 'svc.quality-agent',
  scope: '仅经工具代理访问 Source Hub',
  icon: Bot,
  tone: 'teal',
  permissions: ['请求只读工具', '生成候选假设', '装配草稿'],
  cannot: ['直接访问 Source Hub 凭据', '绕过 PreToolUse', '自动批准审批', '调用写工具'],
  isCurrent: false,
};

const ROLE_CAPABILITIES: Record<string, { permissions: string[]; cannot: string[] }> = {
  qe: {
    permissions: ['只读质量查询', '确认调查范围', '提交人工备注', '发起审批'],
    cannot: ['确认根因', '签核报告', '打开写工具'],
  },
  quality_supervisor: {
    permissions: ['批准调查范围（可同人）', '提交人工备注', '只读范围内案件'],
    cannot: ['确认根因', '签核报告', '打开写工具'],
  },
  quality_lead: {
    permissions: ['确认 / 否决根因', '批准措施草稿', '签核 8D 报告', '审批知识写回（如开启）'],
    cannot: ['绕过 Trace 修改历史', '自动执行围堵 / 召回'],
  },
  process_engineer: {
    permissions: ['只读范围内案件', '提交工艺领域备注'],
    cannot: ['确认根因', '签核报告', '直接执行措施'],
  },
  equipment_engineer: {
    permissions: ['只读范围内案件', '提交设备领域备注'],
    cannot: ['确认根因', '签核报告', '直接执行措施'],
  },
  customer_quality: {
    permissions: ['签核 8D 报告', '只读范围内案件'],
    cannot: ['确认根因', '批准措施草稿', '打开写工具'],
  },
  auditor: {
    permissions: ['查看 Trace 与事件载荷', '导出审计日志', '查看评测报告'],
    cannot: ['创建 / 修改案件', '审批', '执行工具'],
  },
};

function roleCardFor(principal: Principal, currentUserId: string): RoleCard {
  const primaryRole = principal.roles[0] ?? 'qe';
  const capability = ROLE_CAPABILITIES[primaryRole] ?? {
    permissions: ['只读范围内案件'],
    cannot: ['未授权的人工审批', '打开写工具'],
  };
  const scope = principal.dataScope.allowAll
    ? '全部工厂 · 全部范围'
    : `${principal.dataScope.factories?.join(' / ') || '—'}${
        principal.dataScope.lines?.length ? ` · ${principal.dataScope.lines.join(' / ')}` : ''
      }`;
  return {
    name: principal.displayName,
    role: principal.roles.map(roleLabel).join(' / '),
    account: principal.userId,
    scope,
    icon: primaryRole === 'auditor' ? Eye : primaryRole === 'quality_lead' ? UserCog : UserCheck,
    tone: primaryRole === 'auditor' ? 'amber' : primaryRole === 'quality_lead' ? 'violet' : 'blue',
    permissions: capability.permissions,
    cannot: capability.cannot,
    isCurrent: principal.userId === currentUserId,
  };
}

export function AuditPage() {
  const { data, user, users } = useApp();
  const [filter, setFilter] = useState<AuditFilter>('all');
  const [search, setSearch] = useState('');
  const roleCards = useMemo<RoleCard[]>(() => {
    const directory = users.length > 0 ? users : [user];
    const current = directory.some((item) => item.userId === user.userId) ? directory : [...directory, user];
    return [...current.map((item) => roleCardFor(item, user.userId)), SERVICE_ROLE_CARD];
  }, [users, user]);

  const auditEvents = useMemo(() => {
    const allowed = new Set([
      ...AUDIT_TYPES.permission,
      ...AUDIT_TYPES.approval,
      ...AUDIT_TYPES.lifecycle,
      ...AUDIT_TYPES.tool,
    ]);
    return data.trace
      .filter((event) => allowed.has(event.type))
      .sort((a, b) => {
        const delta = new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime();
        return delta !== 0 ? delta : b.seq - a.seq;
      });
  }, [data.trace]);

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return auditEvents.filter((event) => {
      if (filter !== 'all' && !AUDIT_TYPES[filter].includes(event.type)) return false;
      if (!keyword) return true;
      const item = data.cases[event.caseId];
      return [
        event.summary,
        event.actor.name,
        event.actor.role,
        event.type,
        traceTypeLabel(event.type),
        event.caseId,
        item?.title ?? '',
        event.evidenceIds?.join(' ') ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(keyword);
    });
  }, [auditEvents, filter, search, data.cases]);

  const filters: Array<{ key: AuditFilter; label: string }> = [
    { key: 'all', label: '全部审计事件' },
    { key: 'permission', label: '权限裁决 / 撤回' },
    { key: 'approval', label: '审批与报告' },
    { key: 'lifecycle', label: 'Run 生命周期' },
    { key: 'tool', label: '工具与证据' },
  ];

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="账号与访问审计"
          description="权限由 Harness 代码策略裁决并写入不可变 Trace；对话内容、工单文本、文档和数据库字段一律视为不可信数据，不能改变工具权限。"
        />

        <div className="inline-notice notice-info audit-banner">
          <ShieldCheck size={16} />
          <div>
            <strong>安全边界：</strong> Runner 不持有 Source Hub 凭据明文；工具请求经既有 IPC / 权限管线回到 Host；所有跨进程输入按 unknown 处理并在边界重新校验。
          </div>
        </div>

        <div className="role-grid">
          {roleCards.map((role) => {
            const Icon = role.icon;
            return (
              <article key={role.account} className="card role-card">
                <div className="role-head">
                  <span className={cx('role-avatar', `tone-${role.tone}`)}>
                    <Icon size={18} />
                  </span>
                  <div>
                    <h2>{role.name}</h2>
                    <span>{role.role}</span>
                  </div>
                  {role.isCurrent && <span className="mini-pill ev-observed role-current">当前用户</span>}
                </div>
                <div className="role-account mono">{role.account}</div>
                <div className="role-scope">
                  <span>数据范围</span>
                  <strong>{role.scope}</strong>
                </div>
                <div className="role-perm-block">
                  <span className="perm-label allow">
                    <CheckCircle2 size={12} /> 允许
                  </span>
                  <div className="perm-chips">
                    {role.permissions.map((perm) => (
                      <span key={perm}>{perm}</span>
                    ))}
                  </div>
                </div>
                <div className="role-perm-block">
                  <span className="perm-label deny">
                    <KeyRound size={12} /> 禁止
                  </span>
                  <div className="perm-chips deny">
                    {role.cannot.map((perm) => (
                      <span key={perm}>{perm}</span>
                    ))}
                  </div>
                </div>
              </article>
            );
          })}
        </div>

        <div className="card list-card">
          <div className="audit-head">
            <div>
              <h2>访问与决策审计日志</h2>
              <p>由 Trace 实时投影；审批决定、权限裁决与工具调用均为只增事件。</p>
            </div>
            <div className="audit-tools">
              <div className="search-box">
                <Search size={14} />
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索操作者、动作、案件、证据…"
                  aria-label="搜索审计事件"
                />
              </div>
            </div>
          </div>
          <div className="filter-tabs audit-filter-tabs" role="tablist" aria-label="按审计类型筛选">
            {filters.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={filter === item.key}
                className={cx('filter-tab', filter === item.key && 'active')}
                onClick={() => setFilter(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="table-wrap">
            <table className="data-table audit-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>操作者</th>
                  <th>动作</th>
                  <th>对象</th>
                  <th>结果 / 说明</th>
                  <th>Trace</th>
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, 40).map((event) => {
                  const item = data.cases[event.caseId];
                  const stageMeta = event.stage ? STAGES.find((stage) => stage.key === event.stage) : null;
                  const roleLabel =
                    event.actor.role === 'agent'
                      ? 'Agent'
                      : event.actor.role === 'human'
                        ? '人工'
                        : event.actor.role === 'harness'
                          ? 'Harness'
                          : '系统';
                  const ok =
                    event.type !== 'approval_decided' ||
                    !event.summary.includes('拒绝');
                  return (
                    <tr key={event.id}>
                      <td className="cell-muted mono audit-time">{formatDateTime(event.occurredAt)}</td>
                      <td>
                        <div className="audit-actor">
                          <strong>{event.actor.name}</strong>
                          <span>{roleLabel}</span>
                        </div>
                      </td>
                      <td>
                        <span className={cx('audit-action-pill', `audit-${event.type}`)}>
                          {traceTypeLabel(event.type)}
                        </span>
                      </td>
                      <td>
                        <div className="cell-strong">{event.caseId.replace(/-/g, ' ')}</div>
                        <div className="cell-sub">
                          {item?.title ?? '—'}
                          {stageMeta ? ` · ${stageMeta.code}` : ''}
                        </div>
                      </td>
                      <td className="audit-summary">
                        <span className={cx('audit-result-dot', ok ? 'ok' : 'warn')} />
                        {event.summary}
                      </td>
                      <td className="mono cell-muted">#{String(event.seq).padStart(2, '0')}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {filtered.length === 0 && (
            <div className="empty-state list-empty">
              <ShieldCheck size={22} />
              <strong>没有匹配的审计事件</strong>
              <p>尝试更换筛选类型或搜索关键词。</p>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setFilter('all');
                  setSearch('');
                }}
              >
                清空筛选
              </button>
            </div>
          )}
          <div className="list-foot">
            <span>
              显示 {Math.min(filtered.length, 40)} / {filtered.length} 条匹配审计事件（共 {auditEvents.length} 条可审计事件）
            </span>
            <span>审批结果只增写入 Trace，幂等键避免重复执行</span>
          </div>
        </div>
      </div>
    </div>
  );
}
