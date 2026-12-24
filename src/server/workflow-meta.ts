/**
 * src/server/workflow-meta.ts
 *
 * 服务端工作流展示元数据（SQLite workflow_meta 缓存 + Trace `workflow_meta_updated` 权威快照）：
 * 时间线、下一步建议、结论、actionPlan、报告正文等 UI 投影信息。
 * 事实源：Trace 事件 + 核心投影；SQLite 仅为可重建缓存。
 */
import { z } from 'zod';
import { actionPlanSchema, type ActionPlan } from '../../shared/quality-contract';
import type { Conclusion, NextStep, TimelineItem } from '../../web/src/types';

export interface WorkflowMeta {
  ownerRole: string;
  updatedAtLabel: string;
  conclusion: Conclusion;
  timeline: TimelineItem[];
  nextSteps: NextStep[];
  actionPlan?: ActionPlan;
  reportContent?: string;
  reportVersion?: string;
  tokenK?: number;
  toolCallsBaseline?: number;
}

const timelineItemSchema = z.object({
  id: z.string().min(1),
  time: z.string().min(1),
  kind: z.enum(['agent', 'plan', 'warning', 'human', 'approval']),
  meta: z.string(),
  title: z.string(),
  code: z.string().optional(),
  result: z.string().optional(),
  warning: z.string().optional(),
  evidenceIds: z.array(z.string().min(1)).optional(),
  traceSeq: z.number().int().positive().optional(),
});

const nextStepSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['spi_thickness', 'oven_retest', 'similar_cases', 'pi_suggested', 'generic']),
  title: z.string().min(1),
  mode: z.enum(['auto', 'field']),
  gain: z.number(),
  hypothesisId: z.string().min(1).optional(),
  status: z.enum(['ready', 'done']),
  actionLabel: z.string().min(1),
  subLabel: z.string().optional(),
  doneSummary: z.string().optional(),
  evidenceId: z.string().min(1).optional(),
  icon: z.enum(['clipboard', 'activity', 'history', 'search']),
  probeContext: z
    .object({
      line: z.string().optional(),
      oven: z.string().optional(),
      zone: z.number().int().optional(),
      recipe: z.string().optional(),
      targetHypothesisId: z.string().optional(),
      toolId: z.string().optional(),
      range: z.string().optional(),
      params: z.record(z.string(), z.unknown()).optional(),
      rationale: z.string().optional(),
      expectedEvidence: z.string().optional(),
      source: z.enum(['template', 'pi']).optional(),
    })
    .optional(),
});

/** 运行时校验 Trace 中 workflow_meta_updated.payload.meta（回放失败即 fail closed）。 */
export const workflowMetaSchema: z.ZodType<WorkflowMeta> = z.object({
  ownerRole: z.string(),
  updatedAtLabel: z.string(),
  conclusion: z.object({
    confidence: z.enum(['高', '中', '低']),
    text: z.string(),
    updatedAtLabel: z.string(),
  }),
  timeline: z.array(timelineItemSchema),
  nextSteps: z.array(nextStepSchema),
  actionPlan: actionPlanSchema.optional(),
  reportContent: z.string().optional(),
  reportVersion: z.string().min(1).optional(),
  tokenK: z.number().optional(),
  toolCallsBaseline: z.number().optional(),
});

export function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 与原型 reducer 一致的插入规则：新事件插在“规划中”之前；plan 替换旧 plan 并置底。 */
export function insertTimeline(
  meta: WorkflowMeta,
  item: Omit<TimelineItem, 'id'> & { id?: string },
): TimelineItem {
  const newItem: TimelineItem = { ...item, id: item.id ?? uid('tl') };
  const planIndex = meta.timeline.findIndex((entry) => entry.kind === 'plan');
  if (newItem.kind === 'plan') {
    if (planIndex >= 0) meta.timeline.splice(planIndex, 1);
    meta.timeline.push(newItem);
  } else if (planIndex >= 0) {
    meta.timeline.splice(planIndex, 0, newItem);
  } else {
    meta.timeline.push(newItem);
  }
  meta.updatedAtLabel = '刚刚';
  return newItem;
}

export function setPlan(meta: WorkflowMeta, label: string, title: string): void {
  insertTimeline(meta, { time: '现在', kind: 'plan', meta: label, title });
}

export function clearPlan(meta: WorkflowMeta): void {
  meta.timeline = meta.timeline.filter((item) => item.kind !== 'plan');
}

export function cloneMeta(meta: WorkflowMeta): WorkflowMeta {
  return structuredClone(meta);
}
