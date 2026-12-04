# Building on Substrat — agent instructions

This project is a **Substrat vertical**: a multi-tenant business app built on the
Substrat kernel and its engines. This file is the always-on constitution — the rules
that hold no matter what you touch. It is read by every AI tool (Claude Code, Cursor,
opencode); do not duplicate it into tool-specific config.

The full build flow — interview, coverage map, scaffold, run, checkpoints — is a
**playbook**, not always-on context. Invoke it when you start or extend a vertical:

- **Claude Code**: `/substrat`
- **Cursor / opencode**: the `new-vertical` command, or read [`.substrat/playbook.md`](.substrat/playbook.md)

Read the playbook before scaffolding. This file is what a session already mid-build
must never violate.

## The mental model

Three layers. You only own the third.

1. **Kernel — free, always.** Tenancy (one scope = one isolated database; there is no
   cross-tenant API), permissions (roles, grants, and a proof path for every decision),
   events + audit (every mutation emits a kernel-stamped event you cannot mislabel),
   migrations (journaled per module, applied lazily per scope).
2. **Engines — compose or feed.** Headless, own invariants that cannot be violated
   (state machines that can't skip states, append-only entries). You either **compose**
   an engine (import it; its in-scope functions run in *your* transaction) or **feed** it
   (emit a fat event; it consumes — no import). Engines never import each other. Read an
   engine's real surface from `node_modules/@substrat-run/engine-*/dist/index.d.ts` —
   never guess at it.
3. **Your vertical — everything a user touches.** Vocabulary, price list, extra fields,
   roles, screens. If your core noun isn't something an engine already owns, this is most
   of the app — a normal, supported outcome.

## Project layout

The linter and tests expect this shape. `manifest`/`migrations`/`module` are **module
code** (the rules below bind them); `seed`/`server` are **harness** (exempt).

```
spec/model.ts          defineEntities({…}) — what exists          ← module code
src/manifest.ts        moduleManifest.parse({…}) + PERM consts   ← module code
src/migrations.ts      the SqlMigration[]                         ← module code
src/module.ts          imports both; operations + registration    ← module code
src/seed.ts            host, tenants, roles, grants, seed world    ← harness
src/personas.ts        the dev cast: `sub` → the person             ← harness
src/server.ts          thin wrapper, one route per operation       ← harness
tools/emit-model.mts   emits model.json from spec/model.ts         ← build tool
model.json             the emitted artifact — checked in, never hand-edited
test/scenario.test.ts  the scenario — including the denials
test/model.test.ts     the registry vs. the migrated schema
```

## The rules (non-negotiable)

**Module code** = everything reachable from a `ModuleRegistration` (operations,
consumers). Rules 1–6 are enforced mechanically by `boundary-lint`, which numbers them
R1–R8 in its own order: the clock rule is a gate now rather than a review note, and **R7 is
one this list does not otherwise state — module code must not catch an engine error outside
`ctx.atomic`**. R8 (`no SELECT *`) binds engines, not verticals.

1. **Data access is `ctx.sql` only.** Never import `better-sqlite3`, an adapter,
   `node:*`, or `cloudflare:workers` in module code. That last one is not a style rule:
   it exports an ambient `env`, so a single import hands module code every binding and
   secret your worker declares — including its own `SCOPE` Durable Object namespace,
   which reaches *another scope's* data. `ctx.sql` is closed over one scope and cannot.
   Capabilities arrive on `ctx`; `DurableObject` is imported in harness code
   (`worker.ts`, `*-do.ts`), never here.
2. **No `fetch` / network in module code.** It would hold the scope's transaction open on
   a third party. The sanctioned path is a **connector**: emit a fat event, register a
   handler that runs outside the transaction. An integration is never impossible because
   of this rule — it has an answer.
3. **Never write `_substrat_*` tables.** Reads are fine (timelines are projections);
   writes forge the audit spine.
4. **Another module's tables are private.** Never `SELECT` from `workorder_*` etc. — use
   the engine's exported in-scope functions. This is the rule with no runtime equivalent:
   the shortcut *works* and silently welds you to an engine's private schema forever. Need
   extra data on an engine entity? Add **your own side table keyed by the engine's id** —
   never a column upstream.
5. **Time comes from `ctx.now()`.** Module code has no other clock — `new Date()` and
   `Date.now()` are banned exactly like `node:*`. It is the same instant for the whole
   operation, so your rows and the events announcing them agree about when. Store it as
   ISO text, never an epoch integer. Because the host injects the clock, a scenario can
   test elapsed time (`manualClock` from `@substrat-run/kernel`) instead of sleeping or
   shrinking the window to zero — the workaround that proves nothing.
6. **Every operation checks a permission first.** `assertAllowed(await ctx.check(PERM))`
   is the first line.
7. **Every mutation emits a fat event** — a consumer must never need a cross-module read.
8. **Never fork an engine.** Extend by composition. If you must fork, the engine drew its
   line wrong — that's design feedback, not a coding problem.
9. **IDs are `ulid()`. Money is strings** via `@substrat-run/contracts` helpers
   (`moneyOf`, `mulMoney`, `addDecimal`, `compareDecimal`) — never floats.
10. **Web-standard APIs always** — `globalThis.crypto`, `TextEncoder`, `URL`. Never
    hand-roll a hash to dodge an import ban.
11. **Parse, don't trust.** Zod at every boundary — but import `z` from
    `@substrat-run/contracts`, **never from `zod`**. Zod schemas don't compose across
    copies or majors; composing a contracts schema into one built from a separate `zod`
    fails at *runtime* (`expected a Zod schema`) with an error pointing nowhere near the
    cause.

## Declare every link edge

`entityRelations` in the manifest must declare every edge you traverse — both your own
(`bike → customer`) and the ones an engine makes on your behalf (`workorder → bike`). The
adapter **rejects** a `ctx.link` for an undeclared edge, so a missing one fails loudly.
This is also what lets a portal permission-walk reach the owner.

In this vertical they are **derived, not written**: `manifestEntities(strideEntities, …)`
builds `entityRelations` out of each entity's `parents` in [`spec/model.ts`](spec/model.ts),
so a local edge is stated once and a typo is a compile error instead of a permission edge
that silently never resolves. The three edges involving the ENGINE's work order
(`workorder → trainee`, `workorder → coach`, `session → workorder`) are declared in the
`relations` list beside it, because one end of each is a noun this module does not own —
both ends are still checked, against our entities plus `workorderEntities`.

## The model, and `model.json`

[`spec/model.ts`](spec/model.ts) declares **what exists**: every `train_*` table, its
columns, its keys, and the parent edges permission flows along. It is a second description
of rows [`src/migrations.ts`](src/migrations.ts) already creates, so `test/model.test.ts`
applies every migration to a real SQLite database and compares the two column by column —
in both directions, because a table a migration adds and the model never hears about is the
failure that would otherwise rot quietly.

`pnpm lint:model` emits it to **`model.json`**, which is checked in and re-emitted rather
than built, for the same reason the permission and migration checkpoints exist: a changed
table or a moved parent edge then appears in the pull-request diff. `substrat push` reads
that file off the disk and carries it in the deploy manifest — it is what the dashboard's
**Data → Model** tab renders, and `substrat model view .` draws the same page locally.
A vertical without one deploys perfectly well and records no model at all, which is exactly
what the first deployed versions of stride did.

`parents` is the PERMISSION graph, not the foreign keys. `exercise → trainee` is there
because performing an exercise earns it for ever; `set_result → session` is a foreign key
no grant ever walks, and is deliberately absent.

## The gates — run them, believe them

```sh
npm test                        # the scenario, including the denials
npx @substrat-run/boundary-lint # the layer rules (R1–R8)
npm run typecheck
pnpm lint:model --check         # model.json still matches spec/model.ts
npx substrat push --check       # the layer rules + the permission surface, no network
```

`push --check` is the gate the deploy runs, locally: it derives the permission registry and
prints the `digests.permission` that promotion compares. It belongs in CI. Note that `push`
has **no `--help`** — an unknown flag is still a push.

`boundary-lint` exits non-zero if it *couldn't do its job* (no module code found, no
engines resolvable) — a pass that checked nothing is worse than no linter. Never wave that
through; fix the setup until it can see your code.

