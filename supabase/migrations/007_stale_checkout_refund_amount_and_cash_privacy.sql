-- ============================================================
-- DHRUB TALKIES — 007 STALE CHECKOUTS, REFUND AMOUNTS, CASH-SALE PRIVACY
-- Run after 006_payment_and_hold_fixes.sql. Safe to run more than once.
-- Applied by the production build (see README.md). The code that was live
-- before it keeps working with it.
--
-- Found by break testing:
--   • Pressing Pay in a tab left open for an hour reused a booking already
--     given up. The reconcile job only asks Razorpay about pending bookings,
--     so if the webhook was lost too, the customer paid and got nothing.
--   • The refund email always named the booking's price, even when a
--     different amount had been paid and sent back.
--   • A cash sale is recorded against the cashier's login, so cashiers, even
--     after leaving, could read their customers' names, numbers and ticket
--     codes with the public key.
--   • After a cancelled show nobody could look up the people who paid in cash,
--     and nothing recorded that their money had been handed back.
-- ============================================================

-- What Razorpay sent back, in rupees. Empty on refunds made before this.
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(10,2);

-- When the counter handed the cash back after a cancelled show, and who did.
-- Empty means that customer is still owed their money.
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS cash_repaid_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cash_repaid_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_bookings_cash_owed ON public.bookings (created_at DESC)
  WHERE refund_reason = 'show_cancelled_cash' AND cash_repaid_at IS NULL;

