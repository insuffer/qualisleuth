import type {
  AppData,
  Approval,
  Evidence,
  Hypothesis,
  InvestigationCase,
  KnowledgeEntry,
  TimelineItem,
  TraceEvent,
} from '../types';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const iso = (base: number, offsetMs: number) => new Date(base + offsetMs).toISOString();

function trace(
  seq: number,
  caseId: string,
  runId: string,
  type: string,
  occurredAt: string,
  actor: TraceEvent['actor'],
  summary: string,
  extra: Partial<TraceEvent> = {},
): TraceEvent {
  return {
    id: `TR-${seq}`,
    seq,
    caseId,
    runId,
    type,
    occurredAt,
    actor,
    summary,
    ...extra,
  };
}

function baseBudget(overrides: Partial<InvestigationCase['budget']> = {}): InvestigationCase['budget'] {
  return {
    maxWallClockMin: 45,
    maxToolCalls: 24,
    toolCallsUsed: 6,
    maxTokensK: 180,
    tokensUsedK: 38,
    ...overrides,
  };
}

function evidence(
  caseId: string,
  item: Omit<Evidence, 'caseId'>,
): Evidence {
  return { caseId, ...item };
}

/* ------------------------------------------------------------------ */
/* QE-2025-0318 — 主演示案件                                           */
/* ------------------------------------------------------------------ */