A green scenario test does **not** mean the app works: the test calls operations directly
and never exercises `server.ts`, its routes, or the sign-in round trip. Before calling a
vertical done, boot the server and drive the real flow over HTTP as two personas — one who
should succeed and one who should be denied — and confirm the denial arrives as a denial
(not a generic error).

That is now a real sign-in rather than a header, so it actually proves something: `pnpm dev`
starts the dev issuer beside the API, and a persona is one `GET /api/auth/login` away. This
is exactly how the harness's error envelope was caught downgrading a 403 to a 400 — a bug
the old `x-principal` seam could not surface, because with it you were never signed out.

## Two human checkpoints — you may never self-approve

Present these and stop:

1. **Migration diff** — every new `SqlMigration`, verbatim. Migrations are append-only
   forever once shipped, so this is the last cheap moment to change your mind.
2. **Permission diff** — a table: key → description → which roles hold it → why. Walk the
   reviewer through it in their own vocabulary until they can answer *who can now see the
   money, and who can see other tenants' data?* A permission diff nobody understands is
   theater — it reproduces the exact failure Substrat exists to prevent.

---

# This vertical: `stride`

A multi-tenant training app for a gym / physio clinic. One model covers both:
a rehab exercise is just an exercise measured in seconds with a low target load,
and "3 × 12 at 4 kg" and "5 × 5 at 80 kg" are the same row. Full design and the
reasoning behind every choice: [`spec/concept.md`](spec/concept.md).

## Vocabulary

| Noun | Where it lives |
|---|---|
| **exercise** | `train_exercises` — `shared` (published gym-wide by an admin) or `private` (authored by a coach **or a trainee**; exactly one owner column is set) |
| **template** | `train_templates` + `train_template_items` — a reusable prescription |
| **program** | the ENGINE's work order. `planned → in_progress → completed → closed` |
| **prescription** | `train_program_items` — **snapshot** from a template at assignment, never a reference. `add-program-item` builds one directly (no template), while `planned` or `in_progress` |
| **session** / **set result** | `train_sessions` / `train_set_results` — append-only; a correction is a new row. A set logged by mistake is **voided** (`train_set_voids`, one row per set), never deleted |
| **adherence** | `train_program_summary` — prescribed vs performed, decimal strings only |
| **equipment** | `train_equipment` (vocabulary) · `train_exercise_equipment` (what it needs) · `train_account_equipment` (what a person has). No rows = bodyweight |
| **slot** | `train_program_slots` — `(weekday, time_of_day)`, several per programme. "I train Wednesdays at 11". Different question from an item's rhythm; keyed by the engine's id with **no foreign key** (rule 4) |
| **schedule** | `recur_days` `'1,3,5'` (ISO weekdays) **or** `recur_per_week`, never both, on template and program items |
| **quantity & unit** | a set's `reps` column is the count **in the exercise's own unit** (`reps` / `seconds` / `metres`). Rowing 5000 is 5000 metres — cardio needed no separate table, only a form that says what the field is |
| **cardio extras** | `duration_seconds` and `avg_hr`, optional on **every** set. A 5 km row is a distance *and* a duration; a 90-second plank at 140 bpm is the same shape |
| **load** | the WEIGHT BEING MOVED as one number — a bar plus its plates, a pair of dumbbells added together, a machine's pin. On a bodyweight movement it is the **added** weight only, never your body, and blank means bodyweight. Which of those it is differs per exercise, so every catalogue row says so in a `Load:` paragraph — the fourth, after `Watch for:`. It rides the same `description` column the how-to does (no second column, no migration), and `loadNoteOf` digs it back out for the set form and both planning forms. The single-leg glute bridge is why: the dumbbell goes across the hip crease of the working side, and nothing in the app said so |
| **prescription shape** | uniform (`target_sets × target_reps @ load` on the item) **or** explicit rows in `train_item_sets` when the sets differ. `target_sets` is kept in step with the list so adherence and the schedule stay right |
| **superset** | `group_key` on the item. Same key **and adjacent** = one superset; a key that reappears later is a second one |
| **onboarding** | `goal` + `days_per_week` on `train_trainees`. Prefills a schedule, never enforces one |
| **conversation** | `train_messages`, one thread per **(trainee, coach) pair** — no thread id, because two people have exactly one conversation. `message:read`/`message:post` are narrowed on the TRAINEE record and ride the sharing relationship |
| **sharing** | `train_sharing` — `none` / `assigned` / `from-now` / `all`. The table is the DECISION; kernel grants are the enforcement. If they disagree, the tuples win |
| **invitation** | `engine-invites`, composed. Hashed identifier, accept-required, non-enumerable. One org per scope, id = `ctx.scopeId` |
| **plan** | the UI word for a **template**: the reusable prescription, tied to nobody. A workout is one person's run of one. A member's plan is `private` until `share-template` flips it to `shared` (gym-wide); the owner columns stay, so it is still theirs to edit and withdraw. Rev 12 |
| **side** | `laterality` on the exercise (`bilateral` / `unilateral`) and `side` (`left` / `right` / NULL) on every prescribed and performed set. A unilateral set **must** name a side and a bilateral one must not; `sideFor` refuses both mistakes. `target_sets` is **per side** on a unilateral item, so adherence and "is the session over" double it (`prescribedSetsOf`). Sets are numbered per side |
| **baseline** | a programme of kind `assessment`, normally from the "Baseline — strength & symmetry" template: sixteen light sets covering the whole body, ten of them per side, all doable with dumbbells, a band and a mat. Offered as the **skippable third step of onboarding** (`BaselineStep`, dismissal remembered per device) and for ever from Progress. Not a table — it is the first point on every curve in `stride/progress` |
| **progress** | `stride/progress` — nothing stored. A **walk over sessions** (`result:read` per session) folded into one point per (exercise, side, session): best set, volume, pace. `symmetry` compares left and right from the latest session both were logged in, as a percentage in integer arithmetic |
| **quick log** | `train_quick_logs` — a diary line: food (`Yoghurt with muesli`) or an activity with a count (`Pull-up × 5`). Free text, so it prescribes nothing and **earns no exercise**. The list you repeat from is READ OFF the lines (`stride/quick-recents`: distinct labels, newest first, case-insensitive) — no catalogue table. Append-only; a mistake is a row in `train_quick_log_voids`, and every read of lines carries `QUICK_NOT_VOIDED`. Same keys as a measurement (narrowed `result:log`/`result:read` on the trainee record): no new permission. Card on Today, `quicklog.tsx` |
| **signup** | `train_signups` — a signed-in account with **no seat here** asking for a gym of its own. One row per account, keyed on SHA-256(issuer\|sub\|stride), never the email. Its state is read off the scope's intent journal (`provision-tenant`), never copied. Written only by the `signup` **system principal** (`signup:provision`, `holder: 'system'`); no person holds it. A newcomer gets a NEW tenant, never a seat in this one |
| **measurement** | `train_measurements` — weight, girths, grip, shoulder range of motion. Append-only, decimal strings, sided where a body is. Gated by `result:log` / `result:read` on the **trainee record**: no new keys |

