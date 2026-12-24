/**
 * src/server/demo-tools.ts
 *
 * 演示 Source Hub 适配器 + SPI 锡厚只读工具 descriptor（与 core 内置只读工具一起注册）。
 * 真实部署中由既有 Source Hub / Adapter 替换；这里仅返回确定性的演示结果，但遵守与真实适配器相同的契约。
 */
import { z } from 'zod';
import type { EvidenceDraft } from '../../shared/quality-contract';
import type { ToolDescriptor } from '../quality/harness/tool-proxy';
import type { SourceHubPort, SourceHubRequestContext, SourceHubToolResult } from '../quality/harness/tool-proxy';

const SpiInput = z.object({
  line: z.string().min(1),
  range: z.string().min(1),
});
const SpiOutput = z.object({
  meanUm: z.number(),
  cpk: z.number(),
  specLowerUm: z.number(),
  specUpperUm: z.number(),
  lotCount: z.number().int().nonnegative(),
});

export const spiThicknessTool: ToolDescriptor<z.infer<typeof SpiInput>, z.infer<typeof SpiOutput>> = {
  id: 'spi.get_thickness',
  description: '检索 SPI 锡厚数据并按钢网编号分层（只读，范围确认后的假设检验阶段）。',
  risk: 'read',
  sourceSystem: '检验记录',
  allowedStages: ['hypothesis_testing'],
  requiresScopeConfirmed: true,
  inputSchema: SpiInput,
  outputSchema: SpiOutput,
  redact: (output) => ({ ...output }),
  dataScopeSelector: (params) => ({ lines: [params.line] }),
  toEvidenceDrafts: ({ output, result, limitations }): EvidenceDraft[] => [
    {
      kind: 'inspection',
      claim: `SPI 锡厚均值 ${output.meanUm}μm，Cpk ${output.cpk}，过程在控；未发现钢网开孔堵塞`,
      status: 'verified',
      provenance: {
        system: result.sourceSystem,
        sourceId: result.sourceId,
        queryId: result.queryId,
        recordIds: [...result.recordIds],
        observedAt: result.observedAt,
        ...(result.asOf ? { asOf: result.asOf } : {}),
        ...(result.units ? { units: result.units } : {}),
        ...(result.timezone ? { timezone: result.timezone } : {}),
        ...(result.sampleSize ? { sampleSize: result.sampleSize } : {}),
      },
      limitations: [...limitations, 'SPI 测量的是印刷锡厚，不直接成像钢网开孔', '按钢网编号分层依赖 MES 工单绑定准确性'],
      payloadPreview: [
        { field: 'mean_thickness', value: `${output.meanUm} μm` },
        { field: 'spec', value: `${output.specLowerUm}–${output.specUpperUm} μm` },
        { field: 'cpk', value: String(output.cpk) },
        { field: 'lots_checked', value: String(output.lotCount) },
      ],
    },
  ],
};


/* ------------------------------------------------------------------ */
/* X-Ray / 切片 / 设备日志探针（P1 后续：更多探针类型）                */
/* 全部只读、S4 可用；只回原始夹具值，判定阈值待专家确认，不下结论。  */
/* ------------------------------------------------------------------ */

const XrayInput = z
  .object({
    line: z.string().min(1),
    lotId: z.string().min(1).optional(),
    sampleCount: z.number().int().min(1).max(200),
  })
  .strict();
const XrayOutput = z.object({
  inspectedJoints: z.number().int().nonnegative(),
  voidRatePercent: z.number(),
  maxVoidPercent: z.number(),
  finding: z.string().min(1),
});

