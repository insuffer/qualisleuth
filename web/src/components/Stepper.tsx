import { Check } from 'lucide-react';
import type { InvestigationCase } from '../types';
import { STAGES, stageIndex } from '../lib/labels';
import { cx } from '../lib/format';

export function Stepper({ caseItem }: { caseItem: InvestigationCase }) {
  const activeIdx = stageIndex(caseItem.stage);
  const isCompleted = caseItem.status === 'completed';
  const isCancelled = caseItem.status === 'cancelled';

  return (
    <div className="stepper-card" role="list" aria-label="调查阶段 S0–S7">
      {STAGES.map((stage, index) => {
        const done = isCompleted || index < activeIdx;
        const active = !isCompleted && index === activeIdx;
        const failed = isCancelled && active;
        const connectorDone = isCompleted || index < activeIdx;
        return (
          <div className="stepper-fragment" key={stage.key}>
            <div
              className={cx(
                'step',
                done && 'step-done',
                active && 'step-active',
                failed && 'step-cancelled',
              )}
              role="listitem"
              tabIndex={0}
              aria-current={active ? 'step' : undefined}
              aria-label={`${stage.code} ${stage.label}：${done ? '已完成' : active ? '当前阶段' : '未开始'}`}
            >
              <span className="step-dot" aria-hidden="true">
                {done ? <Check size={12} strokeWidth={3} /> : stage.num}
              </span>
              <span className="step-label">
                <span className="step-code">{stage.code}</span> {stage.label}
              </span>
              <span className="step-tip" role="tooltip">
                <strong>
                  {stage.code} {stage.label}
                </strong>
                <span>
                  <em>产物</em>
                  {stage.product}
                </span>
                <span>
                  <em>出口条件</em>
                  {stage.exit}
                </span>
              </span>
            </div>
            {index < STAGES.length - 1 && (
              <span
                className={cx('step-connector', connectorDone && 'done', active && 'active')}
                aria-hidden="true"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