**A description is paragraphs, and the shape is fixed**: the one-line summary a row shows,
the how-to, `Watch for:`, `Load:`. They are one TEXT column split on blank lines — there is
no second column and no migration behind any of it — and `ledeOf` is what a row renders.
`install-starter-library` never republishes a slug it already has, but it does **top up that
row's how-to**: re-running it calls `stride/describe-exercise` (admin, `library:publish`) for
a library row whose description is empty, or which the catalogue has since grown, exactly as
an admin would by hand — so an installed gym grows with the catalogue instead of keeping the
one line it was stocked with. The test it applies is that **nothing is lost**, and growth is
counted in WHOLE PARAGRAPHS (`growsFrom`): every stored paragraph must still be there,
identical and in order, with the new text carrying on after them. A bare prefix test looked
the same and was not — it could not tell a grown catalogue from a gym whose own shorter line
merely began like ours, and would have replaced words nobody kept a copy of. A gym's own
words, and anyone's private exercise, are left alone; `stride/describe-exercise` by hand is
the path for everything the installer declines to touch: a library row needs `library:publish`,
a private one is described by its owner alone — read off the owner COLUMN, never the
`exercise → trainee` walk, because earning an exercise makes that same edge. Guarded by test 36.

**Notation that is obvious once you know it is opaque until somebody says so.** A set pill
("1: 10 × 50"), RPE, avg HR — each carries a mint `?` that opens one plain sentence in
place (`Explain` / `.markbtn` in `screens.tsx`). The `?` never goes inside a `<label>`: a
button there takes its accessible name from the label that contains it, and computes to
nothing.

The default library a gym starts with is [`src/catalogue.ts`](src/catalogue.ts) — 31
equipment types, 71 exercises and five starter templates (two lifting blocks, the whole-body
baseline, a shoulder-rehab week and a running base week). The installer is idempotent by
slug and by name, and **tops up** a library template that already exists with any rows a
later revision added — so an installed gym grows with the catalogue, and a member's plan
of the same name is never touched. It is pure data, and it is
**module code**: `stride/install-starter-library` reads it, so a DEPLOYED gym can be
stocked too. It used to be harness only, read by `seed.ts` alone — which is exactly why
the first deployed instance came up with an empty catalogue and no templates: the only
thing that knew what a gym starts with was a file the worker cannot import.

The installer feeds it through the ordinary publish operations, exactly as an admin would
by hand, so every row is attributed to whoever pressed the button and every event is
emitted normally. It is `library:publish` (admin only), and **idempotent** by slug and by
name — a second press adds only what is missing. Deliberately NOT run at provisioning:
writing ~90 rows needs a principal to attribute them to, and provisioning has none.
`seed.ts` calls the same operation, so the scenario exercises it on every run.

## The cast

- **`admin`** — publishes the shared library; manages coaches and trainees; reads
  everything, *including every coach's private exercises* (node-level `exercise:read`).
  May also **enrol themselves** (`stride/train-myself`, gated on `trainee:manage`), because
  the person who runs a one-person gym is also the person who trains in it. Doing so gives
  them a trainee record and nothing else — no new grants, because an admin already holds
  `result:log`, `result:read` and the engine's lifecycle keys at node level.
- **`coach`** — authors their own exercises and templates; works only with the trainees
  assigned to them. Holds almost nothing gym-wide: their reach is one entity-narrowed
  grant on their **own coach record**.
- **`trainee`** — browses the shared catalogue, and **creates their own exercises,
  templates and programs**. Holds `library:author`, `workorder:create`, `workorder:report`
  and `workorder:complete` gym-wide — safe *only* because each is narrowed again (see
  below). Everything personal is entity-narrowed to their own trainee record.

## The five things you must not break