function makeMainCase(nowMs: number): InvestigationCase {
  const caseId = 'QE-2025-0318';

  const evidenceList: Evidence[] = [
    evidence(caseId, {
      id: 'EV-001',
      kind: 'batch',
      claim: '异常发现时间窗为 11/14 00:00–11/17 23:59，SMT-03 线 ECU-A21 工单共 12 张',
      provenance: {
        system: 'MES',
        sourceId: 'mes.suzhou2.smt03',
        queryId: 'QRY-MES-0318-01',
        recordIds: ['WO-241114-031', 'WO-241117-089'],
        observedAt: iso(nowMs, -3 * HOUR),
        asOf: '2025-11-17T23:59:00+08:00',
        timezone: 'Asia/Shanghai',
        sampleSize: '12 张工单',
      },
      status: 'verified',
      limitations: ['以工单报工时间为准，不含返工工单'],
    }),
    evidence(caseId, {
      id: 'EV-002',
      kind: 'ncr',
      claim: 'NCR-2025-0318：缺陷代码 BGA-虚焊，优先级 P1，责任 QE 陈思远',
      provenance: {
        system: 'QMS',
        sourceId: 'qms.ncr',
        queryId: 'QRY-QMS-0318-01',
        recordIds: ['NCR-2025-0318'],
        observedAt: iso(nowMs, -3 * HOUR + 2 * MIN),
        asOf: '2025-11-18T08:15:00+08:00',
        timezone: 'Asia/Shanghai',
      },
      status: 'verified',
      limitations: ['NCR 为人工开单信息，未经现场复验'],
    }),
    evidence(caseId, {
      id: 'EV-003',
      kind: 'batch',
      claim: 'ECU-A21 标准工艺路线：SMT-03 → RF-03 回流焊 → AOI → X-Ray 抽检',
      provenance: {
        system: 'MES',
        sourceId: 'mes.routing',
        queryId: 'QRY-MES-0318-02',
        recordIds: ['RT-ECU-A21-07'],
        observedAt: iso(nowMs, -3 * HOUR + 3 * MIN),
        asOf: '2025-10-30T12:00:00+08:00',
      },
      status: 'verified',
      limitations: ['工艺路线版本变更需另行比对变更单'],
    }),
    evidence(caseId, {
      id: 'EV-004',
      kind: 'inspection',
      claim: '近 72h ECU-A21 虚焊率 2.84%（356/12,480），基线 0.41%',
      detail: '按 AOI + X-Ray 复判结果统计；样本为 SMT-03 线 ECU-A21 全部下线主板。',
      payloadPreview: [
        { field: 'defect_rate', value: '2.84%' },
        { field: 'baseline_rate', value: '0.41%' },
        { field: 'sample_size', value: '12,480 pcs' },
        { field: 'defect_count', value: '356 pts' },
      ],
      provenance: {
        system: '检验记录',
        sourceId: 'lims.aoi_xray',
        queryId: 'QRY-INS-0318-04',
        recordIds: ['AOI-241114-01', 'XRAY-241117-07'],
        observedAt: iso(nowMs, -2 * HOUR),
        asOf: '2025-11-17T23:00:00+08:00',
        units: 'pcs / pts',
        sampleSize: '12,480 片',
        timezone: 'Asia/Shanghai',
      },
      status: 'verified',
      limitations: ['X-Ray 为抽检，抽检比例 8%', 'AOI 复判存在约 0.05% 漏判风险'],
    }),
    evidence(caseId, {
      id: 'EV-005',
      kind: 'spc',
      claim: '虚焊率自 11/14 03:00 班次起突破 UCL 0.95%，连续 11 个点位于中心线上方',
      payloadPreview: [
        { field: 'ucl', value: '0.95%' },
        { field: 'first_out_of_control', value: '2025-11-14 03:00' },
        { field: 'rule', value: 'Nelson Rule 1 & 2' },
      ],
      provenance: {
        system: 'SPC',
        sourceId: 'spc.smt03.defect_rate',
        queryId: 'QRY-SPC-0318-05',
        recordIds: ['SPC-CHART-ECU-A21-01'],
        observedAt: iso(nowMs, -2 * HOUR + 4 * MIN),
        asOf: '2025-11-17T22:00:00+08:00',
        units: '%',
        timezone: 'Asia/Shanghai',
      },
      status: 'verified',
      limitations: ['控制限基于 9–10 月基线，未包含 11 月换线影响'],
    }),
    evidence(caseId, {
      id: 'EV-006',
      kind: 'inspection',
      claim: '缺陷 TOP1 位号为 U17 / U23 / U31，集中于板边 BGA 区域',
      payloadPreview: [
        { field: 'top_refs', value: 'U17 (41%), U23 (29%), U31 (18%)' },
        { field: 'zone', value: '板边 BGA' },
      ],
      provenance: {
        system: '检验记录',
        sourceId: 'lims.aoi_xray',
        queryId: 'QRY-INS-0318-06',
        recordIds: ['AOI-241114-01', 'AOI-241116-04'],
        observedAt: iso(nowMs, -118 * MIN),
        asOf: '2025-11-17T23:00:00+08:00',
        sampleSize: '356 个缺陷点',
      },
      status: 'verified',
      limitations: ['位号分布仅描述空间聚集，不代表因果'],
    }),
    evidence(caseId, {
      id: 'EV-007',
      kind: 'ncr',
      claim: '客户投诉 1 起，涉及 11/15 出货批次；风险范围待评估',
      provenance: {
        system: 'QMS',
        sourceId: 'qms.customer_complaint',
        queryId: 'QRY-QMS-0318-07',
        recordIds: ['CC-2025-1126'],
        observedAt: iso(nowMs, -110 * MIN),
        asOf: '2025-11-18T07:40:00+08:00',
      },
      status: 'observed',
      limitations: ['客户侧失效分析尚未返回', '出货批次与异常批次映射未完成'],
    }),
    evidence(caseId, {
      id: 'EV-008',
      kind: 'inspection',
      claim: '印刷机 SPI-03 锡膏厚度均值 118μm，Cpk 1.42，过程在控',
      provenance: {
        system: '检验记录',
        sourceId: 'spi.smt03.spi03',
        queryId: 'QRY-INS-0318-08',
        recordIds: ['SPI-241114-03', 'SPI-241117-02'],
        observedAt: iso(nowMs, -105 * MIN),
        asOf: '2025-11-17T22:30:00+08:00',
        units: 'μm',
        sampleSize: '100% 全检',
      },
      status: 'verified',
      limitations: ['仅覆盖 SMT-03 线 SPI-03 设备'],
    }),
    evidence(caseId, {
      id: 'EV-009',
      kind: 'process_param',
      claim: 'RF-03 炉温斜率 1.8°C/s，在规格 1.5–2.5°C/s 内',
      provenance: {
        system: 'SPC',
        sourceId: 'spc.rf03.profile',
        queryId: 'QRY-SPC-0318-09',
        recordIds: ['PROF-RF03-241114-A'],
        observedAt: iso(nowMs, -100 * MIN),
        asOf: '2025-11-17T20:00:00+08:00',
        units: '°C/s',
      },
      status: 'verified',
      limitations: ['炉温曲线为设备记录值，未含热电偶校准不确定度'],
    }),
    evidence(caseId, {
      id: 'EV-010',
      kind: 'process_param',
      claim: 'RF-03 风机转速与传送带速度均在设定范围，无报警记录',
      provenance: {
        system: 'SPC',
        sourceId: 'scada.rf03',
        queryId: 'QRY-SPC-0318-10',
        recordIds: ['SCADA-RF03-241114', 'SCADA-RF03-241117'],
        observedAt: iso(nowMs, -95 * MIN),
        asOf: '2025-11-17T22:00:00+08:00',
      },
      status: 'verified',
      limitations: ['仅覆盖可采集的 PLC 点位'],
    }),
    evidence(caseId, {
      id: 'EV-011',
      kind: 'process_param',
      claim: '11/13 夜班完成 RF-03 保养，更换过滤棉并清洁助焊剂回收系统',
      provenance: {
        system: 'MES',
        sourceId: 'mes.maintenance',
        queryId: 'QRY-MES-0318-11',
        recordIds: ['PM-RF03-241113'],
        observedAt: iso(nowMs, -90 * MIN),
        asOf: '2025-11-13T23:40:00+08:00',
      },
      status: 'verified',
      limitations: ['保养项目清单未包含热电偶校准'],
    }),
    evidence(caseId, {
      id: 'EV-012',
      kind: 'batch',
      claim: '按批次查询 72h 生产记录：SMT-03 线共 38 个批次，虚焊集中于其中 9 个批次',
      detail: '9 个批次均分布于 11/14–11/17，且全部经过 RF-03 第 5 温区；其余 29 个批次虚焊率位于基线波动范围内。',
      payloadPreview: [
        { field: 'line', value: 'SMT-03' },
        { field: 'range', value: '72h' },
        { field: 'lots_scanned', value: '38' },
        { field: 'lots_suspect', value: '9' },
        { field: 'units_suspect', value: '1,240 pcs' },
      ],
      provenance: {
        system: 'MES',
        sourceId: 'mes.lot_trace',
        queryId: 'QRY-MES-0318-12',
        recordIds: [
          'LOT-241114-02',
          'LOT-241114-05',
          'LOT-241115-01',
          'LOT-241115-04',
          'LOT-241115-07',
          'LOT-241116-02',
          'LOT-241116-05',
          'LOT-241117-01',
          'LOT-241117-04',
        ],
        observedAt: iso(nowMs, -11 * MIN),
        asOf: '2025-11-17T23:59:00+08:00',
        sampleSize: '38 个批次 / 5,120 片',
        timezone: 'Asia/Shanghai',
      },
      status: 'verified',
      limitations: ['批次与缺陷为相关性结果，尚不能单独证明因果', '返工批次按原工单归属'],
    }),
    evidence(caseId, {
      id: 'EV-013',
      kind: 'batch',
      claim: '疑似 9 个批次均使用同一供应商批次的锡膏 SP-2411-07',
      provenance: {
        system: 'MES',
        sourceId: 'mes.lot_trace',
        queryId: 'QRY-MES-0318-13',
        recordIds: ['LOT-241114-02', 'LOT-241117-04', 'MAT-SP-2411-07'],
        observedAt: iso(nowMs, -9 * MIN),
        asOf: '2025-11-17T23:59:00+08:00',
      },
      status: 'verified',
      limitations: ['未覆盖其他产线同批次锡膏使用情况'],
    }),
    evidence(caseId, {
      id: 'EV-014',
      kind: 'spc',
      claim: 'RF-03 第 5 温区峰值温度 238.1°C，较基线 244.3°C 偏低 6.2°C',
      detail: '对比 11/14–11/17 与 10 月基线炉温曲线（同配方、同传送带速度）；峰值偏低仅出现在第 5 温区，其余温区偏差 < 0.8°C。',
      payloadPreview: [
        { field: 'oven', value: 'RF-03' },
        { field: 'zone', value: 'Zone 5' },
        { field: 'peak_observed', value: '238.1 °C' },
        { field: 'peak_baseline', value: '244.3 °C' },
        { field: 'delta', value: '-6.2 °C' },
        { field: 'other_zones_max_delta', value: '0.8 °C' },
      ],
      provenance: {
        system: 'SPC',
        sourceId: 'spc.rf03.profile',
        queryId: 'QRY-SPC-0318-14',
        recordIds: ['PROF-RF03-241114-A', 'PROF-RF03-241117-C', 'PROF-RF03-BASE-OCT'],
        observedAt: iso(nowMs, -7 * MIN),
        asOf: '2025-11-17T22:00:00+08:00',
        units: '°C',
        sampleSize: '34 条炉温曲线',
        timezone: 'Asia/Shanghai',
      },
      status: 'verified',
      limitations: ['炉温曲线来自设备端记录，需现场复测确认', '基线取 10 月同配方 17 条曲线均值'],
    }),
    evidence(caseId, {
      id: 'EV-015',
      kind: 'process_param',
      claim: 'RF-03 第 5 温区加热电流出现 3 次瞬时跌落，最长持续 42s',
      provenance: {
        system: '工艺参数',
        sourceId: 'scada.rf03.current',
        queryId: 'QRY-SPC-0318-15',
        recordIds: ['SCADA-RF03-241115', 'SCADA-RF03-241116'],
        observedAt: iso(nowMs, -6 * MIN),
        asOf: '2025-11-17T22:00:00+08:00',
        units: 'A / s',
        timezone: 'Asia/Shanghai',
      },
      status: 'observed',
      limitations: ['电流跌落原因未确认', '采样周期 5s，可能遗漏更短时长的波动'],
    }),
    evidence(caseId, {
      id: 'EV-016',
      kind: 'inspection',
      claim: 'AOI 复判确认虚焊点 356 个，X-Ray 空洞率均值 18.7%',
      provenance: {
        system: '检验记录',
        sourceId: 'lims.aoi_xray',
        queryId: 'QRY-INS-0318-16',
        recordIds: ['XRAY-241114-02', 'XRAY-241117-07'],
        observedAt: iso(nowMs, -5 * MIN),
        asOf: '2025-11-17T23:00:00+08:00',
        units: '% / pts',
        sampleSize: '480 片 X-Ray 抽检',
      },
      status: 'verified',
      limitations: ['X-Ray 空洞率与虚焊并非一一对应关系'],
    }),
    evidence(caseId, {
      id: 'EV-017',
      kind: 'material',
      claim: '锡膏批次 SP-2411-07 金属含量 87.6%，低于规格下限 88.0%；活性检测待复验',
      detail: 'WMS 批次台账显示该批次 11/12 入库，11/14 上线使用；QMS 供应商 CoA 金属含量为 88.4%，与入厂复检结果存在口径差异。',
      payloadPreview: [
        { field: 'lot', value: 'SP-2411-07' },
        { field: 'metal_content', value: '87.6 %' },
        { field: 'spec_lower_limit', value: '88.0 %' },
        { field: 'supplier_coa', value: '88.4 %' },
        { field: 'activity_test', value: 'PENDING' },
      ],
      provenance: {
        system: 'WMS / QMS',
        sourceId: 'wms.material_lot',
        queryId: 'QRY-WMS-0318-17',
        recordIds: ['MAT-SP-2411-07', 'IQC-241113-07'],
        observedAt: iso(nowMs, -2 * MIN),
        asOf: '2025-11-17T18:30:00+08:00',
        units: '%',
        timezone: 'Asia/Shanghai',
      },
      status: 'observed',
      limitations: [
        '入厂复检为抽检 1 罐，不能代表整批',
        '供应商 CoA 与复检结果存在口径差异，需复验',
        '活性检测尚未完成',
      ],
    }),
    evidence(caseId, {
      id: 'EV-019',
      kind: 'spc',
      claim: '第 5 温区峰值偏低的批次与高虚焊批次重合 8/9 批',
      payloadPreview: [
        { field: 'overlap', value: '8 / 9 lots' },
        { field: 'non_overlap_lot', value: 'LOT-241116-05' },
        { field: 'peak_threshold', value: '< 240.0 °C' },
      ],
      provenance: {
        system: 'SPC',
        sourceId: 'spc.rf03.join_lots',
        queryId: 'QRY-SPC-0318-19',
        recordIds: ['PROF-RF03-241114-A', 'PROF-RF03-241117-C'],
        observedAt: iso(nowMs, -5 * MIN),
        asOf: '2025-11-17T22:00:00+08:00',
        sampleSize: '9 个异常批次',
      },
      status: 'verified',
      limitations: ['时间窗重合为相关性证据，需验证探针确认机制'],
    }),
    evidence(caseId, {
      id: 'EV-020',
      kind: 'batch',
      claim: '11/15 临时切换至 RF-02 后虚焊率回落至 0.52%，11/16 切回 RF-03 后再次升高',
      payloadPreview: [
        { field: 'switch_window', value: '2025-11-15 14:00–22:00' },
        { field: 'defect_rate_RF02', value: '0.52%' },
        { field: 'defect_rate_after_return', value: '2.61%' },
      ],
      provenance: {
        system: 'MES',
        sourceId: 'mes.lot_trace',
        queryId: 'QRY-MES-0318-20',
        recordIds: ['LOT-241115-07', 'LOT-241116-02'],
        observedAt: iso(nowMs, -4 * MIN),
        asOf: '2025-11-17T23:59:00+08:00',
        sampleSize: '2 个批次',
      },
      status: 'observed',
      limitations: ['切换期间同时调整了排产节拍，存在混杂因素'],
    }),
    evidence(caseId, {
      id: 'EV-021',
      kind: 'process_param',
      claim: 'RF-03 第 5 温区加热丝电阻正常；白班与夜班炉温曲线均偏低，不支持单班次或加热丝断路解释',
      payloadPreview: [
        { field: 'heater_resistance', value: '21.4 Ω (spec 20.5–22.5)' },
        { field: 'day_peak', value: '238.4 °C' },
        { field: 'night_peak', value: '237.9 °C' },
      ],
      provenance: {
        system: '设备点检',
        sourceId: 'eam.rf03.inspection',
        queryId: 'QRY-EAM-0318-21',
        recordIds: ['EAM-RF03-241115-03', 'PROF-RF03-241116-B'],
        observedAt: iso(nowMs, -3 * MIN),
        asOf: '2025-11-16T10:00:00+08:00',
      },
      status: 'verified',
      limitations: ['未拆检接线端子与固态继电器', '仅测量静态电阻，未覆盖带载状态'],
    }),
    evidence(caseId, {
      id: 'EV-022',
      kind: 'inspection',
      claim: '白班与夜班虚焊率 2.79% vs 2.88%，差异不显著（p=0.42）',
      provenance: {
        system: 'QMS · 班次分析',
        sourceId: 'qms.shift_analysis',
        queryId: 'QRY-QMS-0318-22',
        recordIds: ['SHIFT-241114-A', 'SHIFT-241117-B'],
        observedAt: iso(nowMs, -3 * MIN),
        asOf: '2025-11-17T23:59:00+08:00',
        units: '% / p-value',
        sampleSize: '12,480 片',
      },
      status: 'verified',
      limitations: ['未控制机台与批次变量', '夜班样本量约为白班的 0.8 倍'],
    }),
  ];

  const withdrawnEvidence: Evidence[] = [
    evidence(caseId, {
      id: 'EV-018',
      kind: 'material',
      claim: '（来源口径冲突，已撤回）锡膏批次温湿度记录缺失 2 条',
      provenance: {
        system: 'WMS',
        sourceId: 'wms.env_log',
        queryId: 'QRY-WMS-0318-18',
        recordIds: ['WMS-ENV-241114', 'WMS-ENV-241115'],
        observedAt: iso(nowMs, -2 * MIN),
        asOf: '2025-11-17T18:30:00+08:00',
      },
      status: 'withdrawn',
      limitations: ['与 WMS 主台账批次映射冲突，已撤回，不参与推断'],
    }),
  ];

  const hypotheses: Hypothesis[] = [
    {
      id: 'H1',
      caseId,
      category: 'machine',
      statement: 'RF-03 第 5 温区加热不足，峰值温度偏低',
      supportingEvidenceIds: ['EV-014', 'EV-015', 'EV-019'],
      refutingEvidenceIds: ['EV-021'],
      missingEvidence: ['热电偶校准记录'],
      verificationProbe: {
        toolIds: ['spc.get_profile', 'human.measure_oven_profile'],
        description: '取样复测 RF-03 9 点曲线（需现场执行）',
        humanRequired: true,
        status: 'planned',
      },
      status: 'supported',
      confidence: 0.58,
    },
    {
      id: 'H2',
      caseId,
      category: 'material',
      statement: '锡膏批次 SP-2411-07 金属含量偏低 / 活性衰减',
      supportingEvidenceIds: ['EV-017'],
      refutingEvidenceIds: [],
      missingEvidence: ['开封与回温时间记录'],
      verificationProbe: {
        toolIds: ['wms.trace_material', 'lab.activity_test'],
        description: '调取开封与回温记录，并复验锡膏活性',
        humanRequired: false,
        status: 'planned',
      },
      status: 'open',
      confidence: 0.34,
    },
    {
      id: 'H3',
      caseId,
      category: 'method',
      statement: '钢网开孔堵塞导致锡量不足',
      supportingEvidenceIds: [],
      refutingEvidenceIds: [],
      missingEvidence: ['SPI 锡厚数据'],
      verificationProbe: {
        toolIds: ['spc.get_thickness'],
        description: '检索 SPI 锡厚数据并按钢网编号分层',
        humanRequired: false,
        status: 'planned',
      },
      status: 'inconclusive',
      confidence: 0.21,
    },
    {
      id: 'H4',
      caseId,
      category: 'man',
      statement: '换班操作差异（夜班集中）',
      supportingEvidenceIds: [],
      refutingEvidenceIds: ['EV-021', 'EV-022'],
      missingEvidence: [],
      status: 'refuted',
      confidence: 0.06,
      note: '白班与夜班虚焊率差异不显著，炉温曲线均偏低',
    },
    {
      id: 'H5',
      caseId,
      category: 'environment',
      statement: '回流焊车间湿度偏高，锡膏吸湿导致活性下降',
      supportingEvidenceIds: ['EV-017'],
      refutingEvidenceIds: [],
      missingEvidence: ['车间温湿度记录'],
      verificationProbe: {
        toolIds: ['env.get_history'],
        description: '调取 SMT-03 车间 11/14–11/17 温湿度记录',
        humanRequired: false,
        status: 'planned',
      },
      status: 'open',
      confidence: 0.18,
    },
  ];

  const timeline: TimelineItem[] = [
    {
      id: 'tl-1',
      time: '10:42',
      kind: 'agent',
      meta: 'MES 查询（B7）',
      title: '按批次查询 72h 生产记录',
      code: 'mes.query_lots(line=SMT-03, range=72h)',
      result: '返回 38 个批次 · 登记 EV-012',
      evidenceIds: ['EV-012'],
    },
    {
      id: 'tl-2',
      time: '10:46',
      kind: 'agent',
      meta: 'SPC / 工艺参数',
      title: '比对 RF-03 炉温曲线与基线',
      code: 'spc.get_profile(oven=RF-03, zones=5)',
      result: '峰值 238.1°C vs 基线 244.3°C · EV-014',
      evidenceIds: ['EV-014'],
    },
    {
      id: 'tl-3',
      time: '10:51',
      kind: 'warning',
      meta: '原料查询',
      title: '追溯锡膏批次 SP-2411-07',
      warning: 'WMS 批次缺失 2 条，证据不足，已停止推断。',
      evidenceIds: ['EV-017'],
    },
    {
      id: 'tl-plan',
      time: '现在',
      kind: 'plan',
      meta: '规划中',
      title: '检索 QMS 相似 NCR 与供应商 8D',
    },
  ];

  return {
    id: caseId,
    issueId: 'NCR-2025-0318',
    title: 'ECU-A21 主板 BGA 虚焊率异常升高',
    priority: 'P1',
    status: 'active',
    stage: 'scope',
    factory: '苏州二厂',
    line: 'SMT 03 线',
    product: 'ECU-A21',
    defect: '虚焊',
    owner: '陈思远',
    ownerRole: '质量工程师',
    updatedAtLabel: '8分钟前',
    paused: false,
    runId: 'RUN-0318-03',
    conclusion: {
      confidence: '中',
      text: '近 72h 虚焊集中于回流焊 RF-03 第 5 温区生产时段。炉温曲线峰值较基线偏低 6.2°C（EV-014）。锡膏批次因高湿待检（EV-017），不建议确认根因。',
      updatedAtLabel: '2 分钟前',
    },
    timeline,
    hypotheses,
    facts: [
      {
        id: 'F-01',
        claim: '近 72h SMT-03 线 ECU-A21 主板虚焊率 2.84%，显著高于基线 0.41%',
        evidenceIds: ['EV-004', 'EV-005'],
        status: 'verified',
      },
      {
        id: 'F-02',
        claim: '异常集中于 11/14–11/17，涉及 9 个批次 / 1,240 片，均经过 RF-03',
        evidenceIds: ['EV-012', 'EV-013'],
        status: 'verified',
      },
      {
        id: 'F-03',
        claim: '异常批次对应 RF-03 第 5 温区峰值温度 238.1°C，较基线偏低 6.2°C',
        evidenceIds: ['EV-014', 'EV-019'],
        status: 'verified',
      },
      {
        id: 'F-04',
        claim: '锡膏批次 SP-2411-07 金属含量 87.6%，低于规格下限 88.0%，活性待复验',
        evidenceIds: ['EV-017'],
        status: 'observed',
      },
      {
        id: 'F-05',
        claim: '白班与夜班虚焊率无显著差异（2.79% vs 2.88%，p=0.42）',
        evidenceIds: ['EV-022'],
        status: 'verified',
      },
      {
        id: 'F-06',
        claim: '客户投诉 1 起，涉及 11/15 出货批次；风险范围尚未确认',
        evidenceIds: ['EV-007'],
        status: 'observed',
      },
    ],
    evidence: evidenceList,
    withdrawnEvidence,
    scope: {
      productBatch: 'ECU-A21 · 9 批',
      equipment: 'RF-03 · SPI-03',
      window: '11/14 – 11/17',
      customerRisk: '待确认',
      batches: 9,
      units: 1240,
      confirmed: false,
      summary: '纳入 SMT-03 线 11/14–11/17 共 9 个批次、1,240 片；排除 SMT-01 线与其他时段。',
      exclusions: 'SMT-01 线与其他时段（同产品但炉温曲线在控）',
    },
    nextSteps: [
      {
        id: 'ns-spi',
        kind: 'spi_thickness',
        title: '检索 SPI 锡厚数据（H3）',
        mode: 'auto',
        gain: 0.62,
        hypothesisId: 'H3',
        status: 'ready',
        actionLabel: '立即执行',
        icon: 'clipboard',
      },
      {
        id: 'ns-oven',
        kind: 'oven_retest',
        title: '现场复测 RF-03 炉温曲线',
        mode: 'field',
        gain: 0.55,
        hypothesisId: 'H1',
        status: 'ready',
        actionLabel: '录入测量结果',
        icon: 'activity',
      },
      {
        id: 'ns-history',
        kind: 'similar_cases',
        title: '检索相似历史案例',
        mode: 'auto',
        gain: 0.31,
        status: 'ready',
        actionLabel: '立即执行',
        icon: 'history',
      },
    ],
    budget: baseBudget({ toolCallsUsed: 7, tokensUsedK: 42 }),
  };
}

