/**
 * web/src/store/AppStore.tsx
 *
 * P0-8 接线后的客户端状态容器：
 * - 启动时 GET /api/quality/bootstrap  hydrate（案件 / 审批 / Trace / 知识库 / 用户 / 策略）；
 * - 通过 SSE GET /api/quality/stream 接收 trace 与 case 投影增量；
 * - 所有写操作调用 Host API，由服务端 Harness 裁决权限、四眼、多签、业务时段 TTL 与对象绑定；
 * - 浏览器内不再保存权威业务规则，也不再把演示数据写入 localStorage（仅记住最后打开的案件）。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import {
  api,
  ApiClientError,
  type AutoAdvanceResult,
  type BootstrapPayload,
  type CaseStateResponse,
  type CreateCaseInput,
  type NotificationPayload,
  type PiInvestigationResult,
  type PiRuntimeView,
  type PolicyView,
  type Principal,
  type UpdateScopeInput,
} from '../api';
import { navigate } from '../lib/router';
import {
  APPROVAL_KIND_LABEL,
  EVIDENCE_KIND_LABEL,
  HYPOTHESIS_STATUS_META,
  STAGES,
  nextStage,
  stageIndex,
  traceTypeLabel,
} from '../lib/labels';
import { evidenceNumber, pad2, uid } from '../lib/format';
import type {
  AppData,
  Approval,
  ApprovalKind,
  EvidenceKind,
  Hypothesis,
  HypothesisCategory,
  InvestigationCase,
  NewHypothesisInput,
  ToastMessage,
  TraceEvent,
} from '../types';

const LAST_CASE_KEY = 'qualisleuth.lastCase';

function readLastCase(): string | null {
  try {
    return window.localStorage.getItem(LAST_CASE_KEY);
  } catch {
    return null;
  }
}

function writeLastCase(caseId: string): void {
  try {
    window.localStorage.setItem(LAST_CASE_KEY, caseId);
  } catch {
    // storage may be unavailable (private mode); ignore
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiClientError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/* ------------------------------------------------------------------ */
/* Context                                                             */
/* ------------------------------------------------------------------ */

