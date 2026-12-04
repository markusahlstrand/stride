import type { Context, Hono } from 'hono';
import type { ScopeId, TenantId } from '@substrat-run/contracts';
import type { ScopeStub } from '@substrat-run/kernel';
import type { SignupView } from './module.js';

// ============================================================================
// A GYM OF ONE'S OWN — the auth-shaped half. A signed-in account with no seat in
// this gym may ask for a gym of its own:
//
//   GET  /api/signup   where its request stands (none, pending, ready, failed)
//   POST /api/signup   ask for it — idempotent: a retry answers the same request
//
// Harness code, mounted by BOTH entrypoints. Nothing a browser sends reaches the
// operation: the account (issuer and subject), the address the new owner seat is
// reserved for, the sign-in issuer, the app's slug and the gym's first name all come
// from the verified session and the install. The operation runs as the `signup`
// system principal; no role a person holds can call it.
//
// It never touches this gym's data: an account with no seat here gets a gym of its
// own, never a seat in this one.
// ============================================================================

export interface SignupNode {
  tenantId: TenantId;
  scopeId: ScopeId;
}

/** A verified sign-in that this gym has no seat for. */
export interface Newcomer {
  node: SignupNode;
  /** The issuer that verified the sign-in, and its subject: the account. */
  issuer: string;
  sub: string;
  /** The address the issuer verified, or null. Without one the seat could not be reserved. */
  verifiedEmail: string | null;
  /** The person's name as the issuer gave it, or null. Only used to name the new gym. */
  name: string | null;
}

export interface SignupDeps {
  /** The verified account behind the request when it has no seat here; null otherwise. */
  newcomer: (c: Context) => Promise<Newcomer | null>;
  /** The scope as the `signup` system principal. */
  scopeAsSignup: (c: Context, node: SignupNode) => Promise<ScopeStub>;
  /** The issuer a new gym signs in with (this install's own), or null to configure it later. */
  signInIssuer: (c: Context, node: SignupNode) => Promise<string | null>;
  /** This app's registered slug, as the router names it. Null: signup is not available here. */
  vertical: (c: Context) => string | null;
  /** Where the browser goes once the gym is ready. */
  destination: (c: Context, hostname: string | null) => string | null;
}

export interface SignupState {
  state: 'none' | 'pending' | 'ready' | 'failed' | 'unavailable';
  destination: string | null;
  error: string | null;
}

const enc = new TextEncoder();

/** One account, one product: what the request is keyed on. Never the email, which two identities may share. */
export async function identityKeyOf(issuer: string, sub: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`${issuer}|${sub}|stride`)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** What a new gym is called until its admin renames it: the person's first name, if the issuer gave one. */
export function gymNameFor(name: string | null): string {
  const first = name?.trim().split(/\s+/)[0];
  return first ? `${first.slice(0, 60)}'s gym` : 'My gym';
}

function stateOf(c: Context, deps: SignupDeps, view: SignupView): SignupState {
  return {
    state: view.state,
    destination: view.state === 'ready' ? deps.destination(c, view.hostname) : null,
    error: view.error,
  };
}

/** Where this account's signup stands — what `/api/session` reports to a newcomer. */
export async function signupStateOf(c: Context, deps: SignupDeps, who: Newcomer): Promise<SignupState> {
  if (!deps.vertical(c)) return { state: 'unavailable', destination: null, error: null };
  const stub = await deps.scopeAsSignup(c, who.node);
  const view = await stub.invoke<SignupView>('stride/gym-status', {
    identityKey: await identityKeyOf(who.issuer, who.sub),
  });
  return stateOf(c, deps, view);
}

/** A mutation from this page, not a form on another site: JSON, and (when the browser says) the same origin. */
function sameOrigin(c: Context): boolean {
  if (!(c.req.header('content-type') ?? '').startsWith('application/json')) return false;
  const origin = c.req.header('origin');
  return origin === undefined || origin === new URL(c.req.url).origin;
}

export function mountSignup(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: Hono<any, any, any>,
  deps: SignupDeps,
): void {
  app.get('/api/signup', async (c) => {
    const who = await deps.newcomer(c);
    if (!who) return c.json({ error: 'only a signed-in account with no seat here can ask for a gym' }, 401);
    return c.json(await signupStateOf(c, deps, who), 200);
  });

  app.post('/api/signup', async (c) => {
    if (!sameOrigin(c)) return c.json({ error: 'a signup is a JSON request from this app' }, 403);
    const who = await deps.newcomer(c);
    if (!who) return c.json({ error: 'only a signed-in account with no seat here can ask for a gym' }, 401);
    const vertical = deps.vertical(c);
    if (!vertical) {
      return c.json({ state: 'unavailable', destination: null, error: 'a gym cannot be created from this address' }, 409);
    }
    if (!who.verifiedEmail) {
      return c.json(
        {
          state: 'failed',
          destination: null,
          error: 'your sign-in carries no verified email address, so a gym cannot be reserved for you',
        },
        409,
      );
    }
    const stub = await deps.scopeAsSignup(c, who.node);
    const view = await stub.invoke<SignupView>('stride/request-gym', {
      identityKey: await identityKeyOf(who.issuer, who.sub),
      ownerEmail: who.verifiedEmail,
      name: gymNameFor(who.name),
      signInIssuer: await deps.signInIssuer(c, who.node),
      vertical,
    });
    return c.json(stateOf(c, deps, view), 202);
  });
}