/* ------------------------------------------------------------------ */
/* 其他详细案件                                                        */
/* ------------------------------------------------------------------ */

function makeCase0312(nowMs: number): InvestigationCase {
  const caseId = 'QE-2025-0312';
  return {
    id: caseId,
    issueId: 'NCR-2025-0312',
    title: '电机壳体气密性测试泄漏率异常升高',
    priority: 'P1',
    status: 'active',
    stage: 'root_cause_review',
    factory: '苏州二厂',
    line: '机加 02 线',
    product: '电机壳体 M-220',
    defect: '气密性泄漏',
    owner: '周岚',
    ownerRole: '质量工程师',
    updatedAtLabel: '22分钟前',
    paused: false,
    runId: 'RUN-0312-02',
    conclusion: {
      confidence: '高',
      text: '近 3 批电机壳体气密性泄漏率升至 1.90%（基线 0.25%）。压装工位行程偏差导致密封圈压缩量不足（EV-0312-03），测试夹具与来料硬度假设已有反驳证据。候选根因 H1 待质量负责人确认。',
      updatedAtLabel: '20 分钟前',
    },
    timeline: [
      {
        id: 'tl-0312-1',
        time: '09:20',
        kind: 'agent',
        meta: 'MES 查询',
        title: '按批次拉取机加 02 线近 3 批气密测试记录',
        code: 'mes.query_lots(line=CNC-02, range=3lots)',
        result: '3 个批次泄漏率均超控制限 · 登记 EV-0312-01',
        evidenceIds: ['EV-0312-01'],
      },
      {
        id: 'tl-0312-2',
        time: '09:41',
        kind: 'agent',
        meta: '检验 / 工艺参数',
        title: '比对压装行程与密封圈压缩量',
        code: 'process.get_param(station=PRESS-02, param=stroke)',
        result: '压装行程 12.1mm vs 设定 13.5mm · EV-0312-03',
        evidenceIds: ['EV-0312-03'],
      },
      {
        id: 'tl-0312-3',
        time: '10:06',
        kind: 'agent',
        meta: '假设检验',
        title: '排除测试夹具泄漏与来料硬度假设',
        code: 'qc.check_fixture(fixture=LEAK-04)',
        result: '夹具保压正常；密封圈硬度在规格内 · 登记 EV-0312-05',
        evidenceIds: ['EV-0312-05'],
      },
      {
        id: 'tl-0312-4',
        time: '10:21',
        kind: 'approval',
        meta: '人工审批',
        title: '提交候选根因 H1，等待质量负责人确认',
        result: '审批单 APR-0312-01 已创建 · 超时默认拒绝',
      },
    ],
    hypotheses: [
      {
        id: 'H1',
        caseId,
        category: 'machine',
        statement: '压装工位行程偏差导致密封圈压缩量不足',
        supportingEvidenceIds: ['EV-0312-03', 'EV-0312-01'],
        refutingEvidenceIds: [],
        missingEvidence: ['压装机行程校验记录'],
        verificationProbe: {
          toolIds: ['human.measure_compression'],
          description: '现场抽测 3 件密封圈压缩量',
          humanRequired: true,
          status: 'done',
          resultNote: '压缩量 18.2%，低于下限 22.0%',
        },
        status: 'supported',
        confidence: 0.82,
      },
      {
        id: 'H2',
        caseId,
        category: 'method',
        statement: '气密测试夹具密封面泄漏导致误判',
        supportingEvidenceIds: [],
        refutingEvidenceIds: ['EV-0312-05'],
        missingEvidence: [],
        status: 'refuted',
        confidence: 0.05,
      },
      {
        id: 'H3',
        caseId,
        category: 'material',
        statement: '来料密封圈硬度偏高，回弹不足',
        supportingEvidenceIds: [],
        refutingEvidenceIds: ['EV-0312-04'],
        missingEvidence: [],
        status: 'refuted',
        confidence: 0.07,
      },
    ],
    facts: [
      {
        id: 'F-01',
        claim: '近 3 批电机壳体气密测试泄漏率 1.90%，基线 0.25%',
        evidenceIds: ['EV-0312-01'],
        status: 'verified',
      },
      {
        id: 'F-02',
        claim: '压装工位实际行程 12.1mm，低于设定值 13.5mm',
        evidenceIds: ['EV-0312-02'],
        status: 'verified',
      },
      {
        id: 'F-03',
        claim: '密封圈压缩量实测 18.2%，低于规格下限 22.0%',
        evidenceIds: ['EV-0312-03'],
        status: 'verified',
      },
      {
        id: 'F-04',
        claim: '气密测试夹具与密封圈来料硬度均未发现异常',
        evidenceIds: ['EV-0312-04', 'EV-0312-05'],
        status: 'verified',
      },
    ],
    evidence: [
      evidence(caseId, {
        id: 'EV-0312-01',
        kind: 'batch',
        claim: '机加 02 线近 3 批电机壳体气密泄漏率 1.90%，基线 0.25%',
        provenance: {
          system: 'MES',
          sourceId: 'mes.cnc02',
          queryId: 'QRY-MES-0312-01',
          recordIds: ['LOT-251203-02', 'LOT-251203-06', 'LOT-251204-01'],
          observedAt: iso(nowMs, -95 * MIN),
          asOf: '2025-12-04T08:00:00+08:00',
          sampleSize: '3 批 / 860 件',
        },
        status: 'verified',
        limitations: ['泄漏率来自产线气密测试台，未经客户侧确认'],
      }),
      evidence(caseId, {
        id: 'EV-0312-02',
        kind: 'process_param',
        claim: '压装工位 PRESS-02 实际行程 12.1mm，设定值 13.5mm',
        provenance: {
          system: '工艺参数',
          sourceId: 'scada.press02',
          queryId: 'QRY-SPC-0312-02',
          recordIds: ['PRESS-02-251203-A'],
          observedAt: iso(nowMs, -80 * MIN),
          asOf: '2025-12-04T07:30:00+08:00',
          units: 'mm',
        },
        status: 'verified',
        limitations: ['行程为位移传感器读数，传感器校准有效期内'],
      }),
      evidence(caseId, {
        id: 'EV-0312-03',
        kind: 'human_validation',
        claim: '现场抽测 3 件密封圈压缩量 18.2%，低于下限 22.0%',
        provenance: {
          system: '人工验证',
          sourceId: 'human.qe.zhouLan',
          queryId: 'HUM-0312-01',
          recordIds: ['MV-0312-01'],
          observedAt: iso(nowMs, -50 * MIN),
          asOf: '2025-12-04T09:10:00+08:00',
          units: '%',
          sampleSize: 'n=3',
        },
        status: 'verified',
        limitations: ['样本量 n=3，仅用于确认机制方向'],
      }),
      evidence(caseId, {
        id: 'EV-0312-04',
        kind: 'material',
        claim: '密封圈来料邵氏硬度 62 HA，在规格 60–70 HA 内',
        provenance: {
          system: 'QMS',
          sourceId: 'qms.iqc',
          queryId: 'QRY-QMS-0312-04',
          recordIds: ['IQC-251128-11'],
          observedAt: iso(nowMs, -70 * MIN),
          asOf: '2025-11-28T15:00:00+08:00',
        },
        status: 'verified',
        limitations: ['来料检验为抽检'],
      }),
      evidence(caseId, {
        id: 'EV-0312-05',
        kind: 'inspection',
        claim: '气密测试夹具 LEAK-04 保压 30s 压降为 0，无泄漏',
        provenance: {
          system: '检验记录',
          sourceId: 'lims.leak_test',
          queryId: 'QRY-INS-0312-05',
          recordIds: ['FIX-LEAK-04-CHK'],
          observedAt: iso(nowMs, -60 * MIN),
          asOf: '2025-12-04T09:35:00+08:00',
        },
        status: 'verified',
        limitations: ['仅检查当前夹具状态'],
      }),
    ],
    scope: {
      productBatch: '电机壳体 M-220 · 3 批',
      equipment: 'PRESS-02 · LEAK-04',
      window: '12/03 – 12/04',
      customerRisk: '已确认：无出货',
      batches: 3,
      units: 860,
      confirmed: true,
      summary: '纳入机加 02 线 12/03–12/04 共 3 个批次、860 件；在制品已隔离，未出货。',
      exclusions: '12/03 之前批次（气密测试全部在控）',
    },
    nextSteps: [],
    budget: baseBudget({ toolCallsUsed: 9, tokensUsedK: 51 }),
  };
}

