// Adding staff who already have a customer account: their password stays theirs,
// so the owner must be told the one they typed isn't used.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('server-only', () => ({}));

const auth = vi.hoisted(() => ({ createUser: vi.fn(), listUsers: vi.fn() }));
const db = vi.hoisted(() => ({ getProfile: vi.fn(), updateProfileRole: vi.fn(), logAudit: vi.fn(), onboardMember: vi.fn() }));

vi.mock('@/lib/db', () => ({ db }));
vi.mock('@/lib/requestAuth', () => ({ getRequestUser: async () => ({ id: 'owner', role: 'admin' }) }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: { admin: auth },
    from: () => ({ upsert: (row: any) => ({ select: () => ({ single: async () => ({ data: row, error: null }) }) }) }),
  }),
}));

import { POST } from '../src/app/api/admin/members/route';

const add = (overrides: Record<string, unknown> = {}) => POST(new NextRequest('http://localhost/api/admin/members', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ full_name: 'Typed Name', email: 'ravi@example.com', password: 'typed-by-owner', ...overrides }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://project.supabase.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service');
});
afterEach(() => vi.unstubAllEnvs());

describe('adding counter staff', () => {
  it('says when they already had an account, and uses their own name', async () => {
    auth.createUser.mockResolvedValue({ data: {}, error: { code: 'email_exists', message: 'already been registered', status: 422 } });
    auth.listUsers.mockResolvedValue({ data: { users: [{ id: 'ravi', email: 'ravi@example.com' }], nextPage: null }, error: null });
    db.getProfile.mockResolvedValue({ id: 'ravi', role: 'user', full_name: 'Ravi Kumar' });
    db.updateProfileRole.mockResolvedValue({ id: 'ravi', role: 'member', full_name: 'Ravi Kumar' });

    const body = await (await add()).json();
    expect(body.alreadyHadAccount).toBe(true);
    expect(body.member.full_name).toBe('Ravi Kumar');
    expect(db.logAudit.mock.calls[0][2].member_name).toBe('Ravi Kumar');
  });

  it('does not say so for a new account', async () => {
    auth.createUser.mockResolvedValue({ data: { user: { id: 'new' } }, error: null });
    const body = await (await add()).json();
    expect(body.alreadyHadAccount).toBe(false);
    expect(body.member.full_name).toBe('Typed Name');
  });

  it('refuses a password that is only spaces, and explains long fields in words', async () => {
    for (const [overrides, message] of [
      [{ password: ' '.repeat(12) }, /at least 10/],
      [{ password: 'x'.repeat(73) }, /at most 72/],
      [{ full_name: 'x'.repeat(101) }, /name is too long/],
      [{ phone: '1'.repeat(21) }, /phone number is too long/],
    ] as const) {
      const res = await add(overrides);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(message);
    }
    expect(auth.createUser).not.toHaveBeenCalled();
  });
});
