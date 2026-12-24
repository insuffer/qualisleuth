import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Download,
  Filter,
  Hand,
  History,
  Search,
  Settings2,
  ShieldCheck,
  User,
} from 'lucide-react';
import { useApp } from '../store/AppStore';
import { navigate } from '../lib/router';
import { PageHeader } from '../components/PageHeader';
import { STAGES, traceTypeLabel } from '../lib/labels';
import { cx, formatDateTime } from '../lib/format';
import type { TraceEvent } from '../types';

interface TracePageProps {
  initialCaseId?: string;
  focusEvidenceId?: string;
}

type TypeFilter = 'all' | 'lifecycle' | 'stage' | 'tool' | 'evidence' | 'hypothesis' | 'approval';

const TYPE_FILTERS: Array<{ key: TypeFilter; label: string; types?: string[] }> = [
  { key: 'all', label: '全部事件' },
  { key: 'lifecycle', label: 'Run 生命周期', types: ['run_started', 'run_paused', 'run_resumed', 'run_completed', 'run_failed', 'case_created', 'case_closed'] },
  { key: 'stage', label: '阶段迁移', types: ['stage_changed'] },
  { key: 'tool', label: '工具与权限', types: ['tool_requested', 'tool_decision', 'tool_result', 'context_assembled'] },
  { key: 'evidence', label: '证据登记', types: ['evidence_registered', 'evidence_withdrawn', 'fact_updated'] },
  { key: 'hypothesis', label: '假设更新', types: ['hypothesis_created', 'hypothesis_updated'] },
  { key: 'approval', label: '审批与报告', types: ['approval_requested', 'approval_decided', 'report_drafted', 'human_note_added'] },
];

const ACTOR_ICON = {
  agent: Bot,
  human: User,
  harness: ShieldCheck,
  system: Settings2,
} as const;

