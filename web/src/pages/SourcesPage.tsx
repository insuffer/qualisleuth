import {
  Activity,
  ClipboardCheck,
  Database,
  Factory,
  FileText,
  Lock,
  Package,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import { useApp } from '../store/AppStore';
import { PageHeader } from '../components/PageHeader';
import { cx } from '../lib/format';

type SourceStatus = 'healthy' | 'degraded';

interface SourceCard {
  id: string;
  name: string;
  system: string;
  status: SourceStatus;
  latency: string;
  lastSync: string;
  scope: string;
  description: string;
  tools: string[];
  note?: string;
  icon: typeof Factory;
  tone: string;
}

const SOURCES: SourceCard[] = [
  {
    id: 'mes',
    name: 'MES 制造执行',
    system: 'mes.suzhou2.smt03',
    status: 'healthy',
    latency: '1.8s',
    lastSync: '10:42',
    scope: '苏州二厂 / 东莞一厂 · SMT 与组装',
    description: '工单、批次、工艺路线、保养记录与换线记录。批次追溯为只读查询，支持 72h 时间窗与多批次展开。',
    tools: ['mes.query_lots', 'mes.lot_trace', 'mes.query_routing', 'mes.maintenance_history'],
    icon: Factory,
    tone: 'blue',
  },
  {
    id: 'spc',
    name: 'SPC 统计过程控制',
    system: 'spc.smt03.rf03',
    status: 'healthy',
    latency: '1.4s',
    lastSync: '10:46',
    scope: 'SMT-03 线 · RF-03 / SPI-03',
    description: '炉温曲线、控制图、过程能力与加热电流点位。所有曲线结果携带配方版本、样本量与口径限制。',
    tools: ['spc.get_profile', 'spc.get_thickness', 'spc.compare_strata'],
    icon: Activity,
    tone: 'indigo',
  },
  {
    id: 'inspection',
    name: '检验记录 LIMS',
    system: 'lims.aoi_xray',
    status: 'healthy',
    latency: '2.3s',
    lastSync: '10:40',
    scope: 'AOI / X-Ray / 功能测试',
    description: 'AOI 与 X-Ray 复判结果、抽检比例、缺陷位号分布与功能测试记录；支持按批次与班次分层。',
    tools: ['inspection.defect_rate', 'inspection.aoi_review', 'inspection.pull_force'],
    icon: ClipboardCheck,
    tone: 'green',
  },
  {
    id: 'qms',
    name: 'QMS 质量系统',
    system: 'qms.ncr',
    status: 'healthy',
    latency: '3.2s',
    lastSync: '10:38',
    scope: 'NCR / 客户投诉 / 班次分析',
    description: 'NCR 工单、客户投诉、供应商 CoA 与班次对比结果。写回类工具默认关闭，本原型不开放任何写接口。',
    tools: ['qms.get_ncr', 'qms.customer_feedback', 'qms.shift_analysis'],
    icon: FileText,
    tone: 'teal',
  },
  {
    id: 'wms',
    name: 'WMS 原料批次',
    system: 'wms.material_lot',
    status: 'degraded',
    latency: '5.9s',
    lastSync: '10:51',
    scope: '锡膏 / 密封圈 / 电子料批次',
    description: '原料批次台账、供应商 CoA、回温与温湿度记录。批次映射冲突或字段缺失时保留缺口，不补齐、不推断。',
    tools: ['wms.trace_material', 'wms.material_env_log'],
    icon: Package,
    tone: 'amber',
    note: '11/17 批次温湿度记录缺失 2 条；对应证据 EV-018 因来源口径冲突已撤回，不参与推断。',
  },
  {
    id: 'knowledge',
    name: '知识库与文档',
    system: 'knowledge.reviewed_cases',
    status: 'healthy',
    latency: '0.9s',
    lastSync: '10:30',
    scope: '已审核案例 / PFMEA / 控制计划',
    description: '仅检索已审核且带适用范围与失效条件的历史案例、PFMEA、控制计划与检验规范；返回内容按参考材料隔离。',
    tools: ['knowledge.search_similar', 'knowledge.get_document'],
    icon: Database,
    tone: 'violet',
  },
];

const TOOL_POLICY_ROWS = [
  {
    category: '取证',
    examples: 'mes.query_lots · spc.get_profile · wms.trace_material',
    risk: '只读',
    rule: '按用户 / 工厂 / 产品范围自动授权，结果登记为 Evidence',
  },
  {
    category: '分析',
    examples: 'spc.compare_strata · inspection.defect_rate',
    risk: '只读',
    rule: '只读；结果必须包含方法、样本量与局限',
  },
  {
    category: '知识',
    examples: 'knowledge.search_similar',
    risk: '只读',
    rule: '返回内容按不可信参考材料隔离标注，不作为系统指令',
  },
  {
    category: '验证计划',
    examples: 'human.measure_oven_profile · plan.msa_draft',
    risk: '生成草稿',
    rule: '仅生成草稿；现场执行需人工录入，不自动下发',
  },
  {
    category: '写回',
    examples: 'qms.update_status · qms.create_action · kb.publish',
    risk: '高风险',
    rule: '写工具默认关闭；开启后必须 enter ask，人工批准且幂等',
  },
];

export function SourcesPage() {
  const { pushToast } = useApp();
  const healthy = SOURCES.filter((item) => item.status === 'healthy').length;
  const degraded = SOURCES.length - healthy;

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="数据源管理"
          description="Source Hub 统一适配 MES、SPC、检验、QMS、WMS 与知识源。工具结果必须携带来源、查询时间与口径；源失败或字段缺失会被报告为缺口，不能解释为“没有异常”。"
          actions={
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => pushToast('当前为演示快照，未执行实时健康检查；真实 Source Hub 健康探测待接入。', 'info')}
            >
              <RefreshCw size={14} />
              健康状态（演示快照）
            </button>
          }
        />

        <div className="source-summary">
          <span className="source-summary-pill healthy">
            <i className="dot-green" />
            {healthy} 个正常
          </span>
          <span className="source-summary-pill degraded">
            <i className="dot-amber" />
            {degraded} 个降级
          </span>
          <span className="source-summary-pill locked">
            <Lock size={12} />
            写工具全部关闭（MVP 只读）
          </span>
          <span className="source-summary-note">以下为演示快照（延迟 / 同步时间为示例值，非实时检查结果）；真实健康探测待 Source Hub 接入。</span>
        </div>

        <div className="sources-grid">
          {SOURCES.map((source) => {
            const Icon = source.icon;
            const isDegraded = source.status === 'degraded';
            return (
              <article key={source.id} className={cx('card source-card', isDegraded && 'degraded')}>
                <div className="source-head">
                  <div className={cx('source-icon', `tone-${source.tone}`)}>
                    <Icon size={19} />
                  </div>
                  <div className="source-title-wrap">
                    <h2>{source.name}</h2>
                    <span className="mono source-system">{source.system}</span>
                  </div>
                  <span className={cx('mini-pill', isDegraded ? 'hyp-open' : 'ev-verified')}>
                    <i className={isDegraded ? 'dot-amber' : 'dot-green'} />
                    {isDegraded ? '降级 · 部分缺口' : '正常'}
                  </span>
                </div>
                <p className="source-desc">{source.description}</p>
                <div className="source-metrics">
                  <div>
                    <span>平均延迟</span>
                    <strong className="mono">{source.latency}</strong>
                  </div>
                  <div>
                    <span>最近同步</span>
                    <strong className="mono">{source.lastSync}</strong>
                  </div>
                  <div>
                    <span>工具</span>
                    <strong>{source.tools.length} 个只读</strong>
                  </div>
                </div>
                <div className="source-scope">
                  <span>覆盖范围</span>
                  {source.scope}
                </div>
                <div className="source-tools">
                  {source.tools.map((tool) => (
                    <code key={tool}>{tool}</code>
                  ))}
                </div>
                {source.note && (
                  <div className="source-note">
                    <TriangleAlert size={14} />
                    <span>{source.note}</span>
                  </div>
                )}
              </article>
            );
          })}
        </div>

        <div className="card policy-table-card">
          <div className="policy-table-head">
            <div>
              <h2>工具分层与权限策略</h2>
              <p>每个工具通过 Guide 门禁、用户/租户范围、Case 阶段、参数 schema、权限与预算检查后才执行。</p>
            </div>
            <span className="header-badge">
              <ShieldCheck size={14} />
              策略由 Harness 代码裁决
            </span>
          </div>
          <div className="table-wrap">
            <table className="data-table policy-table">
              <thead>
                <tr>
                  <th>类别</th>
                  <th>示例工具</th>
                  <th>默认风险</th>
                  <th>策略与边界</th>
                </tr>
              </thead>
              <tbody>
                {TOOL_POLICY_ROWS.map((row) => (
                  <tr key={row.category}>
                    <td className="cell-strong">{row.category}</td>
                    <td>
                      <code className="inline-code">{row.examples}</code>
                    </td>
                    <td>
                      <span
                        className={cx(
                          'mini-pill',
                          row.risk === '高风险'
                            ? 'ev-disputed'
                            : row.risk === '生成草稿'
                              ? 'hyp-open'
                              : 'ev-verified',
                        )}
                      >
                        {row.risk}
                      </span>
                    </td>
                    <td className="cell-muted">{row.rule}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
