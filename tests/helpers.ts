import { z } from 'zod';
import {
  actorFromPrincipal,
  caseProjectionSchema,
  evidenceDraftSchema,
  type ActionPlan,
  type CaseProjection,
  type EvidenceDraft,
  type InvestigationStage,
  type Principal,
  type RunBudget,
  type RunPolicySnapshot,
  type ScopeInfo,
  type SourceHealth,
  type ToolOutcome,
} from '../shared/quality-contract';
import { createDemoPolicy, createRunBudget } from '../src/quality/harness/run-policy';
import {
  ToolProxy,
  ToolRegistry,
  type GuideGate,
  type SourceHubPort,
  type SourceHubRequestContext,
  type SourceHubToolResult,
  type ToolDescriptor,
  type ToolInvocationContext,
} from '../src/quality/harness/tool-proxy';
import { MemoryTraceStorage, TraceStore } from '../src/quality/trace/trace-store';
import type { NewHypothesisInput } from '../src/quality/investigation/hypothesis-ledger';

export const T0 = '2026-12-22T03:00:00.000Z'; // 11:00 Asia/Shanghai（工作时段内）
export const T0_PLUS_60S = '2026-12-22T03:01:00.000Z';

export class MutableClock {
  private current: number;

  constructor(iso: string = T0) {
    this.current = Date.parse(iso);
  }

  now = (): Date => new Date(this.current);

  advance(ms: number): void {
    this.current += ms;
  }

  advanceSeconds(seconds: number): void {
    this.advance(seconds * 1000);
  }

  iso(): string {
    return new Date(this.current).toISOString();
  }
}

const SAMPLE_LOTS = [
  'LOT-241114-02',
  'LOT-241114-05',
  'LOT-241115-01',
  'LOT-241115-04',
  'LOT-241115-07',
  'LOT-241116-02',
  'LOT-241116-05',
  'LOT-241117-01',
  'LOT-241117-04',
];

export function sampleScope(overrides: Partial<ScopeInfo> = {}): ScopeInfo {
  const base: ScopeInfo = {
    factories: ['苏州二厂'],
    lines: ['SMT 03 线'],
    products: ['ECU-A21'],
    equipmentIds: ['RF-03', 'SPI-03'],
    lotIds: SAMPLE_LOTS,
    timeWindow: {
      from: '2025-11-14T00:00:00.000+08:00',
      to: '2025-11-17T23:59:59.000+08:00',
      timezone: 'Asia/Shanghai',
    },
    batches: 9,
    units: 1240,
    customerRisk: 'unknown',
    confirmed: false,
    exclusions: ['SMT-01 线', '11/14 之前与 11/17 之后的工单'],
    summary: '纳入 SMT-03 线 11/14–11/17 共 9 个批次、1,240 片；排除 SMT-01 线与其他时段。',
    ...overrides,
  };
  // overrides 可能只改批次清单；若未显式给 batches，则同步为 lotIds.length
  if (overrides.lotIds && overrides.batches === undefined) {
    base.batches = overrides.lotIds.length;
  }
  return base;
}

/* ------------------------------------------------------------------ */
/* Principals                                                          */
/* ------------------------------------------------------------------ */

export const QE_PRINCIPAL: Principal = {
  userId: 'u-chen-siyuan',
  displayName: '陈思远',
  roles: ['qe'],
  dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
};

export const QE_PEER_PRINCIPAL: Principal = {
  userId: 'u-lin-hao',
  displayName: '林浩',
  roles: ['qe'],
  dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
};

export const QUALITY_SUPERVISOR_PRINCIPAL: Principal = {
  userId: 'u-supervisor',
  displayName: '王主管',
  roles: ['quality_supervisor'],
  dataScope: { factories: ['苏州二厂'] },
};

export const QUALITY_LEAD_PRINCIPAL: Principal = {
  userId: 'u-gu-mingyuan',
  displayName: '顾明远',
  roles: ['quality_lead'],
  dataScope: { allowAll: true },
};

export const PROCESS_ENGINEER_PRINCIPAL: Principal = {
  userId: 'u-process-wang',
  displayName: '王工',
  roles: ['process_engineer'],
  dataScope: { allowAll: true },
};

export const EQUIPMENT_ENGINEER_PRINCIPAL: Principal = {
  userId: 'u-equipment-li',
  displayName: '李工',
  roles: ['equipment_engineer'],
  dataScope: { allowAll: true },
};

export const AUDITOR_PRINCIPAL: Principal = {
  userId: 'u-auditor-li',
  displayName: '李静',
  roles: ['auditor'],
  dataScope: { allowAll: true },
};

export const QE_ACTOR = actorFromPrincipal(QE_PRINCIPAL);
export const QUALITY_LEAD_ACTOR = actorFromPrincipal(QUALITY_LEAD_PRINCIPAL);
export const AGENT_ACTOR = { role: 'agent' as const, name: 'Pi Runtime' };

/* ------------------------------------------------------------------ */
/* Projection & tool fixtures                                          */
/* ------------------------------------------------------------------ */

