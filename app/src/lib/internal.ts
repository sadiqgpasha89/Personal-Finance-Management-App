import { runDeletionMaintenance } from './deletion';
import { refreshRates } from './fx';
import { reconcileAll } from './connections';
import { all, Row } from './db';
import { Ctx, ctxForUser } from './auth';
import { runTool, toolDefs } from './chat/tools';
import { runAllDueGoalSchedules } from './goalsched';
import { syncStaleLinks } from './connections';
import { today } from './domain/dates';
import { verifyInbound } from './integrations/services';
import type { ServiceClaims } from '../../../packages/shared/src/svcauth';

/**
 * Service-to-service API (never exposed through the public gateway).
 *
 * This table is the permission matrix for core's internal surface and the ONLY place a route is defined: a path that is not listed is a 404 for everyone, and a listed route
 * runs only for the services named in `callers`. The token proves WHO is calling (each service signs with its own key); the table says what that caller may do.
 * `user: true` routes act for one end user, taken from the verified token and never from the body.
 */
interface Route { method: 'GET' | 'POST'; path: string; callers: readonly string[]; user: boolean; run: (claims: ServiceClaims, body: any, c: Ctx | null) => Response | Promise<Response> }
const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
export const INTERNAL_ROUTES: readonly Route[] = [
  { method: 'POST', path: '/internal/jobs/run-due', callers: ['scheduler'], user: false, run: async () => { const fx = await refreshRates(); const goals = runAllDueGoalSchedules(); const consent = await reconcileAll(); const links = await syncStaleLinks(); const deletion = await runDeletionMaintenance(); return json(200, { goals, links, consent, fx, deletion, at: new Date().toISOString() }); } },
  { method: 'GET', path: '/internal/tools', callers: ['assistant'], user: true, run: () => json(200, { tools: toolDefs() }) },
  { method: 'POST', path: '/internal/tools/run', callers: ['assistant'], user: true, run: (_cl, body, c) => { const r = runTool(c!, String(body.name ?? ''), body.input); return json(r.ok ? 200 : 400, r); } },
  { method: 'GET', path: '/internal/entities', callers: ['assistant'], user: true, run: (_cl, _b, c) => json(200, entities(c!)) },
];
/** The central authorization decision, exported so tests can drive it for every route. */
export function authorizeInternal(claims: ServiceClaims, r: Pick<Route, 'callers' | 'user'>): { ok: true } | { ok: false; status: number; code: string; message: string } {
  if (!r.callers.includes(claims.iss)) return { ok: false, status: 403, code: 'forbidden', message: 'This service may not call that route' };
  if (r.user && (claims.sub === undefined || claims.wid === undefined)) return { ok: false, status: 401, code: 'unauthorized', message: 'Token does not identify a user' };
  if (!r.user && (claims.sub !== undefined || claims.wid !== undefined)) return { ok: false, status: 403, code: 'forbidden', message: 'This route does not act for a user' };
  return { ok: true };
}
export async function handleInternal(req: Request, path: string): Promise<Response> {
  const claims = verifyInbound(req.headers.get('authorization')); if (!claims) return json(401, { code: 'unauthorized', message: 'Missing or invalid service token' });
  const route = INTERNAL_ROUTES.find((r) => r.method === req.method && r.path === path); if (!route) return json(404, { code: 'not_found', message: 'Not found' });
  const verdict = authorizeInternal(claims, route); if (!verdict.ok) return json(verdict.status, { code: verdict.code, message: verdict.message });
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const c = route.user ? ctxForUser(claims.sub!, claims.wid) : null; if (route.user && !c) return json(404, { code: 'not_found', message: 'Unknown user' });
  return route.run(claims, body, c);
}
function entities(c: Ctx) {
  const col = (sql: string, ...p: any[]) => all(sql, ...p).map((r: Row) => String(Object.values(r)[0]));
  return { today: today(), base: c.base, first_name: c.name.split(' ')[0], categories: col('SELECT name FROM categories WHERE workspace_id=?', c.wid),
    merchants: col(`SELECT merchant FROM transactions WHERE workspace_id=? AND merchant IS NOT NULL AND deleted_at IS NULL GROUP BY merchant ORDER BY COUNT(*) DESC LIMIT 200`, c.wid),
    accounts: col('SELECT name FROM accounts WHERE workspace_id=? AND is_archived=0', c.wid), cards: col('SELECT nickname FROM cards WHERE workspace_id=?', c.wid) };
}