export function TracePage({ initialCaseId, focusEvidenceId }: TracePageProps) {
  const { data, pushToast } = useApp();
  const defaultCaseId =
    data.currentCaseId && data.cases[data.currentCaseId] ? data.currentCaseId : data.caseOrder[0] ?? '';
  const preferredCase = initialCaseId && data.cases[initialCaseId] ? initialCaseId : defaultCaseId;
  const [caseId, setCaseId] = useState(preferredCase);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [search, setSearch] = useState('');
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (initialCaseId && data.cases[initialCaseId]) setCaseId(initialCaseId);
    else if (!data.cases[caseId]) setCaseId(preferredCase);
  }, [initialCaseId, data.cases, preferredCase, caseId]);

  const caseItem = data.cases[caseId] ?? (defaultCaseId ? data.cases[defaultCaseId] : undefined);
  const caseEvents = useMemo(
    () =>
      caseItem
        ? data.trace.filter((event) => event.caseId === caseItem.id).sort((a, b) => a.seq - b.seq)
        : [],
    [data.trace, caseItem],
  );

  useEffect(() => {
    if (focusEvidenceId && caseItem) {
      const hit = [...caseEvents].reverse().find((event) => event.evidenceIds?.includes(focusEvidenceId));
      if (hit) {
        setExpandedSeq(hit.seq);
        window.setTimeout(() => {
          document.getElementById(`trace-event-${hit.seq}`)?.scrollIntoView({
            block: 'center',
            behavior: 'smooth',
          });
        }, 120);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusEvidenceId, caseItem?.id]);

  const filtered = useMemo(() => {
    const config = TYPE_FILTERS.find((item) => item.key === typeFilter);
    const keyword = search.trim().toLowerCase();
    return caseEvents.filter((event) => {
      if (config?.types && !config.types.includes(event.type)) return false;
      if (!keyword) return true;
      return [
        String(event.seq),
        event.type,
        traceTypeLabel(event.type),
        event.summary,
        event.actor.name,
        event.evidenceIds?.join(' ') ?? '',
        event.hypothesisIds?.join(' ') ?? '',
        event.payload ? JSON.stringify(event.payload) : '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(keyword);
    });
  }, [caseEvents, typeFilter, search]);

  const stats = useMemo(() => {
    return {
      total: caseEvents.length,
      maxSeq: caseEvents.reduce((max, event) => Math.max(max, event.seq), 0),
      evidence: caseEvents.filter((event) => event.type === 'evidence_registered').length,
      hypothesis: caseEvents.filter((event) => event.type.startsWith('hypothesis_')).length,
      approvals: caseEvents.filter((event) => event.type.startsWith('approval_')).length,
    };
  }, [caseEvents]);

  const handleExport = () => {
    if (!caseItem) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      caseId: caseItem.id,
      runId: caseItem.runId,
      eventCount: caseEvents.length,
      events: caseEvents,
    };
    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `trace-${caseItem.id}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      pushToast(`已导出 ${caseEvents.length} 个 Trace 事件（JSON）`, 'success');
    } catch {
      pushToast('导出失败：当前浏览器环境不支持本地文件下载。', 'danger');
    }
  };

  const selectCase = (nextId: string) => {
    setCaseId(nextId);
    setExpandedSeq(null);
    setSearch('');
    setTypeFilter('all');
    listRef.current?.scrollTo({ top: 0 });
  };

  if (!caseItem) {
    return (
      <div className="page page-scroll">
        <div className="page-inner">
          <PageHeader
            title="Trace 回放"
            description="Trace 是不可变、只增的审计事件流，也是案件状态的事实源。"
          />
          <div className="card empty-state">
            <History size={24} />
            <strong>还没有可回放的 Trace</strong>
            <p>创建第一起调查案件后，Harness 写入的只增事件会出现在这里。</p>
            <button type="button" className="btn btn-primary-dark" onClick={() => navigate('/cases')}>
              前往调查案件
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="Trace 回放"
          description="Trace 是不可变、只增的审计事件流，也是案件状态的事实源；UI、假设账本与报告均可由事件按序折叠重建。"
          actions={
            <button type="button" className="btn btn-primary-dark" onClick={handleExport}>
              <Download size={14} />
              导出 Trace JSON
            </button>
          }
        />

        <div className="trace-controls card">
          <div className="trace-control-row">
            <div className="trace-field trace-case-select">
              <label htmlFor="trace-case">案件</label>
              <select
                id="trace-case"
                className="input"
                value={caseItem.id}
                onChange={(event) => selectCase(event.target.value)}
              >
                {data.caseOrder.map((id) => {
                  const item = data.cases[id];
                  return (
                    <option key={id} value={id}>
                      {id.replace(/-/g, ' ')} · {item.title}
                    </option>
                  );
                })}
              </select>
            </div>
            <div className="trace-field trace-search">
              <label htmlFor="trace-search">全文检索</label>
              <div className="search-box">
                <Search size={14} />
                <input
                  id="trace-search"
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="事件、摘要、EV-014、actor、payload…"
                />
              </div>
            </div>
            <div className="trace-stats">
              <div>
                <span>事件</span>
                <strong>{stats.total}</strong>
              </div>
              <div>
                <span>最大 seq</span>
                <strong className="mono">{stats.maxSeq}</strong>
              </div>
              <div>
                <span>证据登记</span>
                <strong>{stats.evidence}</strong>
              </div>
              <div>
                <span>假设变更</span>
                <strong>{stats.hypothesis}</strong>
              </div>
              <div>
                <span>审批事件</span>
                <strong>{stats.approvals}</strong>
              </div>
            </div>
          </div>
          <div className="trace-filter-row">
            <span className="trace-filter-label">
              <Filter size={13} />
              类型
            </span>
            <div className="filter-tabs compact">
              {TYPE_FILTERS.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={cx('filter-tab', typeFilter === item.key && 'active')}
                  onClick={() => setTypeFilter(item.key)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="card trace-board">
          <div className="trace-board-head">
            <div>
              <h2>
                {caseItem.id.replace(/-/g, ' ')} · {caseItem.title}
              </h2>
              <p>
                Run {caseItem.runId} · 当前阶段 {STAGES.find((s) => s.key === caseItem.stage)?.code}{' '}
                {STAGES.find((s) => s.key === caseItem.stage)?.label} · 最新状态由事件折叠得到
              </p>
            </div>
            <span className="trace-readonly-pill">
              <History size={13} />
              只读事件流
            </span>
          </div>

          {filtered.length === 0 ? (
            <div className="empty-state list-empty">
              <History size={22} />
              <strong>{caseEvents.length === 0 ? '该案件暂无 Trace 事件' : '没有符合筛选条件的事件'}</strong>
              <p>
                {caseEvents.length === 0
                  ? '创建案件或执行审批、工具调用、证据登记后，事件会按 seq 追加到这里。'
                  : '放宽类型筛选或清空搜索关键词后再试。'}
              </p>
              {caseEvents.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    setTypeFilter('all');
                    setSearch('');
                  }}
                >
                  清空筛选
                </button>
              )}
            </div>
          ) : (
            <div className="trace-list" ref={listRef}>
              {filtered.map((event) => (
                <TraceRow
                  key={event.id}
                  event={event}
                  expanded={expandedSeq === event.seq}
                  onToggle={() => setExpandedSeq(expandedSeq === event.seq ? null : event.seq)}
                  focusEvidenceId={focusEvidenceId}
                />
              ))}
            </div>
          )}
        </div>

        <div className="trace-legend">
          <span>
            <i className="legend-dot agent" /> Pi Runtime / Agent
          </span>
          <span>
            <i className="legend-dot human" /> 人工操作
          </span>
          <span>
            <i className="legend-dot harness" /> Harness 门禁
          </span>
          <span>
            <i className="legend-dot system" /> Source Hub / 系统
          </span>
          <span className="trace-legend-note">
            大体积原始响应存对象引用；Trace 仅保留内容哈希、{" "}
            <code>queryId</code> 与访问控制信息。
          </span>
        </div>
      </div>
    </div>
  );
}

function TraceRow({
  event,
  expanded,
  onToggle,
  focusEvidenceId,
}: {
  event: TraceEvent;
  expanded: boolean;
  onToggle: () => void;
  focusEvidenceId?: string;
}) {
  const ActorIcon = ACTOR_ICON[event.actor.role] ?? Hand;
  const stageMeta = event.stage ? STAGES.find((item) => item.key === event.stage) : undefined;
  const isFocus = Boolean(focusEvidenceId && event.evidenceIds?.includes(focusEvidenceId));
  return (
    <article
      id={`trace-event-${event.seq}`}
      className={cx('trace-row', expanded && 'expanded', isFocus && 'focus-hit')}
    >
      <div className="trace-seq-col">
        <span className="trace-seq">{String(event.seq).padStart(2, '0')}</span>
        <span className="trace-line" aria-hidden="true" />
      </div>
      <div className="trace-row-main">
        <button type="button" className="trace-row-head" onClick={onToggle} aria-expanded={expanded}>
          <div className="trace-row-top">
            <span className="trace-type">{traceTypeLabel(event.type)}</span>
            <span className="trace-type-code mono">{event.type}</span>
            {stageMeta && (
              <span className="trace-stage-chip">
                {stageMeta.code} {stageMeta.label}
              </span>
            )}
            {isFocus && <span className="focus-tag">聚焦 {focusEvidenceId}</span>}
          </div>
          <p className="trace-summary">{event.summary}</p>
          <div className="trace-row-meta">
            <span className={`trace-actor actor-${event.actor.role}`}>
              <ActorIcon size={12} />
              {event.actor.name}
            </span>
            <span className="mono trace-time">{formatDateTime(event.occurredAt)}</span>
            {event.evidenceIds?.map((id) => (
              <span key={id} className="ev-chip static">
                {id}
              </span>
            ))}
            {event.hypothesisIds?.map((id) => (
              <span key={id} className="ev-chip static hyp">
                {id}
              </span>
            ))}
          </div>
        </button>
        {expanded && (
          <div className="trace-payload">
            <div className="trace-payload-head">
              <span>事件载荷（已脱敏）</span>
              <span className="mono">eventId {event.id} · runId {event.runId}</span>
            </div>
            <pre>{JSON.stringify(event.payload ?? {}, null, 2)}</pre>
          </div>
        )}
        <button type="button" className="trace-expand-btn" onClick={onToggle}>
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {expanded ? '收起事件载荷' : '查看事件载荷'}
        </button>
      </div>
    </article>
  );
}
