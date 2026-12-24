/**
 * src/server/hypothesis-templates.ts
 *
 * 范围审批通过进入 S3 后，由服务端 Agent 按案件上下文生成初始 6M1E 可验证假设：
 * - 不编造证据：所有假设初始为 open、无支持 / 反证证据，只给出缺失证据与验证方向；
 * - SMT / 回流焊：炉温、锡膏、钢网、测量、环境 5 条；
 * - 机加 / 压装 / 气密：设备、来料、工艺方法、测量、环境 5 条；
 * - 组装 / 压接 / 连接器：设备、来料、作业方法、测量、人员 5 条；
 * - 其它场景：通用设备 / 来料 / 方法 / 测量 4 条；
 * - 人工仍可继续追加 / 修订假设；根因必须经探针证据与质量负责人审批确认。
 */
import type { HypothesisCategory } from '../../shared/quality-contract';
import type { NewHypothesisInput } from '../quality/investigation/hypothesis-ledger';

export interface DefaultHypothesisContext {
  factory: string;
  line: string;
  product: string;
  defect: string;
  equipmentIds?: string[];
}

const SMT_PATTERN = /SMT|回流焊|虚焊|立碑|冷焊|桥连|连锡|锡膏|焊点|BGA|PCBA|焊锡|贴片/i;
const MACHINING_PATTERN = /机加|机加工|压装|气密|密封|泄漏|漏油|漏水|CNC|铣削|车削/i;
const ASSEMBLY_PATTERN = /组装|装配|压接|端子|连接器|FPC|插拔|保持力|卡扣|线束|拧紧|扭矩/i;

export function isSmtCase(input: Pick<DefaultHypothesisContext, 'line' | 'product' | 'defect'>): boolean {
  return SMT_PATTERN.test(`${input.line} ${input.product} ${input.defect}`);
}

export function isMachiningCase(input: Pick<DefaultHypothesisContext, 'line' | 'product' | 'defect'>): boolean {
  return !isSmtCase(input) && MACHINING_PATTERN.test(`${input.line} ${input.product} ${input.defect}`);
}

export function isAssemblyCase(input: Pick<DefaultHypothesisContext, 'line' | 'product' | 'defect'>): boolean {
  return !isSmtCase(input) && !isMachiningCase(input) && ASSEMBLY_PATTERN.test(`${input.line} ${input.product} ${input.defect}`);
}

export function buildDefaultHypotheses(context: DefaultHypothesisContext): NewHypothesisInput[] {
  const line = context.line.trim() || '产线';
  const defect = context.defect.trim() || '异常';
  const equipment = context.equipmentIds?.filter(Boolean).join(' / ');
  const equipmentHint = equipment ? `（重点排查 ${equipment}）` : '';
  const smt = isSmtCase(context);

  if (smt) {
    return [
      {
        category: 'machine' satisfies HypothesisCategory,
        statement: `${line} 回流焊 / 关键工位参数漂移（温区加热或压力偏离基线）导致${defect}${equipmentHint}`,
        missingEvidence: ['炉温曲线与设备点检记录'],
        verificationProbe: {
          toolIds: ['spc.get_profile', 'equipment.query_logs', 'xray.inspect_joints'],
          description: '现场复测炉温曲线并与基线比对（9 点热电偶）',
          humanRequired: true,
          status: 'planned',
        },
      },
      {
        category: 'material',
        statement: `锡膏 / 来料批次活性或金属含量波动导致${defect}`,
        missingEvidence: ['锡膏批次检验与回温记录'],
      },
      {
        category: 'method',
        statement: `钢网开孔、印刷或贴装工艺参数设置不当导致${defect}`,
        missingEvidence: ['印刷 / 贴装参数与钢网检验记录', 'X-Ray 焊点空洞与切片分析记录'],
      },
      {
        category: 'measurement',
        statement: `SPI / 炉温测量系统偏差或抽检口径不一致导致${defect}被误判`,
        missingEvidence: ['量具 MSA 与抽检计划'],
      },
      {
        category: 'environment',
        statement: '车间温湿度偏高导致锡膏吸湿、活性下降',
        missingEvidence: ['车间温湿度记录'],
      },
    ];
  }

  if (isMachiningCase(context)) {
    return [
      {
        category: 'machine' satisfies HypothesisCategory,
        statement: `${line} 压装 / 机加设备行程、压力或定位参数漂移导致${defect}${equipmentHint}`,
        missingEvidence: ['设备点检、压装行程与压力监控记录', '设备日志（报警与参数漂移记录）'],
      },
      {
        category: 'material',
        statement: `壳体 / 密封圈 / 来料尺寸或材质批次波动导致${defect}`,
        missingEvidence: ['来料检验、材质证明与批次追溯记录'],
      },
      {
        category: 'method',
        statement: `压装 / 密封工艺参数或作业方法设置不当导致${defect}`,
        missingEvidence: ['作业标准、压装参数与换型确认记录'],
      },
      {
        category: 'measurement',
        statement: `气密 / 压力测试检具或抽检口径偏差导致${defect}被误判`,
        missingEvidence: ['检具 MSA、气密测试校准与抽检计划'],
      },
      {
        category: 'environment',
        statement: `车间温湿度或清洁度影响密封面 / 压装配合导致${defect}`,
        missingEvidence: ['车间温湿度、清洁度与异物点检记录'],
      },
    ];
  }

  if (isAssemblyCase(context)) {
    return [
      {
        category: 'machine' satisfies HypothesisCategory,
        statement: `${line} 压接机 / 装配设备闭合高度、压力或定位参数漂移导致${defect}${equipmentHint}`,
        missingEvidence: ['压接机参数、模具点检与设备保养记录', '压接切片分析与设备日志记录'],
      },
      {
        category: 'material',
        statement: `端子 / 连接器 / FPC 来料批次尺寸、镀层或保持力波动导致${defect}`,
        missingEvidence: ['来料检验、供应商 CoA 与批次追溯记录'],
      },
      {
        category: 'method',
        statement: `压接高度、剥线长度或装配作业方法不当导致${defect}`,
        missingEvidence: ['作业标准、压接高度与剥线长度点检记录'],
      },
      {
        category: 'measurement',
        statement: `插拔力 / 保持力测试检具或抽检口径偏差导致${defect}被误判`,
        missingEvidence: ['推拉力计校准记录、MSA 与抽检计划'],
      },
      {
        category: 'man',
        statement: `作业员培训不足或换班操作差异导致${defect}`,
        missingEvidence: ['岗位资格矩阵、培训记录与交接班记录'],
      },
    ];
  }

  return [
    {
      category: 'machine',
      statement: `${line} 关键设备 / 工位参数漂移导致${defect}${equipmentHint}`,
      missingEvidence: ['设备点检与参数记录'],
      verificationProbe: {
        toolIds: ['spc.get_profile'],
        description: '现场复测关键工艺参数并与基线比对',
        humanRequired: true,
        status: 'planned',
      },
    },
    {
      category: 'material',
      statement: `来料或耗材批次质量波动导致${defect}`,
      missingEvidence: ['来料检验与批次追溯记录'],
    },
    {
      category: 'method',
      statement: `作业方法或工艺参数设置不当导致${defect}`,
      missingEvidence: ['作业标准与参数固化记录'],
    },
    {
      category: 'measurement',
      statement: `检验 / 测量系统偏差或抽检口径不一致导致${defect}被误判`,
      missingEvidence: ['量具 MSA 与抽检计划'],
    },
  ];
}