export function createCaseProjection(overrides: Partial<CaseProjection> = {}): CaseProjection {
  return caseProjectionSchema.parse({
    id: 'QE-2025-0318',
    issueId: 'NCR-2025-0318',
    title: 'ECU-A21 主板 BGA 虚焊率异常升高',
    priority: 'P1',
    stage: 'fact_finding',
    status: 'active',
    owner: '陈思远',
    ownerUserId: 'u-chen-siyuan',
    factory: '苏州二厂',
    line: 'SMT 03 线',
    product: 'ECU-A21',
    defect: '虚焊',
    paused: false,
    activeRunId: 'RUN-0318-03',
    lastSeq: 1,
    scope: sampleScope({ confirmed: true }),
    evidence: {},
    withdrawnEvidence: {},
    hypotheses: {},
    facts: {},
    approvals: {},
    reportVersion: null,
    reportHash: null,
    reportCitationCheck: null,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  });
}

export function provenanceOf(toolId: string, observedAt: string = T0) {
  return {
    system: 'MES',
    sourceId: `fake.${toolId}`,
    queryId: `QRY-${toolId.toUpperCase()}`,
    recordIds: ['REC-1', 'REC-2'],
    observedAt,
    asOf: T0,
    timezone: 'Asia/Shanghai',
  };
}

export const SampleOutputSchema = z.object({
  lots: z.number().int().nonnegative(),
  suspectLots: z.array(z.string()),
  contactEmail: z.string().optional(),
});
export type SampleOutput = z.infer<typeof SampleOutputSchema>;

export const SampleInputSchema = z.object({
  line: z.string().min(1),
  range: z.string().min(1),
  lotIds: z.array(z.string().min(1)).optional(),
});

export function makeSampleResult(
  overrides: Partial<SourceHubToolResult> = {},
): SourceHubToolResult {
  return {
    sourceSystem: 'MES',
    sourceId: 'fake.mes.query_lots',
    queryId: 'QRY-MES-001',
    recordIds: ['LOT-1', 'LOT-2'],
    observedAt: T0,
    asOf: T0,
    units: 'lots',
    timezone: 'Asia/Shanghai',
    sampleSize: '2 lots',
    structured: { lots: 38, suspectLots: ['LOT-1'], contactEmail: 'operator@example.com' },
    status: 'ok',
    ...overrides,
  };
}

export function sampleEvidenceDraft(overrides: Partial<EvidenceDraft> = {}): EvidenceDraft {
  return evidenceDraftSchema.parse({
    kind: 'batch',
    claim: '按批次查询 72h 生产记录返回 38 个批次',
    status: 'verified',
    provenance: provenanceOf('mes.query_lots'),
    limitations: ['仅覆盖返回窗口'],
    ...overrides,
  });
}

export function makeSampleTool(
  overrides: Partial<ToolDescriptor<z.infer<typeof SampleInputSchema>, SampleOutput>> = {},
): ToolDescriptor<z.infer<typeof SampleInputSchema>, SampleOutput> {
  return {
    id: 'mes.query_lots',
    description: '查询产线批次',
    risk: 'read',
    sourceSystem: 'MES',
    allowedStages: ['fact_finding', 'scope', 'hypothesis_testing'],
    inputSchema: SampleInputSchema,
    outputSchema: SampleOutputSchema,
    maxRetries: 2,
    scopeSelector: (params) => ({ line: params.line }),
    dataScopeSelector: (params) => ({ lines: [params.line], ...(params.lotIds ? { lotIds: params.lotIds } : {}) }),
    redact: (output) => ({
      lots: output.lots,
      suspectCount: output.suspectLots.length,
      contactEmail: output.contactEmail ? '[redacted]' : undefined,
    }),
    toEvidenceDrafts: ({ output, result }) => [
      sampleEvidenceDraft({
        claim: `按批次查询 ${output.lots} 个批次，疑似 ${output.suspectLots.length} 批`,
        provenance: {
          system: result.sourceSystem,
          sourceId: result.sourceId,
          queryId: result.queryId,
          recordIds: [...result.recordIds],
          observedAt: result.observedAt,
          ...(result.asOf ? { asOf: result.asOf } : {}),
        },
      }),
    ],
    ...overrides,
  };
}

export class FakeSourceHub implements SourceHubPort {
  readonly calls: Array<{ toolId: string; params: unknown; context: SourceHubRequestContext }> = [];
  private readonly handlers = new Map<
    string,
    (params: unknown, context: SourceHubRequestContext) => SourceHubToolResult | Promise<SourceHubToolResult>
  >();

  on(
    toolId: string,
    handler: (params: unknown, context: SourceHubRequestContext) => SourceHubToolResult | Promise<SourceHubToolResult>,
  ): this {
    this.handlers.set(toolId, handler);
    return this;
  }

  async execute(toolId: string, params: unknown, context: SourceHubRequestContext): Promise<SourceHubToolResult> {
    this.calls.push({ toolId, params, context });
    const handler = this.handlers.get(toolId);
    if (!handler) {
      return makeSampleResult({
        structured: undefined,
        status: 'error',
        partialReason: `no fake handler for ${toolId}`,
      });
    }
    return await handler(params, context);
  }
}

