/**
 * src/quality/harness/read-only-tools.ts
 *
 * P0 内置只读工具 descriptor 示例：MES 批次查询、SPC 炉温曲线比对、知识库相似案例检索。
 * 每个工具都显式声明：权限标签、来源系统、允许阶段、参数 / 结果契约、数据范围选择器、
 * 脱敏输出与 Evidence 草稿构造。真实 Adapter 负责把这些 toolId 映射到既有 Source Hub 查询。
 */
import { z } from 'zod';
import { isoDateTimeSchema, type EvidenceDraft, type EvidenceKind, type SourceHealth } from '../../../shared/quality-contract';
import type { SourceHubToolResult, ToolDescriptor, ToolRegistry } from './tool-proxy';

interface DraftBuilderContext<TOutput> {
  output: TOutput;
  result: SourceHubToolResult;
  health: SourceHealth;
  limitations: string[];
  kind: EvidenceKind;
  claim: string;
  status: 'observed' | 'verified';
  trustLevel?: EvidenceDraft['trustLevel'];
  payloadPreview?: Array<{ field: string; value: string }>;
}

function buildDraft<TOutput>(context: DraftBuilderContext<TOutput>): EvidenceDraft {
  return {
    kind: context.kind,
    claim: context.claim,
    status: context.status,
    trustLevel: context.trustLevel ?? 'evidence',
    provenance: {
      system: context.result.sourceSystem,
      sourceId: context.result.sourceId,
      queryId: context.result.queryId,
      recordIds: [...context.result.recordIds],
      observedAt: context.result.observedAt,
      ...(context.result.asOf ? { asOf: context.result.asOf } : {}),
      ...(context.result.units ? { units: context.result.units } : {}),
      ...(context.result.timezone ? { timezone: context.result.timezone } : {}),
      ...(context.result.sampleSize ? { sampleSize: context.result.sampleSize } : {}),
    },
    limitations: [...context.limitations],
    ...(context.payloadPreview ? { payloadPreview: context.payloadPreview } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* MES query_lots                                                      */
/* ------------------------------------------------------------------ */

export const mesQueryLotsInputSchema = z.object({
  line: z.string().min(1),
  range: z.enum(['24h', '72h', '7d']),
  /** 可选：限定批次；范围确认后必须落在已批准 ScopeInfo.lotIds 内。 */
  lotIds: z.array(z.string().min(1)).optional(),
  /** 可选：限定时间窗；范围确认后必须落在已批准 ScopeInfo.timeWindow 内。 */
  timeWindow: z
    .object({
      from: isoDateTimeSchema,
      to: isoDateTimeSchema,
    })
    .optional(),
});
export type MesQueryLotsInput = z.infer<typeof mesQueryLotsInputSchema>;

export const mesQueryLotsOutputSchema = z.object({
  lots: z.number().int().nonnegative(),
  scannedUnits: z.number().int().nonnegative(),
  suspectLots: z.array(
    z.object({
      lotId: z.string().min(1),
      units: z.number().int().nonnegative(),
    }),
  ),
});
export type MesQueryLotsOutput = z.infer<typeof mesQueryLotsOutputSchema>;

export const mesQueryLotsTool: ToolDescriptor<MesQueryLotsInput, MesQueryLotsOutput> = {
  id: 'mes.query_lots',
  description: '按产线与时间窗查询生产批次，返回批次总数与疑似异常批次列表（只读）。',
  risk: 'read',
  sourceSystem: 'MES',
  allowedStages: ['fact_finding', 'scope', 'hypothesis_testing'],
  inputSchema: mesQueryLotsInputSchema,
  outputSchema: mesQueryLotsOutputSchema,
  maxRetries: 1,
  scopeSelector: (params) => ({ line: params.line }),
  dataScopeSelector: (params) => ({
    lines: [params.line],
    ...(params.lotIds ? { lotIds: params.lotIds } : {}),
    ...(params.timeWindow ? { timeWindow: params.timeWindow } : {}),
  }),
  redact: (output) => ({
    lots: output.lots,
    scannedUnits: output.scannedUnits,
    suspectLotIds: output.suspectLots.map((lot) => lot.lotId),
  }),
  toEvidenceDrafts: ({ params, output, result, health, limitations }) =>
    [
      buildDraft({
        output,
        result,
        health,
        kind: 'batch',
        claim: `按批次查询 ${params.line} 近 ${params.range} 生产记录：共 ${output.lots} 个批次、${output.scannedUnits} 片，疑似异常 ${output.suspectLots.length} 批`,
        status: 'verified',
        limitations: [...limitations, '批次与缺陷为相关性结果，尚不能单独证明因果'],
        payloadPreview: [
          { field: 'line', value: params.line },
          { field: 'range', value: params.range },
          { field: 'lots', value: String(output.lots) },
          { field: 'suspect_lots', value: String(output.suspectLots.length) },
          { field: 'scanned_units', value: String(output.scannedUnits) },
        ],
      }),
    ],
};

/* ------------------------------------------------------------------ */
/* SPC get_profile                                                     */
/* ------------------------------------------------------------------ */

export const spcGetProfileInputSchema = z.object({
  oven: z.string().min(1),
  zones: z.number().int().min(1).max(12),
  /** 配方版本：用于匹配处理窗口对应的已标定探针规则。 */
  recipe: z.string().min(1).optional(),
});
export type SpcGetProfileInput = z.infer<typeof spcGetProfileInputSchema>;

export const spcGetProfileOutputSchema = z.object({
  zone: z.number().int().min(1).max(12),
  peakC: z.number(),
  baselineC: z.number(),
  deltaC: z.number(),
});
export type SpcGetProfileOutput = z.infer<typeof spcGetProfileOutputSchema>;

export const spcGetProfileTool: ToolDescriptor<SpcGetProfileInput, SpcGetProfileOutput> = {
  id: 'spc.get_profile',
  description: '比对指定回流炉温区峰值与基线（只读）；必须在范围确认后的假设检验阶段执行。',
  risk: 'read',
  sourceSystem: 'SPC',
  allowedStages: ['hypothesis_testing'],
  requiresScopeConfirmed: true,
  inputSchema: spcGetProfileInputSchema,
  outputSchema: spcGetProfileOutputSchema,
  /** 范围确认后：被查询的回流炉必须属于已批准设备范围。 */
  dataScopeSelector: (params) => ({ equipmentIds: [params.oven] }),
  redact: (output) => ({ ...output }),
  toEvidenceDrafts: ({ params, output, result, health, limitations }) =>
    [
      buildDraft({
        output,
        result,
        health,
        kind: 'spc',
        claim: `比对 ${params.oven} ${params.zones} 区炉温曲线：第 ${output.zone} 温区峰值 ${output.peakC}°C，基线 ${output.baselineC}°C，偏差 ${output.deltaC}°C`,
        status: 'verified',
        limitations: [...limitations, '炉温曲线来自设备端记录，需现场复测确认'],
        payloadPreview: [
          { field: 'oven', value: params.oven },
          { field: 'zone', value: String(output.zone) },
          { field: 'peak_c', value: `${output.peakC} °C` },
          { field: 'baseline_c', value: `${output.baselineC} °C` },
          { field: 'delta_c', value: `${output.deltaC} °C` },
        ],
      }),
    ],
};

/* ------------------------------------------------------------------ */
/* Knowledge search_similar                                            */
/* ------------------------------------------------------------------ */

export const knowledgeSearchSimilarInputSchema = z.object({
  symptom: z.string().min(1),
  equipment: z.string().min(1).optional(),
});
export type KnowledgeSearchSimilarInput = z.infer<typeof knowledgeSearchSimilarInputSchema>;

export const knowledgeSearchSimilarOutputSchema = z.object({
  hits: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      reviewed: z.boolean(),
    }),
  ),
});
export type KnowledgeSearchSimilarOutput = z.infer<typeof knowledgeSearchSimilarOutputSchema>;

