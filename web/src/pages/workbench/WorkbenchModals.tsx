import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Activity,
  FlaskConical,
  Plus,
  ShieldAlert,
  TriangleAlert,
} from 'lucide-react';
import type {
  HypothesisCategory,
  InvestigationCase,
  NewHypothesisInput,
  NextStep,
} from '../../types';
import type { UpdateScopeInput } from '../../api';
import { CATEGORY_META } from '../../lib/labels';
import { Modal } from '../../components/Overlays';

/* ------------------------------------------------------------------ */
/* Add hypothesis                                                      */
/* ------------------------------------------------------------------ */

interface AddHypothesisModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (input: NewHypothesisInput) => void;
}

const CATEGORY_OPTIONS = Object.entries(CATEGORY_META) as Array<
  [HypothesisCategory, (typeof CATEGORY_META)[HypothesisCategory]]
>;

export function AddHypothesisModal({ open, onClose, onSubmit }: AddHypothesisModalProps) {
  const [category, setCategory] = useState<HypothesisCategory>('measurement');
  const [statement, setStatement] = useState('');
  const [missing, setMissing] = useState('');
  const [probe, setProbe] = useState('');
  const [humanRequired, setHumanRequired] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setCategory('measurement');
    setStatement('');
    setMissing('');
    setProbe('');
    setHumanRequired(false);
    setError('');
  }, [open]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (statement.trim().length < 4) {
      setError('请填写可验证的假设陈述（至少 4 个字）。');
      return;
    }
    const missingEvidence = missing
      .split(/[,，、;；\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
    onSubmit({
      category,
      statement: statement.trim(),
      missingEvidence,
      probeDescription: probe.trim(),
      humanRequired,
    });
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="人工添加假设"
      subtitle="新增假设将进入 6M1E 账本，并写入只增 Trace。"
      icon={<Plus size={18} />}
      width={540}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            取消
          </button>
          <button type="submit" form="add-hypothesis-form" className="btn btn-primary-dark">
            <Plus size={14} />
            添加到假设账本
          </button>
        </>
      }
    >
      <form id="add-hypothesis-form" className="form-grid" onSubmit={handleSubmit} noValidate>
        <div className="field-row">
          <label htmlFor="hyp-category">6M1E 类别</label>
          <select
            id="hyp-category"
            className="input"
            value={category}
            onChange={(event) => setCategory(event.target.value as HypothesisCategory)}
          >
            {CATEGORY_OPTIONS.map(([key, meta]) => (
              <option key={key} value={key}>
                {meta.zh} {meta.en}
              </option>
            ))}
          </select>
        </div>

        <div className="field-row">
          <label htmlFor="hyp-statement">
            假设陈述 <span className="required">*</span>
          </label>
          <textarea
            id="hyp-statement"
            className="input textarea"
            rows={3}
            maxLength={160}
            placeholder="例如：热电偶补偿导线接触不良导致第 5 温区读数偏低"
            value={statement}
            onChange={(event) => {
              setStatement(event.target.value);
              if (error) setError('');
            }}
            aria-invalid={Boolean(error)}
          />
          {error && (
            <span className="field-error" role="alert">
              {error}
            </span>
          )}
          <span className="field-hint">
            描述应可被证据支持、反驳或验证，而不是笼统结论。
          </span>
        </div>

        <div className="field-row">
          <label htmlFor="hyp-missing">当前缺失的证据</label>
          <input
            id="hyp-missing"
            className="input"
            type="text"
            placeholder="用逗号分隔，例如：热电偶校准记录，补偿导线点检记录"
            value={missing}
            onChange={(event) => setMissing(event.target.value)}
          />
        </div>

        <div className="field-row">
          <label htmlFor="hyp-probe">验证探针（可选）</label>
          <input
            id="hyp-probe"
            className="input"
            type="text"
            placeholder="例如：核对热电偶校准证书与补偿导线型号"
            value={probe}
            onChange={(event) => setProbe(event.target.value)}
          />
        </div>

        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={humanRequired}
            onChange={(event) => setHumanRequired(event.target.checked)}
          />
          <span>
            该验证探针需要现场人员执行
            <small>勾选后不会自动执行，只在建议中提示“需现场人员执行”。</small>
          </span>
        </label>

        <div className="form-note">
          <ShieldAlert size={14} />
          <span>
            只添加假设不会改变根因状态；升级为“已证实”仍需满足证据规则并经过质量负责人确认。
          </span>
        </div>
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Field measurement                                                   */
/* ------------------------------------------------------------------ */

interface MeasurementModalProps {
  open: boolean;
  step: NextStep | null;
  caseItem: InvestigationCase;
  onClose: () => void;
  onSubmit: (value: number) => void;
}

export function MeasurementModal({
  open,
  step,
  caseItem,
  onClose,
  onSubmit,
}: MeasurementModalProps) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setValue('');
      setError('');
    }
  }, [open, step?.id]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const num = Number(value);
    if (!value.trim() || Number.isNaN(num)) {
      setError('请输入有效的温度数值。');
      return;
    }
    if (num < 180 || num > 300) {
      setError('温度应位于 180–300°C 之间，请检查输入与单位。');
      return;
    }
    onSubmit(Number(num.toFixed(1)));
    onClose();
  };

  const numeric = Number(value);
  const preview =
    value.trim() === '' || Number.isNaN(numeric)
      ? null
      : numeric < 240
        ? { label: '按当前规则：支持 H1（峰值偏低）', tone: 'support' }
        : numeric >= 242.5
          ? { label: '按当前规则：反驳 H1（未复现峰值偏低）', tone: 'refute' }
          : { label: '按当前规则：落入灰区，H1 转为证据不足', tone: 'gray' };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="录入现场炉温复测结果"
      subtitle="由现场质量工程师使用经校准的 9 点热电偶实测，结果将登记为人工验证证据。"
      icon={<Activity size={18} />}
      width={500}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            取消
          </button>
          <button type="submit" form="measurement-form" className="btn btn-primary-dark">
            <FlaskConical size={14} />
            登记为人工验证证据
          </button>
        </>
      }
    >
      <form id="measurement-form" className="form-grid" onSubmit={handleSubmit} noValidate>
        <div className="measure-context">
          <div>
            <span>设备 / 温区</span>
            <strong>RF-03 · 第 5 温区</strong>
          </div>
          <div>
            <span>设备记录峰值</span>
            <strong className="mono">238.1°C</strong>
          </div>
          <div>
            <span>历史基线</span>
            <strong className="mono">244.3°C</strong>
          </div>
          <div>
            <span>执行人</span>
            <strong>{caseItem.owner}</strong>
          </div>
        </div>

        <div className="field-row">
          <label htmlFor="measure-value">
            第 5 温区峰值温度（°C） <span className="required">*</span>
          </label>
          <div className="input-with-unit">
            <input
              id="measure-value"
              className="input mono-input"
              type="number"
              inputMode="decimal"
              step="0.1"
              min={180}
              max={300}
              placeholder="例如 237.6"
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                if (error) setError('');
              }}
              aria-invalid={Boolean(error)}
              autoFocus
            />
            <span>°C</span>
          </div>
          <div className="quick-fill-row">
            <span>演示快捷值：</span>
            <button type="button" className="chip-btn" onClick={() => setValue('237.6')}>
              237.6°C（支持 H1）
            </button>
            <button type="button" className="chip-btn" onClick={() => setValue('241.2')}>
              241.2°C（灰区）
            </button>
          </div>
          {error && (
            <span className="field-error" role="alert">
              {error}
            </span>
          )}
        </div>

        {preview && (
          <div className={`measure-preview preview-${preview.tone}`}>
            <TriangleAlert size={14} />
            <span>{preview.label}</span>
          </div>
        )}

        <div className="form-note">
          <ShieldAlert size={14} />
          <span>
            录入值会作为 <strong>{step?.hypothesisId ?? 'H1'}</strong> 的验证探针结果写入 Evidence 与 Trace；
            真实系统中应由具备权限的现场人员复核后提交。
          </span>
        </div>
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Cancel case confirm                                                 */
/* ------------------------------------------------------------------ */

