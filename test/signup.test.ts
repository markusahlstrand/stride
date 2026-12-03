import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { manualClock, ulid, type ScopeStub } from '@substrat-run/kernel';
import { platformActorId, scopeId, tenantId } from '@substrat-run/contracts';
import { drainSignups, linkDevIdentities, MODULES, ROLES, seedStride, type StrideWorld } from '../src/seed.js';
import { SYSTEM_PRINCIPALS } from '../src/modules.js';
import { gymNameFor, identityKeyOf, mountSignup, type Newcomer, type SignupDeps } from '../src/signup-routes.js';
import type { SignupView, WhoAmI } from '../src/module.js';

// ============================================================================
// A GYM OF ONE'S OWN — a signed-in account with no seat here asks for a gym of its
// own, and gets one: a NEW tenant, never a seat in this one.
//
// What this pins:
//   - only the signup SYSTEM principal can ask, and no role a person holds carries the key;
//   - one request per account, however often it is retried, keyed on the account not the address;
//   - the browser cannot name an owner, a tenant or an address;
//   - the newcomer owns the new gym and still cannot read the one they arrived at.
// ============================================================================

const ISSUER = 'http://localhost:8879';
const SAM = { sub: 'dev|stranger', email: 'sam@example.test', name: 'Sam Lind' };

