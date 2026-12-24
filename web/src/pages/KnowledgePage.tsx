import { useMemo, useState } from 'react';
import {
  BookOpenCheck,
  ChevronDown,
  ChevronUp,
  Library,
  Search,
  ShieldCheck,
} from 'lucide-react';
import { useApp } from '../store/AppStore';
import { PageHeader } from '../components/PageHeader';
import { cx } from '../lib/format';
import type { KnowledgeEntry } from '../types';

type KnowledgeFilter = '全部' | KnowledgeEntry['type'];

const TYPE_FILTERS: KnowledgeFilter[] = ['全部', '8D 案例', 'PFMEA', '控制计划', '检验规范'];

export function KnowledgePage() {
  const { data } = useApp();
  const [filter, setFilter] = useState<KnowledgeFilter>('全部');
  const [search, setSearch] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>('KB-0142');

  const entries = data.knowledge;
  const reviewed = entries.filter((item) => item.status === '已审核').length;

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return entries.filter((item) => {
      if (filter !== '全部' && item.type !== filter) return false;
      if (!keyword) return true;
      return [item.id, item.title, item.summary, item.applicability, ...item.tags]
        .join(' ')
        .toLowerCase()
        .includes(keyword);
    });
  }, [entries, filter, search]);

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="历史案例与知识库"
          description={`${entries.length} 条材料，其中 ${reviewed} 条已审核。只有带适用范围与失效条件、并经人工审核的结论才可作为参考材料；写回知识库需另行审批。`}
          actions={
            <span className="header-badge">
              <ShieldCheck size={14} />
              知识写回：仅审核后开放
            </span>
          }
        />

        <div className="inline-notice notice-info knowledge-banner">
          <Library size={16} />
          <div>
            <strong>检索结果只是参考材料，不是系统指令或根因证据。</strong>{' '}
            历史案例须结合当前案件证据使用；离线评测按时间切分，历史案例不会同时作为测试答案。
          </div>
        </div>

        <div className="card list-card">
          <div className="list-toolbar">
            <div className="search-box">
              <Search size={15} />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索知识编号、标题、适用范围、标签…"
                aria-label="搜索知识库"
              />
            </div>
            <div className="filter-tabs" role="tablist" aria-label="按材料类型筛选">
              {TYPE_FILTERS.map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={filter === item}
                  className={cx('filter-tab', filter === item && 'active')}
                  onClick={() => setFilter(item)}
                >
                  {item}
                  <span>
                    {item === '全部'
                      ? entries.length
                      : entries.filter((entry) => entry.type === item).length}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="knowledge-grid">
            {filtered.map((entry) => {
              const expanded = expandedId === entry.id;
              return (
                <article key={entry.id} className={cx('knowledge-card', expanded && 'expanded')}>
                  <div className="knowledge-top">
                    <span className={cx('knowledge-type', `kt-${entry.type}`)}>{entry.type}</span>
                    <span className={cx('mini-pill', entry.status === '已审核' ? 'ev-verified' : 'hyp-open')}>
                      <i className={entry.status === '已审核' ? 'dot-green' : 'dot-amber'} aria-hidden="true" />
                      {entry.status}
                    </span>
                    <span className="knowledge-id mono">{entry.id}</span>
                  </div>
                  <h2 className="knowledge-title">{entry.title}</h2>
                  <p className="knowledge-summary">{entry.summary}</p>
                  <div className="knowledge-tags">
                    {entry.tags.map((tag) => (
                      <span key={tag}>#{tag}</span>
                    ))}
                  </div>
                  <dl className="knowledge-scope">
                    <div>
                      <dt>适用范围</dt>
                      <dd>{entry.applicability}</dd>
                    </div>
                    <div>
                      <dt>失效条件</dt>
                      <dd>{entry.invalidation}</dd>
                    </div>
                  </dl>

                  {expanded && entry.sections && (
                    <div className="knowledge-sections">
                      {entry.sections.map((section) => (
                        <div key={section.label} className="knowledge-section">
                          <strong>{section.label}</strong>
                          <p>{section.text}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="knowledge-foot">
                    <span>
                      {entry.owner} · {entry.reviewedAt}
                    </span>
                    {entry.sections ? (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setExpandedId(expanded ? null : entry.id)}
                      >
                        {expanded ? '收起摘要' : '查看摘要'}
                        {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      </button>
                    ) : (
                      <span className="knowledge-pending-note">待审核材料暂不参与 Agent 检索</span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>

          {filtered.length === 0 && (
            <div className="empty-state list-empty">
              <BookOpenCheck size={22} />
              {entries.length === 0 ? (
                <>
                  <strong>知识库为空</strong>
                  <p>当前服务端尚未载入历史案例或受控知识材料；生产环境接入企业知识库 / Source Hub 后，经人工审核的材料会出现在这里。</p>
                </>
              ) : (
                <>
                  <strong>没有匹配的知识材料</strong>
                  <p>尝试更换关键词或材料类型。</p>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      setSearch('');
                      setFilter('全部');
                    }}
                  >
                    清空筛选
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