interface CancelCaseModalProps {
  open: boolean;
  caseItem: InvestigationCase;
  pendingCount: number;
  onClose: () => void;
  onConfirm: () => void;
}

export function CancelCaseModal({ open, caseItem, pendingCount, onClose, onConfirm }: CancelCaseModalProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="关闭本次调查？"
      subtitle={`${caseItem.id.replace(/-/g, ' ')} · ${caseItem.title}`}
      icon={<TriangleAlert size={18} />}
      tone="danger"
      width={480}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            继续调查
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            确认关闭调查
          </button>
        </>
      }
    >
      <div className="confirm-body">
        <p>
          关闭后案件将标记为“已取消”，Agent 不再继续自动调查；已有证据、假设与 Trace
          会完整保留，可在案件列表和 Trace 回放中查看。
        </p>
        <ul className="confirm-list">
          <li>关联的待审批事项自动失效，不会产生任何外部写操作。</li>
          <li>围堵、返工、放行等动作仍由现有质量流程责任人处理，本操作不会触发。</li>
          <li>
            {pendingCount > 0
              ? `当前有 ${pendingCount} 项待审批事项，关闭后将自动失效。`
              : '当前没有待审批事项；关闭后不再接受新的自动调查动作。'}
          </li>
          <li>围堵、返工、放行等动作仍由现有质量流程责任人处理，本操作不会触发。</li>
        </ul>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Scope draft editor（新建案件 S2 范围草稿 → 提交范围审批）             */
