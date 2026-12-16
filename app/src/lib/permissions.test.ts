import { describe, it, expect, beforeAll, vi } from 'vitest';
process.env.LEDGERLY_DB = ':memory:';
// next/headers has no request in unit tests: a one-cookie jar stands in for the browser.
const jar = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (k: string) => (jar.has(k) ? { value: jar.get(k)! } : undefined), set: (k: string, v: string) => { jar.set(k, v); }, delete: (k: string) => { jar.delete(k); } }),
  headers: async () => new Headers({ 'user-agent': 'vitest' }),
}));
import { all, get, run } from './db';
import { createUser, startSession } from './auth';
import { handle, routeTable } from './api';
import { PERMS, ROLES, can, isPerm } from './permissions';
import { seedDemo } from './seed';

const concrete = (p: string) => p.replace(/:\w+/g, '1');
const send = async (method: string, path: string, body?: unknown) => {
  const url = 'http://localhost:3100/api' + path;
  const req = new Request(url, { method, headers: { 'content-type': 'application/json', host: 'localhost:3100' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  return handle(req, path.split('/').filter(Boolean));
};
const signInAs = async (uid: number) => { jar.clear(); await startSession(uid); };
/** Row counts of every table, so a refused request is proven to have changed nothing. */
const snapshot = () => Object.fromEntries(all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((t: any) => [t.name, JSON.stringify(all(`SELECT * FROM ${t.name}`))]));

let owner: number, editor: number, viewer: number, other: number; let wid: number, otherWid: number;
beforeAll(() => {
  const o = createUser('owner@example.test', 'Olive', 'correct-horse-9'); owner = o.uid; wid = o.wid;
  const make = (email: string, role: string) => { const u = createUser(email, role, 'correct-horse-9'); run('DELETE FROM memberships WHERE user_id=?', u.uid); run('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)', wid, u.uid, role); return u.uid; };
  editor = make('editor@example.test', 'editor'); viewer = make('viewer@example.test', 'viewer');
  const x = createUser('other@example.test', 'Other', 'correct-horse-9'); other = x.uid; otherWid = x.wid;
  seedDemo({ userId: owner, wid, email: 'owner@example.test', name: 'Olive', base: 'INR', startDay: 1, privacy: false, role: 'owner' });
});

describe('permission matrix', () => {
  it('documents exactly the three roles and a stated purpose for every class', () => {
    expect([...ROLES]).toEqual(['owner', 'editor', 'viewer']);
    for (const [k, v] of Object.entries(PERMS)) { expect(isPerm(k)).toBe(true); expect(v.doc.length, k).toBeGreaterThan(10); }
    expect(isPerm('anything')).toBe(false); expect(isPerm('__proto__')).toBe(false);
  });
  it('can(): owners and editors write, viewers only read, owners alone change workspace settings, unknown roles and classes are denied', () => {
    const t = (r: string, p: any) => can(r, p);
    expect([t('owner', 'write'), t('editor', 'write'), t('viewer', 'write')]).toEqual([true, true, false]);
    expect([t('owner', 'owner'), t('editor', 'owner'), t('viewer', 'owner')]).toEqual([true, false, false]);
    expect([t('owner', 'profile'), t('editor', 'profile'), t('viewer', 'profile')]).toEqual([true, true, false]);
    for (const r of ROLES) for (const p of ['read', 'compute', 'self'] as const) expect(can(r, p), `${r} ${p}`).toBe(true);
    expect(can('admin', 'read')).toBe(false); expect(can(undefined, 'read')).toBe(false); expect(can('owner', 'nope' as any)).toBe(false); expect(can('owner', '__proto__' as any)).toBe(false);
    expect(can(undefined, 'public')).toBe(true);
  });
  it('every registered route declares a valid permission, and every mutating route declares a non-public one except the auth entry points', () => {
    const table = routeTable(); expect(table.length).toBeGreaterThan(90);
    for (const r of table) expect(isPerm(r.perm), `${r.method} ${r.path}`).toBe(true);
    for (const r of table.filter((x) => x.method !== 'GET' && x.perm === 'public')) expect(['/auth/register', '/auth/login', '/auth/logout']).toContain(r.path);
    for (const r of table.filter((x) => x.method === 'GET')) expect(['read', 'public'], `${r.method} ${r.path}`).toContain(r.perm);   // a GET never claims to write
    expect(new Set(table.map((r) => r.method + ' ' + r.path)).size).toBe(table.length);   // no route is registered twice
  });
});

describe('every mutating route, as a viewer', () => {
  const mutating = () => routeTable().filter((r) => r.method !== 'GET' && r.perm !== 'public' && r.perm !== 'compute' && r.perm !== 'self');
  it('is refused with 403 and changes nothing (including owner-only and write routes)', async () => {
    await signInAs(viewer); const before = snapshot(); const refused: string[] = [];
    for (const r of mutating()) {
      const res = await send(r.method, concrete(r.path), {});
      if (res.status !== 403) refused.push(`${r.method} ${r.path} -> ${res.status}`);
    }
    expect(refused).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(mutating().length).toBeGreaterThan(60);
  });
  it('names the specific routes the issues called out', async () => {
    await signInAs(viewer);
    const must: [string, string][] = [['POST', '/categories'], ['PATCH', '/categories/1'], ['DELETE', '/categories/1'], ['PUT', '/profile'], ['PATCH', '/settings'], ['PUT', '/budgets'], ['DELETE', '/budgets/1'], ['POST', '/rules'], ['DELETE', '/rules/1'], ['POST', '/goals'], ['PATCH', '/goals/1'], ['DELETE', '/goals/1'], ['POST', '/goals/1/contribute'], ['POST', '/bills/pay'], ['POST', '/bills/unpay'], ['POST', '/notifications/read'], ['PUT', '/fx'], ['DELETE', '/fx/EUR'], ['PUT', '/offers/x/status'], ['POST', '/transactions/1/restore'], ['PUT', '/transactions/1/splits'], ['POST', '/import/commit'], ['POST', '/import/1/undo']];
    for (const [m, p] of must) expect((await send(m, p, {})).status, `${m} ${p}`).toBe(403);
  });
  it('the classes that viewers may use for POST/PUT/PATCH/DELETE are an explicit allow-list, so a write cannot be mislabelled as compute or self by accident', () => {
    const open = routeTable().filter((r) => r.method !== 'GET' && (r.perm === 'compute' || r.perm === 'self')).map((r) => `${r.perm} ${r.method} ${r.path}`).sort();
    expect(open).toEqual([
      'compute POST /debts/plan', 'compute POST /import/preview', 'compute POST /upi/link', 'compute POST /upi/parse',
      'self DELETE /chat/conversations', 'self DELETE /chat/conversations/:id', 'self PATCH /chat/conversations/:id', 'self POST /chat', 'self POST /me/delete',
    ]);
  });
  it('refuses a viewer before the body is read: malformed JSON is still a 403, not a 400', async () => {
    await signInAs(viewer);
    const res = await handle(new Request('http://localhost:3100/api/categories', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost:3100' }, body: '{not json' }), ['categories']);
    expect(res.status).toBe(403);
  });
});

describe('the other roles', () => {
  it('an owner and an editor are not refused by the matrix on write routes (they get validation or not-found errors instead)', async () => {
    for (const uid of [owner, editor]) {
      await signInAs(uid);
      for (const [m, p] of [['POST', '/categories'], ['PUT', '/budgets'], ['POST', '/rules'], ['POST', '/goals'], ['PUT', '/profile'], ['POST', '/notifications/read']] as const) expect((await send(m, p, {})).status, `${uid} ${m} ${p}`).not.toBe(403);
    }
  });
  it('exchange-rate overrides are owner-only: an editor is refused, an owner is not', async () => {
    await signInAs(editor); expect((await send('PUT', '/fx', { quote: 'EUR', rate: 0.9 })).status).toBe(403); expect((await send('DELETE', '/fx/EUR')).status).toBe(403);
    await signInAs(owner); expect((await send('PUT', '/fx', { quote: 'EUR', rate: 0.9 })).status).toBe(200);
  });
  it('workspace settings are owner-only: an editor is refused, an owner is not, and nothing changes on refusal', async () => {
    await signInAs(editor); const before = JSON.stringify(get('SELECT * FROM workspaces WHERE id=?', wid));
    expect((await send('PATCH', '/settings', { name: 'Hijacked' })).status).toBe(403); expect(JSON.stringify(get('SELECT * FROM workspaces WHERE id=?', wid))).toBe(before);
    await signInAs(owner); expect((await send('PATCH', '/settings', { name: 'Home' })).status).toBe(200); expect(get('SELECT name FROM workspaces WHERE id=?', wid)!.name).toBe('Home');
  });
  it('a viewer can still read, run stateless calculations, and use their own chat history and account routes', async () => {
    await signInAs(viewer);
    for (const p of ['/accounts', '/categories', '/transactions', '/budgets', '/goals', '/bills', '/fx', '/profile', '/activity', '/dashboard']) expect((await send('GET', p)).status, p).toBe(200);
    expect((await send('POST', '/debts/plan', { extra: 0 })).status).toBe(200);
    expect((await send('POST', '/upi/parse', { text: 'upi://pay?pa=a@b&pn=A&am=10' })).status).toBe(200);
    expect((await send('DELETE', '/chat/conversations')).status).not.toBe(403);
    const me: any = await (await send('GET', '/me')).json(); expect(me.role).toBe('viewer');
  });
  it('compute routes store nothing even when a viewer calls them', async () => {
    await signInAs(viewer); const before = snapshot();
    await send('POST', '/debts/plan', { extra: 100 }); await send('POST', '/upi/parse', { text: 'x@y' }); await send('POST', '/upi/link', { vpa: 'a@b', amount: 5 });
    const acct = get('SELECT id FROM accounts WHERE workspace_id=? LIMIT 1', wid)!.id; await send('POST', '/import/preview', { csv: 'date,amount,description\n2026-01-01,10,x', account_id: acct });
    expect(snapshot()).toEqual(before);
  });
});

describe('ownership is separate from role', () => {
  it('an editor of one workspace cannot reach another workspace\'s records, even by id', async () => {
    const aid = get('SELECT id FROM accounts WHERE workspace_id=? LIMIT 1', wid)!.id; const gid = get('SELECT id FROM goals WHERE workspace_id=? LIMIT 1', wid)!.id;
    await signInAs(other);   // owner of their own, empty workspace
    expect(otherWid).not.toBe(wid);
    const before = snapshot();
    for (const [m, p, b] of [['PATCH', `/accounts/${aid}`, { name: 'x' }], ['DELETE', `/accounts/${aid}`, {}], ['PATCH', `/goals/${gid}`, { name: 'x' }], ['DELETE', `/goals/${gid}`, {}], ['POST', `/goals/${gid}/contribute`, { amount: 100, account_id: aid }], ['DELETE', '/transactions/1', {}], ['PATCH', '/transactions/1', { notes: 'x' }], ['DELETE', '/rules/1', {}], ['DELETE', '/budgets/1', {}], ['DELETE', '/categories/1', {}]] as const) {
      const r = await send(m, p, b); expect([404, 400, 200], `${m} ${p} -> ${r.status}`).toContain(r.status);   // 200 only for idempotent deletes that match no row of this workspace; the snapshot below proves nothing changed
    }
    expect(snapshot()).toEqual(before);
    for (const p of [`/transactions/1`, `/cards/1/transactions`]) expect((await send('GET', p)).status).toBe(404);
  });
});

describe('unauthenticated', () => {
  it('every non-public route is 401 without a session, and unknown routes are 404', async () => {
    jar.clear();
    for (const r of routeTable().filter((x) => x.perm !== 'public')) expect((await send(r.method, concrete(r.path), {})).status, `${r.method} ${r.path}`).toBe(401);
    expect((await send('GET', '/nope')).status).toBe(404);   // a route that is not registered does not exist, for anyone
    expect((await send('GET', '/me')).status).toBe(200);
  });
});
