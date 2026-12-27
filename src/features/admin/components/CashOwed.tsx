'use client';

import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authHeaders } from '@/lib/authHeaders';
import { useToast } from '@/features/shared/context/ToastContext';
import { formatINR, formatShowDate, formatShowTime, seatList } from '@/features/shared/utils/format';

/** Asks first, because the money leaves the till. Returns the booking as it now stands, or null. */
export function useRepayCash() {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [repayingId, setRepayingId] = useState<string | null>(null);

  const repay = async (booking: any): Promise<any | null> => {
    const amount = formatINR(booking.total_amount);
    if (!window.confirm(`Have you handed ${amount} in cash to ${booking.customer_name || 'this customer'}?\n\nThis can't be undone.`)) return null;
    setRepayingId(booking.id);
    try {
      const res = await fetch('/api/counter/cash-owed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ bookingId: booking.id }),
      });
      const data = await res.json();
      showToast(res.ok ? `${amount} marked as given back.` : data.error || 'This wasn’t recorded. Please try again.', res.ok ? 'success' : 'error');
      queryClient.invalidateQueries({ queryKey: ['cashOwed'] });
      queryClient.invalidateQueries({ queryKey: ['adminBookings'] });
      queryClient.invalidateQueries({ queryKey: ['adminDashboard'] });
      return data.booking ?? null;
    } catch (err) {
      console.error(err);
      showToast('We couldn’t reach the server, so this wasn’t recorded. Please try again.', 'error');
      return null;
    } finally {
      setRepayingId(null);
    }
  };
  return { repay, repayingId };
}

/** Cash customers of cancelled shows who haven't had their money back. Nothing owed: nothing shown. */
export default function CashOwed() {
  const { repay, repayingId } = useRepayCash();
  const { data, isError, refetch } = useQuery({
    queryKey: ['cashOwed'],
    queryFn: async (): Promise<{ bookings: any[]; hasMore: boolean }> => {
      const res = await fetch('/api/counter/cash-owed', { headers: await authHeaders() });
      if (!res.ok) throw new Error('Could not load the cash owed list');
      return res.json();
    },
    refetchInterval: 30_000,
  });

  if (isError && !data) {
    return (
      <p role="alert" style={{ color: '#FCD34D', fontSize: '0.85rem', margin: '0 0 16px' }}>
        Couldn&apos;t check whether any cancelled-show cash is still owed.{' '}
        <button type="button" onClick={() => refetch()} style={{ background: 'none', border: 'none', color: 'inherit', textDecoration: 'underline', fontWeight: 700, cursor: 'pointer' }}>Try again</button>
      </p>
    );
  }
  if (!data || data.bookings.length === 0) return null;

  return (
    <section aria-labelledby="cash-owed-heading" style={{ border: '1px solid rgba(245,158,11,0.5)', backgroundColor: 'rgba(245,158,11,0.06)', borderRadius: '12px', padding: '16px', margin: '0 0 20px', overflowWrap: 'anywhere' }}>
      <h3 id="cash-owed-heading" style={{ fontSize: '1rem', fontWeight: 800, color: '#F59E0B', margin: 0 }}>
        Cash to give back ({data.bookings.length}{data.hasMore ? '+' : ''})
      </h3>
      <p style={{ fontSize: '0.8rem', color: '#D1D5DB', margin: '4px 0 12px' }}>
        These people paid cash for a show that was cancelled.
      </p>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '320px', overflowY: 'auto' }}>
        {data.bookings.map((b: any) => (
          <li key={b.id} style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#090D16', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '10px', padding: '10px 12px' }}>
            <div style={{ flex: '1 1 180px', minWidth: 0, color: '#FFFFFF' }}>
              <strong style={{ fontSize: '0.88rem' }}>{b.customer_name || 'Customer'}</strong>
              <div style={{ fontSize: '0.78rem', color: '#9CA3AF', marginTop: '2px' }}>
                {b.customer_phone || 'No phone'}, {b.show?.movie?.title || 'Movie'}, {b.show ? `${formatShowDate(b.show.show_date)} ${formatShowTime(b.show.show_time)}` : ''}, seats {seatList(b.booking_seats)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => repay(b)}
              disabled={repayingId !== null}
              style={{ minHeight: '44px', padding: '8px 14px', borderRadius: '8px', border: 'none', backgroundColor: '#F59E0B', color: '#000000', fontWeight: 700, fontSize: '0.82rem', cursor: 'pointer' }}
            >
              {repayingId === b.id ? 'Saving…' : `Give back ${formatINR(b.total_amount)}`}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