function makeCase0309(nowMs: number): InvestigationCase {
  const caseId = 'QE-2025-0309';
  return {
    id: caseId,
    issueId: 'NCR-2025-0309',
    title: 'FPC 连接器插拔力不足',
    priority: 'P2',
    status: 'active',
    stage: 'actions',
    factory: '东莞一厂',
    line: '组装 01 线',
    product: 'FPC 连接器 C-08',
    defect: '插拔力不足',
    owner: '林浩',
    ownerRole: '质量工程师',
    updatedAtLabel: '1小时前',
    paused: false,
    runId: 'RUN-0309-04',
    conclusion: {
      confidence: '中',
      text: '连接器端子压接高度偏低导致保持力不足（EV-0309-03），候选根因 H1 已经人工确认。围堵与纠正措施草稿待审批，Harness 未开启任何 QMS 写工具。',
      updatedAtLabel: '1 小时前',
    },
    timeline: [
      {
        id: 'tl-0309-1',
        time: '08:55',
        kind: 'agent',
        meta: '检验记录',
        title: '拉取 C-08 连接器插拔力测试数据',
        code: 'inspection.pull_force(sku=C-08, range=7d)',
        result: '插拔力低于下限 12N 的比例 3.4% · 登记 EV-0309-01',
        evidenceIds: ['EV-0309-01'],
      },
      {
        id: 'tl-0309-2',
        time: '09:22',
        kind: 'agent',
        meta: '工艺参数',
        title: '按压接工位与模具分层比对',
        code: 'process.cp_height(station=JC-05)',
        result: 'JC-05 压接高度 0.78mm vs 规格 0.85±0.03mm · EV-0309-03',
        evidenceIds: ['EV-0309-03'],
      },
      {
        id: 'tl-0309-3',
        time: '09:50',
        kind: 'approval',
        meta: '人工审批',
        title: '根因 H1 已确认，生成围堵与纠正措施草稿',
        result: '措施涉及隔离 2,160 件与停线校验，需人工审批 · APR-0309-01',
      },
    ],
    hypotheses: [
      {
        id: 'H1',
        caseId,
        category: 'machine',
        statement: '压接模具闭合高度漂移导致端子压接高度不足',
        supportingEvidenceIds: ['EV-0309-03', 'EV-0309-02'],
        refutingEvidenceIds: [],
        missingEvidence: [],
        verificationProbe: {
          toolIds: ['human.measure_cp_height'],
          description: '现场复测 JC-05 压接高度与模具闭合高度',
          humanRequired: true,
          status: 'done',
          resultNote: '压接高度 0.78mm，模具限位松动',
        },
        status: 'confirmed',
        confidence: 0.91,
      },
      {
        id: 'H2',
        caseId,
        category: 'material',
        statement: '端子来料弹片刚度不足',
        supportingEvidenceIds: [],
        refutingEvidenceIds: ['EV-0309-04'],
        missingEvidence: [],
        status: 'refuted',
        confidence: 0.04,
      },
    ],
    facts: [
      {
        id: 'F-01',
        claim: 'C-08 连接器插拔力低于 12N 的比例为 3.4%',
        evidenceIds: ['EV-0309-01'],
        status: 'verified',
      },
      {
        id: 'F-02',
        claim: '异常集中于压接工位 JC-05 的 2 个生产批次',
        evidenceIds: ['EV-0309-02'],
        status: 'verified',
      },
      {
        id: 'F-03',
        claim: 'JC-05 压接高度实测 0.78mm，低于规格下限 0.82mm',
        evidenceIds: ['EV-0309-03'],
        status: 'verified',
      },
    ],
    evidence: [
      evidence(caseId, {
        id: 'EV-0309-01',
        kind: 'inspection',
        claim: 'C-08 连接器插拔力低于 12N 的比例 3.4%，基线 0.2%',
        provenance: {
          system: '检验记录',
          sourceId: 'lims.pull_force',
          queryId: 'QRY-INS-0309-01',
          recordIds: ['PF-251201-03', 'PF-251202-01'],
          observedAt: iso(nowMs, -120 * MIN),
          asOf: '2025-12-02T16:00:00+08:00',
          sampleSize: 'n=600',
        },
        status: 'verified',
        limitations: ['插拔力测试为破坏性抽检'],
      }),
      evidence(caseId, {
        id: 'EV-0309-02',
        kind: 'batch',
        claim: '异常批次集中在压接工位 JC-05',
        provenance: {
          system: 'MES',
          sourceId: 'mes.asm01',
          queryId: 'QRY-MES-0309-02',
          recordIds: ['LOT-251201-11', 'LOT-251202-04'],
          observedAt: iso(nowMs, -105 * MIN),
        },
        status: 'verified',
        limitations: ['其余工位同周期无异常'],
      }),
      evidence(caseId, {
        id: 'EV-0309-03',
        kind: 'human_validation',
        claim: 'JC-05 压接高度 0.78mm，模具闭合限位松动',
        provenance: {
          system: '人工验证',
          sourceId: 'human.qe.linHao',
          queryId: 'HUM-0309-01',
          recordIds: ['MV-0309-01'],
          observedAt: iso(nowMs, -80 * MIN),
          asOf: '2025-12-02T17:10:00+08:00',
          sampleSize: 'n=5',
        },
        status: 'verified',
        limitations: ['n=5，破坏性切片测量'],
      }),
      evidence(caseId, {
        id: 'EV-0309-04',
        kind: 'material',
        claim: '端子来料弹片刚度与料厚均符合图纸要求',
        provenance: {
          system: 'QMS',
          sourceId: 'qms.iqc',
          queryId: 'QRY-QMS-0309-04',
          recordIds: ['IQC-251125-09'],
          observedAt: iso(nowMs, -70 * MIN),
        },
        status: 'verified',
        limitations: ['来料抽检 n=32'],
      }),
    ],
    scope: {
      productBatch: 'FPC 连接器 C-08 · 2 批',
      equipment: 'JC-05 压接机',
      window: '12/01 – 12/02',
      customerRisk: '已确认：未出货',
      batches: 2,
      units: 2160,
      confirmed: true,
      summary: '纳入组装 01 线 12/01–12/02 共 2 个批次、2,160 件；已全部隔离在成品仓。',
      exclusions: '其他压接工位同期批次（插拔力在控）',
    },
    nextSteps: [],
    budget: baseBudget({ toolCallsUsed: 11, tokensUsedK: 62 }),
  };
}

