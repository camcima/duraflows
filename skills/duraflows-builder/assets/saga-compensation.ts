/**
 * Saga Pattern with Compensation
 *
 * Pattern: Forward execution chain with rollback on failure.
 * Domain:  Travel booking -- reserve flight, reserve hotel, charge payment.
 *          If payment fails, cancel hotel and flight reservations.
 *          If a confirmed booking is cancelled, refund the payment, then cancel hotel and flight.
 *
 * Flow ([gateway] = onEnter state that moves on without a new event):
 *   initiated -(Book)-> [reserving_flight: reserveFlight]
 *     ok    -> [reserving_hotel: reserveHotel]
 *     error -> flight_failed -(Retry)-> reserving_flight
 *   [reserving_hotel]
 *     ok    -> [charging_payment: chargePayment]
 *     error -> [hotel_failed_cancelling_flight: cancelFlight] -> booking_failed
 *   [charging_payment]
 *     ok    -> confirmed
 *     error -> [payment_failed_cancelling_hotel: cancelHotel]
 *                -> [payment_failed_cancelling_flight: cancelFlight] -> booking_failed
 *   booking_failed -(Retry)-> reserving_flight
 *   confirmed -(Cancel)-> [cancelling_payment: refundPayment]
 *                -> [cancelling_hotel: cancelHotel] -> [cancelling_flight: cancelFlight] -> cancelled
 *
 * Book and both Retry events run startBookingAttempt first; it numbers the attempt
 * so the synchronous fallback idempotency keys are fresh for each deliberate retry.
 *
 * Key design points:
 * - Forward steps use onEnter chains (gateway states)
 * - Compensation steps also use onEnter chains, in reverse order of the forward steps
 * - Each step stores its reservation/charge ID in context so compensation knows what to undo
 * - Every external call passes an idempotency key (see downstreamKey below)
 * - v1.0.0: compensation commands set `bestEffort: true` — a failed cancel or refund is
 *   recorded in history but does NOT halt the rollback chain. Without bestEffort, a
 *   failed cancel-hotel would block the cancel-flight that follows it, leaving the saga
 *   half-rolled-back. The saga still reaches its outcome state, so alert on failed
 *   compensation results and follow up manually.
 *
 * Production note — run this saga through durable execution:
 *   The forward steps and the compensations are external side effects (payment included).
 *   With `triggerEvent()` the whole chain runs inside ONE database transaction: if it rolls
 *   back after a reservation or charge succeeded, the context that recorded the ID is lost
 *   with it, and the external effect cannot be rolled back. In production, use the queued
 *   path described in SKILL.md "Choosing durable command execution" and
 *   docs/durable-execution.md: migration 008, a provider with `{ durableExecution: true }`,
 *   `enqueueEvent()` with a stable key, and a scheduled `processPendingExecutions()` worker.
 *   Each command then checkpoints separately and gets a stable `ctx.durable.idempotencyKey`.
 *   Delivery is still at least once, so the downstream services must honor the key.
 *   In that mode a thrown error is retried with backoff, while `{ ok: false }` routes to the
 *   compensation errorState at once; rethrow transient errors if you want retries.
 *   The commands below work in both modes. See section 3 for both call styles.
 */

import type {
  WorkflowDefinition,
  WorkflowCommand,
  CommandResult,
  WorkflowExecutionContext,
} from '@duraflows/core';

// ---------------------------------------------------------------------------
// 1. Workflow Definition
// ---------------------------------------------------------------------------

