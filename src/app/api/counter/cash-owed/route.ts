import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { getStaffUser } from '@/lib/requestAuth';
import { ticketView } from '@/lib/bookingAccess';
import { isCounterRefund } from '@/features/shared/utils/refundReasons';

const LIST_LIMIT = 200;

const repaySchema = z.object({ bookingId: z.string().min(1).max(100) });

/** Everyone who paid cash for a show that was then cancelled and hasn't had it back. */
export async function GET(req: NextRequest) {
  try {
    if (!(await getStaffUser(req))) {
      return NextResponse.json({ error: 'Forbidden: Counter staff access required.' }, { status: 403 });
    }
    const bookings = await db.getCashOwed(LIST_LIMIT + 1);
    return noStore({ bookings: bookings.slice(0, LIST_LIMIT).map(ticketView), hasMore: bookings.length > LIST_LIMIT });
  } catch (err) {
    console.error('Cash owed list error:', err);
    return NextResponse.json({ error: 'Could not load the list' }, { status: 500 });
  }
}

/** Records that the cash was handed back. Once only, and always audited. */
export async function POST(req: NextRequest) {
  try {
    const staff = await getStaffUser(req);
    if (!staff) {
      return NextResponse.json({ error: 'Forbidden: Counter staff access required.' }, { status: 403 });
    }
    const parsed = repaySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid inputs' }, { status: 400 });
    }

    const { bookingId } = parsed.data;
    const recorded = await db.markCashRepaid(bookingId, staff.id);
    const booking = await db.getBookingById(bookingId);
    if (!booking) {
      return NextResponse.json({ error: 'That booking doesn’t exist.' }, { status: 404 });
    }
    if (!recorded) {
      const error = isCounterRefund(booking.refund_reason)
        ? 'This money was already given back. Don’t pay it again.'
        : 'No cash is owed on this booking.';
      return NextResponse.json({ error, booking: ticketView(booking) }, { status: 409 });
    }

    await db.logAudit(staff.id, 'CASH_REPAID', { bookingId, showId: booking.show_id, amount: booking.total_amount });
    return noStore({ booking: ticketView(booking) });
  } catch (err) {
    console.error('Cash repayment error:', err);
    return NextResponse.json({ error: 'This wasn’t recorded. Please try again.' }, { status: 500 });
  }
}

function noStore(body: unknown) {
  const response = NextResponse.json(body);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