describe('signup: a gym of one’s own', () => {
  const clock = manualClock('2026-12-03T08:00:00.000Z');
  let dir: string;
  let host: SqliteScopeHost;
  let w: StrideWorld;
  let edge: ScopeStub;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'stride-signup-'));
    host = new SqliteScopeHost({ dir, clock: clock.read });
    MODULES.forEach((m) => host.registerModule(m));
    w = await seedStride(host, dir);
    // The dev server's boot: the central pool and the cast's links. Sam is in none of them.
    await linkDevIdentities(host, w);
    edge = await host.getScope(SYSTEM_PRINCIPALS.signup, w.t1, w.s1);
  });
  afterAll(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const request = async (sub = SAM.sub, email = SAM.email) =>
    edge.invoke<SignupView>('stride/request-gym', {
      identityKey: await identityKeyOf(ISSUER, sub),
      ownerEmail: email,
      name: gymNameFor(SAM.name),
      signInIssuer: ISSUER,
      vertical: 'stride',
    });

  it('is a system key: no role a person holds carries it, and every person is refused', async () => {
    const held = ROLES.filter((r) => r.permissions.includes('signup:provision' as never));
    expect(held.map((r) => [r.key, r.holder])).toEqual([['signup-provisioner', 'system']]);

    for (const who of [w.astrid, w.nina, w.vera, w.newcomer]) {
      const stub = await host.getScope(who, w.t1, w.s1);
      await expect(
        stub.invoke('stride/request-gym', {
          identityKey: await identityKeyOf(ISSUER, SAM.sub),
          ownerEmail: SAM.email,
          name: 'x',
          signInIssuer: null,
          vertical: 'stride',
        }),
      ).rejects.toThrow(/signup:provision/);
      await expect(
        stub.invoke('stride/gym-status', { identityKey: await identityKeyOf(ISSUER, SAM.sub) }),
      ).rejects.toThrow(/signup:provision/);
    }
  });

  it('records one request per account, however often it is retried', async () => {
    const key = await identityKeyOf(ISSUER, SAM.sub);
    expect(await edge.invoke<SignupView>('stride/gym-status', { identityKey: key })).toMatchObject({ state: 'none' });

    const first = await request();
    expect(first).toMatchObject({ state: 'pending', hostname: null, error: null });
    const again = await request();
    expect(again.id).toBe(first.id);

    const intents = (await host.listPlatformRequests(w.t1, w.s1)).filter(
      (r) => !('undecodable' in r) && r.kind === 'provision-tenant',
    );
    expect(intents).toHaveLength(1);
    const payload = (intents[0] as { payload: Record<string, any> }).payload;
    // The seat is reserved for the verified address, and the gym is entitled to every module it runs.
    expect(payload.instance).toMatchObject({ vertical: 'stride', ownerEmail: SAM.email, name: "Sam's gym", signIn: { issuer: ISSUER } });
    expect(payload.entitlements.map((e: { key: string }) => e.key).sort()).toEqual(['invites', 'stride', 'workorder']);
  });

  it('keys on the account, not the address: the same email from another account is another request', async () => {
    const other = await request('dev|someone-else', SAM.email);
    const mine = await edge.invoke<SignupView>('stride/gym-status', { identityKey: await identityKeyOf(ISSUER, SAM.sub) });
    expect(other.id).not.toBe(mine.id);
  });

  it('refuses an input that is not what the edge derives', async () => {
    await expect(
      edge.invoke('stride/request-gym', { identityKey: 'not-a-digest', ownerEmail: SAM.email, name: 'x', signInIssuer: null, vertical: 'stride' }),
    ).rejects.toThrow();
    await expect(
      edge.invoke('stride/request-gym', { identityKey: await identityKeyOf(ISSUER, 'dev|x'), ownerEmail: 'nope', name: 'x', signInIssuer: null, vertical: 'stride' }),
    ).rejects.toThrow();
  });

  it('makes a NEW gym the newcomer owns, and still no seat in the one they arrived at', async () => {
    await drainSignups(host, w);
    const view = await edge.invoke<SignupView>('stride/gym-status', { identityKey: await identityKeyOf(ISSUER, SAM.sub) });
    expect(view).toMatchObject({ state: 'ready', error: null });

    // Two gyms were asked for with Sam's address (the second by another account, above), and an
    // owner seat follows the VERIFIED ADDRESS, so Sam owns both — and neither is a seeded gym.
    const memberships = await host.admin.listIdentityMemberships(platformActorId.parse(ulid()), 'oidc:dev-issuer', SAM.sub);
    expect(memberships).toHaveLength(2);
    for (const m of memberships) {
      expect([w.t1, w.t2]).not.toContain(m.tenant.id);
      const mine = await host.getScope(m.principal, m.tenant.id, m.scope!.id);
      expect(await mine.invoke<WhoAmI>('stride/whoami')).toMatchObject({ role: 'admin', traineeId: null });
      // The new gym's own edge can take the next newcomer: the system role is assigned there too.
      const theirEdge = await host.getScope(SYSTEM_PRINCIPALS.signup, m.tenant.id, m.scope!.id);
      expect(await theirEdge.invoke<SignupView>('stride/gym-status', { identityKey: await identityKeyOf(ISSUER, 'dev|nobody') }))
        .toMatchObject({ state: 'none' });
    }
    const owner = memberships[0]!.principal;

    // The gym they arrived at: nothing.
    const there = await host.getScope(owner, w.t1, w.s1);
    // Nothing in it is visible to them, and nothing in it is theirs to write.
    expect(await there.invoke('stride/trainees')).toEqual([]);
    await expect(there.invoke('stride/create-trainee', { number: '99', name: 'Intruder' })).rejects.toThrow(/trainee:manage/);
  });

  it('after a failure, "try again" asks again for the SAME gym, never a second one', async () => {
    // No dev persona has this address, so the local platform refuses the gym.
    const key = await identityKeyOf(ISSUER, 'dev|ghost');
    const ask = () =>
      edge.invoke<SignupView>('stride/request-gym', {
        identityKey: key, ownerEmail: 'ghost@example.test', name: 'My gym', signInIssuer: ISSUER, vertical: 'stride',
      });
    const first = await ask();
    const pendingOf = async () =>
      (await host.listPlatformRequests(w.t1, w.s1)).filter(
        (r) => !('undecodable' in r) && r.kind === 'provision-tenant' && r.status === 'pending',
      ) as { payload: { instance: { ownerEmail: string; scopeId: string; owner: string }; tenant: { id: string } } }[];
    const before = (await pendingOf())[0]!.payload;
    await drainSignups(host, w);
    expect(await edge.invoke<SignupView>('stride/gym-status', { identityKey: key })).toMatchObject({ state: 'failed' });

    const retry = await ask();
    expect(retry).toMatchObject({ id: first.id, state: 'pending', error: null });
    const intents = (await host.listPlatformRequests(w.t1, w.s1)).filter(
      (r) => !('undecodable' in r) && r.kind === 'provision-tenant' && r.status === 'pending',
    ) as { payload: { instance: { ownerEmail: string; scopeId: string; owner: string }; tenant: { id: string } } }[];
    expect(intents).toHaveLength(1);
    expect(intents[0]!.payload.instance.ownerEmail).toBe('ghost@example.test');
    // The same tenant, scope and owner: the platform converges on the one gym.
    expect(intents[0]!.payload.tenant.id).toBe(before.tenant.id);
    expect(intents[0]!.payload.instance.scopeId).toBe(before.instance.scopeId);
    expect(intents[0]!.payload.instance.owner).toBe(before.instance.owner);
    // A second ask while it is pending is still the one request.
    await ask();
    expect(
      (await host.listPlatformRequests(w.t1, w.s1)).filter((r) => !('undecodable' in r) && r.kind === 'provision-tenant' && r.status === 'pending'),
    ).toHaveLength(1);
  });
});

