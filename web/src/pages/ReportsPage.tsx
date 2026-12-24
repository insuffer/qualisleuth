import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FileText,
  History,
  Lock,
  ShieldAlert,
  TriangleAlert,
} from 'lucide-react';
import { useApp } from '../store/AppStore';
import { api, type ReportView } from '../api';
import { PageHeader } from '../components/PageHeader';
import { EvidenceStatusBadge, HypothesisStatusBadge } from '../components/StatusPills';
import { cx, formatDateTime, formatNumber } from '../lib/format';
import { navigate } from '../lib/router';
import {
  ACTION_CATEGORY_LABEL,
  APPROVAL_STATUS_META,
  HYPOTHESIS_STATUS_META,
  STAGES,
  stageIndex,
} from '../lib/labels';
import { describeApprovalRequirement } from '../lib/case-insight';

function Cite({ ids }: { ids: string[] }) {
  if (!ids.length) return null;
  return (
    <span className="report-cites">
      {ids.map((id) => (
        <span key={id} className="report-cite">
          {id}
        </span>
      ))}
    </span>
  );
}

const REPORT_STATUS_LABEL: Record<string, string> = {
  signed: '已签核归档',
  pending_signoff: '草稿 · 待签核',
};

export function ReportsPage() {
  const { data, user, users, pushToast } = useApp();
  const cases = useMemo(
    () => data.caseOrder.map((id) => data.cases[id]).filter((item): item is NonNullable<typeof item> => Boolean(item)),
    [data.caseOrder, data.cases],
  );
  const fallbackId = data.cases[data.currentCaseId] ? data.currentCaseId : cases[0]?.id ?? '';
  const [selectedId, setSelectedId] = useState(fallbackId);
  const [report, setReport] = useState<ReportView | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!data.cases[selectedId]) setSelectedId(fallbackId);
  }, [data.cases, fallbackId, selectedId]);

  const caseItem = data.cases[selectedId];
  const caseApprovals = useMemo(
    () =>
      data.approvals
        .filter((item) => item.caseId === selectedId)
        .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt)),
    [data.approvals, selectedId],
  );
  const approvalsSig = caseApprovals.map((item) => `${item.id}:${item.status}`).join(',');

  useEffect(() => {
    if (!selectedId || !data.cases[selectedId]) {
      setReport(null);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setReport(null);
    api
      .getReport(selectedId)
      .then((result) => {
        if (!cancelled) setReport(result);
      })
      .catch((error) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, caseItem?.stage, caseItem?.status, approvalsSig, data.cases]);

  const evidenceMap = useMemo(
    () => new Map((caseItem?.evidence ?? []).map((item) => [item.id, item])),
    [caseItem?.evidence],
  );
  const hypotheses = caseItem?.hypotheses ?? [];
  const confirmed = hypotheses.find((item) => item.status === 'confirmed');
  const supported = hypotheses.find((item) => item.status === 'supported');
  const leading =
    confirmed ??
    supported ??
    hypotheses.find((item) => item.status === 'inconclusive') ??
    hypotheses.find((item) => item.status !== 'refuted') ??
    hypotheses[0];
  const actions = caseItem?.actionPlan?.actions ?? [];
  const actionsApproval = caseApprovals.find((item) => item.kind === 'actions');
  const reportApproval = caseApprovals.find((item) => item.kind === 'report') ?? null;
  const pendingApproval = caseApprovals.find((item) => item.status === 'pending') ?? null;
  const pendingRequirement = pendingApproval
    ? describeApprovalRequirement(pendingApproval, users)
    : null;

  const reportReady = Boolean(report?.version && report?.content);
  const reportSigned = Boolean(reportReady && report?.status === 'signed');
  const reportDraft = Boolean(reportReady && report?.status !== 'signed');
  const closed = caseItem?.status === 'completed';
  const stageMeta = caseItem ? STAGES[Math.max(0, stageIndex(caseItem.stage))] : STAGES[0];

  const keyEvidenceIds = useMemo(() => {
    if (!caseItem) return [];
    const fromContent = report?.content?.match(/EV-\d{3,}/g) ?? [];
    const seed = [
      ...(leading?.supportingEvidenceIds ?? []),
      ...(leading?.refutingEvidenceIds ?? []),
      ...fromContent,
      ...(reportApproval?.evidenceIds ?? []),
    ];
    return Array.from(new Set(seed))
      .filter((id) => evidenceMap.has(id))
      .slice(0, 8);
  }, [caseItem, report?.content, leading, reportApproval, evidenceMap]);

  const openQuestions = useMemo(() => {
    if (!caseItem) return [];
    const list: string[] = [];
    if (!caseItem.scope.confirmed) {
      list.push('调查范围尚未经 QE / 质量主管确认');
    }
    if (pendingApproval && pendingRequirement) {
      list.push(
        `待审批：${pendingApproval.title}（${pendingRequirement.requirementText}${
          pendingApproval.requireSeparateApprover ? ' · 四眼原则' : ''
        }）`,
      );
    }
    if (leading?.missingEvidence.length) {
      list.push(`${leading.id} 缺失证据：${leading.missingEvidence.join('、')}`);
    }
    hypotheses
      .filter((item) => item.id !== leading?.id && item.status !== 'refuted')
      .slice(0, 3)
      .forEach((item) => {
        list.push(`并行假设 ${item.id}（${HYPOTHESIS_STATUS_META[item.status].label}）：${item.statement}`);
      });
    if (caseItem.status === 'unlocated') {
      list.push('根因未定位：不进入措施与报告结案审批，等待补充验证或人工升级');
    }
    if (caseItem.status === 'cancelled') {
      list.push('案件已关闭：证据与审批记录保留，不再生成报告');
    }
    if (caseItem.status === 'active' && !reportReady) {
      list.push('8D 报告尚未装配：S6 措施审批通过后自动生成 v1.0 草稿');
    }
    if (closed && !reportReady) {
      list.push('历史归档案件未保留报告正文（仅保留审批记录与结案状态）');
    }
    if (reportDraft) {
      list.push(`报告 ${report?.version} 为草稿，待人工签核后结案`);
    }
    if (reportSigned) {
      list.push('报告已签核归档；知识库写回与客户回复仍需另行审批');
    }
    if (caseItem.status === 'completed' && actions.length === 0) {
      list.push('历史归档案件未保留结构化措施清单');
    }
    if (list.length === 0) list.push('暂无未决项');
    return list;
  }, [
    caseItem,
    pendingApproval,
    pendingRequirement,
    leading,
    hypotheses,
    reportReady,
    reportDraft,
    reportSigned,
    closed,
    actions.length,
    report?.version,
  ]);

  if (!caseItem) {
    return (
      <div className="page page-scroll">
        <div className="page-inner">
          <PageHeader
            title="报告生成"
            description="8D 报告由 Harness 基于当前案件的 Evidence、假设账本、措施草稿与人工审批装配。"
          />
          <div className="card empty-state">
            <FileText size={24} />
            <strong>还没有调查案件</strong>
            <p>创建案件并完成范围、根因与措施审批后，8D 报告草稿会自动装配到这里。</p>
            <button type="button" className="btn btn-primary-dark" onClick={() => navigate('/cases')}>
              前往调查案件
            </button>
          </div>
        </div>
      </div>
    );
  }

  const latestApprovalLabel = actionsApproval
    ? APPROVAL_STATUS_META[actionsApproval.status].label
    : actions.length > 0
      ? '待提交审批'
      : '';
  const processOwner = actions.find((item) => item.category === 'process')?.owner ?? '待指派';
  const equipmentOwner = actions.find((item) => item.category === 'equipment')?.owner ?? '待指派';
  const signer =
    reportApproval?.decidedBy ??
    reportApproval?.signatures?.[0]?.name ??
    (reportSigned ? '已签核' : '待签核');
  const statusLabel = reportReady
    ? REPORT_STATUS_LABEL[report?.status ?? ''] ?? report?.status ?? '草稿'
    : closed
      ? '归档（无正文）'
      : '未装配';
  const contentHash = report?.contentHash ? `sha256:${report.contentHash.slice(0, 16)}…` : '—';

  const exportPdf = async () => {
    try {
      const fresh = await api.getReport(caseItem.id);
      if (!fresh.version || !fresh.content) {
        pushToast(
          closed
            ? '该历史案件未保留报告正文，无法导出 PDF。'
            : '尚未装配 8D 报告草稿（S6 措施审批通过后自动生成 v1.0 版本）。',
          'info',
        );
        return;
      }
      window.open(
        `/api/quality/cases/${encodeURIComponent(caseItem.id)}/reports/${encodeURIComponent(fresh.version)}/export?format=pdf`,
        '_blank',
        'noopener',
      );
      pushToast(
        fresh.status === 'signed'
          ? `已打开已签核报告 ${fresh.version} 的 PDF（服务端 Chromium 渲染，含页码）。`
          : `已打开草稿 ${fresh.version} 的 PDF（带“草稿 · 未签核”水印与横幅）。`,
        fresh.status === 'signed' ? 'success' : 'info',
      );
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), 'danger');
    }
  };

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="报告生成"
          description="由 Harness 基于当前案件事实、假设账本、Evidence 与措施草稿装配 8D D1–D4；报告按案件独立生成，草稿未经签核不得对外发布。"
          actions={
            <>
              <select
                className="input report-case-select"
                aria-label="选择报告所属案件"
                value={selectedId}
                onChange={(event) => setSelectedId(event.target.value)}
              >
                {cases.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.id.replace(/-/g, ' ')} · {item.title}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => navigate(`/cases/${caseItem.id}`)}
              >
                前往调查工作台
                <ArrowRight size={14} />
              </button>
              <button
                type="button"
                className="btn btn-primary-dark"
                onClick={() => void exportPdf()}
                disabled={loading}
              >
                <Download size={14} />
                {reportSigned ? '导出已签核 PDF' : '导出草稿 PDF（内部评审）'}
              </button>
            </>
          }
        />

        {loadError && (
          <div className="inline-notice notice-danger report-banner" role="alert">
            <TriangleAlert size={16} />
            <div>
              <strong>报告视图加载失败：</strong>
              {loadError}
            </div>
          </div>
        )}
        {!loadError && !reportReady && !closed && (
          <div className="inline-notice notice-warning report-banner">
            <TriangleAlert size={16} />
            <div>
              <strong>尚未装配 8D 报告草稿。</strong> 当前案件处于 {stageMeta.code} {stageMeta.label}
              {pendingApproval ? `，待处理审批「${pendingApproval.title}」` : ''}。S6 措施审批通过后自动生成 v1.0
              草稿；此前仅展示案件事实、假设与措施准备情况。
            </div>
          </div>
        )}
        {!loadError && !reportReady && closed && (
          <div className="inline-notice notice-info report-banner">
            <FileText size={16} />
            <div>
              <strong>历史归档案件：</strong> 审批记录与结案状态已保留，但演示种子未保存 8D 报告正文，因此无法预览 / 导出 PDF。
            </div>
          </div>
        )}
        {reportDraft && (
          <div className="inline-notice notice-warning report-banner">
            <TriangleAlert size={16} />
            <div>
              <strong>当前为草稿 · 尚未签核（{report?.version}）。</strong> 导出的 PDF
              带「草稿 · 未签核」水印；草稿不得回复客户、不得写回 QMS，也不代表根因已签核发布。
            </div>
          </div>
        )}
        {reportSigned && (
          <div className="inline-notice notice-success report-banner">
            <CheckCircle2 size={16} />
            <div>
              <strong>8D D1–D4 已签核归档（{report?.version}）。</strong>{' '}
              {reportApproval?.decidedBy ? `签核人：${reportApproval.decidedBy}。` : ''}
              知识库写回仍需另行审核。
            </div>
          </div>
        )}
        {caseItem.status === 'cancelled' && (
          <div className="inline-notice notice-info report-banner">
            <ShieldAlert size={16} />
            <div>
              <strong>案件已关闭。</strong> 报告不再更新；保留的证据、时间线与审批记录仍可在工作台与 Trace 中查看。
            </div>
          </div>
        )}

        <div className="report-layout">
          <article className="report-paper">
            <div className="report-doc-head">
              <div>
                <div className="report-doc-kicker">8D 问题解决报告 · D1–D4</div>
                <h2>{caseItem.title}</h2>
              </div>
              <div className={cx('report-version', reportSigned && 'final')}>
                <FileText size={14} />
                {report?.version ? `${report.version} · ${statusLabel}` : statusLabel}
              </div>
            </div>

            <dl className="report-doc-meta">
              <div>
                <dt>案件编号</dt>
                <dd className="mono">{caseItem.id.replace(/-/g, ' ')}</dd>
              </div>
              <div>
                <dt>产品 / 产线</dt>
                <dd>
                  {caseItem.product} · {caseItem.factory} {caseItem.line}
                </dd>
              </div>
              <div>
                <dt>缺陷现象</dt>
                <dd>{caseItem.defect}</dd>
              </div>
              <div>
                <dt>责任 QE</dt>
                <dd>{caseItem.owner}</dd>
              </div>
              <div>
                <dt>关联 NCR</dt>
                <dd className="mono">{caseItem.issueId}</dd>
              </div>
              <div>
                <dt>报告状态</dt>
                <dd>{statusLabel}</dd>
              </div>
            </dl>

            <section className="report-section">
              <div className="report-section-head">
                <span className="d-code">D1</span>
                <h3>团队</h3>
              </div>
              <div className="report-team">
                <div>
                  <span>负责人</span>
                  <strong>{caseItem.owner}</strong>
                  <small>{caseItem.ownerRole || '案件责任 QE'}</small>
                </div>
                <div>
                  <span>工艺</span>
                  <strong>{processOwner}</strong>
                  <small>{actions.length > 0 ? '措施清单责任人' : '措施草稿生成后指派'}</small>
                </div>
                <div>
                  <span>设备</span>
                  <strong>{equipmentOwner}</strong>
                  <small>{actions.length > 0 ? '措施清单责任人' : '措施草稿生成后指派'}</small>
                </div>
                <div>
                  <span>签核</span>
                  <strong>{signer}</strong>
                  <small>{reportSigned ? '报告签核人' : '质量负责人 / 客户质量'}</small>
                </div>
              </div>
              <p className="report-note">
                团队成员取自当前案件责任人与措施清单；未生成的措施责任人显示“待指派”，不会套用其他案件的固定人员。
              </p>
            </section>

            <section className="report-section">
              <div className="report-section-head">
                <span className="d-code">D2</span>
                <h3>问题描述与调查范围</h3>
              </div>
              <p>
                <strong>{caseItem.product}</strong>（{caseItem.factory} / {caseItem.line}）缺陷现象：
                {caseItem.defect}。<Cite ids={caseItem.facts[0]?.evidenceIds ?? []} />
              </p>
              <p>
                调查范围：{caseItem.scope.productBatch}，共 {caseItem.scope.batches} 批 /{' '}
                {formatNumber(caseItem.scope.units)} 片；设备 {caseItem.scope.equipment}；时间窗{' '}
                {caseItem.scope.window}；客户风险 {caseItem.scope.customerRisk}
                {caseItem.scope.exclusions && caseItem.scope.exclusions !== '无'
                  ? `；排除 ${caseItem.scope.exclusions}`
                  : ''}
                。范围状态：{caseItem.scope.confirmed ? '已人工确认' : '待人工确认'}。
              </p>
              {caseItem.facts.length > 0 ? (
                caseItem.facts.slice(0, 6).map((fact, index) => (
                  <p key={fact.id}>
                    事实 {index + 1}：{fact.claim}
                    <Cite ids={fact.evidenceIds} />
                  </p>
                ))
              ) : (
                <p>尚未登记结构化事实；以上内容来自案件受理与范围草稿，未臆造缺失批次或时间窗。</p>
              )}
            </section>

            <section className="report-section">
              <div className="report-section-head">
                <span className="d-code">D3</span>
                <h3>围堵与纠正措施（建议草稿，未执行）</h3>
                <span className="report-draft-tag">
                  <Lock size={11} /> 仅建议 · 不自动执行
                </span>
              </div>
              {actions.length > 0 ? (
                <>
                  <p className="report-note">
                    措施清单 {caseItem.actionPlan?.version} · 状态：{latestApprovalLabel}。批准后由责任人执行，Agent
                    不会自动写回 QMS / 知识库。
                  </p>
                  <ul className="report-list">
                    {actions.map((action) => (
                      <li key={action.id}>
                        <strong>[{ACTION_CATEGORY_LABEL[action.category]}]</strong> {action.description}（负责人{' '}
                        {action.owner} · 期限 {formatDateTime(action.dueAt)}）
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>
                  尚未生成围堵与纠正措施草稿：根因确认并进入 S6 后由 Agent 生成，并经质量负责人审批；批准前不执行任何动作。
                </p>
              )}
            </section>

            <section className="report-section report-d4">
              <div className="report-section-head">
                <span className="d-code">D4</span>
                <h3>根本原因分析</h3>
                {leading && <HypothesisStatusBadge status={leading.status} />}
              </div>

              {leading ? (
                <>
                  <div className="root-cause-box">
                    <div className="root-cause-id">{leading.id}</div>
                    <div>
                      <strong>{leading.statement}</strong>
                      <p>
                        {leading.status === 'confirmed'
                          ? `已由人工确认为根因${leading.note ? `（${leading.note}）` : ''}；支持与反证证据、局限均已保留。`
                          : leading.status === 'supported'
                            ? '候选根因：已有支持证据，仍须质量负责人依据证据规则审批确认，未确认前不代表根因成立。'
                            : leading.status === 'inconclusive'
                              ? '证据不足：现有证据不足以确认或反驳该假设，缺失项与反证已保留。'
                              : leading.status === 'refuted'
                                ? '已排除：存在反驳证据，不构成根因。'
                                : '待验证：尚未完成全部验证探针。'}
                        {leading.note ? ` 说明：${leading.note}。` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="report-evidence-grid">
                    <div>
                      <h4>支持证据（{leading.supportingEvidenceIds.length}）</h4>
                      <ul className="report-ev-list">
                        {leading.supportingEvidenceIds.length === 0 && <li>暂无支持证据</li>}
                        {leading.supportingEvidenceIds.map((id) => {
                          const evidence = evidenceMap.get(id);
                          return (
                            <li key={id}>
                              {evidence ? `${id}：${evidence.claim}` : `${id}（证据已撤回或不可见）`}
                              <Cite ids={[id]} />
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                    <div>
                      <h4>反证、缺失与并行假设</h4>
                      <ul className="report-ev-list">
                        {leading.refutingEvidenceIds.map((id) => {
                          const evidence = evidenceMap.get(id);
                          return (
                            <li key={`refute-${id}`}>
                              反证 {id}：{evidence ? evidence.claim : '证据已撤回或不可见'}
                              <Cite ids={[id]} />
                            </li>
                          );
                        })}
                        {leading.missingEvidence.map((item) => (
                          <li key={`missing-${item}`}>缺失：{item}</li>
                        ))}
                        {hypotheses
                          .filter((item) => item.id !== leading.id)
                          .slice(0, 4)
                          .map((item) => (
                            <li key={item.id}>
                              {item.id}（{HYPOTHESIS_STATUS_META[item.status].label}）：{item.statement}
                            </li>
                          ))}
                        {leading.refutingEvidenceIds.length === 0 &&
                          leading.missingEvidence.length === 0 &&
                          hypotheses.length <= 1 && <li>暂无其他反证、缺失项或并行假设</li>}
                      </ul>
                    </div>
                  </div>
                </>
              ) : (
                <p>尚未登记任何假设；请先在 S3 生成或人工添加可验证假设，再进入探针验证与根因确认。</p>
              )}
            </section>

            <div className="report-unfinished">
              <ShieldAlert size={15} />
              <div>
                <strong>D5–D8 说明</strong>
                <p>
                  Agent 仅生成 D1–D4 草稿。D5 纠正措施、D6 验证、D7 预防再发与 D8 团队认可需在根因确认与措施批准后由责任人补充；
                  8D 最终签核与客户回复由人工完成。
                </p>
              </div>
            </div>

            <footer className="report-foot">
              <span>
                引用校验：{report?.citationCheck ?? (reportReady ? '—' : '未装配')} · 当前列出 {keyEvidenceIds.length}{' '}
                条关键证据，均可回溯到案件 Evidence 账本
              </span>
              <span>本文件由 QualiSleuth Harness 装配，不构成质量放行依据</span>
            </footer>
          </article>

          <aside className="report-side">
            <section className="card report-side-card">
              <h2 className="side-card-title">报告元数据</h2>
              <dl className="side-kv">
                <div>
                  <dt>版本</dt>
                  <dd>{report?.version ?? '未生成'}</dd>
                </div>
                <div>
                  <dt>状态</dt>
                  <dd>{statusLabel}</dd>
                </div>
                <div>
                  <dt>内容哈希</dt>
                  <dd className="mono" title={report?.contentHash ?? undefined}>
                    {contentHash}
                  </dd>
                </div>
                <div>
                  <dt>装配方式</dt>
                  <dd>Harness 模板 + 账本投影</dd>
                </div>
                <div>
                  <dt>当前阶段</dt>
                  <dd>
                    {stageMeta.code} {stageMeta.label}
                  </dd>
                </div>
                <div>
                  <dt>证据总数</dt>
                  <dd>{caseItem.evidence.length} 条</dd>
                </div>
                <div>
                  <dt>范围</dt>
                  <dd>
                    {caseItem.scope.productBatch} · {formatNumber(caseItem.scope.units)} 片
                  </dd>
                </div>
                <div>
                  <dt>签核人</dt>
                  <dd>{signer}</dd>
                </div>
                <div>
                  <dt>签核时间</dt>
                  <dd>{reportApproval?.decidedAt ? formatDateTime(reportApproval.decidedAt) : reportSigned ? '已签核' : '待签核'}</dd>
                </div>
              </dl>
            </section>

            <section className="card report-side-card">
              <h2 className="side-card-title">未决项与缺口</h2>
              <ul className="open-questions">
                {openQuestions.map((question) => (
                  <li key={question}>{question}</li>
                ))}
              </ul>
              <p className="side-card-note">未决项显式保留，不会被摘要或置信度掩盖；当前身份：{user.displayName}。</p>
            </section>

            <section className="card report-side-card">
              <h2 className="side-card-title">关键证据索引</h2>
              <div className="report-index">
                {keyEvidenceIds.length === 0 && <p className="side-card-note">当前假设与审批尚未引用证据。</p>}
                {keyEvidenceIds.map((id) => {
                  const ev = evidenceMap.get(id);
                  if (!ev) return null;
                  return (
                    <button
                      key={id}
                      type="button"
                      className="report-index-row"
                      onClick={() => navigate(`/cases/${caseItem.id}`)}
                      title={ev.claim}
                    >
                      <span className="mono">{id}</span>
                      <span className="report-index-claim">{ev.claim}</span>
                      <EvidenceStatusBadge status={ev.status} />
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="card report-side-card report-actions-card">
              <button
                type="button"
                className="btn btn-ghost btn-block"
                onClick={() => navigate(`/trace?case=${caseItem.id}`)}
              >
                <History size={14} />
                查看报告依据的 Trace
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-block"
                onClick={() => navigate(`/cases/${caseItem.id}`)}
              >
                <ClipboardCheck size={14} />
                返回工作台处理审批
              </button>
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
