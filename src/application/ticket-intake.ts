import { ZodError } from 'zod';
import { DomainError } from '../domain/errors.js';
import type { SlaEvaluationInput } from '../domain/types.js';
import {
  assertTicketCount,
  assertTicketSpan,
  assertTotalTicketDays,
  type RequestLimits,
} from './request-limits.js';
import { SlaEvaluationInputSchema } from './schemas.js';

export interface TicketErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type TicketIntake =
  | { index: number; ok: true; ticket: SlaEvaluationInput }
  | { index: number; ok: false; ticketId: string | null; error: TicketErrorBody };

export function describeTicketError(err: unknown): TicketErrorBody {
  if (err instanceof DomainError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    };
  }
  if (err instanceof ZodError) {
    return {
      code: 'VALIDATION_ERROR',
      message: err.issues.map((i) => `${i.path.join('.') || 'ticket'}: ${i.message}`).join('; '),
      details: { issues: err.issues },
    };
  }
  return {
    code: 'UNEXPECTED_ERROR',
    message: err instanceof Error ? err.message : String(err),
  };
}

function rawTicketId(raw: unknown): string | null {
  const id = (raw as { ticketId?: unknown } | null | undefined)?.ticketId;
  return typeof id === 'string' ? id : null;
}

/**
 * Validate each ticket on its own, so a bad one fails alone. Throws only when the
 * request as a whole is over its limits.
 */
export function intakeTickets(rawTickets: readonly unknown[], limits?: RequestLimits): TicketIntake[] {
  if (limits) {
    assertTicketCount(rawTickets.length, limits);
  }
  const intake = rawTickets.map((raw, index): TicketIntake => {
    try {
      const ticket = SlaEvaluationInputSchema.parse(raw);
      if (limits) {
        assertTicketSpan(ticket, limits);
      }
      return { index, ok: true, ticket };
    } catch (err) {
      return { index, ok: false, ticketId: rawTicketId(raw), error: describeTicketError(err) };
    }
  });
  if (limits) {
    assertTotalTicketDays(
      intake.flatMap((t) => (t.ok ? [t.ticket] : [])),
      limits,
    );
  }
  return intake;
}