describe('signup over HTTP: the edge derives everything', () => {
  const node = { tenantId: tenantId.parse('01JZST00000000000000000T01'), scopeId: scopeId.parse('01JZST00000000000000000S01') };
  const calls: unknown[] = [];
  const stub = {
    invoke: async (op: string, input: unknown) => {
      calls.push({ op, input });
      return { id: 'x', state: 'pending', hostname: null, error: null, requestedAt: null } satisfies SignupView;
    },
  } as unknown as ScopeStub;
  const app = new Hono();
  let who: Newcomer | null = null;
  const deps: SignupDeps = {
    newcomer: async () => who,
    scopeAsSignup: async () => stub,
    signInIssuer: async () => ISSUER,
    vertical: () => 'stride',
    destination: (_c, h) => (h ? `https://${h}/` : null),
  };
  mountSignup(app, deps);
  const post = (body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
    app.request('http://stride.test/api/signup', { method: 'POST', headers, body: JSON.stringify(body) });

  it('refuses a caller who is not a signed-in newcomer, and allocates nothing', async () => {
    who = null;
    expect((await post({})).status).toBe(401);
    expect((await app.request('http://stride.test/api/signup')).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('refuses a cross-site or non-JSON request', async () => {
    who = { node, issuer: ISSUER, sub: SAM.sub, verifiedEmail: SAM.email, name: SAM.name };
    expect((await post({}, { 'content-type': 'application/json', origin: 'https://evil.test' })).status).toBe(403);
    expect((await post({}, { 'content-type': 'text/plain' })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('refuses an account whose address nobody verified', async () => {
    who = { node, issuer: ISSUER, sub: SAM.sub, verifiedEmail: null, name: SAM.name };
    expect((await post({})).status).toBe(409);
    expect(calls).toHaveLength(0);
  });

  it('ignores whatever the body names: owner, tenant and address come from the session', async () => {
    who = { node, issuer: ISSUER, sub: SAM.sub, verifiedEmail: SAM.email, name: SAM.name };
    const res = await post({ ownerEmail: 'attacker@evil.test', owner: 'someone', tenant: 'x', identityKey: 'y' });
    expect(res.status).toBe(202);
    expect(calls).toEqual([
      {
        op: 'stride/request-gym',
        input: {
          identityKey: await identityKeyOf(ISSUER, SAM.sub),
          ownerEmail: SAM.email,
          name: "Sam's gym",
          signInIssuer: ISSUER,
          vertical: 'stride',
        },
      },
    ]);
  });
});
