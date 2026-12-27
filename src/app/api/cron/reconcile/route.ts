import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { db } from '@/lib/db';
import { processRefund, reconcilePendingBooking } from '@/lib/payments';
import { deliverRefundEmail, deliverTicketEmail } from '@/lib/mailer';
import type { Booking } from '@/lib/types';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

// Stop starting new work after this, so the run finishes inside maxDuration
const TIME_BUDGET_MS = 45_000;

function authorized(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(req.headers.get('authorization') || '');
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

/**
 * Safety net, run every 5 minutes by Supabase pg_cron (see
 * supabase/migrations/003_scheduled_jobs.sql):
 *   1. pending bookings: confirm if the customer actually paid, abandon if stale
 *   2. refund queue: retry refunds that failed
 *   3. ticket emails: send any that failed
 *   4. refund notices: send any that failed
 */
async function run(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const started = Date.now();
  const outOfTime = () => Date.now() - started > TIME_BUDGET_MS;
  const summary = { pending: {} as Record<string, number>, refunds: {} as Record<string, number>, emails: {} as Record<string, number>, refundEmails: {} as Record<string, number>, errors: 0 };
  const count = (bucket: Record<string, number>, key: string) => { bucket[key] = (bucket[key] || 0) + 1; };

  // One broken step or booking must not keep the rest waiting
  const step = async (name: string, list: () => Promise<Booking[]>, work: (booking: Booking) => Promise<void>) => {
    try {
      for (const booking of await list()) {
        if (outOfTime()) return;
        try {
          await work(booking);
        } catch (err) {
          summary.errors++;
          console.error(`Reconcile (${name}) failed for booking ${booking.id}:`, err);
        }
      }
    } catch (err) {
      summary.errors++;
      console.error(`Reconcile (${name}) could not list its bookings:`, err);
    }
  };

  // Give the browser fallback and webhook a few minutes before stepping in
  await step('pending', () => db.getPendingOnlineBookings(3 * 60, 50), async b => count(summary.pending, await reconcilePendingBooking(b)));
  await step('refunds', () => db.getRefundPendingBookings(10), async b => count(summary.refunds, await processRefund(b.id)));
  await step('ticket emails', () => db.getUnsentTicketEmailBookings(20), async b => count(summary.emails, await deliverTicketEmail(b.id)));
  await step('refund emails', () => db.getUnsentRefundEmailBookings(20), async b => count(summary.refundEmails, await deliverRefundEmail(b.id)));

  if (summary.errors > 0 || summary.refunds.retry_later) {
    console.error('Reconcile run finished with problems:', JSON.stringify(summary));
  }
  return NextResponse.json({ ok: true, tookMs: Date.now() - started, ...summary });
}

export const GET = run;
export const POST = run;
