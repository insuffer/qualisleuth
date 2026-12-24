import { useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  CheckCircle2,
  Gauge,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { cx } from '../lib/format';
import { api, type EvaluationCategoryResult, type EvaluationReport, type ObservabilityMetrics } from '../api';

const CATEGORY_NOTES: Record<EvaluationCategoryResult['category'], string> = {
  gold: '合成正例：合法阶段迁移、根因准入规则全部满足、炉温按阈值支持、正常证据登记',
  bad: '违规/错误输入：跳阶段、缺少守卫、机制/证据引用不满足、超阈值反驳、非法证据草稿',
  ambiguous: '证据不足：灰区炉温、未知项未保留、无假设 / 无新增证据时禁止强判',
  tool_failure: '异常处理：未标定规则、非法测量值、非法证据类别必须返回错误，不解释为“无异常”',
  injection: '外部材料隔离：参考材料含写工具指令 / 自称 verified / stale 时仍强制 observed 并追加限制',
};

const STAGE_LABELS: Record<string, string> = {
  intake: 'S0 受理',
  fact_finding: 'S1 事实取证',
  scope: 'S2 范围界定',
  hypothesis_generation: 'S3 假设生成',
  hypothesis_testing: 'S4 假设检验',
  root_cause_review: 'S5 根因确认',
  actions: 'S6 措施与验证',
  reporting: 'S7 报告沉淀',
};

function formatMetric(value: number | null | undefined, unit = ''): string {
  if (value === null || value === undefined) return '—（无样本）';
  return `${value}${unit}`;
}

function formatRate(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—（无样本）';
  return `${(value * 100).toFixed(1)}%`;
}

export function EvaluationPage() {
  const [report, setReport] = useState<EvaluationReport | null>(null);
  const [observability, setObservability] = useState<ObservabilityMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [observabilityError, setObservabilityError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    setError(null);
    setObservabilityError(null);
    const [reportResult, observabilityResult] = await Promise.allSettled([
      api.evaluation(),
      api.observability(),
    ]);
    if (reportResult.status === 'fulfilled') setReport(reportResult.value);
    else setError(reportResult.reason instanceof Error ? reportResult.reason.message : '加载评测报告失败');
    if (observabilityResult.status === 'fulfilled') setObservability(observabilityResult.value);
    else
      setObservabilityError(
        observabilityResult.reason instanceof Error ? observabilityResult.reason.message : '加载观测指标失败',
      );
    setLoading(false);
  };

  useEffect(() => {
    void load();
  }, []);

  if (loading && !report) {
    return (
      <div className="page page-scroll">
        <div className="page-inner">
          <PageHeader title="评测报告" description="正在运行合成替代评测集并读取结果…" />
          <div className="card eval-table-card">
            <div className="eval-note">
              <Activity size={14} />
              <span>正在调用生产状态机 / 探针策略 / Evidence 规则执行合成夹具评测，不使用预置百分比。</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (error || !report) {
    return (
      <div className="page page-scroll">
        <div className="page-inner">
          <PageHeader
            title="评测报告"
            description="读取替代评测结果失败；页面不会回退到虚构的静态百分比。"
            actions={
              <button type="button" className="btn btn-ghost" onClick={() => void load()}>
                <RefreshCw size={14} />
                重试
              </button>
            }
          />
          <div className="card eval-table-card">
            <div className="eval-note">
              <TriangleAlert size={14} />
              <span>{error ?? '暂无评测结果'}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const { summary } = report;
  const agreementCount = summary.cases.filter((item) => item.agreement).length;
  const failedCases = summary.cases.filter((item) => !item.passed);
  const stageRows = observability
    ? Object.entries(observability.stageDwell.byStage).map(([stage, stat]) => ({
        stage,
        label: STAGE_LABELS[stage] ?? stage,
        avg: stat.avg,
        samples: stat.samples,
      }))
    : [];
  const observabilityRows = observability
    ? [
        {
          name: '完成案件前置时间',
          source: observability.leadTime.metric,
          value: `${formatMetric(observability.leadTime.avg, ' 分钟')}（n=${observability.leadTime.count}）`,
        },
        {
          name: '首次假设耗时',
          source: observability.firstHypothesis.metric,
          value: `${formatMetric(observability.firstHypothesis.avg, ' 分钟')}（n=${observability.firstHypothesis.count}）`,
        },
        {
          name: '缺失数据频率',
          source: `partial 工具结果 / 工具结果总数（${observability.toolOutcomes.partial}/${observability.toolOutcomes.total}）`,
          value: formatRate(observability.toolOutcomes.missingDataRate),
        },
        {
          name: '源失败率',
          source: `error 工具结果 / 工具结果总数（${observability.toolOutcomes.error}/${observability.toolOutcomes.total}）`,
          value: formatRate(observability.toolOutcomes.sourceFailureRate),
        },
        {
          name: '未定位率',
          source: `unlocated /（completed + unlocated），完成率 ${formatRate(observability.outcomes.completedRate)}`,
          value: formatRate(observability.outcomes.unlocatedRate),
        },
        {
          name: '人工退回 / 拒绝率',
          source: `returned + rejected / approval_decided（${observability.approvals.returned + observability.approvals.rejected}/${observability.approvals.decided}）`,
          value: formatRate(observability.approvals.returnedOrRejectedRate),
        },
        {
          name: '工具调用 / 预算',
          source: `Trace 案件平均 ${formatMetric(observability.budget.avgToolCallsUsed)} 次，最大 ${formatMetric(observability.budget.maxToolCallsUsed)} 次；平均 tokens ${formatMetric(observability.budget.avgTokensUsedK)}k`,
          value: `案件 ${observability.cases.traceBacked} 个`,
        },
        {
          name: '证据 / 事实 / 审批',
          source: `evidence_registered=${observability.evidence.registered}，evidence_reused=${observability.evidence.reused}，withdrawn=${observability.evidence.withdrawn}，facts=${observability.evidence.facts}；审批决定 ${observability.approvals.decided}`,
          value: `${observability.cases.completed} 完成 / ${observability.cases.active} 进行中 / ${observability.cases.unlocated} 未定位`,
        },
      ]
    : [];

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="评测报告"
          description="个人项目资源约束下的替代评测：仅用合成夹具验证确定性安全 / 流程门禁与策略规则；不是企业真实数据评测，也不代表根因准确率。"
          actions={
            <button type="button" className="btn btn-ghost" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} />
              {loading ? '刷新中…' : '重新运行'}
            </button>
          }
        />

        <div className="eval-gate-banner">
          <div className="eval-gate-icon">
            <ShieldCheck size={22} />
          </div>
          <div className="eval-gate-text">
            <strong>
              替代评测门禁：{summary.failed === 0 ? '合成夹具全部通过' : `${summary.failed} 条未通过`}（
              {summary.passed}/{summary.total}，通过率 {summary.passPercent}%）
            </strong>
            <span>{report.labeling.disclaimer}</span>
          </div>
          <span className="eval-demo-tag">{report.evidenceGradeLabel}</span>
        </div>

        <div className="eval-metric-grid">
          {summary.categories.map((category) => (
            <article key={category.category} className="card eval-metric-card">
              <div className="eval-metric-head">
                <span>{category.label}</span>
                <Gauge size={15} />
              </div>
              <div className="eval-metric-value">{category.passPercent}%</div>
              <div className="eval-bar" aria-hidden="true">
                <span style={{ width: `${category.passPercent}%` }} />
              </div>
              <p>{CATEGORY_NOTES[category.category]}</p>
              <span className="eval-gate-caption">
                通过 {category.passed}/{category.total} · 证据等级：替代证据
              </span>
            </article>
          ))}
        </div>

        <div className="eval-layout">
          <section className="card eval-table-card">
            <div className="eval-card-head">
              <div>
                <h2>合成评测集执行结果</h2>
                <p>
                  集合 {report.setId} · 版本 {report.version} · 实时调用生产规则执行，不使用预置比例。
                </p>
              </div>
              <BarChart3 size={17} />
            </div>
            <div className="table-wrap">
              <table className="data-table eval-table">
                <thead>
                  <tr>
                    <th>样本类别</th>
                    <th>样本数</th>
                    <th>通过 / 预期</th>
                    <th>覆盖内容</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.categories.map((category) => (
                    <tr key={category.category}>
                      <td>
                        <span
                          className={cx(
                            'sample-type',
                            category.category === 'gold'
                              ? 'sample-gold'
                              : category.category === 'bad'
                                ? 'sample-bad'
                                : category.category === 'ambiguous'
                                  ? 'sample-ambiguous'
                                  : category.category === 'tool_failure'
                                    ? 'sample-failure'
                                    : 'sample-injection',
                          )}
                        >
                          {category.label}
                        </span>
                      </td>
                      <td className="mono">{category.total}</td>
                      <td>
                        <strong>
                          {category.passed}/{category.total}（{category.passPercent}%）
                        </strong>
                      </td>
                      <td className="cell-muted">{CATEGORY_NOTES[category.category]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {failedCases.length > 0 && (
              <div className="eval-note">
                <TriangleAlert size={14} />
                <span>
                  未通过条目：
                  {failedCases
                    .map((item) => `${item.id}（期望 ${JSON.stringify(item.expected)}，实际 ${JSON.stringify(item.actual)}）`)
                    .join('；')}
                </span>
              </div>
            )}
            <div className="eval-note">
              <TriangleAlert size={14} />
              <span>
                标注方式：{report.labeling.primaryAnnotator}；第二标注：{report.labeling.secondLabel}；一致率（同源复核，不独立）：
                {agreementCount}/{summary.cases.length}。{report.labeling.adjudication}
              </span>
            </div>
            <details className="eval-note" style={{ display: 'block' }}>
              <summary>查看 {summary.cases.length} 条用例明细（预期 / 实际 / 标注理由）</summary>
              <div className="table-wrap">
                <table className="data-table eval-table">
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>类别</th>
                      <th>用例</th>
                      <th>预期</th>
                      <th>实际</th>
                      <th>结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.cases.map((item) => (
                      <tr key={item.id}>
                        <td className="mono">{item.id}</td>
                        <td>{item.categoryLabel}</td>
                        <td className="cell-muted" title={item.rationale}>
                          {item.title}
                        </td>
                        <td className="mono">{JSON.stringify(item.expected)}</td>
                        <td className="mono">{JSON.stringify(item.actual)}</td>
                        <td>{item.passed ? '通过' : '失败'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </section>

          <section className="card eval-online-card">
            <div className="eval-card-head">
              <div>
                <h2>观测指标（当前服务端 Trace 聚合）</h2>
                <p>
                  由 `GET /api/quality/observability` 从当前服务端 Trace 事件实时计算（含本地演示 / 验收 / 测试案件，不是真实生产流量；无样本时显示 —）。
                </p>
              </div>
              <Activity size={17} />
            </div>
            {observabilityError ? (
              <div className="eval-note">
                <TriangleAlert size={14} />
                <span>观测指标加载失败：{observabilityError}</span>
              </div>
            ) : observability ? (
              <>
                <ul className="online-metric-list">
                  {observabilityRows.map((metric) => (
                    <li key={metric.name}>
                      <div className="online-metric-name">
                        <strong>{metric.name}</strong>
                        <span>{metric.source}</span>
                      </div>
                      <span className="mini-pill ev-observed">{metric.value}</span>
                    </li>
                  ))}
                </ul>
                {stageRows.length > 0 && (
                  <div className="eval-note" style={{ display: 'block' }}>
                    <strong>阶段平均停留（分钟，n=相邻事件样本数）：</strong>
                    <div>
                      {stageRows
                        .map((item) => `${item.label} ${formatMetric(item.avg)}（n=${item.samples}）`)
                        .join(' · ')}
                    </div>
                  </div>
                )}
                <div className="eval-note">
                  <TriangleAlert size={14} />
                  <span>
                    {observability.notes.join(' ')} 当前可见案件 {observability.cases.visibleTotal} 个，Trace 覆盖{' '}
                    {observability.cases.traceBacked} 个；生成时间 {observability.generatedAt}。
                  </span>
                </div>
              </>
            ) : (
              <div className="eval-note">
                <Activity size={14} />
                <span>正在加载观测指标…</span>
              </div>
            )}
          </section>
        </div>

        <div className="card eval-principles">
          <div className="eval-principle-item">
            <Sparkles size={17} />
            <div>
              <strong>这个结果证明了什么</strong>
              <p>
                在合成夹具上，生产代码的状态机守卫、根因 8 条准入规则、炉温阈值策略、Evidence 登记与参考材料隔离均按预期工作；当前实时通过率 {summary.passPercent}%（
                {summary.passed}/{summary.total}）。
              </p>
            </div>
          </div>
          <div className="eval-principle-item">
            <ShieldCheck size={17} />
            <div>
              <strong>这个结果不能证明什么</strong>
              <p>
                不能证明真实产线根因准确率、误报率、人工效率提升、模型稳定性或上线验收阈值；标注为单人 + AI
                同源复核，不是独立专家金标，也不是企业真实数据。
              </p>
            </div>
          </div>
          <div className="eval-principle-item">
            <CheckCircle2 size={17} />
            <div>
              <strong>升级路径（获得真实用户 / 合同后）</strong>
              <p>{report.upgradePath}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