function makeCase0305(nowMs: number): InvestigationCase {
  const caseId = 'QE-2025-0305';
  return {
    id: caseId,
    issueId: 'NCR-2025-0305',
    title: '制动踏板传感器信号漂移',
    priority: 'P2',
    status: 'completed',
    stage: 'reporting',
    factory: '苏州二厂',
    line: '组装 03 线',
    product: '制动踏板传感器 S-11',
    defect: '信号漂移',
    owner: '陈思远',
    ownerRole: '质量工程师',
    updatedAtLabel: '3天前',
    paused: false,
    runId: 'RUN-0305-05',
    conclusion: {
      confidence: '高',
      text: '传感器霍尔元件受助焊剂残留影响，高温工况下输出信号漂移。根因已经质量负责人确认，8D 报告已签核归档。',
      updatedAtLabel: '3 天前',
    },
    timeline: [
      {
        id: 'tl-0305-1',
        time: '09:10',
        kind: 'agent',
        meta: '检验记录',
        title: '汇总高低温工况下的信号漂移样本',
        code: 'inspection.functional(sku=S-11, temp=85C)',
        result: '85°C 工况漂移超限 12/80 · 登记 EV-0305-01',
        evidenceIds: ['EV-0305-01'],
      },
      {
        id: 'tl-0305-2',
        time: '10:30',
        kind: 'agent',
        meta: '人工验证',
        title: '切片分析确认助焊剂残留覆盖霍尔元件',
        code: 'lab.cross_section(sample=5)',
        result: '5/5 样本存在助焊剂残留 · 登记 EV-0305-02',
        evidenceIds: ['EV-0305-02'],
      },
      {
        id: 'tl-0305-3',
        time: '14:05',
        kind: 'approval',
        meta: '人工审批',
        title: '8D 草稿已签核并归档',
        result: '顾明远批准结案；知识写回另行审核中',
      },
    ],
    hypotheses: [
      {
        id: 'H1',
        caseId,
        category: 'method',
        statement: '助焊剂残留未清洗干净，高温下导致霍尔元件信号漂移',
        supportingEvidenceIds: ['EV-0305-01', 'EV-0305-02'],
        refutingEvidenceIds: [],
        missingEvidence: [],
        verificationProbe: {
          toolIds: ['lab.cross_section'],
          description: '切片分析 5 件高温漂移样品',
          humanRequired: true,
          status: 'done',
          resultNote: '5/5 存在助焊剂残留',
        },
        status: 'confirmed',
        confidence: 0.93,
      },
      {
        id: 'H2',
        caseId,
        category: 'material',
        statement: '霍尔元件来料批次不良',
        supportingEvidenceIds: [],
        refutingEvidenceIds: ['EV-0305-03'],
        missingEvidence: [],
        status: 'refuted',
        confidence: 0.03,
      },
    ],
    facts: [
      {
        id: 'F-01',
        claim: '85°C 高温工况下 12/80 件出现信号漂移超限',
        evidenceIds: ['EV-0305-01'],
        status: 'verified',
      },
      {
        id: 'F-02',
        claim: '5/5 漂移样品存在助焊剂残留，正常样品无残留',
        evidenceIds: ['EV-0305-02'],
        status: 'verified',
      },
      {
        id: 'F-03',
        claim: '同批次霍尔元件在清洗后复测全部合格',
        evidenceIds: ['EV-0305-03'],
        status: 'verified',
      },
    ],
    evidence: [
      evidence(caseId, {
        id: 'EV-0305-01',
        kind: 'inspection',
        claim: '85°C 高温工况下 12/80 件制动踏板传感器信号漂移超限',
        provenance: {
          system: '检验记录',
          sourceId: 'lims.functional',
          queryId: 'QRY-INS-0305-01',
          recordIds: ['FUNC-251128-02'],
          observedAt: iso(nowMs, -3 * DAY),
          asOf: '2025-11-28T10:00:00+08:00',
          sampleSize: 'n=80',
        },
        status: 'verified',
        limitations: ['温度循环仅覆盖 85°C 单点工况'],
      }),
      evidence(caseId, {
        id: 'EV-0305-02',
        kind: 'human_validation',
        claim: '切片分析 5/5 漂移样品存在助焊剂残留，覆盖霍尔元件引脚',
        provenance: {
          system: '人工验证',
          sourceId: 'lab.fa',
          queryId: 'HUM-0305-01',
          recordIds: ['FA-251129-03'],
          observedAt: iso(nowMs, -3 * DAY + 2 * HOUR),
          asOf: '2025-11-29T11:20:00+08:00',
          sampleSize: 'n=5',
        },
        status: 'verified',
        limitations: ['破坏性分析，不可复测'],
      }),
      evidence(caseId, {
        id: 'EV-0305-03',
        kind: 'material',
        claim: '来料批次霍尔元件特性曲线在规格内；清洗后复测合格',
        provenance: {
          system: 'QMS',
          sourceId: 'qms.iqc',
          queryId: 'QRY-QMS-0305-03',
          recordIds: ['IQC-251120-05', 'RETEST-251130-01'],
          observedAt: iso(nowMs, -3 * DAY + 3 * HOUR),
          asOf: '2025-11-30T09:00:00+08:00',
        },
        status: 'verified',
        limitations: ['清洗后复测 n=12'],
      }),
    ],
    scope: {
      productBatch: '制动踏板传感器 S-11 · 4 批',
      equipment: '组装 03 线 · 清洗工位 CL-02',
      window: '11/24 – 11/28',
      customerRisk: '已确认：无在途风险',
      batches: 4,
      units: 980,
      confirmed: true,
      summary: '纳入组装 03 线 11/24–11/28 共 4 个批次、980 件；其中 320 件已拦截复测。',
      exclusions: '11/24 之前批次（清洗工序参数正常）',
    },
    nextSteps: [],
    budget: baseBudget({ toolCallsUsed: 14, tokensUsedK: 77 }),
  };
}

/* ------------------------------------------------------------------ */
/* 20 个已结案演示档案                                                  */
/* ------------------------------------------------------------------ */

const ARCHIVE_TEMPLATES: Array<{
  title: string;
  product: string;
  defect: string;
  line: string;
  factory: string;
  owner: string;
  priority: 'P2' | 'P3';
  category: Hypothesis['category'];
}> = [
  { title: 'ECU-A17 连接器冷焊率升高', product: 'ECU-A17', defect: '冷焊', line: 'SMT 01 线', factory: '苏州二厂', owner: '陈思远', priority: 'P2', category: 'machine' },
  { title: '电机端盖止口尺寸超差', product: '电机端盖 E-12', defect: '尺寸超差', line: '机加 01 线', factory: '苏州二厂', owner: '周岚', priority: 'P2', category: 'machine' },
  { title: '仪表盘背光亮度不均', product: '仪表盘 IP-04', defect: '亮度不均', line: '组装 02 线', factory: '苏州二厂', owner: '林浩', priority: 'P3', category: 'material' },
  { title: '电池模组焊接电阻偏高', product: '电池模组 BM-77', defect: '焊接电阻偏高', line: '焊接 01 线', factory: '常州基地', owner: '周岚', priority: 'P2', category: 'method' },
  { title: '中控屏贴合气泡不良', product: '中控屏 CD-09', defect: '贴合气泡', line: '贴合 02 线', factory: '苏州二厂', owner: '陈思远', priority: 'P3', category: 'method' },
  { title: '水泵叶轮动平衡超差', product: '水泵叶轮 WP-21', defect: '动平衡超差', line: '机加 03 线', factory: '苏州二厂', owner: '林浩', priority: 'P2', category: 'machine' },
  { title: '线束端子压接高度不足', product: '线束 WH-31', defect: '压接高度不足', line: '线束 01 线', factory: '东莞一厂', owner: '周岚', priority: 'P2', category: 'machine' },
  { title: '雷达罩涂装颗粒不良', product: '雷达罩 RC-06', defect: '涂装颗粒', line: '涂装 01 线', factory: '常州基地', owner: '陈思远', priority: 'P3', category: 'environment' },
  { title: '座椅滑轨异响', product: '座椅滑轨 SR-03', defect: '异响', line: '组装 04 线', factory: '苏州二厂', owner: '林浩', priority: 'P3', category: 'method' },
  { title: '传感器引脚氧化', product: '传感器 SS-18', defect: '引脚氧化', line: 'SMT 02 线', factory: '东莞一厂', owner: '周岚', priority: 'P2', category: 'environment' },
  { title: '减速器齿轮噪音偏高', product: '减速器 RG-08', defect: '噪音偏高', line: '机加 04 线', factory: '苏州二厂', owner: '陈思远', priority: 'P3', category: 'machine' },
  { title: '门模块防水失效', product: '门模块 DM-02', defect: '防水失效', line: '组装 05 线', factory: '苏州二厂', owner: '林浩', priority: 'P2', category: 'method' },
  { title: '充电枪温升超标', product: '充电枪 CG-40', defect: '温升超标', line: '组装 06 线', factory: '常州基地', owner: '周岚', priority: 'P2', category: 'material' },
  { title: 'PCB 阻焊层脱落', product: 'PCB-P44', defect: '阻焊脱落', line: 'SMT 04 线', factory: '东莞一厂', owner: '陈思远', priority: 'P3', category: 'material' },
  { title: '壳体螺纹滑牙', product: '壳体 HS-09', defect: '螺纹滑牙', line: '机加 05 线', factory: '苏州二厂', owner: '林浩', priority: 'P3', category: 'man' },
  { title: '摄像头模组对焦不良', product: '摄像头模组 CM-12', defect: '对焦不良', line: '组装 07 线', factory: '苏州二厂', owner: '周岚', priority: 'P2', category: 'method' },
  { title: '执行器线圈短路', product: '执行器 AC-05', defect: '线圈短路', line: '绕线 01 线', factory: '常州基地', owner: '陈思远', priority: 'P2', category: 'machine' },
  { title: '散热板平面度超差', product: '散热板 HP-16', defect: '平面度超差', line: '机加 06 线', factory: '东莞一厂', owner: '林浩', priority: 'P3', category: 'machine' },
  { title: '门把手表面划伤', product: '门把手 DH-01', defect: '表面划伤', line: '涂装 02 线', factory: '苏州二厂', owner: '周岚', priority: 'P3', category: 'man' },
  { title: '域控制器启动偶发失败', product: '域控制器 DC-20', defect: '启动失败', line: '组装 08 线', factory: '苏州二厂', owner: '陈思远', priority: 'P3', category: 'material' },
];