export const xrayInspectJointsTool: ToolDescriptor<z.infer<typeof XrayInput>, z.infer<typeof XrayOutput>> = {
  id: 'xray.inspect_joints',
  description: 'X-Ray 焊点空洞检查（只读，范围确认后的假设检验阶段）；只报原始空洞率，判定阈值待专家确认。',
  risk: 'read',
  sourceSystem: '检验记录',
  allowedStages: ['hypothesis_testing'],
  requiresScopeConfirmed: true,
  inputSchema: XrayInput,
  outputSchema: XrayOutput,
  redact: (output) => ({ ...output }),
  dataScopeSelector: (params) => ({ lines: [params.line] }),
  toEvidenceDrafts: ({ params, output, result, limitations }): EvidenceDraft[] => [
    {
      kind: 'inspection',
      claim: `X-Ray 焊点检查 ${params.line}：抽检焊点 ${output.inspectedJoints} 个，平均空洞率 ${output.voidRatePercent}%，最大单点空洞率 ${output.maxVoidPercent}%（判定阈值待专家确认，本结果不下合格结论）`,
      status: 'verified',
      provenance: {
        system: result.sourceSystem,
        sourceId: result.sourceId,
        queryId: result.queryId,
        recordIds: [...result.recordIds],
        observedAt: result.observedAt,
        ...(result.asOf ? { asOf: result.asOf } : {}),
        ...(result.units ? { units: result.units } : {}),
        ...(result.timezone ? { timezone: result.timezone } : {}),
        ...(result.sampleSize ? { sampleSize: result.sampleSize } : {}),
      },
      limitations: [
        ...limitations,
        '空洞率判定阈值待专家确认，不下合格/不合格结论',
        'X-Ray 为抽检成像，未抽检焊点不在结论范围内',
      ],
      payloadPreview: [
        { field: 'line', value: params.line },
        { field: 'inspected_joints', value: String(output.inspectedJoints) },
        { field: 'void_rate', value: `${output.voidRatePercent} %` },
        { field: 'max_void', value: `${output.maxVoidPercent} %` },
        { field: 'finding', value: output.finding },
      ],
    },
  ],
};

const CrossSectionInput = z
  .object({
    line: z.string().min(1),
    lotId: z.string().min(1),
    sampleCount: z.number().int().min(1).max(50),
  })
  .strict();
const CrossSectionOutput = z.object({
  samples: z.number().int().nonnegative(),
  imcThicknessUm: z.number(),
  crackObserved: z.boolean(),
  finding: z.string().min(1),
});

export const labCrossSectionTool: ToolDescriptor<
  z.infer<typeof CrossSectionInput>,
  z.infer<typeof CrossSectionOutput>
> = {
  id: 'lab.cross_section',
  description: '切片分析（只读，范围确认后的假设检验阶段）；只报 IMC 厚度与裂纹原始观察，判定标准待专家确认。',
  risk: 'read',
  sourceSystem: 'QMS',
  allowedStages: ['hypothesis_testing'],
  requiresScopeConfirmed: true,
  inputSchema: CrossSectionInput,
  outputSchema: CrossSectionOutput,
  redact: (output) => ({ ...output }),
  dataScopeSelector: (params) => ({ lines: [params.line] }),
  toEvidenceDrafts: ({ params, output, result, limitations }): EvidenceDraft[] => [
    {
      kind: 'inspection',
      claim: `切片分析 ${params.line} 批次 ${params.lotId}：样本 ${output.samples} 个，IMC 层厚度 ${output.imcThicknessUm}μm，${output.crackObserved ? '观察到裂纹' : '未观察到裂纹'}（判定标准待专家确认）`,
      status: 'verified',
      provenance: {
        system: result.sourceSystem,
        sourceId: result.sourceId,
        queryId: result.queryId,
        recordIds: [...result.recordIds],
        observedAt: result.observedAt,
        ...(result.asOf ? { asOf: result.asOf } : {}),
        ...(result.units ? { units: result.units } : {}),
        ...(result.timezone ? { timezone: result.timezone } : {}),
        ...(result.sampleSize ? { sampleSize: result.sampleSize } : {}),
      },
      limitations: [
        ...limitations,
        '切片为破坏性抽检，样本量有限',
        'IMC 厚度与裂纹判定标准待专家确认',
      ],
      payloadPreview: [
        { field: 'line', value: params.line },
        { field: 'lot_id', value: params.lotId },
        { field: 'samples', value: String(output.samples) },
        { field: 'imc_thickness', value: `${output.imcThicknessUm} μm` },
        { field: 'crack_observed', value: output.crackObserved ? '是' : '否' },
        { field: 'finding', value: output.finding },
      ],
    },
  ],
};