export const travelBookingWorkflow: WorkflowDefinition = {
  name: 'travel-booking',
  initialState: 'initiated',
  states: {
    initiated: {
      context: {
        status: 'initiated',
        bookingAttempt: 0,
        flightReservationId: null,
        hotelReservationId: null,
        paymentChargeId: null,
      },
      events: {
        Book: {
          targetState: 'reserving_flight',
          commands: [{ name: 'startBookingAttempt' }],
        },
      },
    },

    // --- Forward chain (onEnter) ---

    reserving_flight: {
      context: { status: 'reserving_flight' },
      onEnter: {
        targetState: 'reserving_hotel',
        errorState: 'flight_failed',
        commands: [{ name: 'reserveFlight' }],
      },
    },

    reserving_hotel: {
      context: { status: 'reserving_hotel' },
      onEnter: {
        targetState: 'charging_payment',
        errorState: 'hotel_failed_cancelling_flight', // hotel fails -> compensate flight
        commands: [{ name: 'reserveHotel' }],
      },
    },

    charging_payment: {
      context: { status: 'charging_payment' },
      onEnter: {
        targetState: 'confirmed',
        errorState: 'payment_failed_cancelling_hotel', // payment fails -> compensate hotel then flight
        commands: [{ name: 'chargePayment' }],
      },
    },

    confirmed: {
      context: { status: 'confirmed' },
      events: {
        Cancel: {
          targetState: 'cancelling_payment', // user-initiated cancellation: full compensation
        },
      },
    },

    // --- Failure states (no compensation needed) ---

    flight_failed: {
      context: { status: 'flight_failed' },
      events: {
        Retry: {
          targetState: 'reserving_flight',
          commands: [{ name: 'startBookingAttempt' }],
        },
      },
    },

    // --- Compensation chains ---

    // Hotel failed: only need to cancel flight
    hotel_failed_cancelling_flight: {
      context: { status: 'compensating' },
      onEnter: {
        targetState: 'booking_failed',
        commands: [{ name: 'cancelFlight' }],
      },
    },

    // Payment failed: nothing was charged, so cancel hotel, then flight
    payment_failed_cancelling_hotel: {
      context: { status: 'compensating' },
      onEnter: {
        targetState: 'payment_failed_cancelling_flight',
        commands: [{ name: 'cancelHotel' }],
      },
    },

    payment_failed_cancelling_flight: {
      context: { status: 'compensating' },
      onEnter: {
        targetState: 'booking_failed',
        commands: [{ name: 'cancelFlight' }],
      },
    },

    // User-initiated cancellation: undo every forward step in reverse order —
    // refund the payment, then cancel hotel, then flight
    cancelling_payment: {
      context: { status: 'cancelling' },
      onEnter: {
        targetState: 'cancelling_hotel',
        commands: [{ name: 'refundPayment' }],
      },
    },

    cancelling_hotel: {
      context: { status: 'cancelling' },
      onEnter: {
        targetState: 'cancelling_flight',
        commands: [{ name: 'cancelHotel' }],
      },
    },

    cancelling_flight: {
      context: { status: 'cancelling' },
      onEnter: {
        targetState: 'cancelled',
        commands: [{ name: 'cancelFlight' }],
      },
    },

    // --- Outcome states ---

    // Not terminal: the Retry event starts the booking over.
    booking_failed: {
      context: { status: 'booking_failed' },
      events: {
        Retry: {
          targetState: 'reserving_flight', // start fresh
          commands: [{ name: 'startBookingAttempt' }],
        },
      },
    },

    // --- Terminal states ---

    cancelled: {
      context: { status: 'cancelled' },
      // terminal state
    },
  },
};

// ---------------------------------------------------------------------------
// 2. Example Command Implementations
// ---------------------------------------------------------------------------

// Placeholder clients for the external systems — replace with your real SDKs.
// Every call accepts an idempotency key, so a repeated call returns the original
// result instead of creating a second reservation, charge, cancellation or refund.
export interface CallOptions {
  idempotencyKey: string;
}

export interface FlightService {
  reserve(bookingId: string, opts: CallOptions): Promise<{ reservationId: string }>;
  cancel(reservationId: string, opts: CallOptions): Promise<{ cancelled: boolean }>;
}

export interface HotelService {
  reserve(bookingId: string, opts: CallOptions): Promise<{ reservationId: string }>;
  cancel(reservationId: string, opts: CallOptions): Promise<{ cancelled: boolean }>;
}

export interface PaymentService {
  charge(bookingId: string, opts: CallOptions): Promise<{ chargeId: string }>;
  refund(chargeId: string, opts: CallOptions): Promise<{ refunded: boolean; refundId?: string }>;
}

/**
 * Idempotency key for one downstream call.
 *
 * - Durable execution (recommended): `ctx.durable.idempotencyKey` is stable for this
 *   command occurrence across retries and worker crashes.
 * - Synchronous `triggerEvent()`: derive the key from the booking ID and the attempt
 *   number. A retry after a rolled-back transaction recomputes the same attempt number
 *   (the increment rolled back too), so it reuses the key; a deliberate Retry event
 *   starts a new attempt and gets fresh keys.
 */
function downstreamKey(ctx: WorkflowExecutionContext, step: string): string {
  if (ctx.durable) return ctx.durable.idempotencyKey;
  return `${String(ctx.metadata.bookingId)}:attempt-${String(ctx.context.bookingAttempt)}:${step}`;
}

// CommandResult is stored in history and returned verbatim by the optional NestJS
// REST controllers, so results carry a fixed code and a non-sensitive message. Log
// the raw error server-side instead (swap console.error for your logger).

export class StartBookingAttemptCommand implements WorkflowCommand {
  execute(_subject: unknown, ctx: WorkflowExecutionContext): CommandResult {
    const attempt = ((ctx.context.bookingAttempt as number | undefined) ?? 0) + 1;
    ctx.context.bookingAttempt = attempt;
    return { ok: true, code: 'ATTEMPT_STARTED', metadata: { attempt } };
  }
}