/* ------------------------------------------------------------------ */

const RISK_OPTIONS: Array<{ value: UpdateScopeInput['customerRisk']; label: string }> = [
  { value: 'unknown', label: '待确认（unknown）' },
  { value: 'no_shipment', label: '已确认：无出货（no_shipment）' },
  { value: 'shipped', label: '已确认：已出货（shipped）' },
  { value: 'customer_affected', label: '已确认：客户受影响（customer_affected）' },
];

function splitList(raw: string): string[] {
  return raw
    .split(/[,，、;；\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

interface ScopeDraftModalProps {
  open: boolean;
  onClose: () => void;
  caseItem: InvestigationCase;
  onSubmit: (scope: UpdateScopeInput) => void | Promise<void>;
}

export function ScopeDraftModal({ open, onClose, caseItem, onSubmit }: ScopeDraftModalProps) {
  const structured = caseItem.scope.structured;
  const [factories, setFactories] = useState('');
  const [lines, setLines] = useState('');
  const [products, setProducts] = useState('');
  const [equipmentIds, setEquipmentIds] = useState('');
  const [lotIds, setLotIds] = useState('');
  const [units, setUnits] = useState('0');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [customerRisk, setCustomerRisk] = useState<UpdateScopeInput['customerRisk']>('unknown');
  const [exclusions, setExclusions] = useState('');
  const [summary, setSummary] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFactories((structured?.factories ?? [caseItem.factory]).join(', '));
    setLines((structured?.lines ?? [caseItem.line]).join(', '));
    setProducts((structured?.products ?? [caseItem.product]).join(', '));
    setEquipmentIds((structured?.equipmentIds ?? []).join(', '));
    setLotIds((structured?.lotIds ?? []).join(', '));
    setUnits(String(structured?.units ?? caseItem.scope.units ?? 0));
    setFrom(structured?.timeWindow.from ?? '');
    setTo(structured?.timeWindow.to ?? '');
    setCustomerRisk(structured?.customerRisk ?? 'unknown');
    setExclusions((structured?.exclusions ?? []).join(', '));
    setSummary(structured?.summary ?? caseItem.scope.summary ?? '');
    setError('');
    setSubmitting(false);
  }, [open, structured, caseItem]);

  const lots = splitList(lotIds);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    const factoryList = splitList(factories);
    const lineList = splitList(lines);
    const productList = splitList(products);
    if (factoryList.length === 0 || lineList.length === 0 || productList.length === 0) {
      setError('工厂、产线与产品至少各填写 1 项。');
      return;
    }
    if (lots.length === 0) {
      setError('批次清单 lotIds 至少填写 1 个批次（batches 自动等于批次数量）。');
      return;
    }
    const unitsNum = Number(units);
    if (!Number.isFinite(unitsNum) || unitsNum <= 0 || !Number.isInteger(unitsNum)) {
      setError('涉及数量 units 必须为正整数。');
      return;
    }
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
      setError('时间窗 from / to 需为可解析的 ISO-8601 时间（例如 2025-11-14T00:00:00+08:00）。');
      return;
    }
    if (fromMs > toMs) {
      setError('时间窗起点不能晚于终点。');
      return;
    }
    const exclusionsList = splitList(exclusions);
    const summaryText =
      summary.trim() ||
      `纳入 ${lineList.join(' / ')} ${new Date(fromMs).toISOString().slice(5, 10)}–${new Date(toMs).toISOString().slice(5, 10)} 共 ${lots.length} 个批次、${unitsNum} 片。`;
    setError('');
    setSubmitting(true);
    try {
      await onSubmit({
        factories: factoryList,
        lines: lineList,
        products: productList,
        equipmentIds: splitList(equipmentIds),
        lotIds: lots,
        timeWindow: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), timezone: 'Asia/Shanghai' },
        batches: lots.length,
        units: unitsNum,
        customerRisk,
        confirmed: false,
        exclusions: exclusionsList,
        summary: summaryText,
      });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="编辑调查范围草稿"
      subtitle="草稿保存到 Trace；提交范围审批后由 QE / 质量主管确认，批准前不会进入 S3 或执行探针。"
      icon={<ShieldAlert size={18} />}
      width={620}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            取消
          </button>
          <button type="submit" form="scope-draft-form" className="btn btn-primary-dark" disabled={submitting}>
            {submitting ? '保存中…' : '保存范围草稿'}
          </button>
        </>
      }
    >
      <form id="scope-draft-form" className="form-grid" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <div className="field-grid-2">
          <div className="field-row">
            <label htmlFor="scope-factories">
              工厂（逗号分隔）<span className="required">*</span>
            </label>
            <input id="scope-factories" className="input" value={factories} onChange={(event) => setFactories(event.target.value)} />
          </div>
          <div className="field-row">
            <label htmlFor="scope-lines">
              产线（逗号分隔）<span className="required">*</span>
            </label>
            <input id="scope-lines" className="input" value={lines} onChange={(event) => setLines(event.target.value)} />
          </div>
        </div>
        <div className="field-grid-2">
          <div className="field-row">
            <label htmlFor="scope-products">
              产品 / 物料（逗号分隔）<span className="required">*</span>
            </label>
            <input id="scope-products" className="input" value={products} onChange={(event) => setProducts(event.target.value)} />
          </div>
          <div className="field-row">
            <label htmlFor="scope-equipment">设备 / 温区（逗号分隔）</label>
            <input
              id="scope-equipment"
              className="input"
              value={equipmentIds}
              onChange={(event) => setEquipmentIds(event.target.value)}
              placeholder="例如 RF-03, SPI-03"
            />
          </div>
        </div>
        <div className="field-row">
          <label htmlFor="scope-lots">
            纳入批次清单 lotIds（逗号分隔）<span className="required">*</span>
          </label>
          <textarea
            id="scope-lots"
            className="input textarea"
            rows={2}
            value={lotIds}
            onChange={(event) => setLotIds(event.target.value)}
            placeholder="例如 LOT-241114-02, LOT-241114-05"
          />
          <span className="field-hint">当前 {lots.length} 个批次；服务端要求 batches 必须等于 lotIds.length。</span>
        </div>
        <div className="field-grid-2">
          <div className="field-row">
            <label htmlFor="scope-units">
              涉及数量（片 / 件）<span className="required">*</span>
            </label>
            <input
              id="scope-units"
              className="input mono-input"
              type="number"
              min={1}
              value={units}
              onChange={(event) => setUnits(event.target.value)}
            />
          </div>
          <div className="field-row">
            <label htmlFor="scope-risk">客户风险</label>
            <select
              id="scope-risk"
              className="input"
              value={customerRisk}
              onChange={(event) => setCustomerRisk(event.target.value as UpdateScopeInput['customerRisk'])}
            >
              {RISK_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field-grid-2">
          <div className="field-row">
            <label htmlFor="scope-from">
              时间窗起点（ISO-8601）<span className="required">*</span>
            </label>
            <input
              id="scope-from"
              className="input"
              value={from}
              onChange={(event) => setFrom(event.target.value)}
              placeholder="2025-11-14T00:00:00+08:00"
            />
          </div>
          <div className="field-row">
            <label htmlFor="scope-to">
              时间窗终点（ISO-8601）<span className="required">*</span>
            </label>
            <input
              id="scope-to"
              className="input"
              value={to}
              onChange={(event) => setTo(event.target.value)}
              placeholder="2025-11-17T23:59:59+08:00"
            />
          </div>
        </div>
        <div className="field-row">
          <label htmlFor="scope-exclusions">排除范围（逗号分隔）</label>
          <input
            id="scope-exclusions"
            className="input"
            value={exclusions}
            onChange={(event) => setExclusions(event.target.value)}
            placeholder="例如 SMT-01 线, 其他时段"
          />
        </div>
        <div className="field-row">
          <label htmlFor="scope-summary">范围摘要</label>
          <textarea
            id="scope-summary"
            className="input textarea"
            rows={2}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
            placeholder="留空则由服务端 / 表单自动生成摘要"
          />
        </div>
        {error && (
          <span className="field-error" role="alert">
            {error}
          </span>
        )}
        <div className="form-note">
          <ShieldAlert size={14} />
          <span>
            范围草稿只能覆盖当前账号数据范围内的工厂 / 产线 / 产品；待范围审批期间禁止修改草稿（审批对象已绑定内容哈希）。
          </span>
        </div>
      </form>
    </Modal>
  );
}