const EquipmentLogsInput = z
  .object({
    equipmentId: z.string().min(1),
    range: z.enum(['24h', '72h', '7d']),
    severity: z.enum(['info', 'warning', 'alarm']).optional(),
  })
  .strict();
const EquipmentLogsOutput = z.object({
  eventCount: z.number().int().nonnegative(),
  alarmCount: z.number().int().nonnegative(),
  latestAlarmCode: z.string().nullable(),
  window: z.string().min(1),
});

export const equipmentQueryLogsTool: ToolDescriptor<
  z.infer<typeof EquipmentLogsInput>,
  z.infer<typeof EquipmentLogsOutput>
> = {
  id: 'equipment.query_logs',
  description: '设备日志查询（只读，事实取证与假设检验阶段）；返回事件/报警计数与最近报警码。',
  risk: 'read',
  sourceSystem: 'SPC',
  allowedStages: ['fact_finding', 'hypothesis_testing'],
  inputSchema: EquipmentLogsInput,
  outputSchema: EquipmentLogsOutput,
  redact: (output) => ({ ...output }),
  dataScopeSelector: (params) => ({ equipmentIds: [params.equipmentId] }),
  toEvidenceDrafts: ({ params, output, result, limitations }): EvidenceDraft[] => [
    {
      kind: 'spc',
      claim: `设备日志 ${params.equipmentId} 近 ${params.range}：事件 ${output.eventCount} 条，报警 ${output.alarmCount} 条${output.latestAlarmCode ? `，最近报警码 ${output.latestAlarmCode}` : ''}（日志为设备端记录，需与现场点检互证）`,
      status: 'verified',
      provenance: {
        system: result.sourceSystem,
        sourceId: result.sourceId,
        queryId: result.queryId,
        recordIds: [...result.recordIds],
        observedAt: result.observedAt,
        ...(result.asOf ? { asOf: result.asOf } : {}),
        ...(result.units ? { units: result.units } : {}),
        ...(result.timezone ? { timezone: result.timezone } : {}),
        ...(result.sampleSize ? { sampleSize: result.sampleSize } : {}),
      },
      limitations: [
        ...limitations,
        '设备日志完整性依赖设备端采集，未记录事件不在范围内',
      ],
      payloadPreview: [
        { field: 'equipment_id', value: params.equipmentId },
        { field: 'window', value: output.window },
        { field: 'event_count', value: String(output.eventCount) },
        { field: 'alarm_count', value: String(output.alarmCount) },
        ...(output.latestAlarmCode
          ? [{ field: 'latest_alarm_code', value: output.latestAlarmCode }]
          : []),
      ],
    },
  ],
};

/** 服务端演示探针全集（SPI + X-Ray + 切片 + 设备日志），与 core 内置只读工具一起注册。 */
export const DEMO_PROBE_TOOLS = [
  spiThicknessTool,
  xrayInspectJointsTool,
  labCrossSectionTool,
  equipmentQueryLogsTool,
] as const;

/**
 * 领域合成夹具 Source Hub（P0-2 降级替代方案）：
 * - 仅覆盖明确登记的夹具场景（SMT 03 / 机加 02 / 组装 01 等），按输入症状 / 产线返回对应夹具数据；
 * - 未覆盖的产线 / 症状返回 error / partial，不把 SMT 演示值套用到任意产线；
 * - 每条结果在 limitations 中显式标注“合成夹具数据（替代证据），非真实企业记录”，
 *   证据等级只能记为替代证据 / 二手参考，不能包装为真实企业数据。
 * 真实企业 MES / SPC / QMS / 知识库接入升级路径见 docs/10-resource-constrained-acceptance.md。
 */
