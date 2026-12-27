import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { isSessionCookieName } from '@/lib/sessionCookie';

const isSupabaseConfigured = () =>
  !!process.env.NEXT_PUBLIC_SUPABASE_URL &&
  (!!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || !!process.env.SUPABASE_SERVICE_ROLE_KEY);

const hasSessionCookie = (req: NextRequest) => req.cookies.getAll().some(c => isSessionCookieName(c.name));

/**
 * A client whose session changes reach both the route handler (through the
 * forwarded request) and the browser (through the response). Without this, a
 * refresh made while rendering a page would use up the refresh token and throw
 * the new one away, signing the customer out moments later.
 */
async function sessionClient(req: NextRequest) {
  const { createServerClient } = await import('@supabase/ssr');
  let response = NextResponse.next({ request: req });
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return req.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => req.cookies.set(name, value));
          response = NextResponse.next({ request: req });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    }
  );
  return { supabase, response: () => response };
}

export async function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;
  const host = req.headers.get('host');
  const origin = req.headers.get('origin');

  // 1. CORS / CSRF Origin Guard for APIs
  if (path.startsWith('/api')) {
    // Webhook endpoint handles cross-origin POSTs from Razorpay.
    // Razorpay signature is verified cryptographically in the endpoint route, so we skip CORS for it.
    if (origin && !path.startsWith('/api/checkout/webhook')) {
      try {
        const originUrl = new URL(origin);
        const hostHeader = host || req.nextUrl.host;
        // Any site can call itself "localhost" from a dev box, so a localhost
        // Origin is only trusted outside production.
        const isLocalDevOrigin =
          process.env.NODE_ENV !== 'production' && originUrl.hostname === 'localhost';

        const isAllowed =
          originUrl.host === hostHeader ||
          isLocalDevOrigin ||
          originUrl.protocol === 'capacitor:';

        if (!isAllowed) {
          return new NextResponse(
            JSON.stringify({ error: 'Access Denied: CORS policy violation.' }),
            { status: 403, headers: { 'Content-Type': 'application/json' } }
          );
        }
      } catch {
        return new NextResponse(
          JSON.stringify({ error: 'Access Denied: Invalid request origin.' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }
  }

  // 2. Role-based Auth Route Guards (for /admin and /counter paths)
  if (path.startsWith('/admin') || path.startsWith('/counter')) {
    // Signing in brings them back here
    const signInAndReturn = `/login?redirect=${encodeURIComponent(path + req.nextUrl.search)}`;

    if (!isSupabaseConfigured()) {
      // A production build never trusts the browser-written mock cookie
      if (process.env.NODE_ENV === 'production') {
        return NextResponse.redirect(new URL('/login?error=unavailable', req.url));
      }

      // ── MOCK MODE SECURITY GUARD (local development only) ─────
      const mockSession = req.cookies.get('cinebook_mock_session');

      if (!mockSession) {
        return NextResponse.redirect(new URL(signInAndReturn, req.url));
      }

      try {
        const sessionObj = JSON.parse(mockSession.value);
        const role = sessionObj.role;

        if (path.startsWith('/admin') && role !== 'admin') {
          return NextResponse.redirect(new URL('/login?error=unauthorized', req.url));
        }

        if (path.startsWith('/counter') && !['admin', 'member'].includes(role)) {
          return NextResponse.redirect(new URL('/login?error=unauthorized', req.url));
        }
      } catch {
        return NextResponse.redirect(new URL(signInAndReturn, req.url));
      }
    } else {
      // ── LIVE MODE SECURITY GUARD ──────────────────────────────
      const { supabase, response } = await sessionClient(req);
      // Reading the user may have refreshed the session: the new one has to travel
      // with the redirect, because the old one no longer works
      const redirectTo = (target: string) => {
        const redirect = NextResponse.redirect(new URL(target, req.url));
        response().cookies.getAll().forEach(cookie => redirect.cookies.set(cookie));
        return redirect;
      };

      const { data: { user } } = await supabase.auth.getUser();

      if (!user) {
        return redirectTo(signInAndReturn);
      }

      const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
      const role = profile?.role || 'user';

      if (path.startsWith('/admin') && role !== 'admin') {
        return redirectTo('/login?error=unauthorized');
      }

      if (path.startsWith('/counter') && !['admin', 'member'].includes(role)) {
        return redirectTo('/login?error=unauthorized');
      }

      return response();
    }
    return NextResponse.next();
  }

  // 3. Everything else this runs on: keep a signed-in session fresh. getSession
  // only reads the cookie unless the token is about to expire, so this costs no
  // network call on most requests, and nothing at all for guests.
  if (isSupabaseConfigured() && hasSessionCookie(req)) {
    const { supabase, response } = await sessionClient(req);
    await supabase.auth.getSession();
    return response();
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/admin/:path*',
    '/counter/:path*',
    // Pages that read the signed-in user on the server
    '/account/:path*',
    '/booking/checkout',
    '/booking/confirmation/:path*',
    // Every API route except two read-only, high-volume GETs that need no
    // origin or role check: /api/seats/status (CDN-cached and polled by every
    // open seat map) and /api/health (uptime probes). Skipping them saves a
    // proxy invocation per poll. Everything else — cron included — stays covered.
    '/api/((?!seats/status(?:/|$)|health(?:/|$)).*)',
  ]
};
