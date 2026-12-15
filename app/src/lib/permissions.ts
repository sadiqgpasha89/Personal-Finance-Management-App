/**
 * The one place that says what each workspace role may do.
 *
 * Every API route names a permission class (`route(method, path, PERM, handler)`), and the dispatcher
 * checks it BEFORE the request body is read or any handler runs. There is no default: a route without a
 * valid class throws when the module loads, so a new route cannot ship permission-free.
 *
 * Roles check *what kind* of action; ownership checks (`owned(c, table, id)` and `workspace_id = c.wid`
 * in every query) check *whose data*. A permitted editor still only reaches records of the active workspace.
 */
export const ROLES = ['owner', 'editor', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMS = {
  /** No session needed (sign-up, sign-in, sign-out). */
  public: { roles: null, doc: 'No session required: register, login, logout.' },
  /** Reads of the active workspace by any member. Must not change workspace data. */
  read: { roles: ['owner', 'editor', 'viewer'], doc: 'Read workspace data and reports.' },
  /** POST routes that only compute an answer from the request (previews, parsers, what-if plans). Same roles as read; never persist. */
  compute: { roles: ['owner', 'editor', 'viewer'], doc: 'Stateless calculations and previews that store nothing.' },
  /** The signed-in user acting on their own account only (assistant chat history, deleting their own account). */
  self: { roles: ['owner', 'editor', 'viewer'], doc: 'A member acting on their own chat history or their own account; never on shared workspace data.' },
  /** The user\'s own profile and consent preferences. Read-only members may not change them. */
  profile: { roles: ['owner', 'editor'], doc: 'Own profile and privacy/consent preferences.' },
  /** Ledger, planning, imports, integrations, notifications, offers and exchange rates of the workspace. */
  write: { roles: ['owner', 'editor'], doc: 'Change workspace data: accounts, transactions, categories, budgets, rules, goals, bills, cards, UPI, imports, bank links, credit, notifications, offers, FX.' },
  /** Workspace-wide settings (name, base currency, month start, privacy mode, onboarding). */
  owner: { roles: ['owner'], doc: 'Workspace-wide settings.' },
} as const satisfies Record<string, { roles: readonly Role[] | null; doc: string }>;
export type Perm = keyof typeof PERMS;

export const isPerm = (p: unknown): p is Perm => typeof p === 'string' && Object.prototype.hasOwnProperty.call(PERMS, p);

/** True when `role` may use a route of class `perm`. Unknown roles and unknown classes are always denied. */
export function can(role: string | null | undefined, perm: Perm): boolean {
  if (!isPerm(perm)) return false;
  const roles = PERMS[perm].roles as readonly string[] | null;
  if (roles === null) return true;
  return typeof role === 'string' && roles.includes(role);
}

/** For the UI only: disables controls the server would refuse. The server remains the only security control. */
export const canClient = can;
