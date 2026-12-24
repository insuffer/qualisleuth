import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowUpRight, Bot, Send, TriangleAlert } from 'lucide-react';
import type { Evidence, InvestigationCase } from '../../types';
import type { PiRuntimeView } from '../../api';
import { cx } from '../../lib/format';

interface AgentProgressCardProps {
  caseItem: InvestigationCase;
  piRuntime: PiRuntimeView | null;
  piRunning: boolean;
  piDisabledReason?: string;
  onRunPi: () => void;
  onReplayTrace: () => void;
  onOpenEvidence: (evidence: Evidence) => void;
  onSendNote: (text: string) => void;
}

export function AgentProgressCard({
  caseItem,
  piRuntime,
  piRunning,
  piDisabledReason,
  onRunPi,
  onReplayTrace,
  onOpenEvidence,
  onSendNote,
}: AgentProgressCardProps) {
  const [draft, setDraft] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const readOnly =
    caseItem.status === 'completed' || caseItem.status === 'cancelled';
  const evidenceMap = new Map(caseItem.evidence.map((item) => [item.id, item]));

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
  }, [caseItem.timeline.length]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || readOnly) return;
    onSendNote(text);
    setDraft('');
    inputRef.current?.focus();
  };

  return (
    <section className="card agent-card" aria-label="Agent 调查进展">
      <header className="card-head agent-head">
        <div className="card-title-group">
          <span className="agent-icon">
            <Bot size={15} strokeWidth={2.1} />
          </span>
          <h2 className="card-title">Agent 调查进展</h2>
        </div>
        <div className="agent-head-actions">
          <button
            type="button"
            className="link-btn pi-run-btn"
            onClick={onRunPi}
            disabled={!piRuntime?.configured || piRunning || Boolean(piDisabledReason)}
            title={
              !piRuntime?.configured
                ? 'Pi Runtime 未配置：设置 QUALISLEUTH_PI_BASE_URL / QUALISLEUTH_PI_MODEL / QUALISLEUTH_PI_API_KEY 或 QUALISLEUTH_PI_AGENT_DIR 后启用真实模型调查'
                : piDisabledReason ??
                  `运行 Pi 只读调查（${piRuntime.provider ?? '模型'}/${piRuntime.model ?? '—'}，仅登记 Evidence 与 Trace，不绕过人工审批）`
            }
          >
            <Bot size={13} strokeWidth={2.1} />
            {piRunning ? 'Pi 调查中…' : 'Pi 只读调查'}
          </button>
          <button type="button" className="link-btn" onClick={onReplayTrace}>
            回放 Trace
            <ArrowUpRight size={13} strokeWidth={2.2} />
          </button>
        </div>
      </header>

      <div className="agent-scroll" ref={scrollRef}>
        <div className="conclusion-box">
          <div className="conclusion-label">
            当前结论（置信度：{caseItem.conclusion.confidence}）
          </div>
          <p className="conclusion-text">{caseItem.conclusion.text}</p>
        </div>

        <ol className="timeline" aria-label="调查时间线">
          {caseItem.timeline.map((item) => {
            const linkedEvidence = (item.evidenceIds ?? [])
              .map((evId) => evidenceMap.get(evId))
              .filter((ev): ev is Evidence => Boolean(ev));
            return (
              <li key={item.id} className={cx('timeline-item', `tl-${item.kind}`)}>
                <div className="tl-rail" aria-hidden="true">
                  <span className="tl-dot" />
                </div>
                <div className="tl-content">
                  <div className="tl-meta">
                    {item.kind === 'plan' && caseItem.paused ? `${item.time} · 已暂停` : `${item.time} · ${item.meta}`}
                  </div>
                  <div className="tl-title">
                    {item.title}
                    {item.kind === 'plan' && !caseItem.paused && caseItem.status === 'active' && (
                      <span className="planning-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                    )}
                    {item.kind === 'plan' && caseItem.paused && (
                      <span className="tl-paused-tag">待人工确认后继续</span>
                    )}
                  </div>
                  {item.code && <div className="tl-code">{item.code}</div>}
                  {item.result && (
                    <div className="tl-result">
                      <span className="tl-arrow" aria-hidden="true">
                        →
                      </span>
                      <span>{item.result}</span>
                      {linkedEvidence.length > 0 && item.kind === 'human' && (
                        <button
                          type="button"
                          className="tl-ev-link"
                          onClick={() => onOpenEvidence(linkedEvidence[linkedEvidence.length - 1])}
                        >
                          查看证据
                        </button>
                      )}
                    </div>
                  )}
                  {item.warning && (
                    <div className="tl-warning" role="note">
                      <TriangleAlert size={14} strokeWidth={2.1} />
                      <span>{item.warning}</span>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>

      <form className={cx('composer', readOnly && 'is-disabled')} onSubmit={handleSubmit}>
        <label htmlFor="agent-composer-input" className="sr-only">
          向 Agent 补充信息或下达只读查询
        </label>
        <input
          id="agent-composer-input"
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={
            readOnly
              ? caseItem.status === 'completed'
                ? '案件已结案，仅可查看历史记录'
                : '案件已关闭，仅可查看历史记录'
              : '向 Agent 补充信息或下达只读查询...'
          }
          maxLength={200}
          disabled={readOnly}
          autoComplete="off"
        />
        <button
          type="submit"
          className="composer-send"
          disabled={readOnly || !draft.trim()}
          aria-label="发送补充信息"
          title="发送补充信息（写入 Trace，不改变权限）"
        >
          <Send size={14} strokeWidth={2.2} />
        </button>
      </form>
    </section>
  );
}
