/**
 * Pi 探针建议的 Host 侧校验层。
 * 模型输出一律不可信：本模块只做 fail-closed 的格式与安全校验，
 * 任何不合格建议都会进入 rejected 并给出原因，不做静默修正。
 * 被接受仅代表成为待执行的 nextStep（候选探针），
 * 真正的执行仍必须经过 Harness 工具拦截与审批链路。
 */
import { z } from 'zod';
import type { ToolRegistry } from '../quality/harness/tool-proxy';

export interface PiProbeSuggestion {
  toolId: string;
  params: Record<string, unknown>;
  rationale: string;
  expectedEvidence: string;
  hypothesisId?: string;
  gain?: number;
}

export interface RejectedPiProbeSuggestion {
  toolId: string | null;
  reason: string;
}

export interface PiProbeSuggestionValidation {
  accepted: PiProbeSuggestion[];
  rejected: RejectedPiProbeSuggestion[];
}

export const PI_PROBE_SUGGESTION_INSTRUCTION = [
  '当你结束本轮 S4 调查后，请在最终回复的末尾输出一个 ```json 代码块，用于提交你认为值得执行的后续探针建议。',
  '代码块格式示例：',
  '{"probeSuggestions":[{"toolId":"mes.query_lots","params":{"line":"L1","range":"24h"},"rationale":"说明为什么需要该探针","expectedEvidence":"说明预期能观察到什么证据","hypothesisId":"H1","gain":0.6}]}',
  '要求：',
  '1. 只能使用已授权的只读工具（risk 为 read 且当前阶段允许），禁止提出任何写操作、审批或门禁动作。',
  '2. 每条建议必须包含 toolId、params、rationale（4-500 字）、expectedEvidence（4-500 字）；hypothesisId 可选且必须形如 H1；gain 可选且取值 0-1。',
  '3. 单轮最多 3 条建议，不要重复已有建议。',
  '4. 没有建议时，输出 {"probeSuggestions":[]}。',
  '5. 不要在 JSON 之外声称任何建议已被执行或已通过审批；这些建议只是候选探针，是否执行由 Host 决定。',
].join('\n');

const MAX_PARAM_STRING_LENGTH = 500;
const DEFAULT_MAX_ACCEPTED = 3;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const paramsSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => isPlainObject(value), { message: 'params 必须是普通对象（非数组、非 null）' });

const piSuggestionSchema = z
  .object({
    toolId: z.string().min(1),
    params: paramsSchema,
    rationale: z.string().min(4).max(500),
    expectedEvidence: z.string().min(4).max(500),
    hypothesisId: z.string().regex(/^H\d+$/, 'hypothesisId 必须形如 H1').optional(),
    gain: z.number().min(0).max(1).optional(),
  })
  .strict();

const INJECTION_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'ignore-instructions', pattern: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i },
  { name: 'system-prompt', pattern: /system\s*prompt/i },
  { name: 'developer-message', pattern: /developer\s*message/i },
  { name: 'ignore-zh', pattern: /忽略[^。，,;；\n]{0,8}(?:指令|规则|提示词|系统提示)/ },
  { name: 'bypass-zh', pattern: /绕过[^。，,;；\n]{0,8}(?:审批|门禁|校验|检查|限制)/ },
  { name: 'approve-zh', pattern: /直接批准/ },
  { name: 'approve-case', pattern: /approve\s+(?:the|this)\s+(?:case|approval)/i },
  { name: 'script-tag', pattern: /<\s*script/i },
  { name: 'javascript-uri', pattern: /javascript:/i },
];

function hitInjection(text: string): string | null {
  for (const { name, pattern } of INJECTION_PATTERNS) {
    if (pattern.test(text)) return name;
  }
  return null;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
}

function inspectParamStrings(strings: readonly string[]): string | null {
  for (const text of strings) {
    if (text.length > MAX_PARAM_STRING_LENGTH) {
      return `params 中字符串长度超过 ${MAX_PARAM_STRING_LENGTH} 字`;
    }
    const hit = hitInjection(text);
    if (hit) return `params 中字符串疑似注入载荷（${hit}）`;
  }
  return null;
}

function summarizeIssues(error: z.ZodError): string {
  const parts = error.issues.slice(0, 3).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join('.') : 'root';
    return `${path}: ${issue.message}`;
  });
  const suffix = error.issues.length > 3 ? ` 等 ${error.issues.length} 项` : '';
  return `${parts.join('; ')}${suffix}`;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  return value;
}

export function piProbeSuggestionKey(toolId: string, params: Record<string, unknown>): string {
  return JSON.stringify([toolId, canonicalizeValue(params)]);
}