**1. The earned exercise.** In `logSetOp`, performing a set calls
`ctx.link(exercise → trainee)`. That edge IS the permission — "yours forever" is a kernel
walk, never a `WHERE` clause. `ctx.link` has no un-link in module code, so it is literally
permanent; retiring an exercise removes it from the catalogue and **not** from the library
of anyone who performed it. Guarded by tests 6 and 9.

**2. The guard.** `engine-workorder` checks `workorder:report` / `:assign` at NODE level.
Everyone holds those keys gym-wide because there is no narrower binding to hold — they are
safe *only* because `manifest.ts` declares `stride/program-in-reach` before every one of
those operations, and the predicate re-checks `result:log` against the program as an
entity. **Delete the guard and both coach isolation and trainee isolation silently become
fiction.** Guarded by tests 4 and 14.

**3. The second gate on `workorder:create`.** `assign-program` holds a node-level
`workorder:create` check *and then* a narrowed `result:log` check on the target trainee.
The first is a formality everyone passes; the second is the entire reason a trainee cannot
create a program for someone else. If you ever "simplify" that operation down to one
check, every trainee in the gym can write into every other trainee's training. Guarded by
test 14 — which pins the denial to `result:log` specifically, because pinning it to
`/permission denied/` would have stayed green.

**4. Equipment is advice, not a permission.** `stride/exercises` returns `canDo` and
`missing`; the *filtering* happens in the UI. Never make equipment hide a row server-side —
the kernel decides what may be read, a barbell decides what can be lifted, and putting a
second weaker access rule beside the real one is precisely the failure this framework
exists to prevent. Guarded by test 15.

Related, and the reason `equipment:manage` and `share:manage` are safe to hold gym-wide:
`stride/set-my-equipment` and `stride/set-sharing` **take no id saying whose**. If you
ever add one, it needs a narrowed check the same day.

**5. Sharing is grants, and a downgrade must revoke.** There is no `trainee → coach` edge —
it was deleted in rev 6 because it handed a coach a whole history for ever. `setSharingOp`
**revokes everything first, every time**, then grants for the chosen mode: the relationship
key on the trainee record, per-session grants for `from-now`, record-level grants for
`all`. Forgetting one revoke is a silent leak — the per-programme `workorder:read` minted
by `from-now` was exactly that bug, caught by test 15. Two keys, two jobs:
`workorder:read` = this programme exists and prescribes X; `result:read` = what was done.
`getProgramOp` gates on the first and WALKS sessions with the second.

Also: `ctx.grant` delegates and never elevates, so it re-checks that the caller holds the
permission on that entity. A person who just accepted an invitation holds nothing on their
own record — that is why `acceptInviteOp` uses `ctx.requestPlatform` and the harness's
`drainPlatformRequests` mints their role and first grants. Don't "simplify" it back to a
`ctx.grant`; it cannot work.

## Edges (declared in `manifest.ts`; the adapter rejects an undeclared `ctx.link`)

```
exercise ─┬─→ coach              authored by a coach
          └─→ trainee ──→ coach  authored by a trainee, OR earned by performing it
template ─┬─→ coach
          └─→ trainee ──→ coach
workorder ──→ trainee ──→ coach     (the engine links the first hop)
session  ───→ workorder ──→ trainee ──→ coach     depth 3; the evaluator's limit is 4
```

**Authoring and earning are the same edge on purpose** — so "mine" and "what I've done"
are one walk and one grant, and making an exercise also earns it.

Consequence worth knowing before you "fix" it: because `exercise → trainee → coach`
resolves, a coach can read an exercise their own trainee earned from **another** coach.
That is deliberate — inheriting a trainee means inheriting the exercises in their running
program, which would otherwise render as unresolvable ids.

## Role is a derived answer, and `admin` is asked first

There is no `role` column. You are a **coach** because a coach record carries your
principal and a **trainee** because a trainee record does — but you are an **admin**
because you hold `trainee:manage`, a key no coach and no trainee has.

That last one used to be the fall-through — you were an admin because you were nothing
else — which was true only while an admin could not enrol themselves. The moment they can,
the old order demoted the person who runs the gym to a trainee the instant they made
themselves a workout, and took the Trainees screen with it. So `whoamiOp` asks the key
first, and reports **`traineeId` beside `role`** rather than instead of it: staff can have
both, and `traineeId` is what says whose training is "mine". Guarded by tests 27 and 29.

## Two doors, and when each applies

Shared library rows are reached by a **node-level key** (`exercise:read-shared`,
`template:read-shared`); everything else by the **entity walk** (`exercise:read`,
`template:read`). `canReadExercise` / `canReadTemplate` accept either.
`addTemplateItemOp` deliberately asserts the **narrowed key only** — browsing a shared
template is not permission to edit it.

## The tab bar follows the person, not the schema

Three tabs for a trainee — **Today · Workouts · Me** — and four for staff —
**Today · Programmes · Trainees · Me**. Me is last, where a profile always is.

Two things are deliberately NOT tabs:

- **Exercises.** Browsing the catalogue is something you do while building a workout, so
  it is reached from one; what is *yours* is something you own, so it lives on Me
  (`MyLibrary`). The `#/exercises` route still exists and deep links still work — it is
  simply not a destination.
- **Chat.** A conversation belongs to the person it is with: `MyCoaches` on Me for a
  trainee, the roster row on Trainees for staff. Unread is a **notification** — a count on
  the tab that leads there — not a tab of its own.

`tabOf(route, role)` in `router.ts` is what maps a route to the tab it lights.

**On the desktop rail the signed-in person IS the Me item.** The rail already ends with
your avatar and name, so a Me tab above it is two doors to one screen in one strip of
chrome. `.tab-me` hides the tab at the 900px breakpoint only — it is still in the markup,
because the mobile bar needs it — and `.rail-user` is a `<button>` that navigates, lights
with `.on`, and carries the unread count that used to ride the tab.

**"My trainees" means the people who ENGAGED me**, not the people I happen to have written
something for. `traineesOp` therefore has three branches, and the one that is easy to miss
is `message:read` on the trainee record — the relationship. Without it a coach whose
trainee had just joined saw an empty roster with an unread message in it.

## Routes are DECLARED, never written

`src/model.ts` declares `http: { method, path }` for every operation.
`mountOperations` (from `@substrat-run/vertical-host`) derives the Hono table from
those declarations — sorting by path specificity, refusing two operations that would
dispatch identically, merging path params + query + body into the operation's input, and
mapping a thrown `PermissionDenied` to **403 rather than 500**.