export class DemoSourceHub implements SourceHubPort {
  private readonly now: () => Date;
  private readonly syntheticNote = '合成夹具数据（替代证据），非真实企业记录';

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  execute(toolId: string, params: unknown, context: SourceHubRequestContext): SourceHubToolResult {
    const nowIso = this.now().toISOString();
    const base = {
      observedAt: nowIso,
      asOf: nowIso,
      timezone: 'Asia/Shanghai',
    };
    const isSmt03 = (line: string): boolean => /SMT[\s-]*03/i.test(line);
    switch (toolId) {
      case 'spi.get_thickness': {
        const p = params as { line?: string; range?: string };
        const line = String(p.line ?? '');
        if (!isSmt03(line)) {
          return {
            ...base,
            sourceSystem: '检验记录',
            sourceId: 'fixture.lims.spi.uncovered',
            queryId: `QRY-SPI-FIXTURE-${context.requestId}`,
            recordIds: ['NO-FIXTURE'],
            structured: {},
            status: 'error',
            limitations: [this.syntheticNote],
            partialReason: `合成夹具未覆盖产线「${line}」的 SPI 数据；不得套用 SMT-03 演示值，需配置真实 Source Hub Adapter。`,
          };
        }
        return {
          ...base,
          sourceSystem: '检验记录',
          sourceId: 'demo.lims.spi03',
          queryId: `QRY-SPI-DEMO-${context.requestId}`,
          recordIds: ['SPI-241114-03', 'SPI-241117-02'],
          units: 'μm',
          sampleSize: '合成夹具：SMT 03 线 38 个批次（非真实记录）',
          structured: { meanUm: 118, cpk: 1.42, specLowerUm: 100, specUpperUm: 140, lotCount: 38 },
          status: 'ok',
          limitations: [`${this.syntheticNote}；产线 ${line}；范围 ${String(p.range ?? '')}`],
        } as SourceHubToolResult;
      }
      case 'knowledge.search_similar': {
        const p = params as { symptom?: string; equipment?: string };
        const symptom = String(p.symptom ?? '');
        const hits = this.fixtureKnowledgeHits(symptom);
        if (hits.length === 0) {
          return {
            ...base,
            sourceSystem: '知识库',
            sourceId: 'fixture.knowledge.uncovered',
            queryId: `QRY-KB-FIXTURE-${context.requestId}`,
            recordIds: ['NO-FIXTURE'],
            structured: { hits: [] },
            status: 'partial',
            limitations: [this.syntheticNote],
            partialReason: `合成夹具未覆盖症状「${symptom}」的已审核案例；未命中不等于无风险，需真实知识库接入。`,
          };
        }
        return {
          ...base,
          sourceSystem: '知识库',
          sourceId: 'demo.knowledge',
          queryId: `QRY-KB-DEMO-${context.requestId}`,
          recordIds: hits.map((hit) => hit.id),
          sampleSize: `${hits.length} 条合成夹具参考案例（非真实企业案例）`,
          structured: { hits },
          status: 'ok',
          limitations: [this.syntheticNote],
        };
      }
      case 'mes.query_lots': {
        const p = params as { line?: string };
        const line = String(p.line ?? '');
        const fixture = this.fixtureLots(line);
        if (!fixture) {
          return {
            ...base,
            sourceSystem: 'MES',
            sourceId: 'fixture.mes.uncovered',
            queryId: `QRY-MES-FIXTURE-${context.requestId}`,
            recordIds: ['NO-FIXTURE'],
            structured: {},
            status: 'error',
            limitations: [this.syntheticNote],
            partialReason: `合成夹具未覆盖产线「${line}」的批次数据；需配置真实 MES Adapter。`,
          };
        }
        return {
          ...base,
          sourceSystem: 'MES',
          sourceId: 'demo.mes.lot_trace',
          queryId: `QRY-MES-DEMO-${context.requestId}`,
          recordIds: fixture.recordIds,
          units: 'lots',
          sampleSize: `${fixture.lots} 个批次 / ${fixture.scannedUnits} 片（合成夹具）`,
          structured: {
            lots: fixture.lots,
            scannedUnits: fixture.scannedUnits,
            suspectLots: fixture.suspectLots,
          },
          status: 'ok',
          limitations: [this.syntheticNote],
        };
      }
      case 'spc.get_profile': {
        const p = params as { oven?: string; zones?: number };
        const oven = String(p.oven ?? '');
        if (oven.toUpperCase() !== 'RF-03') {
          return {
            ...base,
            sourceSystem: 'SPC',
            sourceId: 'fixture.spc.uncovered',
            queryId: `QRY-SPC-FIXTURE-${context.requestId}`,
            recordIds: ['NO-FIXTURE'],
            structured: {},
            status: 'error',
            limitations: [this.syntheticNote],
            partialReason: `合成夹具未覆盖设备「${oven}」的 SPC 曲线；需配置真实 SPC Adapter。`,
          };
        }
        return {
          ...base,
          sourceSystem: 'SPC',
          sourceId: 'demo.spc.rf03',
          queryId: `QRY-SPC-DEMO-${context.requestId}`,
          recordIds: ['PROF-RF03-241114-A', 'PROF-RF03-241117-C'],
          units: '°C',
          sampleSize: '合成夹具：34 条炉温曲线（非真实记录）',
          structured: { zone: 5, peakC: 238.1, baselineC: 244.3, deltaC: -6.2 },
          status: 'ok',
          limitations: [this.syntheticNote],
        };
      }
      case 'xray.inspect_joints': {
        const p = params as { line?: string };
        const line = String(p.line ?? '');
        if (!isSmt03(line)) {
          return {
            ...base,
            sourceSystem: '检验记录',
            sourceId: 'fixture.xray.uncovered',
            queryId: `QRY-XRAY-FIXTURE-${context.requestId}`,
            recordIds: ['NO-FIXTURE'],
            structured: {},
            status: 'error',
            limitations: [this.syntheticNote],
            partialReason: `合成夹具未覆盖产线「${line}」的 X-Ray 数据；不得套用 SMT 03 夹具，需配置真实检验 Adapter。`,
          };
        }
        return {
          ...base,
          sourceSystem: '检验记录',
          sourceId: 'fixture.xray.smt03',
          queryId: `QRY-XRAY-FIXTURE-${context.requestId}`,
          recordIds: ['XRAY-SYN-0318-A', 'XRAY-SYN-0318-B'],
          units: '%',
          sampleSize: '合成夹具：SMT 03 线 486 个焊点（非真实记录）',
          structured: {
            inspectedJoints: 486,
            voidRatePercent: 12.4,
            maxVoidPercent: 31.8,
            finding: '合成夹具：BGA 焊点存在空洞分布，最大单点空洞率偏高（阈值待专家确认）',
          },
          status: 'ok',
          limitations: [this.syntheticNote],
        } as SourceHubToolResult;
      }
      case 'lab.cross_section': {
        const p = params as { line?: string };
        const line = String(p.line ?? '');
        const isAssembly01 = /组装[\s-]*01/.test(line);
        if (!isSmt03(line) && !isAssembly01) {
          return {
            ...base,
            sourceSystem: 'QMS',
            sourceId: 'fixture.lab.uncovered',
            queryId: `QRY-LAB-FIXTURE-${context.requestId}`,
            recordIds: ['NO-FIXTURE'],
            structured: {},
            status: 'error',
            limitations: [this.syntheticNote],
            partialReason: `合成夹具未覆盖产线「${line}」的切片分析；不得套用其他产线夹具，需配置真实实验室 Adapter。`,
          };
        }
        return {
          ...base,
          sourceSystem: 'QMS',
          sourceId: 'fixture.lab.cross_section',
          queryId: `QRY-LAB-FIXTURE-${context.requestId}`,
          recordIds: [isAssembly01 ? 'LAB-SYN-CS-02' : 'LAB-SYN-CS-01'],
          units: 'μm',
          sampleSize: `合成夹具：${line} 切片样本（非真实记录）`,
          structured: isAssembly01
            ? {
                samples: 4,
                imcThicknessUm: 1.9,
                crackObserved: true,
                finding: '合成夹具：压接切片观察到局部裂纹（标准待专家确认）',
              }
            : {
                samples: 5,
                imcThicknessUm: 2.8,
                crackObserved: false,
                finding: '合成夹具：焊点切片 IMC 层连续，未见裂纹（标准待专家确认）',
              },
          status: 'ok',
          limitations: [this.syntheticNote],
        } as SourceHubToolResult;
      }
      case 'equipment.query_logs': {
        const p = params as { equipmentId?: string; range?: string };
        const equipmentId = String(p.equipmentId ?? '');
        if (equipmentId.toUpperCase() !== 'RF-03') {
          return {
            ...base,
            sourceSystem: 'SPC',
            sourceId: 'fixture.equipment.uncovered',
            queryId: `QRY-LOG-FIXTURE-${context.requestId}`,
            recordIds: ['NO-FIXTURE'],
            structured: {},
            status: 'error',
            limitations: [this.syntheticNote],
            partialReason: `合成夹具未覆盖设备「${equipmentId}」的日志；需配置真实设备日志 Adapter。`,
          };
        }
        return {
          ...base,
          sourceSystem: 'SPC',
          sourceId: 'fixture.equipment.rf03',
          queryId: `QRY-LOG-FIXTURE-${context.requestId}`,
          recordIds: ['LOG-SYN-RF03-A'],
          sampleSize: '合成夹具：RF-03 设备日志（非真实记录）',
          structured: {
            eventCount: 132,
            alarmCount: 3,
            latestAlarmCode: 'ALM-Z5-HEAT',
            window: String(p.range ?? '72h'),
          },
          status: 'ok',
          limitations: [this.syntheticNote],
        } as SourceHubToolResult;
      }
      default:
        return {
          ...base,
          sourceSystem: 'Unknown',
          sourceId: 'fixture.unknown',
          queryId: `QRY-UNKNOWN-${context.requestId}`,
          recordIds: ['NONE'],
          structured: {},
          status: 'error',
          limitations: [this.syntheticNote],
          partialReason: `合成夹具未实现工具 ${toolId}`,
        };
    }
  }