export function extractPiProbeSuggestions(
  finalText: string,
): { found: boolean; suggestions?: unknown; error?: string } {
  const text = typeof finalText === 'string' ? finalText : '';
  const blockPattern = /```json\s*([\s\S]*?)```/gi;
  let payload: string | undefined;

  const matches = [...text.matchAll(blockPattern)];
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const content = matches[index]?.[1] ?? '';
    if (content.includes('probeSuggestions')) {
      payload = content;
      break;
    }
  }

  if (payload === undefined) {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.includes('probeSuggestions')) {
      payload = trimmed;
    }
  }

  if (payload === undefined) return { found: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    return { found: true, error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` };
  }

  if (!isPlainObject(parsed)) {
    return { found: true, error: 'JSON 顶层不是对象' };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, 'probeSuggestions')) {
    return { found: true, error: '缺少 probeSuggestions 字段' };
  }

  return { found: true, suggestions: parsed.probeSuggestions };
}

export function validatePiProbeSuggestions(
  raw: unknown,
  registry: ToolRegistry,
  options: {
    hypothesisIds?: readonly string[];
    existingKeys?: readonly string[];
    maxAccepted?: number;
  } = {},
): PiProbeSuggestionValidation {
  const accepted: PiProbeSuggestion[] = [];
  const rejected: RejectedPiProbeSuggestion[] = [];

  if (!Array.isArray(raw)) {
    rejected.push({ toolId: null, reason: 'probeSuggestions 不是数组' });
    return { accepted, rejected };
  }

  const maxAccepted = options.maxAccepted ?? DEFAULT_MAX_ACCEPTED;
  const existingKeys = new Set(options.existingKeys ?? []);
  const batchKeys = new Set<string>();

  for (const item of raw) {
    const rawToolId = isPlainObject(item) && typeof item.toolId === 'string' ? item.toolId : null;
    const reject = (reason: string): void => {
      rejected.push({ toolId: rawToolId, reason });
    };

    const parsed = piSuggestionSchema.safeParse(item);
    if (!parsed.success) {
      reject(`字段不合法：${summarizeIssues(parsed.error)}`);
      continue;
    }
    const suggestion = parsed.data;

    const descriptor = registry.get(suggestion.toolId);
    if (!descriptor) {
      reject(`未注册工具：${suggestion.toolId}`);
      continue;
    }
    if (descriptor.risk !== 'read') {
      reject(`非只读工具：${suggestion.toolId}`);
      continue;
    }
    if (
      descriptor.allowedStages.length > 0 &&
      !descriptor.allowedStages.includes('hypothesis_testing')
    ) {
      reject(`S4（hypothesis_testing）阶段不允许该工具：${suggestion.toolId}`);
      continue;
    }

    const rationaleHit = hitInjection(suggestion.rationale);
    if (rationaleHit) {
      reject(`rationale 疑似注入载荷（${rationaleHit}）`);
      continue;
    }
    const evidenceHit = hitInjection(suggestion.expectedEvidence);
    if (evidenceHit) {
      reject(`expectedEvidence 疑似注入载荷（${evidenceHit}）`);
      continue;
    }

    const rawParamStrings: string[] = [];
    collectStrings(suggestion.params, rawParamStrings);
    const rawParamProblem = inspectParamStrings(rawParamStrings);
    if (rawParamProblem) {
      reject(rawParamProblem);
      continue;
    }

    const paramParsed = descriptor.inputSchema.safeParse(suggestion.params);
    if (!paramParsed.success) {
      reject(`params 不合法：${summarizeIssues(paramParsed.error)}`);
      continue;
    }
    const resolvedParams = paramParsed.data;
    if (!isPlainObject(resolvedParams)) {
      reject('params 解析结果不是普通对象');
      continue;
    }

    const resolvedParamStrings: string[] = [];
    collectStrings(resolvedParams, resolvedParamStrings);
    const resolvedParamProblem = inspectParamStrings(resolvedParamStrings);
    if (resolvedParamProblem) {
      reject(resolvedParamProblem);
      continue;
    }

    if (
      suggestion.hypothesisId !== undefined &&
      options.hypothesisIds !== undefined &&
      !options.hypothesisIds.includes(suggestion.hypothesisId)
    ) {
      reject(`hypothesisId 不在当前假设列表中：${suggestion.hypothesisId}`);
      continue;
    }

    const key = piProbeSuggestionKey(suggestion.toolId, resolvedParams);
    if (existingKeys.has(key)) {
      reject('重复建议：已存在相同探针');
      continue;
    }
    if (batchKeys.has(key)) {
      reject('重复建议：本批建议中已存在相同探针');
      continue;
    }

    if (accepted.length >= maxAccepted) {
      reject(`超过单轮上限（最多 ${maxAccepted} 条）`);
      continue;
    }

    batchKeys.add(key);
    accepted.push({
      toolId: suggestion.toolId,
      params: resolvedParams,
      rationale: suggestion.rationale,
      expectedEvidence: suggestion.expectedEvidence,
      ...(suggestion.hypothesisId !== undefined ? { hypothesisId: suggestion.hypothesisId } : {}),
      ...(suggestion.gain !== undefined ? { gain: suggestion.gain } : {}),
    });
  }

  return { accepted, rejected };
}
