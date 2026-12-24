import { useMemo, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import {
  ChevronRight,
  FolderSearch,
  Plus,
  Search,
} from 'lucide-react';
import { STAGES, stageIndex } from '../lib/labels';
import { getCaseListSummary } from '../lib/case-insight';
import { cx } from '../lib/format';
import { navigate } from '../lib/router';
import { useApp } from '../store/AppStore';
import { PageHeader } from '../components/PageHeader';
import { CaseStatusBadge } from '../components/StatusPills';
import { Modal } from '../components/Overlays';
import type { CaseStatus } from '../types';

type FilterKey = 'all' | 'active' | 'waiting' | 'completed' | 'cancelled';

export function CasesPage() {
  const { data, user, users, policy, createCase, pushToast } = useApp();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterKey>('all');
  const [createOpen, setCreateOpen] = useState(false);

  const cases = useMemo(
    () => data.caseOrder.map((id) => data.cases[id]).filter(Boolean),
    [data.caseOrder, data.cases],
  );

  const counts = useMemo(() => {
    const counter: Record<FilterKey, number> = {
      all: cases.length,
      active: 0,
      waiting: 0,
      completed: 0,
      cancelled: 0,
    };
    cases.forEach((item) => {
      if (item.status === 'active') counter.active += 1;
      else if (item.status === 'waiting_human' || item.status === 'unlocated') counter.waiting += 1;
      else if (item.status === 'completed') counter.completed += 1;
      else if (item.status === 'cancelled') counter.cancelled += 1;
    });
    return counter;
  }, [cases]);

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return cases.filter((item) => {
      const matchFilter =
        filter === 'all'
          ? true
          : filter === 'active'
            ? item.status === 'active'
            : filter === 'waiting'
              ? item.status === 'waiting_human' || item.status === 'unlocated'
              : filter === 'completed'
                ? item.status === 'completed'
                : item.status === 'cancelled';
      if (!matchFilter) return false;
      if (!keyword) return true;
      const haystack = [
        item.id,
        item.id.replace(/-/g, ' '),
        item.title,
        item.product,
        item.owner,
        item.line,
        item.defect,
        item.issueId,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(keyword);
    });
  }, [cases, filter, search]);

  const pendingApprovalTotal = data.approvals.filter((item) => item.status === 'pending').length;

  const filters: Array<{ key: FilterKey; label: string }> = [
    { key: 'all', label: '全部' },
    { key: 'active', label: '进行中' },
    { key: 'waiting', label: '待人工 / 未定位' },
    { key: 'completed', label: '已结案' },
    { key: 'cancelled', label: '已取消' },
  ];

  const openCase = (id: string) => navigate(`/cases/${id}`);

  const handleRowKey = (event: KeyboardEvent<HTMLTableRowElement>, id: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openCase(id);
    }
  };

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="调查案件"
          description={`共 ${cases.length} 个案件${pendingApprovalTotal > 0 ? ` · ${pendingApprovalTotal} 项待审批` : ''}；仅显示当前账号数据范围内的案件。`}
          actions={
            <button type="button" className="btn btn-primary-dark" onClick={() => setCreateOpen(true)}>
              <Plus size={14} />
              新建调查
            </button>
          }
        />

        <div className="card list-card">
          <div className="list-toolbar">
            <div className="search-box">
              <Search size={15} />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索案件编号、标题、产品、负责人…"
                aria-label="搜索案件"
              />
            </div>
            <div className="filter-tabs" role="tablist" aria-label="按状态筛选">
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
                  <span>{counts[item.key]}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="table-wrap">
            <table className="data-table cases-table">
              <thead>
                <tr>
                  <th>案件</th>
                  <th>产品 / 产线</th>
                  <th>阶段</th>
                  <th>状态</th>
                  <th>负责人</th>
                  <th>更新</th>
                  <th aria-label="打开" />
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => {
                  const stageMeta = STAGES[Math.max(0, stageIndex(item.stage))];
                  const summary = getCaseListSummary(item, data.approvals, user, users, policy);
                  return (
                    <tr
                      key={item.id}
                      className="clickable-row"
                      tabIndex={0}
                      onClick={() => openCase(item.id)}
                      onKeyDown={(event) => handleRowKey(event, item.id)}
                    >
                      <td>
                        <div className="case-cell-id">{item.id.replace(/-/g, ' ')}</div>
                        <div className="case-cell-title">{item.title}</div>
                        <div className="case-cell-brief">
                          <div className="case-brief-line">
                            <span className="case-brief-tag tag-cause">原因</span>
                            <span className="case-brief-value" title={summary.cause}>
                              {summary.cause}
                            </span>
                          </div>
                          <div className="case-brief-line">
                            <span className="case-brief-tag tag-plan">处置</span>
                            <span className="case-brief-value" title={summary.disposition}>
                              {summary.disposition}
                            </span>
                          </div>
                          <div className="case-brief-line">
                            <span className="case-brief-tag tag-approval">审批</span>
                            <span className="case-brief-value" title={summary.approval}>
                              {summary.approval}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="cell-strong">{item.product}</div>
                        <div className="cell-sub">
                          {item.factory} · {item.line}
                        </div>
                      </td>
                      <td>
                        <span
                          className={cx(
                            'stage-chip',
                            item.status === 'active' && 'is-active',
                            item.status === 'completed' && 'is-done',
                          )}
                        >
                          {stageMeta.code} {stageMeta.label}
                        </span>
                      </td>
                      <td>
                        <div className="status-cell">
                          <CaseStatusBadge status={item.status as CaseStatus} paused={item.paused} />
                          <span className={cx('case-priority', `pri-${item.priority.toLowerCase()}`)}>{item.priority}</span>
                        </div>
                      </td>
                      <td>
                        <div className="owner-cell">
                          <span className="owner-avatar">{item.owner.slice(0, 1)}</span>
                          <span>{item.owner}</span>
                        </div>
                      </td>
                      <td className="cell-muted">{item.updatedAtLabel}</td>
                      <td className="cell-chevron">
                        <ChevronRight size={15} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {filtered.length === 0 && (
            <div className="empty-state list-empty">
              <FolderSearch size={22} />
              {cases.length === 0 ? (
                <>
                  <strong>还没有调查案件</strong>
                  <p>当前服务端还没有案件。点击「新建调查」创建第一起质量异常调查；Harness 会从 S0 受理开始写入只增 Trace。</p>
                  <button type="button" className="btn btn-primary-dark" onClick={() => setCreateOpen(true)}>
                    <Plus size={14} />
                    新建调查
                  </button>
                </>
              ) : (
                <>
                  <strong>没有符合条件的案件</strong>
                  <p>调整搜索关键词或状态筛选后再试；也可以新建一个调查。</p>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      setSearch('');
                      setFilter('all');
                    }}
                  >
                    清空筛选
                  </button>
                </>
              )}
            </div>
          )}
          <div className="list-foot">
            <span>
              显示 {filtered.length} / {cases.length} 个案件
            </span>
            <span>仅显示当前账号数据范围内的案件 · 实时更新</span>
          </div>
        </div>
      </div>

      <CreateCaseModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={async (input) => {
          const newId = await createCase(input);
          if (!newId) return false;
          pushToast(`已创建案件 ${newId.replace(/-/g, ' ')}，处于 S0 受理阶段（Harness 已写入 Trace）`, 'success');
          setCreateOpen(false);
          navigate(`/cases/${newId}`);
          return true;
        }}
      />
    </div>
  );
}

