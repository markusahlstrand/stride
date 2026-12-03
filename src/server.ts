import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { Context } from 'hono';
import { PermissionDenied, ulid, type ScopeStub } from '@substrat-run/kernel';
import { platformActorId } from '@substrat-run/contracts';
import { mountOperations } from '@substrat-run/vertical-host';
import { devLogin } from '@substrat-run/dev-issuer';
import { knownOperations, operations } from './model.js';
import { DEV_PROVIDER } from './personas.js';
import {
  buildStrideHost,
  drainPlatformRequests,
  drainSignups,
  ensureSystemRoles,
  linkDevIdentities,
  seedStride,
  type StrideWorld,
} from './seed.js';
import { SYSTEM_PRINCIPALS } from './modules.js';
import { mountSignup, signupStateOf, type Newcomer, type SignupDeps } from './signup-routes.js';


// ============================================================================
// A deliberately THIN dev API. Each route authenticates, gets the scope, and
// invokes ONE operation. There is no business logic here: every rule lives in
// an operation, an engine, or the guard.
//
// AUTHENTICATION IS REAL, and that is the change worth understanding. There
// used to be an `x-principal` header here — a dev seam that let the caller name
// its own principal. It was a bad trade twice over: an impersonation bypass one
// environment variable away from being live, and a FORK in the auth path, so
// the login exercised all day was one no deployment ran and the real one was
// only ever tested in production. That is exactly how a broken sign-in reaches
// a deployed instance unnoticed.
//
// Now `@substrat-run/dev-issuer` runs a real OpenID Connect provider on :8879
// whose only shortcut is that `/authorize` shows a list of people instead of a
// password field, and this file is an ordinary relying party in front of it —
// running the SAME `oidcRpAuthProvider` that `src/worker.ts` runs against the
// hosted issuer. One auth path, two issuers. Point `OIDC_ISSUER` at Auth0 or
// Keycloak and nothing in this file changes.
// ============================================================================

/**
 * FAIL CLOSED, at the door rather than per request.
 *
 * The issuer's signing key is public by design (it is checked into a public
 * repo, so anyone can mint a token it validates) and the session cookie is
 * signed with a well-known default secret. Both are the right posture for a
 * process bound to localhost and the wrong one for anything else, so this
 * harness refuses to boot unless someone said out loud that it is a dev run.
 * `pnpm dev` and `pnpm server` set it; nothing else does.
 *
 * This is a DEPLOYMENT guard, not an auth branch — there is no code path here
 * that authenticates anyone differently. `src/worker.ts` is what deploys.
 */
if (process.env.STRIDE_DEV_AUTH !== '1') {
  console.error(
    'refusing to start: this is a dev harness with a public-key issuer and it will not\n' +
      'guess that you meant to run it. Set STRIDE_DEV_AUTH=1 (pnpm dev does) — and never\n' +
      'expose this process. src/worker.ts is the deployed entry point.',
  );
  process.exit(1);
}

// `.data` is the dev world you keep between runs. `STRIDE_DATA_DIR` points a
// second instance somewhere else — a throwaway world to drive the write paths
// against (the MCP proof does exactly that) without logging test sets into the
// one you have been training in all week.
const dataDir =
  process.env.STRIDE_DATA_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', '.data');
mkdirSync(dataDir, { recursive: true });

const host = buildStrideHost(dataDir);
const world: StrideWorld = await seedStride(host, dataDir);

// Bind each persona's `sub` to its principal. Runs on every boot, not just a
// fresh seed, so an existing `.data` dir picks up its identity links.
await linkDevIdentities(host, world);
// The system principals' roles, on every boot: the same idempotent assignment the worker's
// `onProvision` makes at every reconcile, so a `.data` seeded before a system role existed
// receives it without being reseeded.
await ensureSystemRoles(host, world.t1, world.s1);
await ensureSystemRoles(host, world.t2, world.s2);

/**
 * THE RELYING PARTY. `directory: host.admin` is the same identity directory the
 * platform writes into when it provisions a hosted instance — `caller()` asks
 * it which tenant this subject exists in and which principal they are there.
 *
 * Note what this means for the scope: it comes from the DIRECTORY, not from a
 * constant. Sign in as Rutger and you get Sydpuls Gym, because that is where his
 * login lives. The old harness pinned everyone to t1, which quietly made "which
 * gym am I in" a question the harness answered instead of the directory.
 */
