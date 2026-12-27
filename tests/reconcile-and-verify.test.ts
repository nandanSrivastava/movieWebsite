import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));

const db = vi.hoisted(() => ({
  getPendingOnlineBookings: vi.fn(),
  getRefundPendingBookings: vi.fn(),
  getUnsentTicketEmailBookings: vi.fn(),
  getUnsentRefundEmailBookings: vi.fn(),
  getBookingById: vi.fn(),
}));
const pay = vi.hoisted(() => ({
  processRefund: vi.fn(), reconcilePendingBooking: vi.fn(), settlePayment: vi.fn(),
  isRazorpayConfigured: () => true, fetch: vi.fn(),
}));
const mail = vi.hoisted(() => ({ deliverTicketEmail: vi.fn(), deliverRefundEmail: vi.fn() }));

vi.mock('@/lib/db', () => ({ db }));
vi.mock('@/lib/payments', () => ({ ...pay, getRazorpay: () => ({ payments: { fetch: pay.fetch } }) }));
vi.mock('@/lib/mailer', () => mail);
vi.mock('@/lib/rateLimit', () => ({ rateLimit: async () => null }));

import { GET } from '../src/app/api/cron/reconcile/route';
import { POST as verify } from '../src/app/api/bookings/verify-payment/route';

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('CRON_SECRET', 'cron');
  for (const list of [db.getPendingOnlineBookings, db.getRefundPendingBookings, db.getUnsentTicketEmailBookings, db.getUnsentRefundEmailBookings]) {
    list.mockResolvedValue([{ id: 'b1' }]);
  }
  pay.reconcilePendingBooking.mockResolvedValue('waiting');
  pay.processRefund.mockResolvedValue('refunded');
  mail.deliverTicketEmail.mockResolvedValue('sent');
  mail.deliverRefundEmail.mockResolvedValue('sent');
});

const run = () => GET(new NextRequest('https://x.test/api/cron/reconcile', { headers: { authorization: 'Bearer cron' } }));

describe('the reconcile job', () => {
  it('still sends ticket emails when an earlier step breaks', async () => {
    db.getPendingOnlineBookings.mockRejectedValue(new Error('db hiccup'));
    pay.processRefund.mockRejectedValue(new Error('refund broke'));
    const res = await run();
    expect(res.status).toBe(200);
    expect((await res.json()).errors).toBe(2);
    expect(mail.deliverTicketEmail).toHaveBeenCalledWith('b1');
    expect(mail.deliverRefundEmail).toHaveBeenCalledWith('b1');
  });
});

describe('checking a payment id Razorpay doesn\'t know', () => {
  const ask = () => verify(new NextRequest('https://x.test/api/bookings/verify-payment', {
    method: 'POST', body: JSON.stringify({ bookingId: 'b1', paymentId: 'pay_madeup123' }),
  }));
  beforeEach(() => { db.getBookingById.mockResolvedValue({ id: 'b1', payment_status: 'pending', razorpay_order_id: 'order_1' }); });

  it('is "not paid yet", not a server error', async () => {
    pay.fetch.mockRejectedValue({ statusCode: 400, error: { code: 'BAD_REQUEST_ERROR' } });
    const res = await ask();
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('pending');
  });

  it('stays an error when Razorpay itself is down, so the page asks again', async () => {
    pay.fetch.mockRejectedValue({ statusCode: 503 });
    expect((await ask()).status).toBe(500);
  });
});