// Forward commands: perform the action and store the result in context

export class ReserveFlightCommand implements WorkflowCommand {
  constructor(private readonly flights: FlightService) {}

  async execute(_subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    // Skips the call when this state is re-entered after a reservation was already
    // committed. It does NOT prevent duplicates when the call succeeds but the
    // transaction (or durable checkpoint) does not commit: the context write is lost
    // along with it. Only the downstream idempotency key covers that case.
    if (ctx.context.flightReservationId) {
      return { ok: true, code: 'ALREADY_RESERVED' };
    }

    const bookingId = ctx.metadata.bookingId as string;
    try {
      const { reservationId } = await this.flights.reserve(bookingId, {
        idempotencyKey: downstreamKey(ctx, 'reserve-flight'),
      });
      ctx.context.flightReservationId = reservationId;
      ctx.context.flightReservedAt = ctx.now.toISOString();
      return { ok: true, code: 'FLIGHT_RESERVED', metadata: { reservationId } };
    } catch (err) {
      console.error('reserveFlight failed', { bookingId, err });
      return { ok: false, code: 'FLIGHT_RESERVE_FAILED', message: 'Flight reservation failed' };
    }
  }
}

export class ReserveHotelCommand implements WorkflowCommand {
  constructor(private readonly hotels: HotelService) {}

  async execute(_subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    if (ctx.context.hotelReservationId) {
      return { ok: true, code: 'ALREADY_RESERVED' };
    }

    const bookingId = ctx.metadata.bookingId as string;
    try {
      const { reservationId } = await this.hotels.reserve(bookingId, {
        idempotencyKey: downstreamKey(ctx, 'reserve-hotel'),
      });
      ctx.context.hotelReservationId = reservationId;
      ctx.context.hotelReservedAt = ctx.now.toISOString();
      return { ok: true, code: 'HOTEL_RESERVED', metadata: { reservationId } };
    } catch (err) {
      console.error('reserveHotel failed', { bookingId, err });
      return { ok: false, code: 'HOTEL_RESERVE_FAILED', message: 'Hotel reservation failed' };
    }
  }
}

export class ChargePaymentCommand implements WorkflowCommand {
  constructor(private readonly payments: PaymentService) {}

  async execute(_subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    if (ctx.context.paymentChargeId) {
      return { ok: true, code: 'ALREADY_CHARGED' };
    }

    const bookingId = ctx.metadata.bookingId as string;
    try {
      const { chargeId } = await this.payments.charge(bookingId, {
        idempotencyKey: downstreamKey(ctx, 'charge-payment'),
      });
      ctx.context.paymentChargeId = chargeId;
      ctx.context.chargedAt = ctx.now.toISOString();
      return { ok: true, code: 'PAYMENT_CHARGED', metadata: { chargeId } };
    } catch (err) {
      console.error('chargePayment failed', { bookingId, err });
      return { ok: false, code: 'PAYMENT_FAILED', message: 'Payment charge failed' };
    }
  }
}

// Compensation commands: undo previous actions using IDs stored in context.
// v1.0.0: marked `bestEffort: true` so a failed cancel or refund records the failure
// in history but does NOT abort the rest of the compensation chain.
//
// Each one returns `{ ok: false }` with a code when the provider declines or the call
// throws. They catch instead of letting the error escape: bestEffort would record a
// thrown error as BEST_EFFORT_THROWN together with its raw message.

export class RefundPaymentCommand implements WorkflowCommand {
  readonly bestEffort = true;

  constructor(private readonly payments: PaymentService) {}

  async execute(_subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    const chargeId = ctx.context.paymentChargeId as string | null;
    if (!chargeId) {
      return { ok: true, code: 'NOTHING_TO_REFUND' };
    }

    try {
      const { refunded, refundId } = await this.payments.refund(chargeId, {
        idempotencyKey: downstreamKey(ctx, 'refund-payment'),
      });
      if (!refunded) {
        return {
          ok: false,
          code: 'PAYMENT_REFUND_DECLINED',
          message: 'Payment refund was declined',
        };
      }
      ctx.context.paymentChargeId = null;
      ctx.context.paymentRefundId = refundId ?? null;
      ctx.context.refundedAt = ctx.now.toISOString();
      return { ok: true, code: 'PAYMENT_REFUNDED', metadata: { chargeId } };
    } catch (err) {
      console.error('refundPayment failed', { chargeId, err });
      return { ok: false, code: 'PAYMENT_REFUND_FAILED', message: 'Payment refund failed' };
    }
  }
}

export class CancelFlightCommand implements WorkflowCommand {
  readonly bestEffort = true;

