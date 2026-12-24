/**
 * container/agent-runner/src/quality/runtime-bridge.ts
 *
 * Runner 侧薄适配边界：业务 Harness 只依赖此稳定接口，不依赖 Pi SDK 类型。
 * 真实 PiRuntimeBridge 在锁定 @earendil-works/pi-coding-agent 版本后实现，
 * 并补齐契约测试（初始化、Prompt/Skill 装载、工具代理注册、事件映射、取消）。
 *
 * 本文件不导入 Pi SDK，也不持有 Source Hub 凭据；Runner 只能通过 handlers.onToolRequest
 * 把工具意图交回 Host 的 ToolProxy。
 */
import type { InvestigationStage, RunPolicySnapshot } from '../../../../shared/quality-contract';

export interface AgentRunInput {
  caseId: string;
  runId: string;
  stage: InvestigationStage;
  /** 明确的调查任务，不是系统指令；外部业务数据只能出现在 untrustedMaterials 中。 */
  task: string;
  policySnapshot: RunPolicySnapshot;
  /** 已校验的上下文摘要；每一项都携带来源与信任级别。 */
  context: {
    caseSummary: string;
    verifiedFacts: Array<{ id: string; claim: string; evidenceIds: string[] }>;
    hypotheses: Array<{ id: string; statement: string; status: string }>;
    openQuestions: string[];
    guideVersion: string;
  };
  /** 外部材料（工单文本、文档、数据库字段）必须放在这里，按不可信材料传给 Pi。 */
  untrustedMaterials: Array<{ source: string; content: string; trustLevel: 'untrusted-external' }>;
  allowedToolIds: string[];
  /** 可选的会话材料（例如上次 Pi Session 摘要），不得覆盖案件账本 / Trace。 */
  sessionMaterial?: string;
  maxTurns?: number;
}

export interface AgentToolRequest {
  toolCallId: string;
  toolId: string;
  params: unknown;
}

/** Host 通过 ToolProxy 执行后返回给 Runtime 的标准结果（禁止返回未经脱敏的原始响应）。 */
export interface AgentToolResultForRuntime {
  toolCallId: string;
  outcome: 'ok' | 'partial' | 'error' | 'denied' | 'ask';
  reasonCode?: string;
  message?: string;
  redactedOutput?: unknown;
  /** 只回传已登记 Evidence 的 ID 与摘要，不回传原始数据。 */
  evidenceRefs?: Array<{ id: string; claim: string; status: string }>;
}

export interface AgentUsage {
  tokensK: number;
  turns: number;
}

export interface AgentEventHandlers {
  onTextDelta?: (delta: string) => void;
  /** Pi 发起工具调用意图：Runner 不直接执行，必须交给 Host 的 ToolProxy。 */
  onToolRequest?: (request: AgentToolRequest) => Promise<AgentToolResultForRuntime>;
  onUsage?: (usage: AgentUsage) => void;
}

export interface AgentRunResult {
  runId: string;
  status: 'completed' | 'aborted' | 'failed';
  finalMessage?: string;
  usage?: AgentUsage;
  errorCode?: string;
}

export interface AgentRuntimeBridge {
  run(input: AgentRunInput, handlers: AgentEventHandlers): Promise<AgentRunResult>;
  abort(runId: string, reason?: string): Promise<void>;
}

export class RuntimeBridgeNotConfiguredError extends Error {
  constructor() {
    super(
      'Pi Runtime Bridge 尚未接入：需要锁定 @earendil-works/pi-coding-agent 版本后实现 AgentRuntimeBridge，并补齐契约测试。',
    );
    this.name = 'RuntimeBridgeNotConfiguredError';
  }
}