function makeArchivedCase(index: number, template: (typeof ARCHIVE_TEMPLATES)[number]): InvestigationCase {
  const num = 284 - index * 9;
  const caseId = `QE-2025-${String(num).padStart(4, '0')}`;
  const code = String(num).padStart(4, '0');
  const category: Hypothesis['category'] = template.category;
  const month = 9 + (index % 3);
  const day = 3 + ((index * 5) % 24);
  const dateLabel = `${month}月${day}日`;
  const units = 380 + ((index * 137) % 1700);
  return {
    id: caseId,
    issueId: `NCR-2025-${code}`,
    title: template.title,
    priority: template.priority,
    status: 'completed',
    stage: 'reporting',
    factory: template.factory,
    line: template.line,
    product: template.product,
    defect: template.defect,
    owner: template.owner,
    ownerRole: '质量工程师',
    updatedAtLabel: dateLabel,
    paused: false,
    runId: `RUN-${code}-01`,
    archived: true,
    conclusion: {
      confidence: '高',
      text: `已结案档案（演示）：${template.title}。根因与纠正措施已经人工签核，归档结论只作历史参考，不替代当前案件取证。`,
      updatedAtLabel: dateLabel,
    },
    timeline: [
      {
        id: `tl-${code}-1`,
        time: '09:12',
        kind: 'agent',
        meta: 'MES 查询',
        title: `拉取 ${template.line} 相关批次与缺陷记录`,
        code: `mes.query_lots(line=${template.line.replace(/\s+/g, '-')}, range=72h)`,
        result: `登记 ${units} 件样本 · EV-${code}-01`,
        evidenceIds: [`EV-${code}-01`],
      },
      {
        id: `tl-${code}-2`,
        time: '10:04',
        kind: 'agent',
        meta: 'SPC / 工艺参数',
        title: '分层比对关键过程参数',
        code: 'spc.compare_strata(range=72h)',
        result: `参数偏移与缺陷批次重合 · 登记 EV-${code}-02`,
        evidenceIds: [`EV-${code}-02`],
      },
      {
        id: `tl-${code}-3`,
        time: '14:30',
        kind: 'approval',
        meta: '人工审批',
        title: '根因确认与 8D 报告签核',
        result: '已由质量负责人签核归档 · EV archive complete',
      },
    ],
    hypotheses: [
      {
        id: 'H1',
        caseId,
        category,
        statement: `过程参数漂移导致${template.defect}`,
        supportingEvidenceIds: [`EV-${code}-01`, `EV-${code}-02`, `EV-${code}-03`],
        refutingEvidenceIds: [],
        missingEvidence: [],
        status: 'confirmed',
        confidence: 0.89,
        verificationProbe: {
          toolIds: ['human.verify'],
          description: '现场复核并确认机制',
          humanRequired: true,
          status: 'done',
        },
      },
      {
        id: 'H2',
        caseId,
        category: 'material',
        statement: '来料批次异常导致缺陷',
        supportingEvidenceIds: [],
        refutingEvidenceIds: [`EV-${code}-03`],
        missingEvidence: [],
        status: 'refuted',
        confidence: 0.08,
      },
    ],
    facts: [
      {
        id: 'F-01',
        claim: `${template.line} 近 72h ${template.defect} 比例高于基线`,
        evidenceIds: [`EV-${code}-01`],
        status: 'verified',
      },
      {
        id: 'F-02',
        claim: '关键过程参数与缺陷批次重合，来料检验未见异常',
        evidenceIds: [`EV-${code}-02`, `EV-${code}-03`],
        status: 'verified',
      },
    ],
    evidence: [
      evidence(caseId, {
        id: `EV-${code}-01`,
        kind: 'batch',
        claim: `${template.line} 近 72h ${template.product} ${template.defect}比例高于基线，涉及 ${units} 件`,
        provenance: {
          system: 'MES',
          sourceId: 'mes.history',
          queryId: `QRY-MES-${code}-01`,
          recordIds: [`LOT-${code}-01`],
          observedAt: `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T09:12:00+08:00`,
          asOf: `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T08:00:00+08:00`,
          sampleSize: `${units} 件`,
        },
        status: 'verified',
        limitations: ['历史档案摘要，原始记录已归档'],
      }),
      evidence(caseId, {
        id: `EV-${code}-02`,
        kind: 'spc',
        claim: '关键过程参数在异常时段出现偏移，与缺陷批次时间窗重合',
        provenance: {
          system: 'SPC',
          sourceId: 'spc.history',
          queryId: `QRY-SPC-${code}-02`,
          recordIds: [`SPC-${code}-02`],
          observedAt: `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T10:04:00+08:00`,
        },
        status: 'verified',
        limitations: ['历史档案摘要，参数口径以当时工艺版本为准'],
      }),
      evidence(caseId, {
        id: `EV-${code}-03`,
        kind: 'human_validation',
        claim: '现场复核确认根因机制，来料检验未发现异常',
        provenance: {
          system: '人工验证',
          sourceId: 'human.archive',
          queryId: `HUM-${code}-03`,
          recordIds: [`MV-${code}-03`],
          observedAt: `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T14:10:00+08:00`,
        },
        status: 'verified',
        limitations: ['已结案人工确认记录'],
      }),
    ],
    scope: {
      productBatch: `${template.product} · ${1 + (index % 4)} 批`,
      equipment: template.line,
      window: `${month}/${day} 前 72h`,
      customerRisk: '已确认：无在途风险',
      batches: 1 + (index % 4),
      units,
      confirmed: true,
      summary: `已结案范围：${template.line} 相关批次，共 ${units} 件。`,
      exclusions: '同产线其他时段（参数在控）',
    },
    nextSteps: [],
    budget: baseBudget({ toolCallsUsed: 9 + (index % 6), tokensUsedK: 44 + ((index * 7) % 40) }),
  };
}

/* ------------------------------------------------------------------ */
/* 审批、Trace、知识库                                                 */
/* ------------------------------------------------------------------ */

function makeInitialApprovals(nowMs: number, mainCase: InvestigationCase): Approval[] {
  return [
    {
      id: 'APR-0318-01',
      caseId: mainCase.id,
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 SMT-03 线 11/14–11/17 共 9 个批次、1,240 片；排除 SMT-01 线与其他时段。',
      impact: '批准后进入 S3 假设生成，并解锁 3 项验证探针。',
      evidenceIds: ['EV-012', 'EV-014', 'EV-020'],
      risk: '范围包含无关批次会扩大排查成本并干扰分层结论。',
      requestedAt: iso(nowMs, -40_000),
      expiresAt: iso(nowMs, 13_330_000),
      initialDurationSec: 13_330,
      status: 'pending',
    },
    {
      id: 'APR-0312-01',
      caseId: 'QE-2025-0312',
      kind: 'root_cause',
      title: '确认候选根因 H1',
      summary: '压装工位行程偏差导致密封圈压缩量不足。H2、H3 已排除，验证探针已完成，建议进入 S6 措施草拟。',
      impact: '批准后进入 S6 措施与验证；Agent 不会自动执行任何围堵或返工动作。',
      evidenceIds: ['EV-0312-01', 'EV-0312-02', 'EV-0312-03', 'EV-0312-05'],
      risk: '若压装机行程校验记录缺失，需在措施阶段补充确认。',
      requestedAt: iso(nowMs, -10 * MIN),
      expiresAt: iso(nowMs, 4_725_000),
      initialDurationSec: 4_725,
      status: 'pending',
    },
    {
      id: 'APR-0309-01',
      caseId: 'QE-2025-0309',
      kind: 'actions',
      title: '审批围堵与纠正措施草稿',
      summary: '建议隔离在制品 2,160 件、暂停压接工位 JC-05 并校验模具闭合高度；Agent 不会自动执行或写回 QMS。',
      impact: '批准后仅登记措施草稿与负责人；QMS 写回默认关闭。',
      evidenceIds: ['EV-0309-02', 'EV-0309-03'],
      risk: '写工具默认关闭，本审批不授权自动写回外部系统。',
      requestedAt: iso(nowMs, -18 * MIN),
      expiresAt: iso(nowMs, 2_760_000),
      initialDurationSec: 2_760,
      status: 'pending',
    },
    {
      id: 'APR-0305-01',
      caseId: 'QE-2025-0305',
      kind: 'report',
      title: '签核 8D D1–D4 草稿并结案',
      summary: '8D 草稿引用 EV-0305-01 至 EV-0305-03；D4 根因已确认，围堵与纠正措施已验证。',
      evidenceIds: ['EV-0305-01', 'EV-0305-02', 'EV-0305-03'],
      requestedAt: iso(nowMs, -3 * DAY - 30 * MIN),
      expiresAt: iso(nowMs, -3 * DAY + 90 * MIN),
      initialDurationSec: 7200,
      status: 'approved',
      comment: '根因证据链完整，同意结案。知识写回需另行审核脱敏范围。',
      decidedAt: iso(nowMs, -3 * DAY),
      decidedBy: '顾明远',
    },
  ];
}