**Do not hand-write a route.** Both runtimes mount the same declarations and differ only in
`resolveStub`. They used to be written twice — hand-rolled Hono in the harness, an
`/op/:operation` RPC endpoint in the worker — which is why the deployed vertical could not
serve the web app at all.

Two things to know when adding one:

- **`{var}` names an INPUT FIELD**, not a free variable. `/programs/{orderId}/start` binds
  the engine's `orderId`; naming it `{id}` would hand the operation a field it does not have.
- **Any operation whose input rides in the query OR the body must declare `input`.** With no
  path params and no declared input the mount invokes with no argument at all — the guard is
  `if (!op.input && params.length === 0) payload = undefined`, and it runs *after* the body is
  merged. So this bites POSTs hardest: a `POST /programs` with no `{param}` and no declared
  `input` silently discards its body and answers `400 expected object, received undefined`.
  The scenario suite cannot catch it — it calls operations directly and never crosses
  `server.ts`. Declaring the operation's own exported Zod schema is the fix; `model.ts`
  imports them from `module.ts` so the two cannot drift.

An engine declares no `http` and should not: it is entity-agnostic and does not own a URL
shape. The vertical binds the name (`workorder/start` → `/programs/{orderId}/start`), and
`knownOperations` turns a typo into a mount-time error instead of a 404 nobody hits.

## The look: ink & mint, and the cast

A gym notebook — dotted paper, thick ink outlines, hard sticker shadows, one accent. All of
it is tokens in `app/src/styles.css`; paper is the default and the chalkboard (dark) resolves
from the OS. Four things to know before you add a screen:

- **The mint is a FILL, never text.** `#7fd08a` on paper is about 1.7:1. `--accent` fills
  things and carries `--on-accent`; `--accent-ink` is the deep green that may be *set* as
  text (a ghost button, a back link). Reach for `color: var(--accent)` and you have written
  something nobody can read in the light theme.
- **The MOVEMENTS are `app/src/moves.tsx`** — 36 families, each drawn TWICE (where the rep
  starts, where it ends) with a mint arrow between. A pose says "a person with weights"; a
  pair says "the bar goes from here to here", which is what somebody meeting an exercise for
  the first time actually needs. `moveFor(name, unit)` picks one off the NAME, like
  `poseFor`, and RULES order is load bearing — `leg curl` must meet `legcurl` before `curl`.
  A list row shows frame `b` (`MoveTile`); the exercise screen shows both (`MovementFigures`).
  This is the one place a drawing carries something the reader came for, so each frame has a
  real caption under it and the drawings stay `aria-hidden` — the words say it, the picture
  illustrates it. Adding a family? Render them and LOOK: half the first pass read as
  scribbles, and a typechecked SVG is not a legible one.
- **The figures are `app/src/figures.tsx`** — one stick figure, fourteen poses, ink for the
  body and mint for the kit. They are **decoration, always `aria-hidden`**: a figure never
  carries a fact the text beside it does not say. `poseFor(name, unit)` picks a pose off the
  exercise's NAME, because that is the one thing every row carries (a scheduled item has no
  slug). A wrong guess costs nothing; an unknown exercise gets the curl.
- **Anything mint re-inks what stands on it.** On a mint surface the body must be dark in
  BOTH themes — chalk on mint is unreadable — so `.card.hero`, `.fig-tile` and friends set
  `--fig-ink` / `--fig-head` / `--fig-kit`. `.card.hero` goes further and re-points `--text`,
  `--muted` and `--ink` for everything inside it, which is why its children need no rules of
  their own. At most one hero per screen.
- **Feet land at 90% of a figure's size**, so it can STAND on things: `.topfig` on a card's
  top edge, `.hero-fig` on the hero's button, the runner on the session track. Use the
  ratio (`--s`), not a magic number, or the first size change leaves somebody hovering.

- **The app icon is a `FigureTile`, not a letterform.** `app/public/icon.svg` is the `run`
  pose on a mint field — one of the cast, at icon scale — and the browser-tab weight
  (`favicon.svg`) is the same figure drawn `mini`, because at 16px the eyes and the band
  are noise. Its colours are **frozen**: a pinned icon cannot follow the OS, so the body
  stays ink and the head and band stay paper-white, which is the mint-surface rule applied
  once and for ever. The PNGs beside it are derived — `icon.svg` carries the `rsvg-convert`
  lines that rebuild them, and editing a path here without editing `figures.tsx` makes the
  mark and the cast drift apart. Without this the pinned app was a browser-drawn **S**.

The week strip on Today is read off the **booked slots** — it is the plan for the week, not
a record of it, so a past day is never ticked. The runner on the session track is read off
the same `done`/`total` the session bar reports, so the two cannot disagree.

Directly under a screen's `<h1>`, never style with the `margin` shorthand: on desktop the
column is centred by `main > * { margin-left: auto; margin-right: auto }`, and a shorthand
zeroes it and strands the line in the gutter. Set `marginTop` / `marginBottom`.

## The URL is the state

Every screen is addressable — see `app/src/router.ts`. The **hash** holds the route
(`#/workouts/:id`, `#/chat/:trainee/:coach`, `#/exercises?q=&type=`). Filters `replaceState`,
navigation `pushState`; get that backwards and Back becomes "undo one character". Do not
reintroduce `useState` for what screen you are on.

There used to be a `?as=` parameter beside the hash holding the dev principal. It is gone
with the picker that fed it: identity lives in a session cookie in both runtimes, so who you
are is no longer something a URL can assert.

## Training alone is the default path

**Adding a workout lives on the workouts screen**, for both roles — one obvious place. It
used to be reachable only from the Me screen, which meant the answer to "how do I add a
workout?" was somewhere nobody had reason to look. `NewWorkout` adapts to the reader
rather than existing twice.

**Creating never starts.** Every path leaves the programme `planned` and opens it, because
a workout built from a template or from nothing is almost never right first time, and the
moment between creating it and training is exactly when you swap an exercise or take the
reps down. `ItemEditor` on the detail screen is what that moment is for: it rewrites a row
through `set-item-sets` (always an explicit list, which keeps `target_sets` honest) and
drops one through `remove-program-item`. Both are gated on the narrowed `result:log` for
that programme — the same key that guards adding an item — and neither is offered once the
block is `completed` or `closed`, because then the prescription is what adherence is
measured against. Guarded by test 30.