-- create_pending_booking(): adds to 006
--   • a retried key whose booking was given up, or is too old to outlast
--     another payment window, gets a fresh booking
CREATE OR REPLACE FUNCTION public.create_pending_booking(
  p_show_id         UUID,
  p_seat_layout_ids UUID[],
  p_user_id         UUID,
  p_hold_owner      UUID,
  p_channel         TEXT,
  p_name            TEXT,
  p_phone           TEXT,
  p_email           TEXT,
  p_idempotency_key TEXT,
  p_hold_seconds    INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_ids        UUID[];
  v_show       public.shows%ROWTYPE;
  v_existing   public.bookings%ROWTYPE;
  v_expires    TIMESTAMPTZ;
  v_booking_id UUID;
  v_total      NUMERIC(10,2);
  v_priced     INTEGER;
  v_stale      BOOLEAN := FALSE;
BEGIN
  SELECT array_agg(DISTINCT id ORDER BY id) INTO v_ids FROM unnest(p_seat_layout_ids) AS id;
  IF p_hold_owner IS NULL OR v_ids IS NULL OR cardinality(v_ids) > 10
     OR p_channel NOT IN ('online', 'counter') THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  SELECT s.* INTO v_show
  FROM public.shows s
  JOIN public.movies m ON m.id = s.movie_id
  WHERE s.id = p_show_id AND s.cancelled_at IS NULL AND m.is_active;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'invalid'); END IF;
  IF (v_show.show_date + v_show.show_time) AT TIME ZONE 'Asia/Kolkata' < NOW() THEN
    RETURN jsonb_build_object('status', 'show_started');
  END IF;

  -- One checkout at a time per hold owner, and per checkout key (so a key
  -- replayed by someone else at the same instant is refused, not a 500)
  PERFORM pg_advisory_xact_lock(hashtextextended('checkout:' || p_hold_owner::text, 0));
  IF p_idempotency_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('checkout-key:' || p_idempotency_key, 0));
  END IF;

  -- Retried request: only ever hand back the caller's own booking, for these seats
  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.bookings WHERE client_idempotency_key = p_idempotency_key;
    IF FOUND THEN
      IF v_existing.hold_owner IS DISTINCT FROM p_hold_owner
         OR (SELECT array_agg(bs.seat_layout_id ORDER BY bs.seat_layout_id)
               FROM public.booking_seats bs WHERE bs.booking_id = v_existing.id) IS DISTINCT FROM v_ids THEN
        RETURN jsonb_build_object('status', 'invalid');
      END IF;
      IF v_existing.payment_status = 'paid' THEN
        RETURN jsonb_build_object('status', 'existing', 'hold_expires_at', NULL, 'booking', (SELECT to_jsonb(b) - 'client_idempotency_key' - 'hold_owner' FROM public.bookings b WHERE b.id = v_existing.id));
      END IF;
      -- Given up, or about to be: let it go and start a fresh booking below. The
      -- 30 minutes match the reuse rule further down.
      v_stale := v_existing.payment_status = 'failed'
        OR (v_existing.payment_status = 'pending' AND v_existing.created_at <= NOW() - INTERVAL '30 minutes');
    END IF;
  END IF;

  v_expires := public.extend_seat_holds(p_show_id, v_ids, p_hold_owner, p_hold_seconds);
  IF v_expires IS NULL THEN
    RETURN jsonb_build_object('status', 'hold_expired');
  END IF;

  IF v_stale THEN
    UPDATE public.bookings SET client_idempotency_key = NULL WHERE id = v_existing.id;
  ELSIF v_existing.id IS NOT NULL THEN
    UPDATE public.bookings
    SET customer_name = p_name, customer_phone = p_phone, customer_email = p_email,
        booking_channel = p_channel, superseded_at = NULL
    WHERE id = v_existing.id AND payment_status = 'pending';
    RETURN jsonb_build_object('status', 'existing', 'hold_expires_at', v_expires, 'booking', (SELECT to_jsonb(b) - 'client_idempotency_key' - 'hold_owner' FROM public.bookings b WHERE b.id = v_existing.id));
  END IF;

  -- Same person, same show, same seats, still unpaid: reuse it
  SELECT b.* INTO v_existing
  FROM public.bookings b
  WHERE b.hold_owner = p_hold_owner AND b.show_id = p_show_id
    AND b.booking_channel = p_channel AND b.payment_status = 'pending'
    AND b.superseded_at IS NULL
    AND b.created_at > NOW() - INTERVAL '30 minutes'
    AND (SELECT array_agg(bs.seat_layout_id ORDER BY bs.seat_layout_id)
           FROM public.booking_seats bs WHERE bs.booking_id = b.id) = v_ids
  ORDER BY b.created_at DESC
  LIMIT 1;
  IF FOUND THEN
    UPDATE public.bookings
    SET customer_name = p_name, customer_phone = p_phone, customer_email = p_email
    WHERE id = v_existing.id;
    RETURN jsonb_build_object('status', 'existing', 'hold_expires_at', v_expires, 'booking', (SELECT to_jsonb(b) - 'client_idempotency_key' - 'hold_owner' FROM public.bookings b WHERE b.id = v_existing.id));
  END IF;

  -- Prices from the database; every seat must belong to this show
  SELECT count(*), sum(CASE WHEN sl.category = 'premium' THEN v_show.price_premium ELSE v_show.price_classic END)
    INTO v_priced, v_total
  FROM public.seat_status ss
  JOIN public.seat_layout sl ON sl.id = ss.seat_layout_id
  WHERE ss.show_id = p_show_id AND ss.seat_layout_id = ANY(v_ids);
  IF v_priced <> cardinality(v_ids) THEN RETURN jsonb_build_object('status', 'invalid'); END IF;

  INSERT INTO public.bookings (show_id, booked_by, hold_owner, booking_channel, customer_name,
                               customer_phone, customer_email, total_amount, payment_status, client_idempotency_key)
  VALUES (p_show_id, p_user_id, p_hold_owner, p_channel, p_name, p_phone, p_email, v_total, 'pending', p_idempotency_key)
  RETURNING id INTO v_booking_id;

  INSERT INTO public.booking_seats (booking_id, seat_layout_id, price)
  SELECT v_booking_id, sl.id, CASE WHEN sl.category = 'premium' THEN v_show.price_premium ELSE v_show.price_classic END
  FROM public.seat_layout sl WHERE sl.id = ANY(v_ids);

  RETURN jsonb_build_object('status', 'ok', 'hold_expires_at', v_expires, 'booking', (SELECT to_jsonb(b) - 'client_idempotency_key' - 'hold_owner' FROM public.bookings b WHERE b.id = v_booking_id));
END;
$$;

REVOKE ALL ON FUNCTION public.create_pending_booking(UUID, UUID[], UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_pending_booking(UUID, UUID[], UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER)
  TO service_role;

-- A cash sale's booked_by is the cashier, not the customer. booking_seats follows
-- along: its own policy looks through this one.
DROP POLICY IF EXISTS "bookings: user reads own" ON public.bookings;
CREATE POLICY "bookings: user reads own" ON public.bookings
  FOR SELECT USING (auth.uid() = booked_by AND booking_channel = 'online');

-- Tell the API about the new columns straight away
NOTIFY pgrst, 'reload schema';
