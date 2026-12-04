/**
 * Every sign-out in the app must end the ISSUER's session too.
 *
 * A bare `/api/auth/logout` clears only Stride's own cookie. The issuer's session stays, and
 * the next "Sign in" lets the same person straight back in without a prompt, so the sign-out
 * looks like it never happened and "use another account" can never work. `?federated` asks the
 * relying party to follow up with the issuer's `end_session_endpoint` (OIDC RP-Initiated Logout).
 *
 * The scenario suite never renders the app, so this reads the source: a new screen that adds a
 * sign-out link without the flag fails here instead of in somebody's browser.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const APP = join(ROOT, 'app', 'src');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** Every `/api/auth/logout…` URL the app links to, with where it is. */
function logoutLinks(): { where: string; url: string }[] {
  return sources(APP).flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, i) =>
        [...line.matchAll(/\/api\/auth\/logout[^"'`\s)]*/g)].map((m) => ({
          where: `${relative(ROOT, file)}:${i + 1}`,
          url: m[0],
        })),
      ),
  );
}

describe('sign-out', () => {
  it('the app has sign-out links (so the check below is not vacuous)', () => {
    expect(logoutLinks().length).toBeGreaterThan(0);
  });

  it('every sign-out link ends the issuer session too (?federated)', () => {
    const local = logoutLinks().filter(({ url }) => !new URL(url, 'https://x').searchParams.has('federated'));
    expect(local, 'these sign-outs leave the issuer session standing').toEqual([]);
  });
});
