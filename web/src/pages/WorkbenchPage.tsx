import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Clock3,
  Pause,
  Play,
  SearchX,
  X,
} from 'lucide-react';
import type { Approval, Evidence, NextStep, TraceEvent } from '../types';
import {
  getCaseApprovals,
  useApp,
} from '../store/AppStore';
import { navigate } from '../lib/router';
import { CaseStatusBadge, PriorityBadge } from '../components/StatusPills';
import { Stepper } from '../components/Stepper';
import { AgentProgressCard } from './workbench/AgentProgressCard';
import { CaseBrief } from './workbench/CaseBrief';
import {
  HypothesisLedgerCard,
  type LedgerTab,
} from './workbench/HypothesisLedgerCard';
import {
  ApprovalCard,
  NextStepsCard,
  ScopeCard,
} from './workbench/RightRail';
import { EvidenceDrawer } from './workbench/EvidenceDrawer';
import { TraceReplayDrawer } from './workbench/TraceReplayDrawer';
import {
  AddHypothesisModal,
  CancelCaseModal,
  MeasurementModal,
  ScopeDraftModal,
} from './workbench/WorkbenchModals';

function latestPending(approvals: Approval[]): Approval | undefined {
  return [...approvals]
    .filter((item) => item.status === 'pending')
    .sort((a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime())[0];
}

type RunMode = 'auto' | 'step';
const RUN_MODE_STORAGE_KEY = 'qualisleuth.runMode';

function readRunMode(): RunMode {
  if (typeof window === 'undefined') return 'auto';
  try {
    return window.localStorage.getItem(RUN_MODE_STORAGE_KEY) === 'step' ? 'step' : 'auto';
  } catch {
    return 'auto';
  }
}

export function WorkbenchPage({ caseId }: { caseId: string }) {
  const {
    data,
    pushToast,
    advanceCase,
    submitScopeApproval,
    advanceToNextGate,
    updateScope,
    startTesting,
    runAutoStep,
    submitMeasurement,
    addHypothesis,
    sendNote,
    togglePause,
    cancelCase,
    requestActionsApproval,
    piRuntime,
    runPiInvestigation,
  } = useApp();
  const caseItem = data.cases[caseId];

  const [ledgerTab, setLedgerTab] = useState<LedgerTab>('hypotheses');
  const [selectedHypothesisId, setSelectedHypothesisId] = useState<string | null>(null);
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayFocusEvidenceId, setReplayFocusEvidenceId] = useState<string | null>(null);
  const [addHypothesisOpen, setAddHypothesisOpen] = useState(false);
  const [measurementStep, setMeasurementStep] = useState<NextStep | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [scopeEditOpen, setScopeEditOpen] = useState(false);
  const [highlightApproval, setHighlightApproval] = useState(false);
  const [runMode, setRunMode] = useState<RunMode>(readRunMode);
  const [autoRunning, setAutoRunning] = useState(false);
  const [piRunning, setPiRunning] = useState(false);
  const highlightTimer = useRef<number | null>(null);

  const changeRunMode = (mode: RunMode) => {
    setRunMode(mode);
    try {
      window.localStorage.setItem(RUN_MODE_STORAGE_KEY, mode);
    } catch {
      // localStorage 不可用时仅本次会话生效
    }
  };

  useEffect(() => {
    if (!caseItem) return;
    setLedgerTab('hypotheses');
    setSelectedHypothesisId(caseItem.hypotheses[0]?.id ?? null);
    setEvidenceId(null);
    setReplayOpen(false);
    setMeasurementStep(null);
    setCancelOpen(false);
    setScopeEditOpen(false);
    setAddHypothesisOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caseId]);

  useEffect(() => {
    return () => {
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    };
  }, []);

  const approvals = useMemo(
    () => (caseItem ? getCaseApprovals(data, caseItem.id) : []),
    [data, caseItem],
  );
  const pendingApproval = latestPending(approvals);
  const latestApproval = approvals[0];

  const caseEvents: TraceEvent[] = useMemo(
    () => data.trace.filter((event) => event.caseId === caseId).sort((a, b) => a.seq - b.seq),
    [data.trace, caseId],
  );

  const selectedEvidence: Evidence | null = useMemo(() => {
    if (!caseItem || !evidenceId) return null;
    return (
      caseItem.evidence.find((item) => item.id === evidenceId) ??
      caseItem.withdrawnEvidence?.find((item) => item.id === evidenceId) ??
      null
    );
  }, [caseItem, evidenceId]);

  const flashApproval = useCallback(() => {
    setHighlightApproval(false);
    window.requestAnimationFrame(() => {
      setHighlightApproval(true);
      document.getElementById('approval-card')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => setHighlightApproval(false), 1500);
    });
  }, []);

  if (!caseItem) {
    return (
      <div className="page-missing">
        <div className="missing-card">
          <div className="missing-icon">
            <SearchX size={22} />
          </div>
          <h1>无权访问或未找到案件</h1>
          <p>
            案件 <span className="mono">{caseId}</span> 不存在，或不在当前账号的数据范围内。可在左下角头像菜单切换演示身份后重试。
          </p>
          <button type="button" className="btn btn-primary-dark" onClick={() => navigate('/cases')}>
            返回案件列表
          </button>
        </div>
      </div>
    );
  }

  const isClosed = caseItem.archived || caseItem.status === 'completed' || caseItem.status === 'cancelled';
  const canOperate = !isClosed && caseItem.status !== 'unlocated';
  const lockedNextStep = Boolean(pendingApproval) || caseItem.paused || isClosed;

  const ensureRunnable = (): boolean => {
    if (isClosed) {
      pushToast('案件已关闭，仅可查看历史记录与 Trace。', 'info');
      return false;
    }
    if (caseItem.paused) {
      pushToast('调查已暂停，请先点击顶部「恢复运行」后再执行探针。', 'warning');
      return false;
    }
    if (pendingApproval) {
      flashApproval();
      pushToast(`「${pendingApproval.title}」待人工审批，验证探针已被 Harness 暂挂。`, 'warning');
      return false;
    }
    return true;
  };

  const handleAutoStep = async (step: NextStep) => {
    if (!ensureRunnable()) return;
    const remainingAfter = caseItem.nextSteps.filter((s) => s.id !== step.id && s.status !== 'done').length;
    const ok = await runAutoStep(caseItem.id, step.id);
    if (!ok) return;
    pushToast(
      remainingAfter === 0
        ? `「${step.title}」已完成；全部探针结束，已提交根因确认审批。`
        : `「${step.title}」已完成，新证据与账本更新已写入 Trace。`,
      'success',
    );
  };

  const handleFieldStep = (step: NextStep) => {
    if (!ensureRunnable()) return;
    setMeasurementStep(step);
  };

  const handleMeasurementSubmit = async (value: number) => {
    if (!measurementStep) return;
    const step = measurementStep;
    const remainingAfter = caseItem.nextSteps.filter((s) => s.id !== step.id && s.status !== 'done').length;
    const ok = await submitMeasurement(caseItem.id, step.id, value);
    if (!ok) return;
    pushToast(
      remainingAfter === 0
        ? `已登记现场复测 ${value.toFixed(1)}°C；全部探针完成，已提交根因确认审批。`
        : `已登记现场复测 ${value.toFixed(1)}°C 为人工验证证据（由策略阀值判定假设状态）。`,
      'success',
    );
  };

  const runAutoAdvance = async (resume: boolean) => {
    if (autoRunning) return;
    setAutoRunning(true);
    try {
      const result = await advanceToNextGate(caseItem.id, { resume });
      if (!result) return;
      const summary =
        result.performed.length > 0
          ? `已自动执行 ${result.performed.length} 步：${result.performed.map((item) => item.label).join(' → ')}。`
          : '';
      switch (result.stopReason) {
        case 'field_input': {
          if (result.pendingFieldStep) setMeasurementStep(result.pendingFieldStep);
          pushToast(
            `${summary}${
              result.pendingFieldStep
                ? `下一步需现场录入「${result.pendingFieldStep.title}」。`
                : result.message
            }`,
            'info',
          );
          break;
        }
        case 'pending_approval': {
          flashApproval();
          pushToast(`${summary}${result.message}`, 'info');
          break;
        }
        case 'scope_edit_required':
        case 'blocked': {
          pushToast(`${summary}${result.message}`, 'warning');
          break;
        }
        case 'human_review': {
          flashApproval();
          pushToast(result.message, 'warning');
          break;
        }
        case 'completed': {
          pushToast(result.message, 'success');
          break;
        }
        case 'paused':
        case 'unlocated':
        case 'closed': {
          pushToast(result.message, 'info');
          break;
        }
        default: {
          pushToast(summary || result.message, 'info');
        }
      }
    } finally {
      setAutoRunning(false);
    }
  };

  const handleContinue = async () => {
    if (pendingApproval) {
      flashApproval();
      pushToast(`「${pendingApproval.title}」待人工审批，完成后才能继续。`, 'warning');
      return;
    }
    if (caseItem.status === 'unlocated') {
      pushToast('案件已标记为未定位，等待人工补充验证；不会强行给出根因。', 'info');
      return;
    }
    if (isClosed) {
      pushToast('案件已结案或关闭，无后续自动调查。', 'info');
      return;
    }
    // 自动模式：一次点击连续执行到下一人工门禁（现场录入 / 审批 / 结案 / 需人工补充信息）
    if (runMode === 'auto') {
      await runAutoAdvance(caseItem.paused);
      return;
    }
    // 逐步模式：保留原有单步行为（每次只做一个动作）
    if (caseItem.paused) {
      const ok = await togglePause(caseItem.id);
      if (ok) pushToast('调查已恢复运行，按当前阶段继续推进。', 'info');
      return;
    }
    switch (caseItem.stage) {
      case 'intake': {
        const ok = await advanceCase(caseItem.id);
        if (ok) pushToast('S0 受理 → S1 事实取证：识别字段已确认可用。', 'success');
        break;
      }
      case 'fact_finding': {
        const ok = await advanceCase(caseItem.id);
        if (ok) pushToast('S1 事实取证 → S2 范围界定：请核对范围草稿并提交范围审批。', 'success');
        break;
      }
      case 'scope': {
        if (caseItem.scope.confirmed) {
          pushToast('调查范围已确认，请点击「继续调查」进入 S3 假设生成。', 'info');
          break;
        }
        const ok = await submitScopeApproval(caseItem.id);
        if (ok) pushToast('已提交调查范围审批（绑定草稿哈希）；等待人工确认后进入 S3。', 'info');
        else flashApproval();
        break;
      }
      case 'hypothesis_generation': {
        const ok = await startTesting(caseItem.id);
        if (ok) pushToast('进入 S4 假设检验：请按信息增益执行右侧验证探针。', 'info');
        break;
      }
      case 'hypothesis_testing': {
        const next = [...caseItem.nextSteps]
          .filter((step) => step.status === 'ready')
          .sort((a, b) => b.gain - a.gain)[0];
        if (!next) {
          pushToast('暂无待执行探针。', 'info');
          break;
        }
        if (next.mode === 'field') setMeasurementStep(next);
        else void handleAutoStep(next);
        break;
      }
      case 'root_cause_review': {
        flashApproval();
        pushToast('根因确认需人工裁定，请处理右侧审批卡或重新提交审批。', 'warning');
        break;
      }
      case 'actions': {
        const ok = await requestActionsApproval(caseItem.id);
        if (ok) pushToast('已生成措施草稿并提交人工审批；Agent 不会自动执行。', 'info');
        break;
      }
      case 'reporting': {
        flashApproval();
        pushToast('8D 草稿待人工签核；如已退回，请在右侧重新提交审批。', 'warning');
        break;
      }
      default:
        break;
    }
  };

  const handleRunPi = async () => {
    if (piRunning || !piRuntime?.configured) return;
    setPiRunning(true);
    try {
      const result = await runPiInvestigation(caseItem.id);
      if (!result) return;
      const evidenceText = result.evidenceIds.length > 0 ? `，新增 / 复用证据 ${result.evidenceIds.join(' / ')}` : '';
      if (result.status === 'completed') {
        pushToast(
          `Pi 只读调查完成（${result.model} · ${result.toolCalls.length} 次工具调用 · ${result.usage.tokensK.toFixed(2)}k tokens${evidenceText}）；结论与工具轨迹已写入时间线。`,
          'success',
        );
      } else {
        pushToast(
          `Pi 只读调查未完成（${result.errorCode ?? result.status}${evidenceText}）；已执行的只读取证仍保留在 Trace。`,
          'warning',
        );
      }
    } finally {
      setPiRunning(false);
    }
  };

  const handleAddHypothesis = async (input: Parameters<typeof addHypothesis>[1]) => {
    const newId = await addHypothesis(caseItem.id, input);
    if (!newId) return;
    setLedgerTab('hypotheses');
    setSelectedHypothesisId(newId);
    pushToast(`已添加假设 ${newId}，并写入只增 Trace。`, 'success');
  };

  const handleSelectHypothesis = (id: string) => {
    setLedgerTab('hypotheses');
    setSelectedHypothesisId(id);
  };

  const handleViewTraceForEvidence = (evId: string) => {
    setEvidenceId(null);
    setReplayFocusEvidenceId(evId);
    setReplayOpen(true);
  };

  const continueLabel =
    caseItem.status === 'completed' || caseItem.archived
      ? '已结案'
      : caseItem.status === 'cancelled'
        ? '已取消'
        : caseItem.status === 'unlocated'
          ? '未定位'
          : pendingApproval
            ? '查看审批'
            : caseItem.paused
              ? runMode === 'auto'
                ? '恢复并继续'
                : '恢复运行'
              : runMode === 'auto'
                ? '继续调查'
                : '下一步';

  const displayId = caseItem.id.replace(/-/g, ' ');
  const pendingText = pendingApproval
    ? '当前审批待处理，批准前不会执行后续验证探针'
    : runMode === 'auto'
      ? '自动推进到下一人工门禁：连续执行阶段推进与自动探针，遇到现场录入 / 人工审批 / 结案即停'
      : '逐步执行：每次只推进一个阶段或执行一条探针';

  return (
    <div className="workbench-page">
      <header className="workbench-header">
        <nav className="breadcrumb" aria-label="面包屑">
          <button type="button" className="crumb-link" onClick={() => navigate('/cases')}>
            调查案件
          </button>
          <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />
          <span className="crumb-current">{displayId}</span>
        </nav>

        <div className="title-row">
          <div className="title-main">
            <h1 className="case-title">{caseItem.title}</h1>
            <PriorityBadge priority={caseItem.priority} />
            <CaseStatusBadge status={caseItem.status} paused={caseItem.paused} />
          </div>
          <div className="title-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={async () => {
                if (!canOperate) return;
                const wasPaused = caseItem.paused;
                const ok = await togglePause(caseItem.id);
                if (!ok) return;
                pushToast(
                  wasPaused ? '调查已恢复运行，状态写入 Trace。' : '调查已暂停，当前证据与假设完整保留。',
                  'info',
                );
              }}
              disabled={!canOperate || Boolean(pendingApproval)}
              title={
                pendingApproval
                  ? '待审批期间 Run 已由 Harness 暂挂，处理审批后自动恢复'
                  : canOperate
                    ? caseItem.paused
                      ? '恢复运行'
                      : '暂停当前 Run'
                    : '当前案件不可操作'
              }
            >
              {pendingApproval ? (
                <Clock3 size={13} />
              ) : caseItem.paused ? (
                <Play size={13} />
              ) : (
                <Pause size={13} />
              )}
              {pendingApproval ? '待审批' : caseItem.paused ? '恢复运行' : '暂停'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setCancelOpen(true)}
              disabled={isClosed || caseItem.status === 'unlocated'}
              title={isClosed ? '案件已关闭' : '关闭调查（保留证据与 Trace）'}
            >
              <X size={14} />
              关闭调查
            </button>
            <div className="run-mode-toggle" role="group" aria-label="推进模式">
              <button
                type="button"
                className={`run-mode-btn${runMode === 'auto' ? ' active' : ''}`}
                aria-pressed={runMode === 'auto'}
                onClick={() => changeRunMode('auto')}
                title="自动推进到下一人工门禁：连续执行阶段推进与自动探针，遇到现场录入 / 人工审批 / 结案即停"
              >
                自动
              </button>
              <button
                type="button"
                className={`run-mode-btn${runMode === 'step' ? ' active' : ''}`}
                aria-pressed={runMode === 'step'}
                onClick={() => changeRunMode('step')}
                title="逐步执行：每次只推进一个阶段或执行一条探针"
              >
                逐步
              </button>
            </div>
            <button
              type="button"
              className="btn btn-primary-dark"
              onClick={() => void handleContinue()}
              disabled={isClosed || caseItem.status === 'unlocated' || autoRunning}
              title={pendingText}
            >
              {caseItem.status === 'completed' || caseItem.archived ? (
                <Check size={14} strokeWidth={2.5} />
              ) : (
                <Play size={13} fill="currentColor" strokeWidth={1.5} />
              )}
              {autoRunning ? '自动推进中…' : continueLabel}
            </button>
          </div>
        </div>

        <div className="meta-row" aria-label="案件元信息">
          <span>{caseItem.factory}</span>
          <i aria-hidden="true">·</i>
          <span>{caseItem.line}</span>
          <i aria-hidden="true">·</i>
          <span>{caseItem.product}</span>
          <i aria-hidden="true">·</i>
          <span>缺陷: {caseItem.defect}</span>
          <i aria-hidden="true">·</i>
          <span>
            负责人 <strong>{caseItem.owner}</strong>
          </span>
          <i aria-hidden="true">·</i>
          <span className="meta-updated">更新于 {caseItem.updatedAtLabel}</span>
          <i aria-hidden="true">·</i>
          <span className="meta-budget" title="当前 Run 预算使用情况（演示配置）">
            工具 {caseItem.budget.toolCallsUsed}/{caseItem.budget.maxToolCalls} · Token{' '}
            {caseItem.budget.tokensUsedK}k/{caseItem.budget.maxTokensK}k
          </span>
        </div>
      </header>

      <Stepper caseItem={caseItem} />

      <CaseBrief caseItem={caseItem} approvals={approvals} onFocusApproval={flashApproval} />

      <div className="workbench-grid">
        <div className="workbench-col col-left">
          <AgentProgressCard
            caseItem={caseItem}
            piRuntime={piRuntime}
            piRunning={piRunning}
            piDisabledReason={
              caseItem.stage !== 'hypothesis_testing'
                ? '仅在 S4 假设检验阶段可用；先推进到验证阶段'
                : pendingApproval
                  ? '存在待审批事项，验证探针被 Harness 暂挂'
                  : caseItem.paused
                    ? '调查已暂停，请先恢复运行'
                    : isClosed
                      ? '案件已结案或关闭，仅可查看历史记录'
                      : undefined
            }
            onRunPi={() => void handleRunPi()}
            onReplayTrace={() => {
              setReplayFocusEvidenceId(null);
              setReplayOpen(true);
            }}
            onOpenEvidence={(evidence) => setEvidenceId(evidence.id)}
            onSendNote={(text) => {
              void sendNote(caseItem.id, text).then((ok) => {
                if (ok) pushToast('补充信息已写入案件上下文与 Trace；不改变权限与阶段门禁。', 'info');
              });
            }}
          />
        </div>

        <div className="workbench-col col-mid">
          <HypothesisLedgerCard
            caseItem={caseItem}
            tab={ledgerTab}
            onTabChange={setLedgerTab}
            selectedHypothesisId={selectedHypothesisId}
            onSelectHypothesis={setSelectedHypothesisId}
            onAddHypothesis={() => setAddHypothesisOpen(true)}
            onOpenEvidence={(evidence) => setEvidenceId(evidence.id)}
          />
        </div>

        <aside className="workbench-col col-right right-rail" aria-label="审批、范围与下一步建议">
          <ApprovalCard
            caseItem={caseItem}
            pendingApproval={pendingApproval}
            latestApproval={latestApproval}
            highlight={highlightApproval}
          />
          <ScopeCard caseItem={caseItem} onEditScope={() => setScopeEditOpen(true)} />
          <NextStepsCard
            caseItem={caseItem}
            locked={lockedNextStep}
            lockedLabel={
              pendingApproval
                ? '待完成审批后解锁；点击可定位到审批卡'
                : caseItem.paused
                  ? '调查已暂停，请先恢复运行'
                  : '当前案件不可操作'
            }
            onAutoStep={handleAutoStep}
            onFieldStep={handleFieldStep}
            onOpenEvidence={(evidence) => setEvidenceId(evidence.id)}
          />
        </aside>
      </div>

      <EvidenceDrawer
        evidence={selectedEvidence}
        caseItem={caseItem}
        onClose={() => setEvidenceId(null)}
        onViewTrace={handleViewTraceForEvidence}
        onSelectHypothesis={handleSelectHypothesis}
      />

      <TraceReplayDrawer
        open={replayOpen}
        onClose={() => setReplayOpen(false)}
        caseItem={caseItem}
        events={caseEvents}
        focusEvidenceId={replayFocusEvidenceId}
      />

      <AddHypothesisModal
        open={addHypothesisOpen}
        onClose={() => setAddHypothesisOpen(false)}
        onSubmit={handleAddHypothesis}
      />

      <ScopeDraftModal
        open={scopeEditOpen}
        onClose={() => setScopeEditOpen(false)}
        caseItem={caseItem}
        onSubmit={async (scope) => {
          const ok = await updateScope(caseItem.id, scope);
          if (ok) pushToast('调查范围草稿已更新并写入 Trace；可点击「提交范围审批」。', 'success');
        }}
      />

      <MeasurementModal
        open={Boolean(measurementStep)}
        step={measurementStep}
        caseItem={caseItem}
        onClose={() => setMeasurementStep(null)}
        onSubmit={handleMeasurementSubmit}
      />

      <CancelCaseModal
        open={cancelOpen}
        caseItem={caseItem}
        pendingCount={approvals.filter((item) => item.status === 'pending').length}
        onClose={() => setCancelOpen(false)}
        onConfirm={() => {
          void cancelCase(caseItem.id).then((ok) => {
            if (ok) pushToast('调查已关闭：证据与 Trace 完整保留，待审批事项自动失效。', 'info');
          });
        }}
      />
    </div>
  );
}
