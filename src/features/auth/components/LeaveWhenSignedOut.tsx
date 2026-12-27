'use client';

import { useEffect } from 'react';
import { isMockMode } from '@/lib/config';
import { browserHasSession } from '@/lib/sessionCookie';

/**
 * For pages the server filled with someone's private details. If they signed out in
 * another tab, coming back to this one must not still show them, least of all on a
 * shared phone.
 */
export default function LeaveWhenSignedOut({ to }: { to: string }) {
  useEffect(() => {
    if (isMockMode) return;
    const check = () => {
      if (document.visibilityState === 'visible' && !browserHasSession()) window.location.replace(to);
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
    };
  }, [to]);
  return null;
}