**A workout screen has two views, and a session is the first one.** While a session is on
— the device clock is running here, or the latest session is today's — `ProgramDetailScreen`
shows the SESSION, **full screen** (`.focus`, z 30: over the tab bar and rail, under the
countdown, the finish and the toast): a header of ✕ · progress bar · clock, **one exercise at
a time** with its logger, and Skip. Nothing else. The progress bar is the door to the
exercise list — tap it and the steps fold down, ticking as rows complete, each one a jump.
Pause, *Change the workout*, *Leave — keep the clock running* and *End the session now* live
behind the ✕ (Escape opens it). The overlay renders inside `<main>`, so it must undo the
desktop `main > *` cap or the rail shows either side of it. Logging the
set that completes a row lets go of the cursor, so the screen falls to the next unfinished
exercise; tapping a finished row to look at it must NOT bounce, which is why the advance is
keyed to a log (`advance` ref) and not to completion. Everything about managing the workout —
the schedule, finishing a block, adding exercises, the session history — is the other view,
behind *Change the workout* in the ✕ menu. They used to be one long page, which put a schedule editor in
front of someone who had just pressed start. A baseline (`assessment`) has no schedule at
all, and its end state is *Save it and see my numbers* → `complete-program` → Progress.

**Finishing is one-way, so it asks — and the way back is a copy.** The engine has no edge
out of `completed`, and adding one here would be forking it. `Finish this block` therefore
confirms in place first (it used to be one tap beside *Start today's session*, which is how a
standing rehab block got finished by accident), and a finished workout offers *Train it
again*: `stride/repeat-program` makes a new `planned` programme with the same rows, per-set
rows, supersets and slots, through the same `fillProgram` snapshot `assign-program` uses. It
gates on `workorder:read` on the source **and** the narrowed `result:log` on its trainee —
reading a programme is not permission to make its owner another one. The finished block
keeps its sessions and adherence. Guarded by test 38.

**Taking a set back is a void, not a delete.** The left arm's ten that were the right
arm's had no way out: the set was in the session, in the week's count and in the symmetry
percentage. `stride/void-set` writes a row to `train_set_voids` and touches the set itself
not at all — so both the logging and the taking back are in the audit spine, with a
principal and a timestamp on each. Every read of what was performed carries
`AND ${NOT_VOIDED}` (module.ts); **add a read of `train_set_results` without it and a set
somebody took back is back on their curve.** Two things it deliberately does not do: it does
not un-earn the exercise (`ctx.link` has no un-link, and the earning check therefore counts
voided sets too — do the movement once and it is yours), and it is refused once the
programme is `completed`, because by then what was performed is what adherence was computed
against. Set numbering re-flows over live sets only, so taking the last one back and logging
it again gives that number back; the pills render **by position**, so a hole in the middle
never hides the set at the end. Gated by `result:log` on the SESSION — the same key on the
same entity as logging it. Guarded by test 37.

**An exercise measured in seconds gets a clock.** A plank, a dead hang, a single-leg
balance: the hold is the number being logged, and the phone on the mat is the only thing in
the room that knows it. `SetLogger` shows a stopwatch above the fields for `unit: 'seconds'`
— Start / Stop, the prescribed hold beside it, accent-ink once it is passed and one
`navigator.vibrate` for someone not looking at the screen. It is device-local and transient
like the session clock, and for the same reason: **what is kept is the set**, which arrives
through `logSet` exactly as a typed one does. The running clock **writes the time field on
every tick** (the field is read-only until Stop), so tapping *Log set* mid-hold logs what
was actually held rather than the prescription — there is no state a forgotten Stop can
lose.

That field also needs its two directions to agree: `formatQuantity` writes `45s` under a
minute, which is right on a pill and unreadable to `parseClock`, so a prescribed 45-second
plank prefilled a box whose *Log set* was then silently disabled. **`clockValue` is what a
time INPUT is filled from** — always `m:ss` — and `parseClock` strips a stray unit rather
than answering `NaN`.

`Start training` on a planned workout is **two client calls** — `workorder/start`, then
`stride/begin` — and that is deliberate: the guard rides the first, and an in-scope shortcut
around it is still forbidden. One tap for the person, two requests on the wire.

**WHO IT IS FOR is a question only when there is more than one answer.** A gym of one
person — which every gym is on its first day — has exactly one: you. So the "for whom"
picker appears only when somebody else is actually in the roster, and `me.traineeId` (from
`whoami`) is what says whether "me" is even reachable. Showing it unconditionally to staff
is how the first deployed admin met an empty dropdown with their own name missing from it.

A coach is optional and the UI must not read as though one is missing. **A standing workout
is a programme that is never completed** — that is the normal case, not an unfinished one,
and `Finish this block` is an optional act that computes adherence. **Rotation is just
slots**: A on Mon/Fri, B on Wed. `assign-program` takes `slots` so setup is one call.
`workorder/start` stays a separate, deliberate call on the CLIENT — never folded into an
in-scope shortcut — because it is what carries the manifest guard. Trainees read "workout",
staff read "programme". Guarded by test 25.

## Two limits worth knowing before you "fix" them

- **Exercise slugs are unique per gym**, shared and private alike — you cannot author a
  private `back-squat` alongside the shared one. `insertExercise` turns the clash into a
  sentence rather than a raw SQLite error. Changing it means rethinking what a slug *is*.
- **Sharing a plan is a `visibility` flip, not a grant.** `share-template` moves a member's
  template between `private` and `shared`; the node-level `template:read-shared` everyone
  holds does the rest. The owner columns are never cleared, which is what keeps the author
  able to edit and withdraw it, and what lets `templatesOp` say *by Björn*. Library rows
  (no owner) are refused here — an admin publishes and retires those. Guarded by test 35.
- **Progress is read off the sessions, never off the trainee record.** A coach on
  `from-now` sees the curve from the day they were let in and nothing before, because
  `progressOp` walks sessions with `result:read`. Gating it on the trainee record instead
  would hand them the whole history. Measurements DO ride the trainee record — a decimal
  about a body has no session to hang from — so they arrive at sharing `all` and not before,
  and the UI says so rather than showing an empty chart. Guarded by tests 32 and 33.
- **`stride/begin` must never start a programme itself.** It opens or resumes today's
  session and nothing more. `workorder/start` carries the manifest guard, and an in-scope
  shortcut around it would be the hole the guard exists to close — a `planned` programme is
  refused with *start it first*. Guarded by test 24.