export function createProxyFixture(options: {
  clock?: MutableClock;
  policy?: RunPolicySnapshot;
  descriptors?: ToolDescriptor<any, any>[];
  sourceHub?: FakeSourceHub;
} = {}) {
  const clock = options.clock ?? new MutableClock();
  const registry = new ToolRegistry();
  for (const descriptor of options.descriptors ?? [makeSampleTool()]) {
    registry.register(descriptor);
  }
  const sourceHub = options.sourceHub ?? new FakeSourceHub();
  if (!options.sourceHub) {
    sourceHub.on('mes.query_lots', () => makeSampleResult());
  }
  const trace = new TraceStore({ storage: new MemoryTraceStorage(), now: clock.now });
  // 测试中退避不真实等待；退避策略本身在专门用例里用 sleep spy 断言
  const policy = options.policy ?? createDemoPolicy({ retryBackoffMs: [0, 0, 0] });
  const proxy = new ToolProxy({ registry, sourceHub, trace, now: clock.now, sleep: async () => undefined });
  return { clock, registry, sourceHub, trace, policy, proxy };
}

export function makeInvocationContext(
  overrides: Partial<ToolInvocationContext> & { now?: Date } = {},
): ToolInvocationContext {
  const clock = new MutableClock();
  const policy = createDemoPolicy({ retryBackoffMs: [0, 0, 0] });
  const budget: RunBudget = createRunBudget('RUN-0318-03', clock.iso());
  const defaultContext: ToolInvocationContext = {
    projection: createCaseProjection({ stage: 'fact_finding', scope: sampleScope({ confirmed: false }) }),
    runId: 'RUN-0318-03',
    actor: AGENT_ACTOR,
    userScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
    guide: { enabled: true, guideVersion: 'quality-investigation@1.1', allowedToolIds: ['mes.query_lots'] },
    permissionMode: 'safe',
    policy,
    budget,
    sourceHealth: {
      MES: { sourceSystem: 'MES', status: 'healthy', latencyMs: 1200 },
    },
  };
  return {
    ...defaultContext,
    ...overrides,
  };
}

export function makeGuide(overrides: Partial<GuideGate> = {}): GuideGate {
  return { enabled: true, guideVersion: 'quality-investigation@1.1', allowedToolIds: ['mes.query_lots'], ...overrides };
}

export function makeUserScope(overrides: Partial<Principal['dataScope']> = {}): Principal['dataScope'] {
  return { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'], ...overrides };
}

/* ------------------------------------------------------------------ */
/* Harness test fixtures                                               */
/* ------------------------------------------------------------------ */

export const START_INPUT = {
  caseId: 'QE-2025-0318',
  runId: 'RUN-0318-03',
  issueId: 'NCR-2025-0318',
  title: 'ECU-A21 主板 BGA 虚焊率异常升高',
  priority: 'P1' as const,
  owner: '陈思远',
  factory: '苏州二厂',
  line: 'SMT 03 线',
  product: 'ECU-A21',
  defect: '虚焊',
  initialScope: sampleScope({ confirmed: false }),
};

export const SAMPLE_HYPOTHESIS_INPUT: NewHypothesisInput = {
  category: 'machine',
  statement: 'RF-03 第 5 温区加热不足，峰值温度偏低',
  supportingEvidenceIds: [],
  refutingEvidenceIds: [],
  missingEvidence: ['热电偶校准记录'],
  verificationProbe: {
    description: '取样复测 RF-03 9 点曲线',
    toolIds: ['mes.query_lots'],
    humanRequired: true,
    status: 'planned',
  },
  confidence: 0.58,
};

export function sampleSourceHealth(overrides: Partial<Record<string, SourceHealth>> = {}): Record<string, SourceHealth> {
  return {
    MES: { sourceSystem: 'MES', status: 'healthy', latencyMs: 1200 },
    ...overrides,
  };
}

export function sampleToolOutcome(outcome: ToolOutcome): { outcome: ToolOutcome } {
  return { outcome };
}

export function makeActionPlan(categories: Array<'quality' | 'process' | 'equipment' | 'other'> = ['quality']): ActionPlan {
  return {
    version: 'plan-v1',
    actions: categories.map((category, index) => ({
      id: `ACT-${String(index + 1).padStart(2, '0')}`,
      category,
      description: `${category} 措施 ${index + 1}`,
      owner: category === 'process' ? '王工' : category === 'equipment' ? '李工' : '陈思远',
      dueAt: '2026-12-25T09:00:00.000Z',
    })),
  };
}

export const ALL_ROOT_CAUSE_RULES_PASS = {
  mechanismExplained: true,
  traceableSupportingEvidence: true,
  refutingRecorded: true,
  probeCompletedOrExplained: true,
  scopeDefined: true,
  freshnessAcceptable: true,
  assertionsCited: true,
  unknownsExplicit: true,
};

export const DEFAULT_STAGE: InvestigationStage = 'fact_finding';