  private fixtureKnowledgeHits(symptom: string): Array<{ id: string; title: string; reviewed: boolean }> {
    if (/泄漏|气密|密封|漏/.test(symptom)) {
      return [
        { id: 'KB-SYN-LEAK-01', title: '合成夹具：机加壳体气密性泄漏排查（仅演示）', reviewed: true },
        { id: 'KB-SYN-LEAK-02', title: '合成夹具：密封面压装参数与泄漏相关性（仅演示）', reviewed: true },
      ];
    }
    if (/压接|端子|插拔|FPC/i.test(symptom)) {
      return [
        { id: 'KB-SYN-CRIMP-01', title: '合成夹具：压接高度不足导致端子保持力下降（仅演示）', reviewed: true },
        { id: 'KB-SYN-CRIMP-02', title: '合成夹具：FPC 连接器插拔力异常排查（仅演示）', reviewed: true },
      ];
    }
    if (/虚焊|BGA|立碑|焊|回流|桥连|连锡/.test(symptom)) {
      return [
        { id: 'KB-0142', title: '回流焊第 5 温区加热丝接触不良导致 BGA 虚焊', reviewed: true },
        { id: 'KB-0207', title: 'BGA 虚焊与回流峰值温度的相关性分析', reviewed: true },
      ];
    }
    return [];
  }

  private fixtureLots(line: string): {
    lots: number;
    scannedUnits: number;
    suspectLots: Array<{ lotId: string; units: number }>;
    recordIds: string[];
  } | null {
    if (/SMT[\s-]*03/i.test(line)) {
      return {
        lots: 38,
        scannedUnits: 5120,
        suspectLots: [
          { lotId: 'LOT-241114-02', units: 140 },
          { lotId: 'LOT-241117-04', units: 160 },
        ],
        recordIds: ['LOT-241114-02', 'LOT-241114-05', 'LOT-241117-04'],
      };
    }
    if (/机加[\s-]*02|机加 02/.test(line)) {
      return {
        lots: 3,
        scannedUnits: 860,
        suspectLots: [{ lotId: 'LOT-251203-02', units: 120 }],
        recordIds: ['LOT-251203-02', 'LOT-251203-06', 'LOT-251204-01'],
      };
    }
    if (/组装[\s-]*01|组装 01/.test(line)) {
      return {
        lots: 2,
        scannedUnits: 2160,
        suspectLots: [{ lotId: 'LOT-251201-11', units: 180 }],
        recordIds: ['LOT-251201-11', 'LOT-251202-04'],
      };
    }
    return null;
  }
}