export interface AppContextValue {
  data: AppData;
  user: Principal;
  users: Principal[];
  policy: PolicyView | null;
  managedCaseIds: string[];
  /** 是否本地演示模式（demo SSO）；生产 SSO 模式为 false。 */
  demoMode: boolean;
  /** 是否允许调用演示数据重置（仅本地 demo 模式）。 */
  demoResetEnabled: boolean;
  /** 当前账号是否可触发演示重置（仅 quality_lead；服务端同样强制）。 */
  demoResetAllowed: boolean;
  deployMode: 'development' | 'production';
  piRuntime: PiRuntimeView | null;
  connected: boolean;
  refreshing: boolean;
  toasts: ToastMessage[];
  pushToast: (message: string, tone?: ToastMessage['tone']) => void;
  dismissToast: (id: string) => void;
  refresh: () => Promise<void>;
  switchUser: (userId: string) => Promise<boolean>;
  decideApproval: (approvalId: string, decision: 'approved' | 'returned' | 'rejected', comment: string) => Promise<boolean>;
  expireApproval: (approvalId: string) => Promise<boolean>;
  resubmitApproval: (approvalId: string) => Promise<boolean>;
  updateScope: (caseId: string, scope: UpdateScopeInput) => Promise<boolean>;
  advanceCase: (caseId: string, to?: 'fact_finding' | 'scope') => Promise<boolean>;
  submitScopeApproval: (caseId: string) => Promise<boolean>;
  advanceToNextGate: (caseId: string, options?: { resume?: boolean }) => Promise<AutoAdvanceResult | null>;
  runAutoStep: (caseId: string, stepId: string) => Promise<boolean>;
  submitMeasurement: (caseId: string, stepId: string, value: number) => Promise<boolean>;
  startTesting: (caseId: string) => Promise<boolean>;
  requestActionsApproval: (caseId: string) => Promise<boolean>;
  addHypothesis: (caseId: string, input: NewHypothesisInput) => Promise<string | null>;
  sendNote: (caseId: string, text: string) => Promise<boolean>;
  togglePause: (caseId: string) => Promise<boolean>;
  cancelCase: (caseId: string) => Promise<boolean>;
  createCase: (input: CreateCaseInput) => Promise<string | null>;
  runPiInvestigation: (caseId: string, task?: string) => Promise<PiInvestigationResult | null>;
  resetDemo: () => Promise<boolean>;
  setCurrentCase: (caseId: string) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [boot, setBoot] = useState<BootstrapPayload | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());
  const streamAfterRef = useRef(0);
  const bootRef = useRef<BootstrapPayload | null>(null);
  bootRef.current = boot;

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
    const timer = timersRef.current.get(id);
    if (timer) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const pushToast = useCallback((message: string, tone: ToastMessage['tone'] = 'info') => {
    const id = uid('toast');
    setToasts((prev) => [...prev.slice(-1), { id, message, tone }]);
    const timer = window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
      timersRef.current.delete(id);
    }, 4200);
    timersRef.current.set(id, timer);
  }, []);

  const applyBootstrap = useCallback(
    (payload: BootstrapPayload, options: { resetCurrent?: boolean; reopenStream?: boolean } = {}) => {
      const previous = bootRef.current;
      let currentCaseId = payload.data.currentCaseId;
      if (options.resetCurrent) {
        currentCaseId = payload.data.currentCaseId;
      } else {
        const candidate = previous?.data.currentCaseId ?? readLastCase();
        if (candidate && payload.data.cases[candidate]) currentCaseId = candidate;
      }
      const next: BootstrapPayload = {
        ...payload,
        data: { ...payload.data, currentCaseId },
      };
      bootRef.current = next;
      setBoot(next);
      setFatalError(null);
      if (options.reopenStream) {
        streamAfterRef.current = payload.lastSeq;
        setStreamEpoch((value) => value + 1);
      }
    },
    [],
  );

  const hydrate = useCallback(
    async (options: { resetCurrent?: boolean; reopenStream?: boolean } = {}) => {
      try {
        const payload = await api.bootstrap();
        applyBootstrap(payload, { reopenStream: true, ...options });
      } catch (error) {
        if (!bootRef.current) {
          setFatalError(errorMessage(error));
        } else {
          pushToast(`刷新服务端投影失败：${errorMessage(error)}`, 'danger');
        }
      }
    },
    [applyBootstrap, pushToast],
  );

  /** 只刷新数据，不重开 SSE（用于重连后补齐投影 / 手动刷新）。 */
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const payload = await api.bootstrap();
      applyBootstrap(payload);
    } catch (error) {
      pushToast(`刷新失败：${errorMessage(error)}`, 'danger');
    } finally {
      setRefreshing(false);
    }
  }, [applyBootstrap, pushToast]);

  useEffect(() => {
    void hydrate({ reopenStream: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ----------------------------- SSE ---------------------------------- */

  useEffect(() => {
    if (streamEpoch === 0) return;
    const source = new EventSource(`/api/quality/stream?afterSeq=${streamAfterRef.current}`);

    const applyCaseState = (state: CaseStateResponse) => {
      setBoot((prev) => {
        if (!prev) return prev;
        const exists = Boolean(prev.data.cases[state.case.id]);
        const caseOrder = exists ? prev.data.caseOrder : [state.case.id, ...prev.data.caseOrder];
        const approvals = [
          ...prev.data.approvals.filter((item) => item.caseId !== state.case.id),
          ...state.approvals,
        ];
        return {
          ...prev,
          data: {
            ...prev.data,
            cases: { ...prev.data.cases, [state.case.id]: state.case },
            caseOrder,
            approvals,
          },
        };
      });
    };

    const appendTrace = (event: TraceEvent) => {
      // 推进重连游标：手动重开 SSE 时 afterSeq 不再偏旧（服务端回放 + 前端按 id 去重双保险）。
      if (event.seq > streamAfterRef.current) {
        streamAfterRef.current = event.seq;
      }
      setBoot((prev) => {
        if (!prev) return prev;
        if (prev.data.trace.some((item) => item.id === event.id)) return prev;
        return { ...prev, data: { ...prev.data, trace: [...prev.data.trace, event] } };
      });
    };

    source.addEventListener('open', () => setConnected(true));
    source.addEventListener('hello', (raw) => {
      setConnected(true);
      try {
        const hello = JSON.parse((raw as MessageEvent).data) as { lastSeq: number; afterSeq: number };
        if (hello.lastSeq > hello.afterSeq) void refresh();
      } catch {
        // ignore malformed hello
      }
    });
    source.addEventListener('trace', (raw) => {
      try {
        appendTrace(JSON.parse((raw as MessageEvent).data) as TraceEvent);
      } catch {
        // ignore malformed event
      }
    });
    source.addEventListener('case', (raw) => {
      try {
        applyCaseState(JSON.parse((raw as MessageEvent).data) as CaseStateResponse);
      } catch {
        // ignore malformed event
      }
    });
    source.addEventListener('notification', (raw) => {
      try {
        const note = JSON.parse((raw as MessageEvent).data) as NotificationPayload;
        pushToast(`⏰ ${note.message}`, 'warning');
      } catch {
        // ignore malformed event
      }
    });
    source.addEventListener('reset', () => {
      void hydrate({ resetCurrent: true, reopenStream: true });
    });
    source.onerror = () => {
      setConnected(false);
    };

    return () => {
      source.close();
      setConnected(false);
    };
  }, [streamEpoch, refresh, hydrate]);

  /* ----------------------------- helpers ------------------------------ */

  const run = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch (error) {
        pushToast(errorMessage(error), 'danger');
        return null;
      }
    },
    [pushToast],
  );

  const applyState = useCallback((state: CaseStateResponse) => {
    setBoot((prev) => {
      if (!prev) return prev;
      const exists = Boolean(prev.data.cases[state.case.id]);
      const caseOrder = exists ? prev.data.caseOrder : [state.case.id, ...prev.data.caseOrder];
      const approvals = [
        ...prev.data.approvals.filter((item) => item.caseId !== state.case.id),
        ...state.approvals,
      ];
      return {
        ...prev,
        data: {
          ...prev.data,
          cases: { ...prev.data.cases, [state.case.id]: state.case },
          caseOrder,
          approvals,
        },
      };
    });
  }, []);

  /* ----------------------------- actions ------------------------------ */

  const switchUser = useCallback(
    async (userId: string): Promise<boolean> => {
      const result = await run(() => api.login(userId));
      if (!result) return false;
      const payload = await run(() => api.bootstrap());
      if (!payload) return false;
      applyBootstrap(payload, { reopenStream: true });
      // 切换身份后若当前打开的案件不在新身份的数据范围内，返回案件列表（列表本身也已按范围过滤）。
      const hash = typeof window !== 'undefined' ? window.location.hash : '';
      const match = /^#\/cases\/([^?/]+)/.exec(hash);
      if (match?.[1] && !payload.data.cases[decodeURIComponent(match[1])]) {
        navigate('/cases');
      }
      pushToast(`已切换演示身份：${result.user.displayName}（仅可查看该账号数据范围内的案件）`, 'info');
      return true;
    },
    [run, applyBootstrap, pushToast],
  );

  const decideApproval = useCallback<AppContextValue['decideApproval']>(
    async (approvalId, decision, comment) => {
      const result = await run(() => api.decideApproval(approvalId, decision, comment));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const expireApproval = useCallback<AppContextValue['expireApproval']>(
    async () => {
      const result = await run(() => api.expireDue());
      if (!result) return false;
      for (const state of result.cases ?? []) applyState(state);
      return (result.expired ?? []).length > 0;
    },
    [run, applyState],
  );

  const resubmitApproval = useCallback<AppContextValue['resubmitApproval']>(
    async (approvalId) => {
      const result = await run(() => api.resubmitApproval(approvalId));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const updateScope = useCallback<AppContextValue['updateScope']>(
    async (caseId, scope) => {
      const result = await run(() => api.updateScope(caseId, scope));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const advanceCase = useCallback<AppContextValue['advanceCase']>(
    async (caseId, to) => {
      const result = await run(() => api.advanceCase(caseId, to));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const submitScopeApproval = useCallback<AppContextValue['submitScopeApproval']>(
    async (caseId) => {
      const result = await run(() => api.submitScopeApproval(caseId));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const runAutoStep = useCallback<AppContextValue['runAutoStep']>(
    async (caseId, stepId) => {
      const result = await run(() => api.executeProbe(caseId, stepId));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const submitMeasurement = useCallback<AppContextValue['submitMeasurement']>(
    async (caseId, stepId, value) => {
      const result = await run(() => api.submitMeasurement(caseId, { stepId, value, unit: '°C' }));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const startTesting = useCallback<AppContextValue['startTesting']>(
    async (caseId) => {
      const result = await run(() => api.continueRun(caseId));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const requestActionsApproval = useCallback<AppContextValue['requestActionsApproval']>(
    async (caseId) => {
      const result = await run(() => api.continueRun(caseId));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const advanceToNextGate = useCallback<AppContextValue['advanceToNextGate']>(
    async (caseId, options) => {
      const result = await run(() => api.advanceToNextGate(caseId, options));
      if (!result) return null;
      applyState({ case: result.case, approvals: result.approvals });
      return result;
    },
    [run, applyState],
  );

  const addHypothesis = useCallback<AppContextValue['addHypothesis']>(
    async (caseId, input) => {
      const result = await run(() => api.addHypothesis(caseId, input));
      if (!result) return null;
      applyState(result);
      return result.hypothesisId ?? null;
    },
    [run, applyState],
  );

  const sendNote = useCallback<AppContextValue['sendNote']>(
    async (caseId, text) => {
      const result = await run(() => api.addNote(caseId, text));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const togglePause = useCallback<AppContextValue['togglePause']>(
    async (caseId) => {
      const caseItem = bootRef.current?.data.cases[caseId];
      if (!caseItem) return false;
      const result = await run(() => (caseItem.paused ? api.resumeCase(caseId) : api.pauseCase(caseId)));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const cancelCase = useCallback<AppContextValue['cancelCase']>(
    async (caseId) => {
      const result = await run(() => api.closeCase(caseId));
      if (!result) return false;
      applyState(result);
      return true;
    },
    [run, applyState],
  );

  const createCase = useCallback<AppContextValue['createCase']>(
    async (input) => {
      const result = await run(() => api.createCase(input));
      if (!result) return null;
      applyState(result);
      setBoot((prev) =>
        prev ? { ...prev, data: { ...prev.data, currentCaseId: result.caseId } } : prev,
      );
      writeLastCase(result.caseId);
      return result.caseId;
    },
    [run, applyState],
  );

  const resetDemo = useCallback<AppContextValue['resetDemo']>(
    async () => {
      try {
        await api.resetDemo();
      } catch (error) {
        pushToast(errorMessage(error), 'danger');
        return false;
      }
      await hydrate({ resetCurrent: true, reopenStream: true });
      return true;
    },
    [hydrate, pushToast],
  );

  const runPiInvestigation = useCallback<AppContextValue['runPiInvestigation']>(
    async (caseId, task) => {
      const result = await run(() => api.runPiInvestigation(caseId, task));
      if (!result) return null;
      applyState({ case: result.case, approvals: result.approvals });
      return result;
    },
    [run, applyState],
  );

  const setCurrentCase = useCallback((caseId: string) => {
    setBoot((prev) => (prev ? { ...prev, data: { ...prev.data, currentCaseId: caseId } } : prev));
    writeLastCase(caseId);
  }, []);

  const value = useMemo<AppContextValue | null>(() => {
    if (!boot) return null;
    const demoMode = boot.demoMode ?? boot.authMode !== 'sso';
    return {
      data: boot.data,
      user: boot.user,
      users: boot.users,
      policy: boot.policy,
      managedCaseIds: boot.managedCaseIds,
      demoMode,
      demoResetEnabled: boot.demoResetEnabled ?? demoMode,
      demoResetAllowed: boot.demoResetAllowed ?? false,
      deployMode: boot.deployMode ?? 'development',
      piRuntime: boot.piRuntime ?? null,
      connected,
      refreshing,
      toasts,
      pushToast,
      dismissToast,
      refresh,
      switchUser,
      decideApproval,
      expireApproval,
      resubmitApproval,
      updateScope,
      advanceCase,
      submitScopeApproval,
      advanceToNextGate,
      runAutoStep,
      submitMeasurement,
      startTesting,
      requestActionsApproval,
      addHypothesis,
      sendNote,
      togglePause,
      cancelCase,
      createCase,
      runPiInvestigation,
      resetDemo,
      setCurrentCase,
    };
  }, [
    boot,
    connected,
    refreshing,
    toasts,
    pushToast,
    dismissToast,
    refresh,
    switchUser,
    decideApproval,
    expireApproval,
    resubmitApproval,
    updateScope,
    advanceCase,
    submitScopeApproval,
    advanceToNextGate,
    runAutoStep,
    submitMeasurement,
    startTesting,
    requestActionsApproval,
    addHypothesis,
    sendNote,
    togglePause,
    cancelCase,
    createCase,
    runPiInvestigation,
    resetDemo,
    setCurrentCase,
  ]);

  if (!value) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          background: '#F4F6FB',
          color: '#172A4A',
          fontFamily: "'Manrope Variable', 'Noto Sans SC Variable', system-ui, sans-serif",
          padding: 24,
        }}
      >
        <div style={{ textAlign: 'center', maxWidth: 460 }}>
          <div style={{ fontWeight: 800, fontSize: 20, letterSpacing: '-0.01em', marginBottom: 10 }}>QualiSleuth</div>
          {fatalError ? (
            <>
              <p style={{ margin: '0 0 16px', color: '#B42318', lineHeight: 1.7, fontSize: 14 }}>{fatalError}</p>
              <button
                type="button"
                onClick={() => {
                  setFatalError(null);
                  void hydrate({ reopenStream: true });
                }}
                style={{
                  border: 'none',
                  borderRadius: 10,
                  padding: '10px 18px',
                  background: '#172A4A',
                  color: '#fff',
                  fontSize: 14,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                重试连接
              </button>
              <p style={{ margin: '14px 0 0', fontSize: 13, color: '#5B6B88', lineHeight: 1.7 }}>
                生产 SSO 模式下请通过 <a href="/api/auth/sso/login" style={{ color: '#14606A', fontWeight: 600 }}>QualiRoot SSO 登录</a>（授权码 + HttpOnly 会话 Cookie）。
              </p>
            </>
          ) : (
            <p style={{ margin: 0, color: '#5B6B88', lineHeight: 1.7, fontSize: 14 }}>
              正在从服务端加载案件投影与 Trace…
            </p>
          )}
        </div>
      </div>
    );
  }

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useOptionalApp(): AppContextValue | null {
  return useContext(AppContext);
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}

/* ------------------------------------------------------------------ */
/* Selectors (pure helpers kept for pages)                             */
/* ------------------------------------------------------------------ */

export function getCaseApprovals(data: AppData, caseId: string): Approval[] {
  return data.approvals
    .filter((item) => item.caseId === caseId)
    .sort((a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime());
}

export function getPendingApproval(data: AppData, caseId: string): Approval | undefined {
  return data.approvals.find((item) => item.caseId === caseId && item.status === 'pending');
}

export function getCaseTrace(data: AppData, caseId: string): TraceEvent[] {
  return data.trace.filter((item) => item.caseId === caseId);
}

export function pendingApprovalCount(data: AppData): number {
  return data.approvals.filter((item) => item.status === 'pending').length;
}

export function stageCompletion(c: InvestigationCase): { completed: number; active: number } {
  const active = Math.max(0, stageIndex(c.stage));
  const completed = c.status === 'completed' ? STAGES.length : active;
  return { completed, active };
}

export function evidenceDisplayKind(kind: EvidenceKind): string {
  return EVIDENCE_KIND_LABEL[kind];
}

export function hypothesisStatusLabel(status: Hypothesis['status']): string {
  return HYPOTHESIS_STATUS_META[status].label;
}

export function approvalKindLabel(kind: ApprovalKind): string {
  return APPROVAL_KIND_LABEL[kind];
}

export function describeHypothesisCategory(category: HypothesisCategory): string {
  return category;
}

export function traceKindLabel(type: string): string {
  return traceTypeLabel(type);
}

export function evidenceNumberFor(c: InvestigationCase): number {
  return evidenceNumber(c);
}

export function factSequence(max: number): string {
  return `F-${pad2(max + 1)}`;
}

export { nextStage };
