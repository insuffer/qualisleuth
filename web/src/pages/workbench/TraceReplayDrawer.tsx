import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Circle,
  ExternalLink,
  Pause,
  Play,
  RotateCcw,
  Route,
} from 'lucide-react';
import type { InvestigationCase, TraceEvent } from '../../types';
import { STAGES, traceTypeLabel } from '../../lib/labels';
import { cx, formatDateTime, formatTime } from '../../lib/format';
import { Drawer } from '../../components/Overlays';
import { navigate } from '../../lib/router';

interface TraceReplayDrawerProps {
  open: boolean;
  onClose: () => void;
  caseItem: InvestigationCase;
  events: TraceEvent[];
  focusEvidenceId?: string | null;
}

export function TraceReplayDrawer({
  open,
  onClose,
  caseItem,
  events,
  focusEvidenceId,
}: TraceReplayDrawerProps) {
  const sorted = useMemo(() => [...events].sort((a, b) => a.seq - b.seq), [events]);
  const [currentSeq, setCurrentSeq] = useState<number>(sorted.length ? sorted[sorted.length - 1].seq : 0);
  const [playing, setPlaying] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setPlaying(false);
    if (!sorted.length) {
      setCurrentSeq(0);
      return;
    }
    if (focusEvidenceId) {
      const matched = [...sorted].reverse().find((item) => item.evidenceIds?.includes(focusEvidenceId));
      setCurrentSeq(matched ? matched.seq : sorted[sorted.length - 1].seq);
    } else {
      setCurrentSeq(sorted[sorted.length - 1].seq);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, caseItem.id, focusEvidenceId]);

  const currentIndex = Math.max(0, sorted.findIndex((item) => item.seq === currentSeq));
  const currentEvent = sorted[currentIndex];

  useEffect(() => {
    if (!playing || sorted.length === 0) return;
    const timer = window.setInterval(() => {
      setCurrentSeq((prev) => {
        const idx = sorted.findIndex((item) => item.seq === prev);
        if (idx < 0 || idx >= sorted.length - 1) {
          setPlaying(false);
          return sorted[sorted.length - 1].seq;
        }
        return sorted[idx + 1].seq;
      });
    }, 1100);
    return () => window.clearInterval(timer);
  }, [playing, sorted]);

  useEffect(() => {
    if (!open) return;
    const node = listRef.current?.querySelector<HTMLElement>(`[data-seq="${currentSeq}"]`);
    node?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [currentSeq, open]);

  const togglePlay = () => {
    if (!sorted.length) return;
    if (!playing && currentIndex >= sorted.length - 1) {
      setCurrentSeq(sorted[0].seq);
    }
    setPlaying((prev) => !prev);
  };

  const step = (delta: number) => {
    setPlaying(false);
    const next = Math.min(sorted.length - 1, Math.max(0, currentIndex + delta));
    if (sorted[next]) setCurrentSeq(sorted[next].seq);
  };

  const stageMeta = currentEvent?.stage ? STAGES.find((s) => s.key === currentEvent.stage) : undefined;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Trace 回放"
      subtitle={`${caseItem.id.replace(/-/g, ' ')} · ${sorted.length} 个事件 · Run ${caseItem.runId}`}
      icon={<Route size={18} />}
      width={520}
      footer={
        <>
          <span className="replay-foot-note">回放只读：重建投影而不追加事件</span>
          <button
            type="button"
            className="btn btn-primary-dark"
            onClick={() => {
              onClose();
              navigate(`/trace?case=${caseItem.id}${focusEvidenceId ? `&focus=${focusEvidenceId}` : ''}`);
            }}
          >
            打开完整 Trace
            <ExternalLink size={13} />
          </button>
        </>
      }
    >
      {sorted.length === 0 ? (
        <div className="empty-state replay-empty">
          <strong>暂无 Trace 事件</strong>
          <p>本案尚未产生可回放事件。</p>
        </div>
      ) : (
        <div className="replay-content">
          <div className="replay-controls">
            <button
              type="button"
              className="replay-btn"
              onClick={() => {
                setPlaying(false);
                setCurrentSeq(sorted[0].seq);
              }}
              aria-label="回到第一个事件"
              title="回到开头"
            >
              <RotateCcw size={15} />
            </button>
            <button type="button" className="replay-btn" onClick={() => step(-1)} aria-label="上一个事件">
              <ChevronLeft size={17} />
            </button>
            <button
              type="button"
              className="replay-btn replay-play"
              onClick={togglePlay}
              aria-label={playing ? '暂停回放' : '播放回放'}
            >
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button type="button" className="replay-btn" onClick={() => step(1)} aria-label="下一个事件">
              <ChevronRight size={17} />
            </button>
            <div className="replay-scrubber">
              <input
                type="range"
                min={0}
                max={Math.max(0, sorted.length - 1)}
                value={currentIndex}
                onChange={(event) => {
                  setPlaying(false);
                  const item = sorted[Number(event.target.value)];
                  if (item) setCurrentSeq(item.seq);
                }}
                aria-label="回放进度"
              />
              <div className="replay-progress-labels">
                <span className="mono">seq {currentEvent.seq}</span>
                <span className="mono">
                  {currentIndex + 1} / {sorted.length}
                </span>
              </div>
            </div>
          </div>

          <div className="replay-current">
            <div className="replay-current-top">
              <span className={cx('trace-seq', 'current')}>#{currentEvent.seq}</span>
              <span className="trace-type">{traceTypeLabel(currentEvent.type)}</span>
              <span className="trace-type-code mono">{currentEvent.type}</span>
              <span className="replay-actor">
                {currentEvent.actor.name} · {formatDateTime(currentEvent.occurredAt)}
              </span>
            </div>
            <p className="replay-summary">{currentEvent.summary}</p>
            <div className="replay-meta-row">
              {stageMeta && (
                <span className="trace-stage-chip">
                  {stageMeta.code} {stageMeta.label}
                </span>
              )}
              {currentEvent.evidenceIds?.map((id) => (
                <span key={id} className="ev-chip static">
                  {id}
                </span>
              ))}
              {currentEvent.hypothesisIds?.map((id) => (
                <span key={id} className="ev-chip static hyp">
                  {id}
                </span>
              ))}
            </div>
            {currentEvent.payload && (
              <pre className="replay-payload">{JSON.stringify(currentEvent.payload, null, 2)}</pre>
            )}
          </div>

          <div className="replay-list-wrap">
            <div className="replay-list-head">
              <span>事件流（点击定位）</span>
              {focusEvidenceId && <span className="focus-tag">聚焦 {focusEvidenceId}</span>}
            </div>
            <div className="replay-list" ref={listRef}>
              {sorted.map((event) => {
                const active = event.seq === currentSeq;
                const related = focusEvidenceId ? event.evidenceIds?.includes(focusEvidenceId) : false;
                return (
                  <button
                    key={event.id}
                    type="button"
                    data-seq={event.seq}
                    className={cx('replay-row', active && 'active', related && 'related')}
                    onClick={() => {
                      setPlaying(false);
                      setCurrentSeq(event.seq);
                    }}
                  >
                    <span className="replay-row-seq mono">{String(event.seq).padStart(2, '0')}</span>
                    <span className="replay-row-dot" aria-hidden="true">
                      <Circle size={8} fill="currentColor" />
                    </span>
                    <span className="replay-row-main">
                      <span className="replay-row-head">
                        <strong>{traceTypeLabel(event.type)}</strong>
                        <span className="mono">{formatTime(event.occurredAt)}</span>
                      </span>
                      <span className="replay-row-summary">{event.summary}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </Drawer>
  );
}