  constructor(private readonly flights: FlightService) {}

  async execute(_subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    const reservationId = ctx.context.flightReservationId as string | null;
    if (!reservationId) {
      return { ok: true, code: 'NOTHING_TO_CANCEL' };
    }

    try {
      const { cancelled } = await this.flights.cancel(reservationId, {
        idempotencyKey: downstreamKey(ctx, 'cancel-flight'),
      });
      if (!cancelled) {
        return {
          ok: false,
          code: 'FLIGHT_CANCEL_DECLINED',
          message: 'Flight cancellation was declined',
        };
      }
      ctx.context.flightReservationId = null;
      ctx.context.flightCancelledAt = ctx.now.toISOString();
      return { ok: true, code: 'FLIGHT_CANCELLED' };
    } catch (err) {
      console.error('cancelFlight failed', { reservationId, err });
      return { ok: false, code: 'FLIGHT_CANCEL_FAILED', message: 'Flight cancellation failed' };
    }
  }
}

export class CancelHotelCommand implements WorkflowCommand {
  readonly bestEffort = true;

  constructor(private readonly hotels: HotelService) {}

  async execute(_subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    const reservationId = ctx.context.hotelReservationId as string | null;
    if (!reservationId) {
      return { ok: true, code: 'NOTHING_TO_CANCEL' };
    }

    try {
      const { cancelled } = await this.hotels.cancel(reservationId, {
        idempotencyKey: downstreamKey(ctx, 'cancel-hotel'),
      });
      if (!cancelled) {
        return {
          ok: false,
          code: 'HOTEL_CANCEL_DECLINED',
          message: 'Hotel cancellation was declined',
        };
      }
      ctx.context.hotelReservationId = null;
      ctx.context.hotelCancelledAt = ctx.now.toISOString();
      return { ok: true, code: 'HOTEL_CANCELLED' };
    } catch (err) {
      console.error('cancelHotel failed', { reservationId, err });
      return { ok: false, code: 'HOTEL_CANCEL_FAILED', message: 'Hotel cancellation failed' };
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Usage Example
// ---------------------------------------------------------------------------

/*
commandRegistry.register("startBookingAttempt", new StartBookingAttemptCommand());
commandRegistry.register("reserveFlight", new ReserveFlightCommand(flightService));
commandRegistry.register("reserveHotel", new ReserveHotelCommand(hotelService));
commandRegistry.register("chargePayment", new ChargePaymentCommand(paymentService));
commandRegistry.register("refundPayment", new RefundPaymentCommand(paymentService));
commandRegistry.register("cancelHotel", new CancelHotelCommand(hotelService));
commandRegistry.register("cancelFlight", new CancelFlightCommand(flightService));

const instance = await runtime.createInstance({
  workflowName: "travel-booking",
  metadata: { bookingId: "BK-001", customerId: "CUST-123" },
});

const handle = runtime.getHandle(instance.uuid);

// --- Recommended: durable execution (see the production note at the top) ---
// Requires migration 008 and pgWorkflowProviders(pool, { durableExecution: true })
// on every runtime that touches these instances.

// Accept the request. Commands run later, one checkpoint per command.
const execution = await handle.enqueueEvent("Book", { idempotencyKey: "BK-001:book" });

// In a scheduled worker, outside any transaction:
await runtime.processPendingExecutions({ limit: 100 });

// State and history publish only when the whole chain has finished:
const current = await runtime.getExecution(execution.uuid);
if (current?.status === "completed") {
  console.log("Booking ended in", current.result?.toState); // confirmed | booking_failed | flight_failed
}
// Monitor "parked" executions; retry or cancel them with runtime.retryExecution /
// runtime.cancelExecution.

// Retry after booking_failed or flight_failed (a deliberate new attempt needs a new key):
// await handle.enqueueEvent("Retry", { idempotencyKey: "BK-001:retry-1" });

// User-initiated cancellation (after confirmed):
// await handle.enqueueEvent("Cancel", { idempotencyKey: "BK-001:cancel" });
// Runs: cancelling_payment -> cancelling_hotel -> cancelling_flight -> cancelled

// --- Synchronous alternative (single DB transaction; see the production note) ---
// initiated -> reserving_flight -> reserving_hotel -> charging_payment -> confirmed
const result = await handle.triggerEvent("Book");

if (result.toState === "confirmed") {
  console.log("Booking confirmed!");
} else if (result.toState === "booking_failed") {
  // A step failed and compensation ran; check the compensation results in history
  console.log("Booking failed, compensation ran");
} else if (result.toState === "flight_failed") {
  // First step failed, nothing to compensate
  // Can retry:
  await handle.triggerEvent("Retry");
}
*/
