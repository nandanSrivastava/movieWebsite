import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));

const db = vi.hoisted(() => ({
  claimTicketEmail: vi.fn(),
  markTicketEmailSent: vi.fn(),
  claimRefundEmail: vi.fn(),
  releaseRefundEmail: vi.fn(),
  getBookingById: vi.fn(),
  logAudit: vi.fn(),
}));
const sendMail = vi.hoisted(() => vi.fn());
const getUserById = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ db }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth: { admin: { getUserById } } }) }));

import { deliverRefundEmail, deliverTicketEmail } from '../src/lib/mailer';

const booking = {
  id: 'b1', access_key: 'k', booked_by: 'u1', customer_name: 'Asha', customer_email: null,
  booking_channel: 'online', total_amount: 150, qr_code_token: 'tkt_1', booking_seats: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('SMTP_HOST', 'mail.test');
  vi.stubEnv('SMTP_USER', 'u');
  vi.stubEnv('SMTP_PASS', 'p');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://project.supabase.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service');
  db.claimTicketEmail.mockResolvedValue(1);
  db.claimRefundEmail.mockResolvedValue(true);
  db.releaseRefundEmail.mockResolvedValue(undefined);
  db.getBookingById.mockResolvedValue(booking);
  sendMail.mockResolvedValue({ messageId: 'm1' });
});

// Signed-in customers can leave the email field empty: it comes from their account
describe('when the customer\'s account can\'t be looked up right now', () => {
  beforeEach(() => { getUserById.mockResolvedValue({ data: { user: null }, error: { status: 503, message: 'unavailable' } }); });

  it('leaves the ticket email to be tried again', async () => {
    expect(await deliverTicketEmail('b1')).toBe('failed');
    expect(db.markTicketEmailSent).not.toHaveBeenCalled();
  });

  it('puts the refund notice back in the queue', async () => {
    expect(await deliverRefundEmail('b1')).toBe('failed');
    expect(db.releaseRefundEmail).toHaveBeenCalledWith('b1');
  });
});

describe('when there really is no address', () => {
  it('stops trying', async () => {
    getUserById.mockResolvedValue({ data: { user: null }, error: { status: 404, message: 'User not found' } });
    expect(await deliverTicketEmail('b1')).toBe('skipped');
    expect(db.markTicketEmailSent).toHaveBeenCalledWith('b1');
  });
});

describe('the refund notice', () => {
  it('names the amount that went back', async () => {
    db.getBookingById.mockResolvedValue({ ...booking, customer_email: 'asha@example.com', refunded_amount: 1 });
    expect(await deliverRefundEmail('b1')).toBe('sent');
    const { html } = sendMail.mock.calls[0][0];
    expect(html).toMatch(/(₹|Rs\.?\s?)1(\.00)?\b/);
    expect(html).not.toMatch(/150/);
  });

  it('goes back in the queue if anything fails after it was claimed', async () => {
    db.getBookingById.mockRejectedValue(new Error('db down'));
    expect(await deliverRefundEmail('b1')).toBe('failed');
    expect(db.releaseRefundEmail).toHaveBeenCalledWith('b1');
  });
});