function makeInitialTrace(nowMs: number, allCases: InvestigationCase[]): TraceEvent[] {
  const main = 'QE-2025-0318';
  const mainRun = 'RUN-0318-03';
  const events: TraceEvent[] = [
    trace(1, main, mainRun, 'case_created', iso(nowMs, -150 * MIN), { role: 'human', name: '陈思远' }, '创建调查案件 QE 2025 0318，关联 NCR-2025-0318', { stage: 'intake', payload: { issueId: 'NCR-2025-0318', priority: 'P1' } }),
    trace(2, main, mainRun, 'context_assembled', iso(nowMs, -150 * MIN + 12_000), { role: 'harness', name: 'Harness' }, '装配调查 Guide、策略快照与 12 个只读质量工具', { stage: 'intake', payload: { guide: 'quality-investigation@1.0', writeTools: 'disabled', trustBoundary: 'external-data-untrusted' } }),
    trace(3, main, mainRun, 'run_started', iso(nowMs, -149 * MIN), { role: 'system', name: 'Harness' }, 'Run RUN-0318-03 启动，预算快照写入 Trace', { stage: 'intake', payload: { maxWallClockMin: 45, maxToolCalls: 24, maxTokensK: 180 } }),
    trace(4, main, mainRun, 'stage_changed', iso(nowMs, -148 * MIN), { role: 'harness', name: 'Harness' }, 'S0 受理 → S1 事实取证', { stage: 'fact_finding', payload: { from: 'intake', to: 'fact_finding', guard: '核心识别字段可用' } }),
    trace(5, main, mainRun, 'tool_requested', iso(nowMs, -11 * MIN), { role: 'agent', name: 'Pi Runtime' }, '请求 mes.query_lots(line=SMT-03, range=72h)', { stage: 'fact_finding', payload: { toolId: 'mes.query_lots', params: { line: 'SMT-03', range: '72h' }, risk: 'read' } }),
    trace(6, main, mainRun, 'tool_decision', iso(nowMs, -11 * MIN + 2_000), { role: 'harness', name: 'Harness' }, 'allow · 只读工具，SMT-03 数据范围已授权', { stage: 'fact_finding', payload: { decision: 'allow', toolId: 'mes.query_lots', policy: 'read-auto' } }),
    trace(7, main, mainRun, 'tool_result', iso(nowMs, -10 * MIN - 30_000), { role: 'system', name: 'Source Hub' }, 'mes.query_lots 返回 38 个批次，耗时 1.8s', { stage: 'fact_finding', payload: { status: 'ok', latencyMs: 1840, lots: 38, logsHash: 'sha256:7be1…c904' } }),
    trace(8, main, mainRun, 'evidence_registered', iso(nowMs, -10 * MIN), { role: 'harness', name: 'Harness' }, '登记 EV-012：38 个批次，虚焊集中 9 批', { stage: 'fact_finding', evidenceIds: ['EV-012'], payload: { evidenceId: 'EV-012', sourceSystem: 'MES', status: 'verified' } }),
    trace(9, main, mainRun, 'tool_requested', iso(nowMs, -7 * MIN), { role: 'agent', name: 'Pi Runtime' }, '请求 spc.get_profile(oven=RF-03, zones=5)', { stage: 'fact_finding', payload: { toolId: 'spc.get_profile', params: { oven: 'RF-03', zones: 5 }, risk: 'read' } }),
    trace(10, main, mainRun, 'evidence_registered', iso(nowMs, -6 * MIN + 20_000), { role: 'harness', name: 'Harness' }, '登记 EV-014：RF-03 第 5 温区峰值 238.1°C，较基线偏低 6.2°C', { stage: 'fact_finding', evidenceIds: ['EV-014'], payload: { evidenceId: 'EV-014', sourceSystem: 'SPC', deltaC: -6.2 } }),
    trace(11, main, mainRun, 'stage_changed', iso(nowMs, -5 * MIN), { role: 'harness', name: 'Harness' }, 'S1 事实取证 → S2 范围界定', { stage: 'scope', payload: { from: 'fact_finding', to: 'scope', guard: '关键事实具备来源、查询时间与记录 ID' } }),
    trace(12, main, mainRun, 'tool_requested', iso(nowMs, -2 * MIN), { role: 'agent', name: 'Pi Runtime' }, '请求 wms.trace_material(lot=SP-2411-07)', { stage: 'scope', payload: { toolId: 'wms.trace_material', params: { lot: 'SP-2411-07' }, risk: 'read' } }),
    trace(13, main, mainRun, 'tool_decision', iso(nowMs, -2 * MIN + 1_500), { role: 'harness', name: 'Harness' }, 'allow · 只读工具，数据范围符合用户授权', { stage: 'scope', payload: { decision: 'allow', toolId: 'wms.trace_material' } }),
    trace(14, main, mainRun, 'tool_result', iso(nowMs, -2 * MIN + 20_000), { role: 'system', name: 'Source Hub' }, 'wms.trace_material 部分成功：缺失 2 条批次记录，已登记为证据缺口', { stage: 'scope', payload: { status: 'partial', missingRecords: 2, mappedEvidenceId: 'EV-017' } }),
    trace(15, main, mainRun, 'evidence_registered', iso(nowMs, -1 * MIN - 40_000), { role: 'harness', name: 'Harness' }, '登记 EV-017（已观测）：金属含量 87.6%，活性待复验', { stage: 'scope', evidenceIds: ['EV-017'], payload: { evidenceId: 'EV-017', status: 'observed' } }),
    trace(16, main, mainRun, 'hypothesis_created', iso(nowMs, -70_000), { role: 'agent', name: 'Pi Runtime' }, '写入 5 条 6M1E 假设草案（H1–H5），H1 暂列已支持', { stage: 'scope', hypothesisIds: ['H1', 'H2', 'H3', 'H4', 'H5'], payload: { status: 'draft-awaiting-scope-approval' } }),
    trace(17, main, mainRun, 'approval_requested', iso(nowMs, -40_000), { role: 'harness', name: 'Harness' }, '提交调查范围审批 APR-0318-01，超时自动拒绝', { stage: 'scope', payload: { approvalId: 'APR-0318-01', kind: 'scope', expiresInSec: 13_330 } }),
    trace(18, main, mainRun, 'run_paused', iso(nowMs, -35_000), { role: 'harness', name: 'Harness' }, 'Run 进入 waiting_human：保留当前证据与假设，等待范围审批', { stage: 'scope', payload: { reason: 'approval_pending', approvalId: 'APR-0318-01' } }),
  ];

  let seq = events.length;
  const add = (
    caseId: string,
    runId: string,
    type: string,
    at: string,
    actor: TraceEvent['actor'],
    summary: string,
    extra: Partial<TraceEvent> = {},
  ) => {
    seq += 1;
    events.push(trace(seq, caseId, runId, type, at, actor, summary, extra));
  };

  // QE-2025-0312
  add('QE-2025-0312', 'RUN-0312-02', 'run_started', iso(nowMs, -2 * HOUR), { role: 'harness', name: 'Harness' }, 'Run RUN-0312-02 启动，识别字段完整', { stage: 'fact_finding' });
  add('QE-2025-0312', 'RUN-0312-02', 'evidence_registered', iso(nowMs, -95 * MIN), { role: 'harness', name: 'Harness' }, '登记 EV-0312-01：机加 02 线近 3 批泄漏率 1.90%', { stage: 'fact_finding', evidenceIds: ['EV-0312-01'] });
  add('QE-2025-0312', 'RUN-0312-02', 'stage_changed', iso(nowMs, -75 * MIN), { role: 'harness', name: 'Harness' }, 'S1 事实取证 → S2 范围界定', { stage: 'scope', payload: { from: 'fact_finding', to: 'scope', guard: '关键事实可追溯' } });
  add('QE-2025-0312', 'RUN-0312-02', 'stage_changed', iso(nowMs, -65 * MIN), { role: 'harness', name: 'Harness' }, 'S2 范围界定 → S3 假设生成', { stage: 'hypothesis_generation', payload: { from: 'scope', to: 'hypothesis_generation', guard: '范围经周岚确认' } });
  add('QE-2025-0312', 'RUN-0312-02', 'hypothesis_created', iso(nowMs, -58 * MIN), { role: 'agent', name: 'Pi Runtime' }, '生成 3 条假设：压装行程、夹具泄漏、来料硬度', { stage: 'hypothesis_generation', hypothesisIds: ['H1', 'H2', 'H3'] });
  add('QE-2025-0312', 'RUN-0312-02', 'stage_changed', iso(nowMs, -45 * MIN), { role: 'harness', name: 'Harness' }, 'S3 假设生成 → S4 假设检验，执行 3 项探针', { stage: 'hypothesis_testing', payload: { from: 'hypothesis_generation', to: 'hypothesis_testing' } });
  add('QE-2025-0312', 'RUN-0312-02', 'evidence_registered', iso(nowMs, -50 * MIN), { role: 'human', name: '周岚' }, '登记人工验证 EV-0312-03：密封圈压缩量 18.2% 低于下限', { stage: 'hypothesis_testing', evidenceIds: ['EV-0312-03'] });
  add('QE-2025-0312', 'RUN-0312-02', 'hypothesis_updated', iso(nowMs, -35 * MIN), { role: 'harness', name: 'Harness' }, 'H2、H3 被反驳；H1 已支持，等待根因确认', { stage: 'hypothesis_testing', hypothesisIds: ['H1', 'H2', 'H3'] });
  add('QE-2025-0312', 'RUN-0312-02', 'stage_changed', iso(nowMs, -25 * MIN), { role: 'harness', name: 'Harness' }, 'S4 假设检验 → S5 根因确认', { stage: 'root_cause_review', payload: { from: 'hypothesis_testing', to: 'root_cause_review', guard: '新增证据且探针已完成' } });
  add('QE-2025-0312', 'RUN-0312-02', 'approval_requested', iso(nowMs, -10 * MIN), { role: 'harness', name: 'Harness' }, '提交根因确认审批 APR-0312-01（候选根因 H1）', { stage: 'root_cause_review', payload: { approvalId: 'APR-0312-01', kind: 'root_cause' } });
  add('QE-2025-0312', 'RUN-0312-02', 'run_paused', iso(nowMs, -9 * MIN), { role: 'harness', name: 'Harness' }, 'Run 进入 waiting_human：等待质量负责人确认根因', { stage: 'root_cause_review', payload: { reason: 'approval_pending' } });

  // QE-2025-0309
  add('QE-2025-0309', 'RUN-0309-04', 'run_started', iso(nowMs, -3 * HOUR), { role: 'harness', name: 'Harness' }, 'Run RUN-0309-04 启动，复核根因确认后的措施草稿', { stage: 'root_cause_review' });
  add('QE-2025-0309', 'RUN-0309-04', 'evidence_registered', iso(nowMs, -160 * MIN), { role: 'harness', name: 'Harness' }, '登记 EV-0309-03：压接高度 0.78mm，模具限位松动', { stage: 'root_cause_review', evidenceIds: ['EV-0309-03'] });
  add('QE-2025-0309', 'RUN-0309-04', 'stage_changed', iso(nowMs, -140 * MIN), { role: 'harness', name: 'Harness' }, 'S5 根因确认 → S6 措施与验证', { stage: 'actions', payload: { from: 'root_cause_review', to: 'actions', guard: '林浩已确认 H1' } });
  add('QE-2025-0309', 'RUN-0309-04', 'approval_requested', iso(nowMs, -18 * MIN), { role: 'harness', name: 'Harness' }, '提交措施审批 APR-0309-01；写工具保持关闭', { stage: 'actions', payload: { approvalId: 'APR-0309-01', kind: 'actions', writeTools: 'disabled' } });

  // QE-2025-0305
  add('QE-2025-0305', 'RUN-0305-05', 'evidence_registered', iso(nowMs, -3 * DAY), { role: 'harness', name: 'Harness' }, '登记人工验证 EV-0305-02：5/5 漂移样品存在助焊剂残留', { stage: 'hypothesis_testing', evidenceIds: ['EV-0305-02'] });
  add('QE-2025-0305', 'RUN-0305-05', 'stage_changed', iso(nowMs, -3 * DAY + 40 * MIN), { role: 'harness', name: 'Harness' }, 'S5 根因确认 → S6 措施与验证', { stage: 'actions', payload: { guard: '根因确认 + 清洗验证通过' } });
  add('QE-2025-0305', 'RUN-0305-05', 'approval_decided', iso(nowMs, -3 * DAY), { role: 'human', name: '顾明远' }, '批准 8D D1–D4 草稿并结案（APR-0305-01）', { stage: 'reporting', payload: { approvalId: 'APR-0305-01', decision: 'approved' } });
  add('QE-2025-0305', 'RUN-0305-05', 'run_completed', iso(nowMs, -3 * DAY + 2 * MIN), { role: 'harness', name: 'Harness' }, 'Run RUN-0305-05 完成，报告 v1.0 已签核归档', { stage: 'reporting', payload: { reportVersion: 'v1.0', status: 'completed' } });

  // Archived cases (2 events each)
  allCases
    .filter((item) => item.archived)
    .forEach((item, index) => {
      add(item.id, item.runId, 'run_completed', iso(nowMs, -(10 + index) * DAY), { role: 'harness', name: 'Harness' }, `历史案件已结案，运行摘要与证据引用已归档（${item.id.replace(/-/g, ' ')}）`, { stage: 'reporting', payload: { archived: true } });
    });

  return events;
}

