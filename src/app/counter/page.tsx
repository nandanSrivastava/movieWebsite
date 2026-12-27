'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import Header from '@/features/shared/components/Header';
import Footer from '@/features/shared/components/Footer';
import { useToast } from '@/features/shared/context/ToastContext';
import { useCineBookAuth } from '@/features/auth/context/AuthContext';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Html5Qrcode } from 'html5-qrcode';
import { istDateString, checkInWindow, gateTiming } from '@/lib/istDate';
import { ticketFromScan } from '@/lib/ticketInput';
import { useServerOffset } from '@/features/shared/hooks/useServerClock';
import { formatINR, formatShowDate, formatShowTime, seatList } from '@/features/shared/utils/format';
import { isCounterRefund } from '@/features/shared/utils/refundReasons';
import CashOwed, { useRepayCash } from '@/features/admin/components/CashOwed';
import {
  Ticket,
  QrCode,
  Search,
  CheckCircle2,
  XCircle,
  Clock,
  Zap,
  Film,
  ShieldCheck,
  RefreshCw,
  Camera,
  CameraOff,
  Sparkles
} from 'lucide-react';

export default function CounterPOSPage() {
  const router = useRouter();
  const { user, loading: authLoading, sessionCheckFailed, retrySessionCheck } = useCineBookAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  // Judged by the server's clock: a phone with a wrong one would refuse good tickets
  const serverOffset = useServerOffset();
  const serverNow = () => Date.now() + (serverOffset ?? 0);

  const [activeTab, setActiveTab] = useState<'sales' | 'verification'>('sales');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedDateFilter, setSelectedDateFilter] = useState<'all' | 'today' | 'tomorrow'>('all');

  // Verification State
  const [tokenInput, setTokenInput] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifiedTicket, setVerifiedTicket] = useState<any | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  // We never got an answer about the ticket. That says nothing about the ticket itself.
  const [checkFailedFor, setCheckFailedFor] = useState<string | null>(null);
  const [searchMatches, setSearchMatches] = useState<any[] | null>(null);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [admitting, setAdmitting] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [admittedId, setAdmittedId] = useState<string | null>(null);
  // Signed out, or taken off the staff list, while this screen was open
  const [accessLost, setAccessLost] = useState(false);
  // Goes up with every new check, so a slow answer about the last customer can't
  // replace the one now on screen
  const checkRef = useRef(0);
  const { repay, repayingId } = useRepayCash();

  // Camera QR Scanner State
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const html5QrCodeRef = useRef<Html5Qrcode | null>(null);

  // Fetch Shows
  const { data: showsData, isLoading: loadingShows, error, refetch: refetchShows } = useQuery({
    queryKey: ['counterShows'],
    queryFn: async () => {
      const res = await fetch('/api/shows');
      if (!res.ok) throw new Error('Failed to load shows');
      const data = await res.json();
      return data.shows || [];
    },
    enabled: !!user && ['admin', 'member'].includes(user.role),
  });

  const shows = showsData || [];

  // Fetch paid bookings for today's shows for fast gate entry lookup
  const { data: recentBookingsData, isLoading: loadingRecentBookings, isFetching: fetchingRecentBookings, isError: recentBookingsFailed, refetch: refetchRecentBookings } = useQuery({
    queryKey: ['counterRecentBookings'],
    queryFn: async () => {
      const res = await fetch('/api/counter/bookings');
      if (res.status === 401 || res.status === 403) setAccessLost(true);
      if (!res.ok) throw new Error('Failed to load bookings');
      const data = await res.json();
      return { bookings: (data.bookings || []) as any[], hasMore: !!data.hasMore };
    },
    enabled: !!user && ['admin', 'member'].includes(user.role) && activeTab === 'verification',
    // Gate list must reflect new sales and admissions, so never serve it from cache
    staleTime: 0,
    refetchInterval: 30 * 1000,
  });

  const recentBookings = recentBookingsData?.bookings || [];

  // Redirect non-staff/non-admins
  useEffect(() => {
    // A failed check isn't a refusal: staff get a retry below, not the login page
    if (authLoading || sessionCheckFailed) return;
    if (!user) router.replace('/login?redirect=/counter');
    else if (!['admin', 'member'].includes(user.role)) router.replace('/login?error=unauthorized');
  }, [user, authLoading, sessionCheckFailed, router]);

  useEffect(() => {
    if (error) {
      showToast('Error loading active shows list for ticket sales.', 'error');
    }
  }, [error, showToast]);

  // Clean up camera on unmount or tab switch
  useEffect(() => {
    return () => {
      if (html5QrCodeRef.current) {
        try {
          if (html5QrCodeRef.current.isScanning) {
            html5QrCodeRef.current.stop().catch(console.error);
          }
        } catch (e) {
          console.error('Error cleaning camera scanner:', e);
        }
      }
    };
  }, []);

  const startCameraScanner = async () => {
    setCameraError(null);
    setIsCameraActive(true);

    // Wait 120ms to ensure React updates DOM and renders #reader-qr-view container
    await new Promise((resolve) => setTimeout(resolve, 120));

    try {
      if (html5QrCodeRef.current) {
        if (html5QrCodeRef.current.isScanning) {
          await html5QrCodeRef.current.stop();
        }
        try {
          html5QrCodeRef.current.clear();
        } catch (e) {
          console.warn('Error clearing previous scanner instance:', e);
        }
        html5QrCodeRef.current = null;
      }

      const qrScanner = new Html5Qrcode('reader-qr-view');
      html5QrCodeRef.current = qrScanner;

      const qrConfig = {
        fps: 10,
        qrbox: { width: 220, height: 220 },
        aspectRatio: 1.0,
      };

      // The camera reads 10 frames a second and takes a moment to stop, so one
      // ticket can be read more than once
      let scanned = false;
      const qrSuccessCallback = (decodedText: string) => {
        if (scanned) return;
        scanned = true;
        if (typeof window !== 'undefined' && window.navigator && window.navigator.vibrate) {
          window.navigator.vibrate([100, 50, 100]);
        }
        const token = ticketFromScan(decodedText);
        setTokenInput(token);
        stopCameraScanner();
        verifyTokenDirectly(token);
      };

      let started = false;

      // Strategy 1: Explicit Device ID resolution using Html5Qrcode.getCameras()
      try {
        const devices = await Html5Qrcode.getCameras();
        if (devices && devices.length > 0) {
          const backCam = devices.find((d) =>
            /back|rear|environment|0/i.test(d.label || '')
          ) || devices[devices.length - 1] || devices[0];

          await qrScanner.start(
            backCam.id,
            qrConfig,
            qrSuccessCallback,
            () => {}
          );
          started = true;
        }
      } catch (camListErr) {
        console.warn('Html5Qrcode.getCameras resolution failed, falling back:', camListErr);
      }

      // Strategy 2: Constraint fallback (facingMode: environment)
      if (!started) {
        try {
          await qrScanner.start(
            { facingMode: 'environment' },
            qrConfig,
            qrSuccessCallback,
            () => {}
          );
          started = true;
        } catch (envErr) {
          console.warn('facingMode environment constraint failed, falling back to user camera:', envErr);
        }
      }

      // Strategy 3: Final fallback (facingMode: user)
      if (!started) {
        await qrScanner.start(
          { facingMode: 'user' },
          qrConfig,
          qrSuccessCallback,
          () => {}
        );
      }
    } catch (err: any) {
      console.error('Camera scanner init failed:', err);
      const errStr = String(err?.message || err || '');
      const errName = err?.name || '';

      let msg = 'Failed to start camera scanner.';

      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError' || errStr.includes('Permission denied') || errStr.includes('NotAllowedError')) {
        msg = 'Camera permission was denied or dismissed. Please ensure camera access is allowed in browser and site settings.';
      } else if (errName === 'NotReadableError' || errStr.includes('NotReadableError') || errStr.includes('Could not start video source') || errStr.includes('in use')) {
        msg = 'Camera hardware is busy or in use by another app (e.g. WhatsApp, Camera app). Please close background camera apps and try again.';
      } else if (errName === 'NotFoundError' || errStr.includes('NotFoundError') || errStr.includes('Requested device not found')) {
        msg = 'No physical camera detected on this device.';
      } else if (errStr) {
        msg = `Camera initialization error: ${errStr}`;
      }

      setCameraError(msg);
      setIsCameraActive(false);
    }
  };

  const stopCameraScanner = async () => {
    if (html5QrCodeRef.current) {
      try {
        if (html5QrCodeRef.current.isScanning) {
          await html5QrCodeRef.current.stop();
        }
        html5QrCodeRef.current.clear();
      } catch (e) {
        console.error(e);
      }
      html5QrCodeRef.current = null;
    }
    setIsCameraActive(false);
  };

  const verifyTokenDirectly = async (tokenToVerify: string) => {
    if (!tokenToVerify.trim()) return;
    const check = ++checkRef.current;
    const outdated = () => check !== checkRef.current;

    setVerifying(true);
    setVerifiedTicket(null);
    setVerificationError(null);
    setCheckFailedFor(null);
    setSearchMatches(null);
    setSearchHasMore(false);
    setAdmittedId(null);

    try {
      const res = await fetch(`/api/bookings/verify?token=${encodeURIComponent(tokenToVerify.trim())}`);
      if (outdated()) return;
      if (res.status === 401 || res.status === 403) {
        setAccessLost(true);
        return;
      }
      // Server trouble and rate limits say nothing about the ticket. Only a real
      // answer (not found, not paid) may turn a customer away.
      if (res.status >= 500 || res.status === 429) {
        setCheckFailedFor(tokenToVerify);
        return;
      }
      const data = await res.json();
      if (outdated()) return;

      if (!res.ok) {
        // Said in the panel only: a toast would still be up over the next ticket
        setVerificationError(data.error || 'This ticket couldn’t be checked.');
      } else if (data.matches) {
        // Phone / name search: one hit opens the ticket, several need staff to pick
        if (data.matches.length === 1 && !data.hasMore) {
          setVerifiedTicket(data.matches[0]);
        } else {
          setSearchMatches(data.matches);
          setSearchHasMore(!!data.hasMore);
        }
      } else {
        setVerifiedTicket(data.booking);
      }
    } catch (err) {
      console.error(err);
      if (!outdated()) setCheckFailedFor(tokenToVerify);
    } finally {
      if (!outdated()) setVerifying(false);
    }
  };

  // No count means everyone on the ticket not yet in
  const admitTicket = async (bookingId: string, count?: number) => {
    const check = checkRef.current;
    setAdmitting(true);
    try {
      const res = await fetch('/api/bookings/check-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingId, ...(count ? { count } : {}) }),
      });
      if (res.status === 401 || res.status === 403) {
        setAccessLost(true);
        return;
      }
      const data = await res.json();

      if (data.booking && check === checkRef.current) setVerifiedTicket(data.booking);
      if (!res.ok) {
        showToast(data.error || 'Could not admit this ticket.', 'error');
      } else {
        if (data.booking?.checked_in_at) {
          setAdmittedId(bookingId);
          showToast('Entry approved. Ticket marked as used.', 'success');
        } else {
          showToast(`${data.admitted} admitted. The rest can come in on this ticket later.`, 'success');
        }
      }
      queryClient.invalidateQueries({ queryKey: ['counterRecentBookings'] });
    } catch (err) {
      console.error(err);
      showToast('We couldn’t reach the server, so this entry wasn’t recorded. Please try again.', 'error');
    } finally {
      setAdmitting(false);
    }
  };

  const undoEntry = async (bookingId: string) => {
    const check = checkRef.current;
    setUndoing(true);
    try {
      const res = await fetch('/api/bookings/check-in', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookingId }),
      });
      if (res.status === 401 || res.status === 403) {
        setAccessLost(true);
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Could not undo this entry.', 'error');
        return;
      }
      if (data.booking && check === checkRef.current) setVerifiedTicket(data.booking);
      setAdmittedId(null);
      showToast('Entry undone. The ticket can be used again.', 'success');
      queryClient.invalidateQueries({ queryKey: ['counterRecentBookings'] });
    } catch (err) {
      console.error(err);
      showToast('We couldn’t reach the server, so the entry wasn’t undone. Please try again.', 'error');
    } finally {
      setUndoing(false);
    }
  };

  const formatSeats = (booking: any) =>
    seatList(booking.booking_seats);

  const formatAdmittedAt = (iso: string) =>
    new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });

  // Helper date/time formatters: cinema time, whatever zone this device is set to
  const formatTimeLabel = (timeStr: string) => formatShowTime(timeStr);
  const formatDateLabel = (dateStr: string) => formatShowDate(dateStr);

  const isShowInPast = (showDate: string, showTime: string) => {
    try {
      const formattedTime = showTime.length === 5 ? `${showTime}:00` : showTime;
      const showDateTime = new Date(`${showDate}T${formattedTime}+05:30`);
      return showDateTime.getTime() < serverNow();
    } catch {
      return false;
    }
  };

  // Show dates are India dates; the browser's UTC date is wrong before 05:30 IST
  const todayStr = istDateString(new Date(serverNow()));
  const tomorrowStr = istDateString(new Date(serverNow() + 86400000));

  // Filter shows based on date, time, search
  const filteredShows = useMemo(() => {
    return shows.filter((show: any) => {
      if (isShowInPast(show.show_date, show.show_time)) return false;

      if (selectedDateFilter === 'today' && show.show_date !== todayStr) return false;
      if (selectedDateFilter === 'tomorrow' && show.show_date !== tomorrowStr) return false;

      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase().trim();
        const titleMatch = show.movie?.title?.toLowerCase().includes(query);
        const dateMatch = show.show_date?.includes(query);
        const timeMatch = show.show_time?.includes(query);
        if (!titleMatch && !dateMatch && !timeMatch) return false;
      }

      return true;
    });
    // isShowInPast only depends on serverOffset, which is listed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shows, selectedDateFilter, searchQuery, todayStr, tomorrowStr, serverOffset]);

  // Group shows by movie
  const groupedByMovie = useMemo(() => {
    const map = new Map<string, { movie: any; shows: any[] }>();
    filteredShows.forEach((show: any) => {
      const movieId = show.movie_id || show.movie?.id || 'unknown';
      if (!map.has(movieId)) {
        map.set(movieId, { movie: show.movie, shows: [] });
      }
      map.get(movieId)!.shows.push(show);
    });
    return Array.from(map.values());
  }, [filteredShows]);

  // Ticket verification form handler
  const handleVerifySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) {
      showToast('Please enter a ticket validation token.', 'info');
      return;
    }
    verifyTokenDirectly(tokenInput);
  };

  const handleClearVerification = () => {
    checkRef.current++;
    setVerifying(false);
    setTokenInput('');
    setVerifiedTicket(null);
    setVerificationError(null);
    setCheckFailedFor(null);
    setSearchMatches(null);
    setSearchHasMore(false);
    setAdmittedId(null);
  };

  // Gate state of the ticket on screen: admit only valid, unused tickets for today's shows
  const todayIst = todayStr;
  const entryWindow = verifiedTicket?.show ? checkInWindow(verifiedTicket.show.show_date, verifiedTicket.show.show_time, serverNow()) : 'closed';
  const timing = verifiedTicket?.show ? gateTiming(verifiedTicket.show.show_date, verifiedTicket.show.show_time, serverNow()) : 'on_time';
  const ticketState: 'repay' | 'repaid' | 'admitted' | 'used' | 'wrong-day' | 'check-show' | 'ready' | null = !verifiedTicket
    ? null
    : isCounterRefund(verifiedTicket.refund_reason)
      ? verifiedTicket.cash_repaid_at ? 'repaid' : 'repay'
    : verifiedTicket.id === admittedId
      ? 'admitted'
      : verifiedTicket.checked_in_at
        ? 'used'
        : entryWindow !== 'open'
          ? 'wrong-day'
          : timing !== 'on_time'
            ? 'check-show'
            : 'ready';
  const ticketTone = ticketState === 'used' || ticketState === 'wrong-day' || ticketState === 'repaid' ? '#EF4444' : ticketState === 'check-show' || ticketState === 'repay' ? '#F59E0B' : '#10B981';
  const ticketTint = ticketState === 'used' || ticketState === 'wrong-day' || ticketState === 'repaid' ? 'rgba(239,68,68,0.08)' : ticketState === 'check-show' || ticketState === 'repay' ? 'rgba(245,158,11,0.08)' : 'rgba(16,185,129,0.08)';
  // Staff count heads: part of a family may arrive first, and the rest later on the same ticket
  const peopleOnTicket = verifiedTicket?.booking_seats?.length || 1;
  const peopleIn = verifiedTicket?.admitted_seats || 0;
  const peopleLeft = Math.max(1, peopleOnTicket - peopleIn);
  const admitLabel = `Admit ${peopleLeft} ${peopleLeft === 1 ? 'person' : 'people'}`;

  if (accessLost) {
    return (
      <>
        <Header />
        <div style={{ display: 'flex', minHeight: '70vh', alignItems: 'center', justifyContent: 'center', backgroundColor: '#090D16', color: '#FFFFFF', padding: '16px' }}>
          <div role="alert" style={{ textAlign: 'center', maxWidth: '380px' }}>
            <h1 style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: '8px', color: '#FFFFFF' }}>You don&apos;t have counter access right now</h1>
            <p style={{ fontSize: '0.88rem', color: '#D1D5DB', marginBottom: '16px' }}>
              You&apos;ve been signed out, or the owner has removed you from the staff list. This says nothing about the customer&apos;s ticket.
            </p>
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
              <button
                onClick={() => { handleClearVerification(); setAccessLost(false); retrySessionCheck(); }}
                style={{ minHeight: '44px', padding: '10px 16px', borderRadius: '8px', backgroundColor: '#F59E0B', color: '#000000', fontWeight: 700, border: 'none', cursor: 'pointer' }}
              >
                Try again
              </button>
              <Link href="/login?redirect=/counter" style={{ minHeight: '44px', padding: '10px 16px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.3)', color: '#FFFFFF', fontWeight: 700 }}>Sign in</Link>
            </div>
          </div>
        </div>
        <Footer />
      </>
    );
  }

  if (sessionCheckFailed && !user) {
    return (
      <>
        <Header />
        <div style={{ display: 'flex', minHeight: '70vh', alignItems: 'center', justifyContent: 'center', backgroundColor: '#090D16', color: '#FFFFFF', padding: '16px' }}>
          <div role="alert" style={{ textAlign: 'center', maxWidth: '360px' }}>
            <h3 style={{ fontSize: '1rem', fontWeight: 700, marginBottom: '8px' }}>We couldn&apos;t check your sign-in</h3>
            <p style={{ fontSize: '0.85rem', color: '#9CA3AF', marginBottom: '14px' }}>This is a connection problem. Check your internet and try again.</p>
            <button
              onClick={retrySessionCheck}
              style={{ padding: '10px 16px', borderRadius: '8px', backgroundColor: '#F59E0B', color: '#000000', fontWeight: 700, border: 'none', cursor: 'pointer' }}
            >
              Try again
            </button>
          </div>
        </div>
        <Footer />
      </>
    );
  }

  if (authLoading || !user || !['admin', 'member'].includes(user.role)) {
    return (
      <>
        <Header />
        <div className="flex min-h-[70vh] items-center justify-center bg-slate-950 text-white" style={{ display: 'flex', minHeight: '70vh', alignItems: 'center', justifyContent: 'center', backgroundColor: '#090D16', color: '#FFFFFF' }}>
          <div className="text-center" style={{ textAlign: 'center' }}>
            <RefreshCw className="mx-auto mb-3 h-7 w-7 animate-spin text-emerald-500" style={{ margin: '0 auto 12px', width: '28px', height: '28px', color: '#10B981' }} />
            <h3 className="text-sm font-semibold text-slate-300" style={{ fontSize: '0.9rem', fontWeight: 600, color: '#9CA3AF' }}>Loading Box Office POS...</h3>
          </div>
        </div>
        <Footer />
      </>
    );
  }

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: `
        .pos-container {
          background-color: #090D16;
          color: #FFFFFF;
          min-height: calc(100vh - 140px);
          padding: 12px 14px 60px;
          max-width: 1200px;
          margin: 0 auto;
        }

        .pos-header-row {
          display: flex;
          justify-content: space-between;
          align-items: center;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
          padding-bottom: 12px;
          margin-bottom: 14px;
          gap: 8px;
        }

        .pos-segmented-bar {
          display: flex;
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 12px;
          padding: 3px;
          margin-bottom: 16px;
          gap: 4px;
        }

        .pos-segmented-btn {
          flex: 1;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          padding: 10px 12px;
          border-radius: 9px;
          font-weight: 700;
          font-size: 0.85rem;
          cursor: pointer;
          border: none;
          transition: all 0.2s ease;
        }

        .pos-segmented-btn.active-sales {
          background: #10B981;
          color: #000000;
        }

        .pos-segmented-btn.active-scanner {
          background: #F59E0B;
          color: #000000;
        }

        .pos-segmented-btn.inactive {
          background: transparent;
          color: #9CA3AF;
        }

        .movie-card-item {
          background-color: #111726;
          border-radius: 16px;
          border: 1px solid rgba(255, 255, 255, 0.08);
          padding: 14px;
          margin-bottom: 14px;
        }

        .movie-info-flex {
          display: flex;
          gap: 12px;
          align-items: flex-start;
          margin-bottom: 12px;
        }

        .movie-poster-thumb {
          width: 70px;
          height: 102px;
          border-radius: 8px;
          object-fit: cover;
          flex-shrink: 0;
          border: 1px solid rgba(255, 255, 255, 0.1);
        }

        .showtime-grid-cols {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
          gap: 10px;
        }

        /* HTML5 QR Code Scanner Overrides */
        #reader-qr-view {
          width: 100% !important;
          border: none !important;
          border-radius: 14px !important;
          overflow: hidden !important;
        }
        #reader-qr-view video {
          border-radius: 14px !important;
          object-fit: cover !important;
        }

        @media (max-width: 500px) {
          .showtime-grid-cols {
            grid-template-columns: 1fr;
          }
          .pos-container {
            padding: 10px 8px 40px;
          }
        }
      `}} />

      <Header />
      <main className="min-h-[calc(100vh-140px)] bg-slate-950 px-3 py-3 text-white sm:px-6 sm:py-6 pos-container" style={{ overflowWrap: 'anywhere' }}>
        <div className="mx-auto max-w-6xl">
          
          {/* MOBILE-FIRST HEADER BAR */}
          <div className="mb-3 flex items-center justify-between gap-2 border-b border-slate-800/80 pb-3 pos-header-row">
            <div>
              <div className="flex items-center gap-2" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h1 className="font-heading text-lg font-extrabold text-white sm:text-2xl" style={{ fontSize: '1.25rem', fontWeight: 800, margin: 0, color: '#FFFFFF' }}>
                  Box Office POS
                </h1>
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-400" style={{ padding: '2px 7px', borderRadius: '12px', fontSize: '0.65rem', fontWeight: 700, backgroundColor: 'rgba(16, 185, 129, 0.15)', color: '#10B981', border: '1px solid rgba(16, 185, 129, 0.3)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" style={{ width: '5px', height: '5px', borderRadius: '50%', backgroundColor: '#10B981', display: 'inline-block' }} />
                  LIVE
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5" style={{ fontSize: '0.75rem', color: '#9CA3AF', marginTop: '2px' }}>
                Staff: <span className="font-medium text-slate-200" style={{ color: '#E5E7EB', fontWeight: 600 }}>{user.full_name || user.email}</span> • Dhrub Talkies
              </p>
            </div>

            <button
              onClick={() => refetchShows()}
              title="Refresh showtimes"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/80 px-2.5 py-1.5 text-xs font-semibold text-slate-300 hover:bg-slate-800 hover:text-white transition-colors active:scale-95"
              style={{ padding: '6px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.1)', backgroundColor: 'rgba(255,255,255,0.05)', color: '#D1D5DB', fontSize: '0.75rem', fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              <RefreshCw className="h-3.5 w-3.5 text-emerald-400" style={{ width: '14px', height: '14px', color: '#10B981' }} />
              <span className="hidden sm:inline">Sync</span>
            </button>
          </div>

          {/* MOBILE-FIRST NATIVE SEGMENTED TABS */}
          <div className="mb-4 flex rounded-xl border border-slate-800 bg-slate-900/60 p-1 pos-segmented-bar">
            <button
              onClick={() => {
                stopCameraScanner();
                setActiveTab('sales');
              }}
              className={`flex flex-1 items-center justify-center gap-2 rounded-lg py-2.5 px-3 text-xs sm:text-sm font-bold transition-all pos-segmented-btn ${
                activeTab === 'sales'
                  ? 'bg-emerald-500 text-slate-950 shadow-md shadow-emerald-500/20 active-sales'
                  : 'text-slate-400 hover:text-white inactive'
              }`}
            >
              <Ticket className="h-4 w-4" style={{ width: '16px', height: '16px' }} />
              <span>Issue Tickets</span>
              <span className={`rounded-md px-1.5 py-0.5 text-[10px] font-extrabold ${
                activeTab === 'sales' ? 'bg-slate-950/20 text-slate-950' : 'bg-slate-800 text-slate-300'
              }`} style={{ padding: '1px 6px', borderRadius: '6px', fontSize: '0.7rem', fontWeight: 800, backgroundColor: activeTab === 'sales' ? 'rgba(0,0,0,0.2)' : 'rgba(255,255,255,0.1)' }}>
                {filteredShows.length}
              </span>
            </button>

            <button
              onClick={() => setActiveTab('verification')}
              className={`flex flex-1 items-center justify-center gap-2 rounded-lg py-2.5 px-3 text-xs sm:text-sm font-bold transition-all pos-segmented-btn ${
                activeTab === 'verification'
                  ? 'bg-amber-400 text-slate-950 shadow-md shadow-amber-400/20 active-scanner'
                  : 'text-slate-400 hover:text-white inactive'
              }`}
            >
              <QrCode className="h-4 w-4" style={{ width: '16px', height: '16px' }} />
              <span>Gate Scanner</span>
            </button>
          </div>

          {/* TAB 1: POS TICKET SALES */}
          {activeTab === 'sales' && (
            <div className="space-y-4">
              
              {/* FILTER & SEARCH ROW */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between" style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '14px' }}>
                
                {/* Date Pills */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-none" style={{ display: 'flex', alignItems: 'center', gap: '6px', overflowX: 'auto', paddingBottom: '2px' }}>
                  <span className="text-xs font-semibold text-slate-400 mr-1 whitespace-nowrap" style={{ fontSize: '0.75rem', color: '#9CA3AF', fontWeight: 600 }}>Date:</span>
                  <button
                    onClick={() => setSelectedDateFilter('all')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold whitespace-nowrap transition-colors ${
                      selectedDateFilter === 'all'
                        ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                        : 'bg-slate-900 text-slate-400 border border-slate-800 hover:bg-slate-800'
                    }`}
                    style={{ padding: '6px 12px', borderRadius: '8px', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer', border: 'none', backgroundColor: selectedDateFilter === 'all' ? 'rgba(16,185,129,0.2)' : 'rgba(255,255,255,0.05)', color: selectedDateFilter === 'all' ? '#10B981' : '#9CA3AF' }}
                  >
                    All
                  </button>
                  <button
                    onClick={() => setSelectedDateFilter('today')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold whitespace-nowrap transition-colors ${
                      selectedDateFilter === 'today'
                        ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                        : 'bg-slate-900 text-slate-400 border border-slate-800 hover:bg-slate-800'
                    }`}
                    style={{ padding: '6px 12px', borderRadius: '8px', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer', border: 'none', backgroundColor: selectedDateFilter === 'today' ? 'rgba(16,185,129,0.2)' : 'rgba(255,255,255,0.05)', color: selectedDateFilter === 'today' ? '#10B981' : '#9CA3AF' }}
                  >
                    Today
                  </button>
                  <button
                    onClick={() => setSelectedDateFilter('tomorrow')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold whitespace-nowrap transition-colors ${
                      selectedDateFilter === 'tomorrow'
                        ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                        : 'bg-slate-900 text-slate-400 border border-slate-800 hover:bg-slate-800'
                    }`}
                    style={{ padding: '6px 12px', borderRadius: '8px', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer', border: 'none', backgroundColor: selectedDateFilter === 'tomorrow' ? 'rgba(16,185,129,0.2)' : 'rgba(255,255,255,0.05)', color: selectedDateFilter === 'tomorrow' ? '#10B981' : '#9CA3AF' }}
                  >
                    Tomorrow
                  </button>
                </div>

                {/* Search Bar */}
                <div className="relative w-full sm:w-64" style={{ position: 'relative', width: '100%', maxWidth: '280px' }}>
                  <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', width: '14px', height: '14px', color: '#6B7280' }} />
                  <input
                    type="text"
                    placeholder="Search movie title..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-900/90 py-1.5 pl-8 pr-3 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                    style={{ width: '100%', padding: '7px 10px 7px 32px', borderRadius: '8px', backgroundColor: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.1)', color: '#FFFFFF', fontSize: '0.82rem', outline: 'none' }}
                  />
                </div>
              </div>

              {/* MOVIE LISTING CARDS */}
              {loadingShows ? (
                <div className="py-12 text-center text-slate-400" style={{ padding: '40px', textAlign: 'center', color: '#9CA3AF' }}>
                  <RefreshCw className="mx-auto mb-2 h-6 w-6 animate-spin text-emerald-500" style={{ margin: '0 auto 8px', width: '24px', height: '24px', color: '#10B981' }} />
                  <p className="text-xs" style={{ fontSize: '0.85rem' }}>Loading available showtimes...</p>
                </div>
              ) : groupedByMovie.length === 0 ? (
                <div className="rounded-xl border border-slate-800 bg-slate-900/50 py-10 px-4 text-center" style={{ padding: '30px 16px', textAlign: 'center', backgroundColor: '#111726', borderRadius: '14px', border: '1px solid rgba(255,255,255,0.08)' }}>
                  <Film className="mx-auto mb-2 h-8 w-8 text-slate-600" style={{ margin: '0 auto 8px', width: '32px', height: '32px', color: '#4B5563' }} />
                  <h3 className="text-sm font-bold text-white mb-1" style={{ fontSize: '1rem', fontWeight: 700, marginBottom: '4px' }}>No Showtimes Found</h3>
                  <p className="text-xs text-slate-400" style={{ fontSize: '0.8rem', color: '#9CA3AF', margin: 0 }}>
                    {searchQuery ? `No showtimes matching "${searchQuery}"` : 'No active showtimes currently scheduled.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {groupedByMovie.map(({ movie, shows: movieShows }) => (
                    <div key={movie?.id || movieShows[0]?.id} className="rounded-2xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4 backdrop-blur-sm movie-card-item">
                      
                      {/* Movie Header Row */}
                      <div className="flex gap-3 items-start mb-3 movie-info-flex">
                        {movie?.poster_url ? (
                          <img src={movie.poster_url} alt={movie.title} className="h-24 w-16 sm:h-28 sm:w-20 rounded-lg object-cover border border-slate-800 flex-shrink-0 shadow-md movie-poster-thumb" />
                        ) : (
                          <div className="flex h-24 w-16 sm:h-28 sm:w-20 items-center justify-center rounded-lg bg-slate-800 text-slate-500 flex-shrink-0 movie-poster-thumb" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#1E1E28', color: '#6B7280' }}>
                            <Film className="h-6 w-6" style={{ width: '24px', height: '24px' }} />
                          </div>
                        )}

                        <div className="flex-1 min-w-0" style={{ flex: 1, minWidth: 0 }}>
                          <h2 className="text-base sm:text-lg font-extrabold text-white truncate" style={{ fontSize: '1.1rem', fontWeight: 800, margin: '0 0 4px 0', color: '#FFFFFF', lineHeight: 1.2 }}>
                            {movie?.title || 'Unknown Title'}
                          </h2>
                          
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400" style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', fontSize: '0.74rem', color: '#9CA3AF' }}>
                            <span className="rounded bg-amber-400/10 px-1.5 py-0.5 font-bold text-amber-400 border border-amber-400/20" style={{ backgroundColor: 'rgba(245,158,11,0.1)', padding: '1px 5px', borderRadius: '4px', fontWeight: 700, color: '#F59E0B' }}>
                              {movie?.certification || 'UA'}
                            </span>
                            <span>• {movie?.genre || 'Action'}</span>
                            <span>• {movie?.language || 'Hindi'}</span>
                            <span>• {movie?.duration_minutes || 120} min</span>
                          </div>
                        </div>
                      </div>

                      {/* Showtimes Grid */}
                      <div>
                        <div className="mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-400" style={{ fontSize: '0.7rem', fontWeight: 700, color: '#9CA3AF', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>
                          Available Showtimes:
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 showtime-grid-cols">
                          {movieShows.map((show: any) => (
                            <div
                              key={show.id}
                              className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-950/80 p-2.5 sm:p-3 hover:border-slate-700 transition-colors"
                              style={{ backgroundColor: '#090D16', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}
                            >
                              <div className="flex items-start justify-between mb-2" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '6px' }}>
                                <div>
                                  <div className="flex items-center gap-1 text-sm font-extrabold text-emerald-400" style={{ fontSize: '0.98rem', fontWeight: 800, color: '#10B981', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <Clock className="h-3.5 w-3.5" style={{ width: '14px', height: '14px' }} />
                                    {formatTimeLabel(show.show_time)}
                                  </div>
                                  <div className="text-[11px] text-slate-400 mt-0.5" style={{ fontSize: '0.72rem', color: '#9CA3AF', marginTop: '2px' }}>
                                    📅 {formatDateLabel(show.show_date)}
                                  </div>
                                </div>

                                <div className="text-right" style={{ textAlign: 'right' }}>
                                  <span className="block text-xs font-bold text-amber-400" style={{ fontSize: '0.72rem', color: '#F59E0B', fontWeight: 700, display: 'block' }}>
                                    Classic ₹{show.price_classic || show.price_economy || 150}
                                  </span>
                                  <span className="text-[10px] text-slate-400" style={{ fontSize: '0.68rem', color: '#9CA3AF' }}>
                                    Premium ₹{show.price_premium || 200}
                                  </span>
                                </div>
                              </div>

                              <Link
                                href={`/booking/${show.id}`}
                                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500 py-2 px-3 text-xs font-bold text-slate-950 hover:bg-emerald-400 active:scale-[0.98] transition-all shadow-sm"
                                style={{ width: '100%', padding: '6px', fontSize: '0.78rem', fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '4px', marginTop: '4px', borderRadius: '6px', backgroundColor: '#10B981', color: '#000000', textDecoration: 'none' }}
                              >
                                <Zap className="h-3.5 w-3.5" style={{ width: '14px', height: '14px' }} />
                                <span>Book Seats</span>
                              </Link>
                            </div>
                          ))}
                        </div>
                      </div>

                    </div>
                  ))}
                </div>
              )}

            </div>
          )}

          {/* TAB 2: GATE ENTRY CAMERA SCANNER */}
          {activeTab === 'verification' && (
            <div className="mx-auto max-w-lg" style={{ maxWidth: '540px', margin: '0 auto' }}>
              <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 sm:p-6 backdrop-blur-sm shadow-xl" style={{ backgroundColor: '#111726', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '16px', padding: '16px' }}>
                
                <div className="mb-4 text-center" style={{ textAlign: 'center', marginBottom: '16px' }}>
                  <div className="mx-auto mb-2 flex h-11 w-11 items-center justify-center rounded-full bg-amber-400/10 text-amber-400 border border-amber-400/20" style={{ width: '44px', height: '44px', borderRadius: '50%', backgroundColor: 'rgba(245,158,11,0.15)', color: '#F59E0B', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
                    <QrCode className="h-6 w-6" style={{ width: '24px', height: '24px' }} />
                  </div>
                  <h2 className="font-heading text-lg font-extrabold text-white" style={{ fontSize: '1.2rem', fontWeight: 800, margin: '0 0 2px 0', color: '#FFFFFF' }}>
                    Gate Ticket Scanner
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5" style={{ color: '#9CA3AF', fontSize: '0.8rem', margin: 0 }}>
                    Scan customer ticket QR code using mobile camera
                  </p>
                </div>

                {/* CAMERA SCANNER TOGGLE BUTTON */}
                <div className="mb-4 text-center">
                  {!isCameraActive ? (
                    <button
                      onClick={startCameraScanner}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-500 to-amber-400 py-3 px-4 text-xs font-extrabold text-slate-950 shadow-lg shadow-amber-500/25 hover:from-amber-400 hover:to-amber-300 active:scale-[0.98] transition-all"
                      style={{ width: '100%', padding: '12px', borderRadius: '12px', backgroundColor: '#F59E0B', color: '#000000', fontSize: '0.88rem', fontWeight: 800, cursor: 'pointer', border: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '8px', marginBottom: '12px' }}
                    >
                      <Camera className="h-4 w-4" style={{ width: '18px', height: '18px' }} />
                      <span>Start Mobile Camera Scanner</span>
                    </button>
                  ) : (
                    <button
                      onClick={stopCameraScanner}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-slate-800 border border-slate-700 py-2.5 px-4 text-xs font-bold text-rose-400 hover:bg-slate-700 transition-colors"
                      style={{ width: '100%', padding: '10px', borderRadius: '10px', backgroundColor: 'rgba(239, 68, 68, 0.15)', color: '#EF4444', fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer', border: '1px solid rgba(239, 68, 68, 0.3)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px', marginBottom: '12px' }}
                    >
                      <CameraOff className="h-4 w-4" style={{ width: '16px', height: '16px' }} />
                      <span>Close Camera Scanner</span>
                    </button>
                  )}
                </div>

                {/* LIVE CAMERA VIEW CONTAINER */}
                <div
                  className="mb-4 rounded-xl border border-amber-400/40 bg-slate-950 p-2 overflow-hidden shadow-inner text-center"
                  style={{
                    marginBottom: '14px',
                    borderRadius: '14px',
                    border: '1px solid rgba(245, 158, 11, 0.4)',
                    backgroundColor: '#000000',
                    padding: '6px',
                    display: isCameraActive ? 'block' : 'none'
                  }}
                >
                  <div id="reader-qr-view" className="w-full"></div>
                  <div className="mt-2 text-[11px] font-medium text-amber-400 flex items-center justify-center gap-1" style={{ fontSize: '0.75rem', color: '#F59E0B', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px', marginTop: '6px' }}>
                    <Sparkles className="h-3 w-3 animate-spin" style={{ width: '12px', height: '12px' }} />
                    <span>Point camera directly at customer&apos;s ticket QR code</span>
                  </div>
                </div>

                {cameraError && (
                  <div className="mb-4 rounded-xl bg-rose-950/40 border border-rose-500/30 p-3.5 text-xs text-rose-200 text-left" style={{ padding: '14px', borderRadius: '12px', backgroundColor: 'rgba(153, 27, 27, 0.25)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#FECDD3', fontSize: '0.8rem', marginBottom: '16px' }}>
                    <div className="flex items-center gap-2 font-bold text-rose-400 mb-1.5" style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#F87171', fontWeight: 700, marginBottom: '6px', fontSize: '0.88rem' }}>
                      <XCircle className="h-4 w-4 flex-shrink-0" style={{ width: '18px', height: '18px', color: '#F87171' }} />
                      <span>{cameraError}</span>
                    </div>

                    <div className="mt-2.5 rounded-lg bg-slate-950/80 p-3 border border-slate-800 text-[11px] text-slate-300 space-y-2" style={{ backgroundColor: 'rgba(0,0,0,0.5)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.1)', fontSize: '0.75rem', color: '#D1D5DB', marginTop: '10px' }}>
                      <div className="font-semibold text-amber-400 uppercase tracking-wider" style={{ color: '#F59E0B', fontWeight: 700, fontSize: '0.7rem', marginBottom: '4px' }}>
                        💡 How to enable camera access:
                      </div>
                      <div style={{ margin: '4px 0 6px 0', lineHeight: '1.4' }}>
                        <strong className="text-white" style={{ color: '#FFFFFF' }}>1. Android Phone System Permission (Required):</strong><br />
                        Open phone <strong>Settings ⚙️</strong> → <strong>Apps</strong> → <strong>Chrome</strong> → <strong>Permissions</strong> → <strong>Camera</strong> → Select <strong>&quot;Allow only while using the app&quot;</strong>.
                      </div>
                      <div style={{ lineHeight: '1.4' }}>
                        <strong className="text-white" style={{ color: '#FFFFFF' }}>2. Chrome Browser Site Permission:</strong><br />
                        Tap the <strong>🔒 icon</strong> next to the web address → <strong>Permissions / Site settings</strong> → <strong>Camera</strong> → Select <strong>Allow</strong>.
                      </div>
                    </div>
                  </div>
                )}

                {/* MANUAL TOKEN ENTRY FORM */}
                <form onSubmit={handleVerifySubmit} className="mb-4" style={{ marginBottom: '16px' }}>
                  <div style={{ fontSize: '0.72rem', color: '#F59E0B', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '6px' }}>
                    ⚡ Manual Ticket Verification:
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2" style={{ display: 'flex', gap: '10px' }}>
                    <input
                      type="text"
                      placeholder="Enter customer phone, name, or booking ID..."
                      value={tokenInput}
                      maxLength={300}
                      onChange={(e) => setTokenInput(e.target.value)}
                      disabled={verifying}
                      className="w-full flex-1 rounded-xl border border-slate-800 bg-slate-950/80 px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:border-amber-400 focus:outline-none"
                      style={{ margin: 0, fontSize: '0.88rem', padding: '10px 12px', borderRadius: '8px', backgroundColor: 'rgba(0,0,0,0.4)', flex: 1, border: '1px solid rgba(255,255,255,0.1)', color: '#FFFFFF' }}
                    />
                    <button
                      type="submit"
                      disabled={verifying}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-400 px-4 py-2.5 text-xs font-bold text-slate-950 hover:bg-amber-300 active:scale-[0.98] transition-all disabled:opacity-50"
                      style={{ padding: '10px 16px', fontSize: '0.85rem', fontWeight: 700, borderRadius: '8px', backgroundColor: '#F59E0B', color: '#000000', cursor: 'pointer', border: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '5px' }}
                    >
                      {verifying ? (
                        <>
                          <RefreshCw className="h-4 w-4 animate-spin" />
                          Checking...
                        </>
                      ) : (
                        <>
                          <ShieldCheck className="h-4 w-4" />
                          Verify
                        </>
                      )}
                    </button>
                  </div>

                  <div className="mt-2 rounded-lg bg-amber-400/10 p-2.5 border border-amber-400/20 text-[11px] text-amber-300" style={{ marginTop: '8px', padding: '8px 10px', borderRadius: '8px', backgroundColor: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.2)', fontSize: '0.74rem', color: '#FCD34D' }}>
                    💡 <strong>No QR code?</strong> You can search by:
                    <div className="mt-1 flex flex-wrap gap-2 text-[10px]" style={{ marginTop: '4px', display: 'flex', gap: '8px', flexWrap: 'wrap', fontSize: '0.7rem' }}>
                      <span className="rounded bg-slate-900 px-1.5 py-0.5 border border-amber-400/30 text-white" style={{ padding: '2px 6px', borderRadius: '4px', backgroundColor: '#090D16', color: '#FFFFFF' }}>📱 Phone, 4+ digits (e.g. 43210)</span>
                      <span className="rounded bg-slate-900 px-1.5 py-0.5 border border-amber-400/30 text-white" style={{ padding: '2px 6px', borderRadius: '4px', backgroundColor: '#090D16', color: '#FFFFFF' }}>👤 Customer Name, 3+ letters</span>
                      <span className="rounded bg-slate-900 px-1.5 py-0.5 border border-amber-400/30 text-white" style={{ padding: '2px 6px', borderRadius: '4px', backgroundColor: '#090D16', color: '#FFFFFF' }}>🔢 Full Booking ID from the ticket</span>
                    </div>
                  </div>
                </form>

                {/* SEARCH MATCHES: several paid tickets fit the phone / name, staff picks one */}
                {searchMatches && (
                  <div className="rounded-xl border border-amber-400/40 bg-amber-400/5 p-3 animate-in fade-in duration-200" style={{ padding: '12px', borderRadius: '12px', border: '1px solid rgba(245,158,11,0.4)', backgroundColor: 'rgba(245,158,11,0.05)', marginBottom: '16px' }}>
                    <div style={{ fontSize: '0.75rem', fontWeight: 800, color: '#F59E0B', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>
                      {searchHasMore ? `More than ${searchMatches.length} tickets match. Showing the first ${searchMatches.length}; type more of the number or name to narrow it down:` : `${searchMatches.length} bookings match. Pick the customer:`}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {searchMatches.map((m: any) => (
                        <button
                          key={m.id}
                          onClick={() => { setSearchMatches(null); setVerifiedTicket(m); }}
                          className="text-left rounded-lg border border-slate-800 bg-slate-950/70 hover:border-amber-400/50 transition-colors"
                          style={{ textAlign: 'left', backgroundColor: '#090D16', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '10px', padding: '10px 12px', cursor: 'pointer', color: '#FFFFFF' }}
                        >
                          <div style={{ fontWeight: 700, fontSize: '0.82rem' }}>
                            {m.customer_name || 'Customer'} <span style={{ color: '#9CA3AF', fontWeight: 500 }}>· 📱 {m.customer_phone || 'No phone'}</span>
                          </div>
                          <div style={{ fontSize: '0.72rem', color: '#9CA3AF', marginTop: '2px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            <span>🎬 {m.show?.movie?.title || 'Movie'}</span>
                            <span style={{ color: m.show?.show_date === todayIst ? '#F59E0B' : '#9CA3AF' }}>
                              🗓 {m.show?.show_date === todayIst ? 'Today' : formatDateLabel(m.show?.show_date)} {m.show?.show_time ? formatTimeLabel(m.show.show_time) : ''}
                            </span>
                            <span style={{ color: '#EF4444' }}>💺 {formatSeats(m) || 'No seats'}</span>
                            {m.checked_in_at && <span style={{ color: '#EF4444', fontWeight: 700 }}>Already used</span>}
                            {isCounterRefund(m.refund_reason) && <span style={{ color: '#F59E0B', fontWeight: 700 }}>{m.cash_repaid_at ? 'Show cancelled, money given back' : `Show cancelled, give back ${formatINR(m.total_amount)}`}</span>}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* VERIFIED TICKET */}
                {verifiedTicket && ticketState && (
                  <div className="rounded-xl border-2 p-4 text-white animate-in fade-in duration-200" style={{ padding: '16px', borderRadius: '12px', backgroundColor: ticketTint, border: `2px solid ${ticketTone}`, color: '#FFFFFF' }}>
                    <div className="mb-3 flex items-center justify-between" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
                      <div className="flex items-center gap-2" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        {ticketTone === '#10B981'
                          ? <CheckCircle2 className="h-5 w-5" style={{ color: ticketTone }} />
                          : ticketState === 'check-show' || ticketState === 'repay'
                            ? <Clock className="h-5 w-5" style={{ color: ticketTone }} />
                            : <XCircle className="h-5 w-5" style={{ color: ticketTone }} />}
                        <div>
                          <span className="text-[10px] font-extrabold uppercase tracking-wider" style={{ fontSize: '0.65rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px', color: ticketTone }}>
                            {ticketState === 'repay' && 'SHOW CANCELLED · NO ENTRY'}
                            {ticketState === 'repaid' && 'SHOW CANCELLED · NO ENTRY'}
                            {ticketState === 'admitted' && `ENTRY APPROVED · ${formatAdmittedAt(verifiedTicket.checked_in_at)}`}
                            {ticketState === 'used' && `ENTRY DENIED · USED AT ${formatAdmittedAt(verifiedTicket.checked_in_at)}`}
                            {ticketState === 'wrong-day' && 'ENTRY DENIED'}
                            {ticketState === 'check-show' && 'PAID · CHECK THE SHOWTIME'}
                            {ticketState === 'ready' && 'PAID · NOT YET USED'}
                          </span>
                          <h3 className="text-sm font-extrabold text-white" style={{ fontSize: '1rem', fontWeight: 800, margin: 0 }}>
                            {ticketState === 'repay' && `GIVE BACK ${formatINR(verifiedTicket.total_amount)} IN CASH`}
                            {ticketState === 'repaid' && 'MONEY ALREADY GIVEN BACK'}
                            {ticketState === 'admitted' && 'ADMITTED'}
                            {ticketState === 'used' && 'TICKET ALREADY USED'}
                            {ticketState === 'wrong-day' && (entryWindow === 'too_early' ? 'TOO EARLY FOR THIS SHOW' : 'SHOW HAS ENDED')}
                            {ticketState === 'check-show' && (timing === 'early' ? 'THIS TICKET IS FOR A LATER SHOW' : 'THIS TICKET IS FOR AN EARLIER SHOW')}
                            {ticketState === 'ready' && 'VALID TICKET'}
                          </h3>
                        </div>
                      </div>

                      <span className="rounded-full px-2.5 py-0.5 text-[10px] font-bold" style={{ padding: '2px 8px', borderRadius: '12px', fontSize: '0.68rem', fontWeight: 700, backgroundColor: 'rgba(255,255,255,0.08)', color: '#D1D5DB' }}>
                        {verifiedTicket.booking_channel?.toUpperCase()} POS
                      </span>
                    </div>

                    {/* Metadata Grid */}
                    <div className="mb-3 grid grid-cols-2 gap-2 rounded-lg bg-slate-950/60 p-3 text-xs" style={{ backgroundColor: 'rgba(0,0,0,0.3)', borderRadius: '8px', padding: '12px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '10px', fontSize: '0.8rem', marginBottom: '14px' }}>
                      <div>
                        <span className="text-[10px] text-slate-400 block" style={{ fontSize: '0.68rem', color: '#9CA3AF', display: 'block' }}>MOVIE</span>
                        <strong className="text-white text-xs" style={{ fontSize: '0.88rem', color: '#FFFFFF' }}>{verifiedTicket.show?.movie?.title}</strong>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-400 block" style={{ fontSize: '0.68rem', color: '#9CA3AF', display: 'block' }}>SHOWTIME</span>
                        <strong className="text-amber-400 text-xs" style={{ color: '#F59E0B' }}>
                          {formatDateLabel(verifiedTicket.show?.show_date)} at {formatTimeLabel(verifiedTicket.show?.show_time)}
                        </strong>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-400 block" style={{ fontSize: '0.68rem', color: '#9CA3AF', display: 'block' }}>SEATS</span>
                        <strong className="text-rose-400 text-xs" style={{ color: '#EF4444', fontSize: '0.92rem' }}>
                          {formatSeats(verifiedTicket) || 'No seats on record'}
                        </strong>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-400 block" style={{ fontSize: '0.68rem', color: '#9CA3AF', display: 'block' }}>PASS HOLDER</span>
                        <strong className="text-slate-200 text-xs">{verifiedTicket.customer_name || 'Visitor'} ({verifiedTicket.customer_phone || 'N/A'})</strong>
                      </div>
                    </div>

                    {peopleIn > 0 && !verifiedTicket.checked_in_at && (
                      <p style={{ fontSize: '0.85rem', fontWeight: 700, color: '#FFFFFF', marginBottom: '10px' }}>
                        {peopleIn} of {peopleOnTicket} already in. {peopleLeft} still to come.
                      </p>
                    )}

                    {ticketState === 'repaid' && (
                      <p style={{ fontSize: '0.85rem', color: '#FFFFFF', marginBottom: '10px' }}>
                        {formatINR(verifiedTicket.total_amount)} was given back on {new Date(verifiedTicket.cash_repaid_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}. Don&apos;t pay it again.
                      </p>
                    )}

                    {ticketState === 'repay' && (
                      <button
                        onClick={async () => {
                          const check = checkRef.current;
                          const updated = await repay(verifiedTicket);
                          if (updated && check === checkRef.current) setVerifiedTicket(updated);
                        }}
                        disabled={repayingId !== null}
                        style={{ width: '100%', minHeight: '44px', borderRadius: '8px', padding: '11px', fontSize: '0.9rem', fontWeight: 800, border: 'none', backgroundColor: ticketTone, color: '#000000', cursor: 'pointer', marginBottom: '8px' }}
                      >
                        {repayingId ? 'Saving…' : `I've given back ${formatINR(verifiedTicket.total_amount)}`}
                      </button>
                    )}

                    {ticketState === 'check-show' && (
                      <p style={{ fontSize: '0.8rem', color: '#FCD34D', marginBottom: '10px' }}>
                        This ticket is for {formatTimeLabel(verifiedTicket.show?.show_time)}. Check they&apos;re going into the right show before you let them in.
                      </p>
                    )}

                    {(ticketState === 'ready' || ticketState === 'check-show') && (
                      <button
                        onClick={() => admitTicket(verifiedTicket.id)}
                        disabled={admitting}
                        className="w-full rounded-lg py-2.5 text-sm font-extrabold text-slate-950 active:scale-[0.98] transition-all disabled:opacity-50"
                        style={{ width: '100%', borderRadius: '8px', padding: '11px', fontSize: '0.9rem', fontWeight: 800, border: 'none', backgroundColor: ticketTone, color: '#000000', cursor: 'pointer', marginBottom: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}
                      >
                        {admitting ? <RefreshCw className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
                        {admitting ? 'Admitting...' : ticketState === 'check-show' ? `${admitLabel} anyway` : admitLabel}
                      </button>
                    )}

                    {(ticketState === 'ready' || ticketState === 'check-show') && peopleLeft > 1 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginBottom: '8px', fontSize: '0.78rem', color: '#D1D5DB' }}>
                        <span>Not everyone here yet?</span>
                        {Array.from({ length: peopleLeft - 1 }, (_, i) => i + 1).map((n) => (
                          <button
                            key={n}
                            onClick={() => admitTicket(verifiedTicket.id, n)}
                            disabled={admitting}
                            aria-label={`Admit only ${n}`}
                            style={{ minWidth: '44px', minHeight: '44px', borderRadius: '6px', fontWeight: 700, border: '1px solid rgba(255,255,255,0.2)', backgroundColor: 'transparent', color: '#FFFFFF', cursor: 'pointer' }}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    )}

                    {(ticketState === 'admitted' || ticketState === 'used' || (peopleIn > 0 && ticketState !== 'repay' && ticketState !== 'repaid')) && (
                      <button
                        onClick={() => undoEntry(verifiedTicket.id)}
                        disabled={undoing}
                        style={{ width: '100%', borderRadius: '6px', padding: '8px', fontSize: '0.8rem', fontWeight: 700, border: '1px solid rgba(255,255,255,0.2)', backgroundColor: 'transparent', color: '#FFFFFF', cursor: 'pointer', marginBottom: '8px' }}
                      >
                        {undoing ? 'Undoing...' : 'Undo this entry'}
                      </button>
                    )}

                    <button
                      onClick={handleClearVerification}
                      className="w-full rounded-lg bg-slate-900/80 py-2 text-xs font-bold text-white hover:bg-slate-800 transition-colors"
                      style={{ width: '100%', borderRadius: '6px', padding: '8px', fontSize: '0.8rem', border: `1px solid ${ticketTone}66`, backgroundColor: '#111726', color: '#FFFFFF', cursor: 'pointer' }}
                    >
                      Clear & Scan Next Ticket
                    </button>
                  </div>
                )}

                {/* NO ANSWER: a connection or server problem, not a verdict on the ticket */}
                {checkFailedFor && (
                  <div role="alert" style={{ padding: '16px', borderRadius: '12px', backgroundColor: 'rgba(245,158,11,0.08)', border: '2px solid #F59E0B', color: '#FFFFFF' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
                      <RefreshCw style={{ color: '#F59E0B', width: '20px', height: '20px' }} />
                      <div>
                        <span style={{ fontSize: '0.65rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px', color: '#F59E0B' }}>
                          NO ANSWER FROM THE SERVER
                        </span>
                        <h3 style={{ fontSize: '1rem', fontWeight: 800, margin: 0 }}>COULDN&apos;T CHECK THIS TICKET</h3>
                      </div>
                    </div>
                    <p style={{ fontSize: '0.8rem', color: '#D1D5DB', marginBottom: '14px' }}>
                      This is a connection problem, not a problem with the ticket. Please don&apos;t turn the customer away yet: check again.
                    </p>
                    <button
                      onClick={() => verifyTokenDirectly(checkFailedFor)}
                      disabled={verifying}
                      style={{ width: '100%', borderRadius: '8px', padding: '11px', fontSize: '0.9rem', fontWeight: 800, border: 'none', backgroundColor: '#F59E0B', color: '#000000', cursor: 'pointer', marginBottom: '8px' }}
                    >
                      {verifying ? 'Checking...' : 'Check again'}
                    </button>
                    <button
                      onClick={handleClearVerification}
                      style={{ width: '100%', borderRadius: '6px', padding: '8px', fontSize: '0.8rem', border: '1px solid rgba(245,158,11,0.4)', backgroundColor: '#111726', color: '#FFFFFF', cursor: 'pointer' }}
                    >
                      Clear
                    </button>
                  </div>
                )}

                {/* VERIFICATION ERROR */}
                {verificationError && (
                  <div className="rounded-xl border-2 border-rose-500 bg-rose-500/10 p-4 text-white animate-in fade-in duration-200" style={{ padding: '16px', borderRadius: '12px', backgroundColor: 'rgba(239,68,68,0.08)', border: '2px solid #EF4444', color: '#FFFFFF' }}>
                    <div className="mb-2 flex items-center gap-2" style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
                      <XCircle className="h-5 w-5 text-rose-500" style={{ color: '#EF4444' }} />
                      <div>
                        <span className="text-[10px] font-extrabold uppercase tracking-wider text-rose-400" style={{ fontSize: '0.65rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px', color: '#EF4444' }}>
                          ENTRY DENIED
                        </span>
                        <h3 className="text-sm font-extrabold text-white" style={{ fontSize: '1rem', fontWeight: 800, margin: 0 }}>INVALID TICKET</h3>
                      </div>
                    </div>

                    <p className="mb-3 text-xs text-slate-300" style={{ fontSize: '0.8rem', color: '#D1D5DB', marginBottom: '14px' }}>
                      {verificationError}
                    </p>

                    <button
                      onClick={handleClearVerification}
                      className="w-full rounded-lg border border-rose-500/40 bg-slate-900/80 py-2 text-xs font-bold text-white hover:bg-slate-800 transition-colors"
                      style={{ width: '100%', borderRadius: '6px', padding: '8px', fontSize: '0.8rem', border: '1px solid rgba(239,68,68,0.4)', backgroundColor: '#111726', color: '#FFFFFF', cursor: 'pointer' }}
                    >
                      Try Again
                    </button>
                  </div>
                )}

                {/* Below the scanner, so it never gets in the way of a queue */}
                <div style={{ marginTop: '20px' }}><CashOwed /></div>

                {/* QUICK RECENT BOOKINGS DIRECTORY FOR FAST GATE ENTRY */}
                <div className="mt-6 border-t border-slate-800/80 pt-4" style={{ marginTop: '24px', paddingTop: '16px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                  <div className="mb-3 flex items-center justify-between" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                    <div>
                      <h3 className="text-xs font-extrabold uppercase tracking-wider text-amber-400" style={{ fontSize: '0.75rem', fontWeight: 800, color: '#F59E0B', margin: 0, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                        📋 Today&apos;s Shows: Paid Tickets
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5" style={{ fontSize: '0.72rem', color: '#9CA3AF', margin: '2px 0 0 0' }}>
                        Tap a customer to open their ticket without typing
                      </p>
                    </div>
                    <button
                      onClick={() => refetchRecentBookings()}
                      className="rounded-full p-1.5 hover:bg-slate-800 transition-colors"
                      title="Refresh list"
                      style={{ padding: '6px', borderRadius: '50%', border: 'none', backgroundColor: 'transparent', cursor: 'pointer' }}
                    >
                      <RefreshCw className={fetchingRecentBookings ? 'animate-spin' : ''} style={{ width: '14px', height: '14px', color: '#F59E0B' }} />
                    </button>
                  </div>

                  {loadingRecentBookings ? (
                    <div className="py-4 text-center text-xs text-slate-400" style={{ padding: '16px', textAlign: 'center', fontSize: '0.78rem', color: '#9CA3AF' }}>
                      <RefreshCw className="mx-auto mb-1 h-4 w-4 animate-spin text-amber-400" style={{ width: '16px', height: '16px', margin: '0 auto 4px', color: '#F59E0B' }} />
                      Loading recent bookings list...
                    </div>
                  ) : recentBookingsFailed && recentBookings.length === 0 ? (
                    <div role="alert" style={{ padding: '12px', textAlign: 'center', fontSize: '0.78rem', color: '#FCD34D', backgroundColor: 'rgba(245,158,11,0.08)', borderRadius: '8px' }}>
                      Couldn&apos;t load the list. This doesn&apos;t mean there are no tickets.{' '}
                      <button onClick={() => refetchRecentBookings()} style={{ background: 'none', border: 'none', color: '#F59E0B', fontWeight: 700, textDecoration: 'underline', cursor: 'pointer' }}>Try again</button>
                    </div>
                  ) : recentBookings.length === 0 ? (
                    <div className="rounded-lg bg-slate-950/40 p-3 text-center text-xs text-slate-500" style={{ padding: '12px', textAlign: 'center', fontSize: '0.78rem', color: '#6B7280', backgroundColor: 'rgba(0,0,0,0.2)', borderRadius: '8px' }}>
                      No paid tickets for today&apos;s shows yet.
                    </div>
                  ) : (
                    <div className="space-y-2 max-h-64 overflow-y-auto pr-1" style={{ maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {recentBookings.map((b: any) => {
                        const tokenShort = b.qr_code_token ? (b.qr_code_token.split('_').pop() || b.qr_code_token.slice(-6)) : b.id.slice(-6);
                        return (
                          <div
                            key={b.id}
                            className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 hover:border-amber-400/50 transition-colors"
                            style={{ backgroundColor: '#090D16', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '10px', padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                          >
                            <div className="min-w-0 flex-1 pr-2" style={{ minWidth: 0, flex: 1, paddingRight: '8px' }}>
                              <div className="flex items-center gap-1.5" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span className="font-bold text-white text-xs truncate" style={{ fontWeight: 700, fontSize: '0.82rem', color: '#FFFFFF' }}>
                                  {b.customer_name || 'Customer'}
                                </span>
                                <span className="rounded bg-slate-800 px-1.5 py-0.2 font-mono text-[10px] text-amber-400 border border-amber-400/20" style={{ padding: '1px 5px', borderRadius: '4px', fontSize: '0.65rem', fontFamily: 'monospace', color: '#F59E0B', backgroundColor: 'rgba(245,158,11,0.1)' }}>
                                  #{tokenShort}
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-400 mt-0.5 flex flex-wrap gap-2" style={{ fontSize: '0.72rem', color: '#9CA3AF', marginTop: '2px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                <span>📱 {b.customer_phone || 'No phone'}</span>
                                <span>🎬 {b.show?.movie?.title || 'Movie'}</span>
                                <span>🕒 {b.show?.show_time ? formatTimeLabel(b.show.show_time) : ''}</span>
                                <span className="text-rose-400 font-medium">💺 {formatSeats(b) || 'No seats'}</span>
                              </div>
                            </div>

                            {b.admitted_seats > 0 && !b.checked_in_at ? (
                              <button
                                onClick={() => {
                                  const targetToken = b.qr_code_token || b.id;
                                  setTokenInput(targetToken);
                                  verifyTokenDirectly(targetToken);
                                }}
                                style={{ padding: '6px 12px', fontSize: '0.75rem', fontWeight: 700, borderRadius: '6px', backgroundColor: '#F59E0B', color: '#000000', cursor: 'pointer', border: 'none', flexShrink: 0 }}
                              >
                                {b.admitted_seats} of {b.booking_seats?.length} in
                              </button>
                            ) : b.checked_in_at ? (
                              <span
                                className="flex-shrink-0 text-[11px] font-bold"
                                style={{ flexShrink: 0, fontSize: '0.72rem', fontWeight: 700, color: '#10B981', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                              >
                                <CheckCircle2 style={{ width: '14px', height: '14px' }} />
                                In · {formatAdmittedAt(b.checked_in_at)}
                              </span>
                            ) : (
                              <button
                                onClick={() => {
                                  const targetToken = b.qr_code_token || b.id;
                                  setTokenInput(targetToken);
                                  verifyTokenDirectly(targetToken);
                                }}
                                className="rounded-lg bg-amber-400 hover:bg-amber-300 px-3 py-1.5 text-xs font-bold text-slate-950 transition-all flex-shrink-0 active:scale-95"
                                style={{ padding: '6px 12px', fontSize: '0.75rem', fontWeight: 700, borderRadius: '6px', backgroundColor: '#F59E0B', color: '#000000', cursor: 'pointer', border: 'none', flexShrink: 0 }}
                              >
                                Open
                              </button>
                            )}
                          </div>
                        );
                      })}
                      {recentBookingsData?.hasMore && (
                        <p style={{ fontSize: '0.72rem', color: '#9CA3AF', textAlign: 'center', margin: '4px 0 0' }}>
                          Showing the latest {recentBookings.length}. Search above to find any other ticket.
                        </p>
                      )}
                    </div>
                  )}
                </div>

              </div>
            </div>
          )}

        </div>
      </main>
      <Footer />
    </>
  );
}