export const knowledgeSearchSimilarTool: ToolDescriptor<KnowledgeSearchSimilarInput, KnowledgeSearchSimilarOutput> = {
  id: 'knowledge.search_similar',
  description: '检索已审核相似历史案例（只读）；返回内容只作参考材料，不作为根因证据。',
  risk: 'read',
  sourceSystem: '知识库',
  allowedStages: ['fact_finding', 'hypothesis_testing'],
  inputSchema: knowledgeSearchSimilarInputSchema,
  outputSchema: knowledgeSearchSimilarOutputSchema,
  redact: (output) => ({
    reviewedHits: output.hits.filter((hit) => hit.reviewed).map((hit) => ({ id: hit.id, title: hit.title })),
  }),
  toEvidenceDrafts: ({ params, output, result, health, limitations }) => {
    const reviewed = output.hits.filter((hit) => hit.reviewed);
    return [
      buildDraft({
        output,
        result,
        health,
        kind: 'document',
        claim:
          reviewed.length > 0
            ? `检索相似历史案例（${params.symptom}）：命中 ${reviewed.length} 条已审核案例（${reviewed.map((hit) => hit.id).join(' / ')}）`
            : `检索相似历史案例（${params.symptom}）：未命中已审核案例；未命中不等于不存在类似风险`,
        status: 'observed',
        trustLevel: 'reference-only',
        limitations: [...limitations, '历史案例仅作参考，不作为当前案件的直接根因证据；使用前需核对适用范围与失效条件'],
        payloadPreview: [
          { field: 'symptom', value: params.symptom },
          { field: 'reviewed_hits', value: String(reviewed.length) },
          ...(reviewed[0] ? [{ field: 'top_case', value: `${reviewed[0].id} · ${reviewed[0].title}` }] : []),
        ],
      }),
    ];
  },
};

/* ------------------------------------------------------------------ */
/* Registration helper                                                 */
/* ------------------------------------------------------------------ */

export const BUILTIN_READ_ONLY_TOOLS = [mesQueryLotsTool, spcGetProfileTool, knowledgeSearchSimilarTool] as const;

/** 把 P0 内置只读工具注册到注册表；返回同一 registry 便于链式使用。 */
export function registerBuiltinReadOnlyTools(registry: ToolRegistry): ToolRegistry {
  for (const descriptor of BUILTIN_READ_ONLY_TOOLS) {
    registry.register(descriptor);
  }
  return registry;
}