const KNOWLEDGE: KnowledgeEntry[] = [
  {
    id: 'KB-0142',
    type: '8D 案例',
    title: '回流焊第 5 温区加热丝接触不良导致 BGA 虚焊',
    summary: 'RF-03 同类炉型连续生产 72h 后出现第 5 温区峰值偏低 5–7°C，拆检发现加热丝接线端子松动。更换端子并复测 9 点曲线后虚焊率回落至 0.38%。',
    applicability: 'RF-03 / RF-04 回流炉，BGA 板边虚焊，峰值偏低 4°C 以上',
    invalidation: '若炉温曲线正常或热电偶校准异常，不适用',
    status: '已审核',
    owner: '顾明远 · 质量负责人',
    reviewedAt: '2026-08-19',
    tags: ['回流焊', 'BGA 虚焊', '第 5 温区', '8D'],
    sections: [
      { label: 'D2 问题描述', text: 'ECU 板边 BGA 虚焊率由 0.35% 升至 2.6%，集中在第 5 温区对应的炉膛位置。' },
      { label: 'D4 根因', text: '第 5 温区加热丝接线端子松动，带载时接触电阻增大，峰值温度阶段性偏低。' },
      { label: 'D5/D6 措施与验证', text: '更换接线端子并紧固，复测 9 点炉温曲线；连续 3 批虚焊率 0.38%。' },
      { label: 'D7 预防', text: '将接线端子力矩检查纳入季度保养，并监控第 5 温区加热电流瞬时跌落。' },
    ],
  },
  {
    id: 'KB-0207',
    type: '8D 案例',
    title: 'BGA 虚焊与回流峰值温度的相关性分析',
    summary: '对 26 个异常批次的分层分析显示，峰值温度每降低 1°C，板边 BGA 虚焊风险约上升 18%；低于 240°C 时风险显著放大。',
    applicability: '无铅 SAC305 工艺，板厚 ≥ 1.6mm 的 BGA 主板',
    invalidation: '锡膏配方或板厚变更后需重新验证阈值',
    status: '已审核',
    owner: '工艺工程 · 王工',
    reviewedAt: '2026-09-03',
    tags: ['峰值温度', '相关性', '分层分析'],
    sections: [
      { label: '分析口径', text: '26 个异常批次与 38 个对照批次，按温区、班次、锡膏批次分层。' },
      { label: '结论', text: '峰值温度与虚焊率存在剂量-反应关系，但仍需现场复测与机制验证，不能单独作为根因判定。' },
    ],
  },
  {
    id: 'KB-0108',
    type: '8D 案例',
    title: '电机壳体气密性泄漏：密封圈压缩量不足',
    summary: '压装工位位移传感器漂移使实际行程低于设定值，密封圈压缩量由 24% 降至 18%，导致气密泄漏率升高。',
    applicability: '电机壳体压装工位，唇形密封圈',
    invalidation: '若压装行程与夹具点检正常，应优先排查密封圈来料',
    status: '已审核',
    owner: '周岚 · 质量工程师',
    reviewedAt: '2026-06-12',
    tags: ['气密性', '压装', '密封圈'],
    sections: [
      { label: 'D4 根因', text: '压装工位 PRESS 行程传感器漂移，实际行程 12.1mm（设定 13.5mm）。' },
      { label: 'D6 验证', text: '校准传感器并增加首件压缩量抽测后，泄漏率回落至 0.21%。' },
    ],
  },
  {
    id: 'PFMEA-SMT-03',
    type: 'PFMEA',
    title: 'SMT-03 线回流焊过程 PFMEA v4.2',
    summary: '覆盖印刷、贴片、回流焊、AOI 与 X-Ray 工序的失效模式、严重度与探测控制；含第 5 温区峰值温度失效模式。',
    applicability: 'SMT-03 线 ECU-A21 / ECU-A17 产品族，版本 v4.2',
    invalidation: '工艺路线或设备布局变更后失效，需同步更新 PFMEA',
    status: '已审核',
    owner: '工艺工程 · 王工',
    reviewedAt: '2026-10-30',
    tags: ['PFMEA', 'SMT-03', '回流焊'],
    sections: [
      { label: '相关失效模式', text: '回流焊温区加热不足 → BGA 虚焊；严重度 8，发生度 4，探测度 5。' },
      { label: '建议探测控制', text: '炉温曲线每班次首件点检；第 5 温区加热电流实时监控；季度热电偶校准。' },
    ],
  },
  {
    id: 'CP-SMT-03',
    type: '控制计划',
    title: 'SMT-03 线过程控制计划 v3.1',
    summary: '定义回流焊峰值温度、传送带速度、加热电流等关键过程参数的控制方法、抽样频次与反应计划。',
    applicability: 'SMT-03 线，ECU-A21 / ECU-A17 产品族',
    invalidation: '产品族或关键特性变更时需改版',
    status: '已审核',
    owner: '工艺工程 · 王工',
    reviewedAt: '2026-10-30',
    tags: ['控制计划', '回流焊', '过程参数'],
    sections: [
      { label: '关键特性', text: '第 5 温区峰值温度：规格 241–248°C，每班次首件 + 每 4 小时抽检炉温曲线。' },
      { label: '反应计划', text: '超出规格时隔离自上次合格点检以来的产品，通知工艺工程师复核炉温曲线。' },
    ],
  },
  {
    id: 'WI-SPI-02',
    type: '检验规范',
    title: 'SPI 锡厚检测作业规范',
    summary: '规定 SPI 取样位置、判定准则与 Cpk 复核要求，用于钢网堵塞等印刷类假设的验证。',
    applicability: 'SPI-01 至 SPI-04，版本 v2.0',
    invalidation: '更换 SPI 设备或钢网设计变更时需评估',
    status: '待审核',
    owner: '质量工程 · 陈思远',
    reviewedAt: '待审核',
    tags: ['SPI', '锡厚', '检验规范'],
  },
];

export const DATA_VERSION = 4;
export const STORAGE_KEY = 'qualisleuth.demo.v4';

export function makeInitialData(nowMs: number = Date.now()): AppData {
  const mainCase = makeMainCase(nowMs);
  const c0312 = makeCase0312(nowMs);
  const c0309 = makeCase0309(nowMs);
  const c0305 = makeCase0305(nowMs);
  const archived = ARCHIVE_TEMPLATES.map((template, index) => makeArchivedCase(index, template));
  const cases = [mainCase, c0312, c0309, c0305, ...archived];
  const caseMap: Record<string, InvestigationCase> = {};
  cases.forEach((item) => {
    caseMap[item.id] = item;
  });
  return {
    version: DATA_VERSION,
    cases: caseMap,
    caseOrder: cases.map((item) => item.id),
    approvals: makeInitialApprovals(nowMs, mainCase),
    trace: makeInitialTrace(nowMs, cases),
    knowledge: KNOWLEDGE,
    currentCaseId: mainCase.id,
  };
}