const login = devLogin({
  directory: host.admin,
  actor: platformActorId.parse(ulid()),
  provider: DEV_PROVIDER,
});

async function stub(c: Context): Promise<ScopeStub> {
  const headers = c.req.raw.headers;

  // THE SAME TWO ANSWERS THE WORKER GIVES, and asked in the same order — this is
  // the deployed `principalOf` in miniature, so a client meets one contract.
  //
  // Nobody signed in is a 401: the request carried no identity, re-authenticating
  // is exactly what would fix it, and `mountMcp` turns this into the
  // `WWW-Authenticate` challenge that starts a client's authorization flow. It
  // used to be a `PermissionDenied` — a 403, which says "you may not" to someone
  // who was never asked who they are, and leaves an MCP client with nowhere to go.
  const subject = await login.subject(headers);
  if (!subject) throw new HTTPException(401, { message: 'not signed in' });

  // Signed in but not seated stays a 403: a real identity, genuinely refused.
  // Sending them back to the issuer would loop.
  const caller = await login.caller(headers);
  if (!caller) {
    throw new PermissionDenied(
      `signed in as ${subject.email ?? subject.sub}, but that account has no seat in this gym`,
    );
  }
  return host.getScope(caller.principal, caller.tenantId, caller.scopeId);
}

const app = new Hono();

/**
 * The PLATFORM SIDE, standing in for the control plane.
 *
 * An operation that needs a privileged act — assigning a role, minting a new
 * person's first grants — enqueues an intent with `ctx.requestPlatform` instead
 * of doing it, because module code holds no `HostAdmin` authority. Here that
 * drain runs after every request; hosted, the control plane does it. Draining
 * AFTER `next()` matters: the intent must have committed before we execute it.
 */
app.use('*', async (c, next) => {
  await next();
  try {
    await drainPlatformRequests(host, world.t1, world.s1);
    await drainSignups(host, world);
  } catch (err) {
    console.error('platform drain failed', err);
  }
});

app.onError((err, c) => {
  const message = err instanceof Error ? err.message : String(err);
  // A denial must arrive AS A DENIAL — never as a generic 500, and never as a
  // generic 400 either.
  //
  // `mountOperations` has ALREADY classified what the kernel names — a refused
  // permission, an input that failed to parse, a runtime fault — and re-thrown it
  // as an HTTPException carrying the right status. Honour that first. Matching on
  // the message alone silently downgraded "not signed in" from the 403 it was
  // classified as to a 400, which the app renders as "Rejected" instead of as a
  // denial. The patterns below stay for this harness's own domain vocabulary.
  if (err instanceof HTTPException) return c.json({ error: message }, err.status);
  if (err instanceof PermissionDenied) return c.json({ error: message }, 403);
  if (/permission denied/.test(message)) return c.json({ error: message }, 403);
  if (/invalid transition|immutable|already/.test(message)) return c.json({ error: message }, 409);
  if (/not found|unknown scope|unknown operation/.test(message)) return c.json({ error: message }, 404);
  return c.json({ error: message }, 400);
});

/**
 * Sign-in, callback, sign-out — the Authorization-Code + PKCE round trip. Not
 * one line of it is written here or in `src/worker.ts`: both hand the request to
 * the same provider, which is the entire point of moving the user picker out of
 * the vertical and into an issuer.
 *
 * The redirect URI is derived from the request's own origin, so the vite proxy
 * must NOT rewrite Host (`changeOrigin` is off in `app/vite.config.ts`) — with
 * it on, the browser is sent to the API port and walks out of the app.
 */
app.on(['GET', 'POST'], '/api/auth/*', (c) => login.handle(c.req.raw));

/**
 * WHO AM I — the app shell's first call, and the only route that answers while
 * signed out. Deliberately the SAME shape the worker's `/api/session` returns,
 * so the app has one contract rather than a dev one and a real one.
 *
 * `needsSetup` is always false locally: the seed already owns the gym. Signed in
 * but not seated is a real state here too — a subject the directory has no link
 * for gets the "not a member" gate, the same answer the hosted instance gives.
 */
