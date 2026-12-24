/**
 * src/server/errors.ts
 *
 * API 错误模型（docs/04 §6）与领域错误 → HTTP 状态码映射。
 */
import { ZodError } from 'zod';
import { HarnessError } from '../quality/harness/investigation-harness';
import { StageTransitionError } from '../quality/investigation/state-machine';
import { ProbePolicyError } from '../quality/investigation/probe-policy';
import { EvidenceServiceError } from '../quality/investigation/evidence-service';
import { PdfRenderFailedError, PdfRendererUnavailableError } from './report-pdf';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function notFound(message: string): ApiError {
  return new ApiError(404, 'NOT_FOUND', message);
}

export function forbidden(message: string): ApiError {
  return new ApiError(403, 'FORBIDDEN', message);
}

export function validation(message: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_FAILED', message, details);
}

export function conflict(code: string, message: string, details?: unknown): ApiError {
  return new ApiError(409, code, message, details);
}

export function mapError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;

  if (error instanceof HarnessError) {
    switch (error.code) {
      case 'VALIDATION_FAILED':
        return new ApiError(400, 'VALIDATION_FAILED', error.message, error.details);
      case 'ACTOR_NOT_AUTHORIZED':
      case 'APPROVER_NOT_ELIGIBLE':
      case 'SEPARATION_OF_DUTIES_VIOLATION':
      case 'OUT_OF_SCOPE':
        return new ApiError(403, 'FORBIDDEN', error.message, { reason: error.code });
      case 'CASE_NOT_FOUND':
      case 'APPROVAL_NOT_FOUND':
        return new ApiError(404, 'NOT_FOUND', error.message, { reason: error.code });
      case 'CASE_EXISTS':
      case 'IDEMPOTENCY_CONFLICT':
        return new ApiError(409, error.code, error.message);
      case 'APPROVAL_NOT_PENDING':
        return new ApiError(409, 'APPROVAL_ALREADY_DECIDED', error.message, { reason: error.code });
      case 'APPROVAL_EXPIRED':
        return new ApiError(409, 'APPROVAL_EXPIRED', error.message, { reason: error.code });
      case 'ALREADY_SIGNED':
        return new ApiError(409, 'ALREADY_SIGNED', error.message, { reason: error.code });
      case 'PENDING_APPROVAL_EXISTS':
      case 'SCOPE_ALREADY_CONFIRMED':
      case 'APPROVAL_REQUIRED':
      case 'REPORT_NOT_READY':
      case 'CASE_TERMINATED':
      case 'NO_ACTIVE_RUN':
      case 'HYPOTHESIS_ALREADY_CONFIRMED':
      case 'CONFIRMED_HYPOTHESIS_NOT_ALLOWED':
        return new ApiError(409, 'GATE_BLOCKED', error.message, { reason: error.code });
      case 'EVIDENCE_REGISTRATION_FAILED':
      case 'HYPOTHESIS_REJECTED':
        return new ApiError(422, 'EVIDENCE_REF_INVALID', error.message, { reason: error.code, details: error.details });
      case 'TOOL_PROXY_NOT_CONFIGURED':
      case 'RECOVERY_FAILED':
        return new ApiError(500, 'INTERNAL_ERROR', error.message, { reason: error.code });
    }
  }

  if (error instanceof PdfRendererUnavailableError) {
    return new ApiError(503, 'PDF_RENDERER_UNAVAILABLE', error.message);
  }

  if (error instanceof PdfRenderFailedError) {
    return new ApiError(500, 'PDF_RENDER_FAILED', error.message);
  }

  if (error instanceof StageTransitionError) {
    return new ApiError(409, 'GATE_BLOCKED', error.message, {
      reason: error.code,
      failedGuards: error.failedGuards,
    });
  }

  if (error instanceof ProbePolicyError) {
    return new ApiError(400, 'VALIDATION_FAILED', error.message, { reason: error.code });
  }

  if (error instanceof EvidenceServiceError) {
    return new ApiError(422, 'EVIDENCE_REF_INVALID', error.message, { reason: error.code, evidenceId: error.evidenceId });
  }

  if (error instanceof ZodError) {
    return new ApiError(
      400,
      'VALIDATION_FAILED',
      `请求不合法：${error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
      error.issues,
    );
  }

  if (error instanceof SyntaxError) {
    return new ApiError(400, 'VALIDATION_FAILED', `请求体不是合法 JSON：${error.message}`);
  }

  return new ApiError(500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
}