- **A cardio row has no load box**, which is right for a run and wrong for exactly one exercise: `sled-push`, whose plates ARE the load. Its `Load:` paragraph says to put the sled weight in the row note. Widening the set form to four fields for one row is a design decision, not a bug fix.
- **Search and type filters are client-side too**, same reason. A search that filtered
  server-side would be a second access path to keep honest.
- **The exercise screen filters client-side, on purpose.** Default is everything the kernel
  returned; Private / My kit / Equipment narrow it. Never move that into the operation —
  see rule 4.
- **The message keys ride the RELATIONSHIP, not the sharing mode.** They live in
  `RELATIONSHIP_KEYS`, so a coach on `assigned` can still talk to you — the conversation is
  not the training. Move them into `ALL_KEYS` and you silently make chat a premium of
  sharing everything. Guarded by test 26.
- **A coach keeps the programmes they wrote for you**, even at sharing `none` — that is the
  `workorder → coach` edge and `ctx.link` has no un-link. Say it plainly in any UI you add;
  do not imply a clean slate.
- **Schedule weeks are ISO weeks in UTC.** The kernel has no timezone per scope, so a late
  Sunday session near a date line can land in the neighbouring week. The real fix is
  storing the gym's timezone, not adjusting the arithmetic.
- **`allOrders` drains a page walk, and that is not the end state.** `listOrders` became
  `listOrders(ctx, page): Page<WorkOrder>` in engine-workorder 0.8 (#811). Five walks need
  the WHOLE set to be correct — the schedule has to see every programme before it can say
  what this week looks like, and `setSharingOp` has to revoke against every one of a
  trainee's programmes or the leak it closes reopens — so `allOrders` drains the pages
  explicitly. The three reads that feed a SCREEN (`my-programs`, `schedule`, `agenda`)
  should eventually page with `pageVisible` and hand the app a cursor; that changes the
  HTTP surface and the React app, so it is a design decision, not a version upgrade.
  One programme by id is `getWorkOrder(ctx, id)` — never a list you `.find` through.

## A gym of one's own: signing in with no seat is the front door

Signed in, verified, and a member of nothing used to be a dead end ("ask an admin for an
invitation"). Now the gate (`NewGymGate`, `app/src/newgym.tsx`) offers **Create my gym**, and the
platform's `provision-tenant` intent (Substrat 0.223, #3202) makes a **new tenant** with its own
hostname and sign-in client, and the owner seat **reserved for the requester's verified address**.
The same pattern as podcasts-signup; read its `spec/signup-design.md` for the platform contract.

- **The browser sends nothing.** `POST /api/signup` (`src/signup-routes.ts`, mounted by both
  runtimes) takes no input: account, address, issuer, app slug and the gym's first name all come
  from the session and the router. JSON + same-origin only. No verified address → 409, because an
  open seat is what this design rules out.
- **It runs as the `signup` system principal** (`SYSTEM_PRINCIPALS` in `modules.ts`, fixed id),
  which alone holds `signup-provisioner`. `onProvision` assigns it on every provision AND reconcile;
  a gym provisioned before this existed has no edge until its next reconcile, and the gate then
  shows the request's refusal instead of a gym. Locally `ensureSystemRoles` does the same on boot.
- **One gym per account.** A retry or a second tab answers the same request. After a `failed`
  one, *Try again* re-asks with the **same** tenant, scope and owner ids, which the platform takes
  as idempotent join keys — never a second gym.
- **The seat is claimed by address.** `seatOf` in `worker.ts` is `resolvePrincipal` **then**
  `claimOwnerByAddress`; drop the second half and the new owner is turned away from their own gym.
- **`FirstRun`** is what the new admin meets: one tap installs the starter library and enrols them
  (`train-myself`), then `Onboarding` and `BaselineStep`. Shown when an admin has no trainee record
  and an empty catalogue, and latched until they finish.
- **Before it works hosted:** `substrat.provisions` declares `t-5ra4yxscep/stride`; Substrat staff
  must grant the tenant-provisioner capability, and the install must sign in through an
  auth-server of its own tenant. Until then every request settles `failed` with the platform's reason.
- **Locally** `drainSignups` (in `seed.ts`) plays the platform: it provisions the gym with the
  seed's own `provisionGym` and links the persona whose address the seat was reserved for. Sign in
  as **Sam Lind** (`dev|stranger`, linked to nothing) to walk it. Guarded by `test/signup.test.ts`.

## Withings is harness code, and syncing is just logging as the person

`src/withings.ts` + the `/api/withings/*` routes in `worker.ts` pull weight and body fat from a
connected scale into `train_measurements`. It is NOT an operation and `module.ts` does not know it
exists: rule 2 keeps `fetch` out of module code, so the network half is harness, and the domain half
is `stride/log-measurement` called **as the signed-in person**. The kernel still decides (narrowed
`result:log` on their own record) and the audit spine still names them — a sync can write exactly
what that person could have typed, and the test pins the denial.

- **Everything Withings sends is kept, and a second provider has a place.** Each wearable row (and each
  device measurement) carries the provider's own record as `payload` JSON beside the columns we map from
  it, bounded at 20 000 characters and returned by `stride/wearable` / `stride/measurements` only with
  `payload: true`. The tables key on `(trainee, source, the provider's own id)` and `WEARABLE_SOURCES`
  already lists `garmin` and `apple-health`, so a new provider is an entry there plus a harness that speaks
  to it — no migration, no permission. Two providers that saw the same night are two rows, each naming its
  `source`; nothing here merges them. Measure kinds are one vocabulary (`MEASUREMENT_KINDS`), so a blood
  pressure is `systolic-bp` / `diastolic-bp` whoever took it; `DEVICE_ONLY_KINDS` keeps them out of the
  hand-entry form. Not stored: intraday series (minute-level heart rate, steps, sleep stages over time) and
  ECG/AFib, segmental body composition and electrodermal types — each needs its own shape.
- **`SYNC_COVERAGE` is how a sync learns it now asks for more.** A link below it re-reads its first window
  once, ignoring cursors, because a cursor says "nothing changed since" about data the old sync never
  fetched. Bump it whenever the sync starts requesting something new. A token refresh keeps cursors and
  coverage; it used to drop them.
- **Tokens are per trainee**, kept in the identity DO's scope config under `withings:<traineeId>`
  (no delete there, so a disconnected link is the empty string). The refresh token ROTATES: the new
  one is saved before the new access token is used, or a failed write strands the connection.
- **No migration, no new permission.** A reading is deduped on (kind, measured_at, value) against what
  `stride/measurements` already returns, and tagged `note: 'Withings'`. Append-only still holds: a
  revised reading is a new row.
- **The OAuth `state` is a nonce in an HttpOnly cookie**, checked at the callback together with a
  signed-in session. Nothing is stored server-side for it.
- **The app credentials are per-scope config, declared as `envSpec`** in package.json
  (`WITHINGS_CLIENT_ID`, `WITHINGS_CLIENT_SECRET`), so the dashboard's Settings → Environment renders the
  form and delivers the values through `/internal/configure` into the identity DO. A hosted vertical must
  NOT read these from worker env — that is shared by every install of the serving script — so
  `withingsAppOf` uses `resolveScopedEnvSpec` (delivered > env). Unset means the integration is absent
  (`configured: false`, the card hides).
- **A hosted vertical may only `fetch` the hosts in package.json `substrat.outbound`.** The platform's
  egress worker answers any other with a 403 (`outbound refused`) that reads like the provider saying no.
  Withings needs `wbsapi.withings.net` (the consent page is a browser redirect, never a server call). A
  test holds `WITHINGS_API` and the declaration together. Any new provider needs its host added the same day.
- Not in the local harness (`server.ts`): there is no identity DO there. Not a platform connector
  either — that would move the callback and the tokens to the hub and leave the operations alone.

## Per-instance config, and the session secret

`mountPlatformSurface`'s built-in `/internal/configure` answers **501 for the life of every
version** unless the vertical supplies `onConfigure` — "this vertical stores no per-instance
config". That is not a warning anywhere; it surfaces as an install failure
(*"cannot receive auth settings while running"*), and the running worker then reports
"authentication is not configured" forever, because the choice never reached it.

`src/config-do.ts` is the store. It is **harness, not module code**: config is not domain
data and must survive a scope-DO storage wipe, so it lives in its own DO — one per
**tenant**, rows keyed by scope, table `scope_config (scope_id, key, value)`. That shape
matches `IdentityDO` in `@substrat-run/vertical-auth` exactly, so it can be swapped for the
full identity DO later without migrating a row.

**Never add a `SESSION_SECRET` env var.** The platform delivers no such thing, and a worker
binding is shared by every install of this serving script — one tenant's cookie would
verify against another's. The secret is minted inside the config DO on first use, with Web
Crypto, and never leaves it.

**Parse the delivered `substrat:auth` leniently.** Absent or malformed means "nothing
delivered", never a throw: a bad delivery must look like an unconfigured instance the
dashboard can fix, not one locked out of its own login.

## Two runtimes, one module set

`src/modules.ts` holds `MODULES`, `ROLES`, `ENTITY_GRANTS` and the `definePermissions`
export. It imports engines and this vertical and **NO adapter** — the moment it reaches for
one, the other runtime cannot bundle.

- `src/seed.ts` + `src/server.ts` — the local harness, on SQLite. Not deployed.
- `src/worker.ts` — the deployed entry, on Durable Objects. **Never import `seed.ts` from
  it**: that drags `better-sqlite3` into a Worker bundle, which is how this was found.

A vertical declares only the stores it owns (`ScopeDO`/`SCOPE`). `CONTROL_PLANE` is the
platform's directory and is injected; declaring it is refused.

## Running it

```sh
pnpm dev          # dev issuer on :8879, API on :8871 (API_PORT), web on :5173 (WEB_PORT)
pnpm test         # the scenario, including every denial
pnpm typecheck    # both packages
pnpm lint:model   # re-emit model.json (--check to gate it)
npx @substrat-run/boundary-lint
```

The web app is `app/` — Vite + React, mobile-first. A denial surfaces as the **"Denied by
the kernel"** banner; that banner is a feature, not an error state.

The banner is a **toast in the lower right** (above the tab bar on a phone) and it leaves by
itself — 4s for a confirmation, 9s for a refusal or an error, because a refusal names a
permission and has to be READ. The clock stops while the pointer or focus is on it, tapping
still dismisses it, and it is announced (`alert` / `status`) since it no longer sits in the
reading order. Its timer depends on a **stable** `onDismiss`: hand it an inline arrow and
every re-render of the shell — the unread poll, a route change — quietly restarts the clock.

## One auth path, two issuers

There is **no dev-only auth branch**, and re-introducing one would undo the point.
`@substrat-run/dev-issuer` runs a real OpenID Connect provider on :8879 whose only shortcut
is that `/authorize` lists people instead of asking for a password. `src/server.ts` is an
ordinary relying party in front of it, running the SAME `oidcRpAuthProvider` that
`src/worker.ts` runs against the hosted issuer. Sign in locally and you are exercising the
deployment's login.

- **`src/personas.ts` is read twice**, and that is the point: the issuer renders it as the
  picker, and `linkDevIdentities` in `seed.ts` binds each `sub` to a principal. `sub` is the
  join, so the two cannot drift. Change the cast in one place.
- **The pool is `central`.** `devLogin.caller()` asks `listIdentityTenants`, which is only
  answerable on a central pool — one issuer serving both gyms, one Rutger.
- **The scope comes from the DIRECTORY, not a constant.** Sign in as Rutger and you get
  Sydpuls Gym, because that is where his login lives. The old harness pinned every persona
  to t1 so he could be turned away on screen; the isolation he demonstrated is proved
  against the kernel in tests 4 and 14, which call operations directly.
- **`changeOrigin` is off in `app/vite.config.ts`, deliberately.** The provider derives its
  redirect URI from the request's own origin, so rewriting Host would send the browser to
  :8871 after sign-in and strand it outside the app.
- **Switching person is a sign-out and a sign-in.** The issuer keeps no SSO cookie, so the
  picker appears on every `/authorize` and it costs one click — no logout dance.

**Both auth paths fail closed.** The harness refuses to **boot** without `STRIDE_DEV_AUTH=1`
(`pnpm dev` sets it) — a deployment guard, not an auth branch, because the issuer's signing
key is public by design and the session cookie uses a well-known default secret. The
worker's `authFor` throws unless the instance has real OIDC config. An unset variable means
"there is no authentication here", never "let them in".