app.get('/api/session', async (c) => {
  const headers = c.req.raw.headers;
  const subject = await login.subject(headers).catch(() => null);
  const caller = subject ? await login.caller(headers).catch(() => null) : null;
  const who = subject && !caller ? await newcomerOf(headers) : null;
  return c.json({
    signedIn: subject !== null,
    seated: caller !== null,
    needsSetup: false,
    principal: caller?.principal ?? null,
    email: subject?.email ?? null,
    name: subject?.name ?? null,
    signup: who ? await signupStateOf(c, signupDeps, who).catch(() => null) : null,
  });
});

/**
 * A signed-in person with no gym anywhere. Locally there is no hostname to say which gym
 * they arrived at, so the request is recorded in Nordkraft's scope — as though they had
 * opened its address — and they get no access to it. `drainSignups` in `seed.ts` makes the gym.
 */
async function newcomerOf(headers: Headers): Promise<Newcomer | null> {
  if (await login.caller(headers).catch(() => null)) return null;
  const subject = await login.subject(headers).catch(() => null);
  if (!subject) return null;
  return {
    node: { tenantId: world.t1, scopeId: world.s1 },
    issuer: login.issuer,
    sub: subject.sub,
    // The dev issuer verifies every persona's address; a hosted issuer is asked, in worker.ts.
    verifiedEmail: subject.email ?? null,
    name: subject.name ?? null,
  };
}

const signupDeps: SignupDeps = {
  newcomer: (c) => newcomerOf(c.req.raw.headers),
  scopeAsSignup: (_c, node) => host.getScope(SYSTEM_PRINCIPALS.signup, node.tenantId, node.scopeId),
  signInIssuer: async () => login.issuer,
  vertical: () => 'stride',
  // Locally every gym is served from this one app: once the login is linked to the new gym,
  // reloading the app lands in it.
  destination: () => '/',
};
mountSignup(app, signupDeps);

// THE REAL SURFACE, DERIVED. Not one route written here: `mountOperations` reads
// the `http` declarations in `src/model.ts` and builds the table. The deployed
// worker mounts the same declarations with a different `resolveStub`, so the two
// runtimes cannot drift — there is only one description to drift from.
/**
 * CORS for the MCP endpoint and its discovery document, mirroring `worker.ts`.
 *
 * Here for PARITY, and because it is the only place it can be tested: the web app
 * reaches this harness through Vite's proxy, so it is same-origin and never needed
 * a preflight. A remote MCP client is cross-origin in both runtimes, and without
 * this its browser refuses the POST before the server sees it — and, just as
 * fatally, hides `WWW-Authenticate` from the client so the 401 carries no
 * discoverable challenge.
 *
 * Wildcard origin is safe on exactly these two paths because they authenticate by
 * bearer and read no cookie. It must not spread to the rest of `/api/*`.
 */
const mcpCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: [
    'content-type',
    'authorization',
    'mcp-protocol-version',
    'mcp-session-id',
    'last-event-id',
  ],
  exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id', 'MCP-Protocol-Version'],
  maxAge: 86_400,
});
app.use('/api/mcp', mcpCors);
app.use('/.well-known/oauth-protected-resource', mcpCors);
app.use('/.well-known/oauth-protected-resource/*', mcpCors);

const mounted = mountOperations(app, operations, stub, {
  basePath: '/api',
  knownOperations,
  /**
   * Discovery locally too, pointing at the dev issuer — and that is the point.
   *
   * The deployed worker publishes the same document built from the same helper;
   * only the issuer differs, exactly as it does for sign-in. So an MCP client
   * pointed at `http://localhost:8871/api/mcp` runs the real discovery-then-OAuth
   * dance against a real OpenID Connect provider, and the path exercised all day
   * is the one a deployment runs. A harness that skipped this would leave the
   * deployed document untested until somebody's client met it.
   */
  mcp: {
    protectedResource: { authorizationServers: [login.issuer] },
  },
});
console.log(`${mounted.length} routes derived from the model`);

const PORT = Number(process.env.API_PORT ?? 8871);
serve({ fetch: app.fetch, port: PORT });
console.log(`Stride API on http://localhost:${PORT} — data in ${dataDir}`);
console.log(`Signing in against ${login.issuer} — pick a persona there, no password`);
