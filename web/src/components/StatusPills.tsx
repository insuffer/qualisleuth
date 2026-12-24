import { useEffect, useState } from 'react';
import type { ApprovalStatus, CaseStatus, EvidenceStatus, HypothesisStatus, Priority } from '../types';
import {
  APPROVAL_STATUS_META,
  CASE_STATUS_META,
  EVIDENCE_STATUS_META,
  HYPOTHESIS_STATUS_META,
  PRIORITY_META,
} from '../lib/labels';
import { cx, formatCountdown } from '../lib/format';

export function PriorityBadge({ priority }: { priority: Priority }) {
  const meta = PRIORITY_META[priority];
  return <span className={cx('pill', meta.className)}>{meta.label}</span>;
}

export function CaseStatusBadge({ status, paused }: { status: CaseStatus; paused?: boolean }) {
  if (paused && status !== 'cancelled' && status !== 'completed') {
    return <span className="pill status-paused">已暂停</span>;
  }
  const meta = CASE_STATUS_META[status];
  return <span className={cx('pill', meta.className)}>{meta.label}</span>;
}

export function EvidenceStatusBadge({ status }: { status: EvidenceStatus }) {
  const meta = EVIDENCE_STATUS_META[status];
  return (
    <span className={cx('mini-pill', meta.className)}>
      <i className={meta.dot} aria-hidden="true" />
      {meta.label}
    </span>
  );
}

export function HypothesisStatusBadge({ status }: { status: HypothesisStatus }) {
  const meta = HYPOTHESIS_STATUS_META[status];
  return <span className={cx('mini-pill', meta.className)}>{meta.label}</span>;
}

export function ApprovalStatusBadge({ status }: { status: ApprovalStatus }) {
  const meta = APPROVAL_STATUS_META[status];
  return <span className={cx('mini-pill', meta.className)}>{meta.label}</span>;
}

/* ------------------------------------------------------------------ */
/* Countdown                                                           */
/* ------------------------------------------------------------------ */

export function useCountdown(expiresAt?: string | null): number {
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  if (!expiresAt) return 0;

  // Compute from `now` (rather than storing remaining) so a newly created approval
  // never inherits a stale 0 from the previous approval before effects run.
  return Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 1000));
}

export function CountdownText({ expiresAt }: { expiresAt: string }) {
  const remaining = useCountdown(expiresAt);
  return <span className="mono">{formatCountdown(remaining)}</span>;
}