function CreateCaseModal({
  open,
  onClose,
  onCreate,
}: {
  open: boolean;
  onClose: () => void;
  onCreate: (input: {
    title: string;
    product: string;
    defect: string;
    line: string;
    factory: string;
    priority: 'P1' | 'P2' | 'P3';
    owner: string;
  }) => boolean | Promise<boolean>;
}) {
  const { user, users } = useApp();
  const [title, setTitle] = useState('');
  const [product, setProduct] = useState('');
  const [defect, setDefect] = useState('');
  const [line, setLine] = useState('SMT 03 线');
  const [factory, setFactory] = useState('苏州二厂');
  const [priority, setPriority] = useState<'P1' | 'P2' | 'P3'>('P2');
  const [owner, setOwner] = useState(user.displayName);
  const [error, setError] = useState('');
  const ownerOptions = Array.from(
    new Set([user.displayName, ...users.map((candidate) => candidate.displayName)]),
  );

  const reset = () => {
    setTitle('');
    setProduct('');
    setDefect('');
    setLine('SMT 03 线');
    setFactory('苏州二厂');
    setPriority('P2');
    setOwner(user.displayName);
    setError('');
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (title.trim().length < 4 || !product.trim() || !defect.trim() || !line.trim()) {
      setError('请填写案件标题、产品、缺陷与产线；缺失字段不会被 Harness 臆造。');
      return;
    }
    const ok = await onCreate({
      title: title.trim(),
      product: product.trim(),
      defect: defect.trim(),
      line: line.trim(),
      factory,
      priority,
      owner,
    });
    if (ok) reset();
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        onClose();
        reset();
      }}
      title="新建调查案件"
      subtitle="创建后进入 S0 受理。Harness 会先校验识别字段，再决定能否进入 S1 取证。"
      icon={<Plus size={18} />}
      width={560}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              onClose();
              reset();
            }}
          >
            取消
          </button>
          <button type="submit" form="create-case-form" className="btn btn-primary-dark">
            <Plus size={14} />
            创建并进入 S0
          </button>
        </>
      }
    >
      <form id="create-case-form" className="form-grid" onSubmit={handleSubmit} noValidate>
        <div className="field-row">
          <label htmlFor="new-title">
            案件标题 <span className="required">*</span>
          </label>
          <input
            id="new-title"
            className="input"
            type="text"
            value={title}
            onChange={(event) => {
              setTitle(event.target.value);
              if (error) setError('');
            }}
            placeholder="例如：ECU-A21 主板 BGA 虚焊率异常升高"
            maxLength={60}
          />
        </div>
        <div className="field-grid-2">
          <div className="field-row">
            <label htmlFor="new-product">
              产品 / 物料 <span className="required">*</span>
            </label>
            <input
              id="new-product"
              className="input"
              type="text"
              value={product}
              onChange={(event) => setProduct(event.target.value)}
              placeholder="例如 ECU-A21"
            />
          </div>
          <div className="field-row">
            <label htmlFor="new-defect">
              缺陷现象 <span className="required">*</span>
            </label>
            <input
              id="new-defect"
              className="input"
              type="text"
              value={defect}
              onChange={(event) => setDefect(event.target.value)}
              placeholder="例如 虚焊"
            />
          </div>
        </div>
        <div className="field-grid-2">
          <div className="field-row">
            <label htmlFor="new-factory">工厂</label>
            <select
              id="new-factory"
              className="input"
              value={factory}
              onChange={(event) => setFactory(event.target.value)}
            >
              <option>苏州二厂</option>
              <option>东莞一厂</option>
              <option>常州基地</option>
            </select>
          </div>
          <div className="field-row">
            <label htmlFor="new-line">
              产线 <span className="required">*</span>
            </label>
            <input
              id="new-line"
              className="input"
              type="text"
              value={line}
              onChange={(event) => setLine(event.target.value)}
            />
          </div>
        </div>
        <div className="field-grid-3">
          <div className="field-row">
            <label htmlFor="new-priority">优先级</label>
            <select
              id="new-priority"
              className="input"
              value={priority}
              onChange={(event) => setPriority(event.target.value as 'P1' | 'P2' | 'P3')}
            >
              <option value="P1">P1 高优先级</option>
              <option value="P2">P2 中优先级</option>
              <option value="P3">P3 低优先级</option>
            </select>
          </div>
          <div className="field-row">
            <label htmlFor="new-owner">责任 QE</label>
            <select id="new-owner" className="input" value={owner} onChange={(event) => setOwner(event.target.value)}>
              {ownerOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <div className="field-row">
            <label htmlFor="new-window">发现时间窗</label>
            <input id="new-window" className="input" type="text" placeholder="待补充（S0）" disabled />
          </div>
        </div>
        {error && (
          <div className="field-error" role="alert">
            {error}
          </div>
        )}
        <div className="form-note">
          <span>
            新案件不会自动带入其他案件的范围与结论；缺失的批次、时间窗将保持“待确认”，由 QE 补充后再进入取证。
          </span>
        </div>
      </form>
    </Modal>
  );
}
