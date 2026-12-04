import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, type AuthSession, type CastMember, type SignupState } from './api';
import { Figure } from './figures';
import { BaselineStep, Onboarding } from './screens';

type Run = (fn: () => Promise<unknown>, ok?: string) => Promise<boolean>;

// ============================================================================
// A GYM OF ONE'S OWN.
//
// Signed in, with no seat in this gym, used to be a dead end ("ask an admin for an
// invitation"). Now it is the front door: one tap asks the platform for a NEW gym
// — a tenant of their own, never a seat in this one — and they land in it as its
// admin. `FirstRun` is what that admin meets next: stock the library, enrol
// yourself, then the same two questions and the optional baseline every trainee gets.
//
// The request takes no input. Who is asking, the address the owner seat is reserved
// for and where the new gym lives all come from the session (`src/signup-routes.ts`).
// ============================================================================

/** How often to ask whether the gym is ready. The platform makes one in seconds. */
const POLL_MS = 2000;

/**
 * The gate for a signed-in account with no seat here. Reads the state the session
 * already carried, so a reload while the gym is being made shows "setting up", not
 * the button again.
 */
export function NewGymGate({ session }: { session: AuthSession }) {
  const [signup, setSignup] = useState<SignupState>(
    session.signup ?? { state: 'none', destination: null, error: null },
  );
  const [busy, setBusy] = useState(false);

  // Ready: go there. Locally the destination is this app, which now resolves the
  // login to the new gym; hosted it is the new gym's own address, where the normal
  // sign-in claims the seat reserved for this address.
  useEffect(() => {
    if (signup.state === 'ready' && signup.destination) window.location.assign(signup.destination);
  }, [signup.state, signup.destination]);

  useEffect(() => {
    if (signup.state !== 'pending') return;
    let live = true;
    const id = window.setInterval(() => {
      api
        .signupStatus()
        .then((s) => live && setSignup(s))
        .catch(() => {
          /* a missed poll is not a failure; the next one asks again */
        });
    }, POLL_MS);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [signup.state]);

  const create = useCallback(async () => {
    setBusy(true);
    try {
      setSignup(await api.requestGym());
    } catch (err) {
      const text = err instanceof ApiError || err instanceof Error ? err.message : String(err);
      setSignup({ state: 'failed', destination: null, error: text });
    } finally {
      setBusy(false);
    }
  }, []);

  const who = session.email ? ` as ${session.email}` : '';

  if (signup.state === 'unavailable') {
    return (
      <Shell
        pose="sit"
        title="Not a member here"
        body={`You are signed in${who}, but this account has no seat in this gym. Ask an admin for an invitation.`}
      />
    );
  }

  if (signup.state === 'pending' || signup.state === 'ready') {
    return (
      <Shell
        pose="run"
        title="Setting up your gym"
        body="A gym of your own, with you as its admin. This takes a few seconds — you will be taken there when it is ready."
      >
        <p className="mono" aria-live="polite">
          {signup.state === 'ready' ? 'Ready — opening it…' : 'Working…'}
        </p>
      </Shell>
    );
  }

  return (
    <Shell
      pose="wave"
      title="Start your own gym"
      body={`You are signed in${who}, but this account has no seat in this gym. Start one of your own — you will be its admin, and it is ready in seconds. If you meant to join this one, ask its admin for an invitation instead.`}
    >
      {signup.state === 'failed' && signup.error && (
        <p role="alert">Your gym could not be made: {signup.error}</p>
      )}
      <button className="primary" style={{ width: '100%' }} disabled={busy} onClick={create}>
        {busy ? 'Asking…' : signup.state === 'failed' ? 'Try again' : 'Create my gym'}
      </button>
    </Shell>
  );
}

function Shell({
  pose,
  title,
  body,
  children,
}: {
  pose: 'wave' | 'sit' | 'run';
  title: string;
  body: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="app">
      <main className="gate">
        <div className="wordmark">Stride</div>
        <div className={`${pose === 'sit' ? 'card' : 'card raised'} has-topfig`}>
          <Figure pose={pose} size={104} className="topfig" style={{ '--s': '104px' } as React.CSSProperties} />
          <h1>{title}</h1>
          <p>{body}</p>
          {children}
        </div>
        {/* A sign-out is a way back, not the thing to do — so it is not the primary. */}
        <a className="default" href="/api/auth/logout?federated">
          Sign out
        </a>
      </main>
    </div>
  );
}

/**
 * Is this a gym nobody has set up yet? Its admin has no trainee record and the
 * catalogue is empty — the state a signup leaves it in. An admin of an established
 * gym who simply never enrolled has a catalogue, so they never see this.
 */
export function useFreshGym(me: CastMember | null): boolean {
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (me?.role !== 'admin' || me.traineeId) {
      setFresh(false);
      return;
    }
    let live = true;
    api
      .exercises()
      .then((rows) => live && setFresh(rows.length === 0))
      .catch(() => live && setFresh(false));
    return () => {
      live = false;
    };
  }, [me?.key, me?.role, me?.traineeId]);
  return fresh;
}

/**
 * What the admin of a brand-new gym meets first. Three steps, each one an ordinary
 * operation attributed to them:
 *
 *   1. stock the library and enrol yourself — `install-starter-library`, `train-myself`;
 *   2. the two questions every trainee is asked — `Onboarding`, which moves on when saved;
 *   3. the optional baseline — `BaselineStep`, mounted only now so it reads the answers.
 *
 * `onReload` re-asks `whoami`, because enrolling is what gives them a `traineeId`.
 */
export function FirstRun({
  me,
  run,
  onReload,
  onOpen,
  onDone,
}: {
  me: CastMember;
  run: Run;
  onReload: () => void;
  onOpen: (id: string) => void;
  onDone: () => void;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(me.traineeId ? 2 : 1);
  const [busy, setBusy] = useState(false);

  const setUp = async () => {
    setBusy(true);
    const ok = await run(async () => {
      await api.installStarterLibrary();
      if (!me.traineeId) await api.trainMyself(me.name);
    }, 'Your gym is stocked, and you are in it');
    setBusy(false);
    if (ok) {
      onReload();
      setStep(2);
    }
  };

  return (
    <>
      <h1>Welcome to your gym</h1>
      {step === 1 && (
        // No inline margin: `.has-topfig` already leaves the figure room to stand above the card.
        <div className="card hero has-topfig">
          <Figure pose="wave" size={100} className="topfig" style={{ '--s': '100px' } as React.CSSProperties} />
          <div className="title">Let&apos;s set it up</div>
          <div className="sub">
            One tap stocks the library — common exercises, the equipment they need and five plans,
            including a baseline — and makes you a trainee here, so you can start training straight
            away. Everything is yours to edit or retire afterwards.
          </div>
          <div className="actions">
            <button className="primary wide" disabled={busy} onClick={setUp}>
              {busy ? 'Setting up…' : 'Set up my gym'}
            </button>
          </div>
        </div>
      )}
      {/* Answering IS the next step: saving moves on, so there is one button, not two. */}
      {step === 2 && me.traineeId && <Onboarding me={me} run={run} onSaved={() => setStep(3)} />}
      {step === 3 && (
        <>
          <BaselineStep me={me} run={run} onOpen={onOpen} />
          <div className="actions">
            <button className="default wide" onClick={onDone}>
              Go to today
            </button>
          </div>
        </>
      )}
      {step !== 1 && (
        <div className="sub" style={{ marginTop: 16 }}>
          Training with someone? Invite them from Me once you are in.
        </div>
      )}
    </>
  );
}
