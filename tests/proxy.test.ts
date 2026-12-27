import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '../src/proxy';

const api = (path: string, origin: string | null) =>
  new NextRequest(`https://www.dhrubcineplex.in${path}`, {
    method: 'POST',
    headers: { host: 'www.dhrubcineplex.in', ...(origin ? { origin } : {}) },
  });

describe('API origin guard', () => {
  it('refuses a request from another site', async () => {
    expect((await proxy(api('/api/seats/lock', 'https://evil.example'))).status).toBe(403);
    expect((await proxy(api('/api/bookings/check-in', 'https://www.dhrubcineplex.in.evil.example'))).status).toBe(403);
  });

  it('refuses an origin that isn\'t a real address', async () => {
    expect((await proxy(api('/api/seats/lock', 'not a url'))).status).toBe(400);
  });

  it('allows the site itself, the mobile app, and requests with no origin', async () => {
    for (const origin of ['https://www.dhrubcineplex.in', 'capacitor://localhost', null]) {
      expect((await proxy(api('/api/seats/lock', origin))).status).toBe(200);
    }
  });

  it('lets Razorpay reach the webhook, which checks its own signature', async () => {
    expect((await proxy(api('/api/checkout/webhook', 'https://api.razorpay.com'))).status).toBe(200);
  });
});

// Supabase hands out a new refresh token each time and retires the old one. If a
// redirect drops the new one, the visitor is signed out everywhere.
describe('a session refreshed on the way to a page they may not open', () => {
  const role = { value: 'user' };
  const signedIn = { value: true };
  beforeEach(() => {
    signedIn.value = true;
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://project.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
    vi.doMock('@supabase/ssr', () => ({
      createServerClient: (_url: string, _key: string, { cookies }: any) => ({
        auth: {
          getUser: async () => {
            cookies.setAll([{ name: 'sb-project-auth-token', value: 'new-token', options: { path: '/' } }]);
            return { data: { user: signedIn.value ? { id: 'u1' } : null } };
          },
        },
        from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { role: role.value } }) }) }) }),
      }),
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('@supabase/ssr');
  });

  it('brings people back to the page they asked for after signing in', async () => {
    signedIn.value = false;
    for (const [path, back] of [['/counter', '%2Fcounter'], ['/admin/dashboard?tab=staff', '%2Fadmin%2Fdashboard%3Ftab%3Dstaff']]) {
      const res = await proxy(new NextRequest(`https://www.dhrubcineplex.in${path}`));
      expect(res.headers.get('location')).toBe(`https://www.dhrubcineplex.in/login?redirect=${back}`);
    }
  });

  it('keeps the new session on the redirect', async () => {
    for (const path of ['/admin', '/counter']) {
      const res = await proxy(new NextRequest(`https://www.dhrubcineplex.in${path}`, { headers: { cookie: 'sb-project-auth-token=old' } }));
      expect(res.headers.get('location')).toContain('/login?error=unauthorized');
      expect(res.cookies.get('sb-project-auth-token')?.value).toBe('new-token');
    }
  });
});
