import type { SqlMigration } from '@substrat-run/kernel';

// ============================================================================
// The vertical's OWN tables, prefixed `train_` so they can never collide with
// an engine's. Ids are TEXT (ULIDs), timestamps ISO-8601 TEXT, and every number
// that must be EXACT — load, volume, adherence — is TEXT holding a decimal
// string. Never a float: 3 × 0.1 kg must be 0.3 kg, not 0.30000000000000004.
//
// Migrations are append-only and ordered: once a version has shipped you add a
// new one, you never edit this one.
// ============================================================================

export const strideMigrations: SqlMigration[] = [
  {
    version: '0001-init',
    sql: `
      -- The staff member, as an ENTITY. It exists so a coach can hold an
      -- entity-narrowed grant on themselves: one grant on coach:<id> reaches
      -- their trainees, programs, sessions and sets through the parent walk.
      CREATE TABLE train_coaches (
        id           TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL UNIQUE,
        name         TEXT NOT NULL,
        created_at   TEXT NOT NULL
      );

      -- coach_id is the CURRENT coach, for display. Access is carried by the
      -- trainee → coach edge, which is append-only: reassigning a trainee adds
      -- the new coach without erasing the old one's reach. See spec/concept.md §3.
      CREATE TABLE train_trainees (
        id         TEXT PRIMARY KEY,
        number     TEXT NOT NULL UNIQUE,
        name       TEXT NOT NULL,
        contact    TEXT,
        coach_id   TEXT REFERENCES train_coaches(id),
        created_at TEXT NOT NULL
      );

      -- visibility 'shared'  → published by an admin, readable via the
      --                        node-level key exercise:read-shared.
      -- visibility 'private' → authored by a coach, readable only through the
      --                        exercise → coach edge, or the exercise → trainee
      --                        edge minted when someone performs it.
      CREATE TABLE train_exercises (
        id             TEXT PRIMARY KEY,
        slug           TEXT NOT NULL UNIQUE,
        name           TEXT NOT NULL,
        modality       TEXT NOT NULL,
        unit           TEXT NOT NULL,
        description    TEXT,
        visibility     TEXT NOT NULL,
        owner_coach_id TEXT REFERENCES train_coaches(id),
        active         INTEGER NOT NULL DEFAULT 1,
        created_by     TEXT NOT NULL,
        created_at     TEXT NOT NULL
      );

      CREATE TABLE train_templates (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        description    TEXT,
        visibility     TEXT NOT NULL,
        owner_coach_id TEXT REFERENCES train_coaches(id),
        created_by     TEXT NOT NULL,
        created_at     TEXT NOT NULL
      );

      CREATE TABLE train_template_items (
        id           TEXT PRIMARY KEY,
        template_id  TEXT NOT NULL REFERENCES train_templates(id),
        exercise_id  TEXT NOT NULL REFERENCES train_exercises(id),
        position     INTEGER NOT NULL,
        target_sets  INTEGER NOT NULL,
        target_reps  INTEGER NOT NULL,
        target_load  TEXT,
        notes        TEXT
      );

      -- The prescription, SNAPSHOT from a template at assignment. Editing the
      -- template afterwards must never rewrite a program already running: a
      -- physio's prescription in flight cannot change under the patient.
      -- program_id is the engine's work-order id.
      CREATE TABLE train_program_items (
        id           TEXT PRIMARY KEY,
        program_id   TEXT NOT NULL,
        exercise_id  TEXT NOT NULL REFERENCES train_exercises(id),
        position     INTEGER NOT NULL,
        target_sets  INTEGER NOT NULL,
        target_reps  INTEGER NOT NULL,
        target_load  TEXT,
        notes        TEXT
      );

      CREATE TABLE train_sessions (
        id           TEXT PRIMARY KEY,
        program_id   TEXT NOT NULL,
        trainee_id   TEXT NOT NULL REFERENCES train_trainees(id),
        performed_at TEXT NOT NULL,
        note         TEXT,
        logged_by    TEXT NOT NULL,
        created_at   TEXT NOT NULL
      );

      -- Append-only: what was actually performed. Nothing updates or deletes a
      -- row here; a correction is a new row.
      CREATE TABLE train_set_results (
        id              TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL REFERENCES train_sessions(id),
        program_item_id TEXT NOT NULL REFERENCES train_program_items(id),
        exercise_id     TEXT NOT NULL REFERENCES train_exercises(id),
        set_no          INTEGER NOT NULL,
        reps            INTEGER NOT NULL,
        load            TEXT,
        rpe             TEXT,
        logged_by       TEXT NOT NULL,
        logged_at       TEXT NOT NULL
      );

      CREATE TABLE train_program_summary (
        program_id      TEXT PRIMARY KEY,
        prescribed_sets INTEGER NOT NULL,
        performed_sets  INTEGER NOT NULL,
        total_reps      INTEGER NOT NULL,
        total_volume    TEXT NOT NULL,
        adherence_pct   TEXT NOT NULL,
        computed_at     TEXT NOT NULL
      );

      CREATE INDEX train_program_items_program ON train_program_items(program_id, position);
      CREATE INDEX train_sessions_program      ON train_sessions(program_id);
      CREATE INDEX train_set_results_session   ON train_set_results(session_id);
      CREATE INDEX train_template_items_tpl    ON train_template_items(template_id, position);
    `,
  },
  {
    version: '0002-self-serve',
    sql: `
      -- Everyone may create their own exercises, templates and programs, so a
      -- trainee can now be an AUTHOR and not only a subject. Two consequences:
      --
      --   1. an operation must be able to resolve principal → trainee record,
      --      which until now only the grant tuples knew. Hence principal_id.
      --   2. ownership can no longer be "which coach", so each ownable table
      --      gains a trainee owner alongside the coach one. Exactly one of the
      --      two is set on a private row; both are NULL on a shared one.
      --
      -- Additive only. 0001-init has shipped and is never edited.
      ALTER TABLE train_trainees  ADD COLUMN principal_id     TEXT;
      ALTER TABLE train_exercises ADD COLUMN owner_trainee_id TEXT REFERENCES train_trainees(id);
      ALTER TABLE train_templates ADD COLUMN owner_trainee_id TEXT REFERENCES train_trainees(id);

      -- A partial-by-nature unique index: SQLite treats NULLs as distinct, so
      -- trainees seeded before this migration (no principal) do not collide.
      CREATE UNIQUE INDEX train_trainees_principal ON train_trainees(principal_id);
    `,
  },
  {
    version: '0003-equipment-and-schedule',
    sql: `
      -- EQUIPMENT ---------------------------------------------------------
      -- A small controlled vocabulary rather than free text, so "kettlebell"
      -- and "Kettlebell" can never be two different things and an availability
      -- check stays a set intersection.
      CREATE TABLE train_equipment (
        slug       TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        category   TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- What an exercise NEEDS. No rows at all means bodyweight — nothing to
      -- own, so everyone can always do it.
      CREATE TABLE train_exercise_equipment (
        exercise_id    TEXT NOT NULL REFERENCES train_exercises(id),
        equipment_slug TEXT NOT NULL REFERENCES train_equipment(slug),
        PRIMARY KEY (exercise_id, equipment_slug)
      );

      -- What a PERSON has. owner_type is 'coach' or 'trainee' and owner_id is
      -- that record's id — the same pair the permission walk already uses, so
      -- "my equipment" needs no new grant: an operation only ever writes the
      -- row for whoever is asking.
      CREATE TABLE train_account_equipment (
        owner_type     TEXT NOT NULL,
        owner_id       TEXT NOT NULL,
        equipment_slug TEXT NOT NULL REFERENCES train_equipment(slug),
        PRIMARY KEY (owner_type, owner_id, equipment_slug)
      );

      -- RECURRENCE --------------------------------------------------------
      -- Exactly one of the two is set, or neither for "no schedule":
      --   recur_days     '1,3,5'  ISO weekdays, 1 = Monday … 7 = Sunday
      --   recur_per_week 5        a count, when the days are the patient's choice
      -- Physio says "five times a week"; a lifting program says "Mon/Wed/Fri".
      -- Both are real, and collapsing them into one column would lose which was
      -- meant.
      ALTER TABLE train_template_items ADD COLUMN recur_days     TEXT;
      ALTER TABLE train_template_items ADD COLUMN recur_per_week INTEGER;
      ALTER TABLE train_program_items  ADD COLUMN recur_days     TEXT;
      ALTER TABLE train_program_items  ADD COLUMN recur_per_week INTEGER;

      CREATE INDEX train_account_equipment_owner ON train_account_equipment(owner_type, owner_id);
    `,
  },
  {
    version: '0004-sharing',
    sql: `
      -- WHAT A TRAINEE SHARES, AND WITH WHOM.
      --
      -- This table is the trainee's DECISION, not the enforcement. Enforcement is
      -- kernel grants minted by ctx.grant when the decision is made and withdrawn
      -- by ctx.revoke when it changes. If this table and the tuples ever disagree,
      -- the tuples win — they are what the permission evaluator reads.
      --
      --   'assigned'  the coach sees only the programs THEY assigned. Carried by
      --               the workorder -> coach edge, minted at assignment. No grant.
      --   'from-now'  plus every session logged from the moment this was chosen.
      --               One grant per session as it is created; older sessions keep
      --               no grant and stay invisible.
      --   'all'       everything, past and future, via grants on the trainee record.
      CREATE TABLE train_sharing (
        trainee_id TEXT NOT NULL REFERENCES train_trainees(id),
        coach_id   TEXT NOT NULL REFERENCES train_coaches(id),
        mode       TEXT NOT NULL,
        since      TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (trainee_id, coach_id)
      );

      CREATE INDEX train_sharing_coach ON train_sharing(coach_id);
    `,
  },
  {
    version: '0005-sets-supersets-onboarding',
    sql: `
      -- SUPERSETS -----------------------------------------------------------
      -- Items sharing a group_key are performed back to back: A1, A2, A3 then
      -- rest. A NULL group_key is a plain exercise on its own, which is what
      -- every row written before this migration is.
      ALTER TABLE train_template_items ADD COLUMN group_key TEXT;
      ALTER TABLE train_program_items  ADD COLUMN group_key TEXT;

      -- PER-SET TARGETS -----------------------------------------------------
      -- The uniform case stays on the item (3 x 5 @ 60). This table is for when
      -- the sets DIFFER — a ramp of 10@60, 8@70, 6@80, or a rehab ladder. When
      -- an item has rows here they are the prescription and target_sets is
      -- their count; when it has none, the item's own three columns are.
      --
      -- item_id points at a template item or a programme item; ULIDs are unique
      -- across both, and item_kind keeps a reader from having to know that.
      CREATE TABLE train_item_sets (
        id          TEXT PRIMARY KEY,
        item_id     TEXT NOT NULL,
        item_kind   TEXT NOT NULL,
        set_no      INTEGER NOT NULL,
        target_reps INTEGER NOT NULL,
        target_load TEXT,
        note        TEXT
      );

      -- ONBOARDING ----------------------------------------------------------
      -- What this person is training FOR, and how often they intend to. Both
      -- are the trainee's own answers, used to prefill a schedule rather than to
      -- enforce anything.
      ALTER TABLE train_trainees ADD COLUMN goal          TEXT;
      ALTER TABLE train_trainees ADD COLUMN days_per_week INTEGER;
      ALTER TABLE train_trainees ADD COLUMN onboarded_at  TEXT;

      CREATE INDEX train_item_sets_item ON train_item_sets(item_id, set_no);
    `,
  },
  {
    version: '0006-cardio',
    sql: `
      -- CARDIO ------------------------------------------------------------
      -- The quantity itself already worked: an exercise carries a unit
      -- ('reps' | 'seconds' | 'metres') and a set's \`reps\` column is the count
      -- IN THAT UNIT. Rowing 5000 has always meant 5000 metres.
      --
      -- What was missing is the second number. A 5 km row is a distance AND a
      -- duration, and one column cannot hold both — so a set may now also carry
      -- how long it took, and what the heart was doing. Both optional, both
      -- meaningful for a barbell set too (a 90-second plank at 140 bpm), so they
      -- live on every set rather than on a cardio-only table.
      ALTER TABLE train_set_results ADD COLUMN duration_seconds INTEGER;
      ALTER TABLE train_set_results ADD COLUMN avg_hr           INTEGER;

      -- Cardio carries no load, so it adds nothing to volume — its work is time.
      -- Without this a conditioning block completes as "0 volume", which reads as
      -- "nothing happened".
      ALTER TABLE train_program_summary ADD COLUMN total_seconds INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: '0007-training-slots',
    sql: `
      -- WHEN I TRAIN, as opposed to how often an exercise recurs.
      --
      -- Two different questions that were being answered by one column. An ITEM
      -- says "this exercise, three times a week" (0003). A SLOT says "I train
      -- Wednesdays at 11" — the appointment, not the dose. A programme can have
      -- several, so Wednesday 11:00 and Saturday 09:00 are two rows.
      --
      -- program_id is the ENGINE's work-order id and carries no foreign key on
      -- purpose: a constraint into another module's table would weld this schema
      -- to its private one.
      --
      -- time_of_day is local wall-clock 'HH:MM' with no zone, the same
      -- simplification the weekly rollup makes. A gym timezone is the real fix
      -- for both, and it is one field, not a rewrite.
      CREATE TABLE train_program_slots (
        id          TEXT PRIMARY KEY,
        program_id  TEXT NOT NULL,
        weekday     INTEGER NOT NULL,
        time_of_day TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        UNIQUE (program_id, weekday, time_of_day)
      );

      CREATE INDEX train_program_slots_program ON train_program_slots(program_id, weekday);
    `,
  },
  {
    version: '0008-messages',
    sql: `
      -- A CONVERSATION between one trainee and one coach.
      --
      -- Keyed by the PAIR, not by a thread id: there is exactly one conversation
      -- between two people, and inventing an id for it would let two exist.
      --
      -- Who may read and write it follows the SHARING relationship — the same
      -- grants on the trainee record that let a coach prescribe. End the
      -- relationship and the conversation closes with it, which is the honest
      -- behaviour: a coach you dismissed should not still be in your inbox.
      CREATE TABLE train_messages (
        id         TEXT PRIMARY KEY,
        trainee_id TEXT NOT NULL REFERENCES train_trainees(id),
        coach_id   TEXT NOT NULL REFERENCES train_coaches(id),
        author     TEXT NOT NULL,
        body       TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- How far each side has read. Per PRINCIPAL rather than per side, so it
      -- stays right if a coach record is ever handed to a different person.
      CREATE TABLE train_thread_reads (
        trainee_id   TEXT NOT NULL,
        coach_id     TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        last_read_at TEXT NOT NULL,
        PRIMARY KEY (trainee_id, coach_id, principal_id)
      );

      CREATE INDEX train_messages_thread ON train_messages(trainee_id, coach_id, created_at);
    `,
  },
  {
    version: '0009-sides-and-measurements',
    sql: `
      -- SIDES ---------------------------------------------------------------
      -- A single-arm press is two exercises wearing one name: the left arm's
      -- and the right arm's. After an operation they are not the same strength,
      -- and the whole point of measuring is to see the two numbers apart and
      -- watch the gap close. So an exercise now says whether it is done one
      -- side at a time, and a set — prescribed or performed — says which side.
      --
      --   laterality  'bilateral'  both sides at once; a set carries no side
      --               'unilateral' one side at a time; every set names one
      --
      -- Every row written before this migration is bilateral, which is what it
      -- always was. For a unilateral exercise \`target_sets\` counts sets PER
      -- SIDE — "3 × 10 each arm" — and adherence doubles it. Explicit rows in
      -- train_item_sets each name their side, which is how a prescription says
      -- "left: 10 @ 2 kg, right: 10 @ 4 kg" after the baseline showed the gap.
      ALTER TABLE train_exercises   ADD COLUMN laterality TEXT NOT NULL DEFAULT 'bilateral';
      ALTER TABLE train_item_sets   ADD COLUMN side TEXT;
      ALTER TABLE train_set_results ADD COLUMN side TEXT;

      -- The shared catalogue rows that were always one-sided, retagged. Only
      -- SHARED rows: those were published from this very catalogue by the
      -- installer, so the slug is ours to interpret. A private row with one of
      -- these slugs was authored by a person and is left exactly as they made it.
      UPDATE train_exercises SET laterality = 'unilateral'
       WHERE visibility = 'shared'
         AND slug IN ('dumbbell-row', 'side-plank', 'band-external-rotation',
                      'shoulder-abduction', 'clamshell', 'ankle-dorsiflexion',
                      'copenhagen-plank', 'single-leg-balance', 'heel-slide');

      -- MEASUREMENTS --------------------------------------------------------
      -- The body, over time: weight, a waist, an arm's girth, how far a shoulder
      -- goes, how hard a hand can grip. Not a set — nothing was performed — but
      -- the same shape of question as a set: a number, a date, and for a limb
      -- which side. Append-only for the same reason results are: a correction
      -- is a new row, and the history is the point.
      --
      --   kind   a controlled vocabulary (module.ts MEASUREMENT_KINDS), each
      --          with its unit and whether a side is required
      --   value  a decimal string, never a float — 72.4 kg is exactly that
      CREATE TABLE train_measurements (
        id          TEXT PRIMARY KEY,
        trainee_id  TEXT NOT NULL REFERENCES train_trainees(id),
        kind        TEXT NOT NULL,
        side        TEXT,
        value       TEXT NOT NULL,
        unit        TEXT NOT NULL,
        measured_at TEXT NOT NULL,
        note        TEXT,
        logged_by   TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );

      CREATE INDEX train_measurements_trainee ON train_measurements(trainee_id, kind, measured_at);
      CREATE INDEX train_set_results_exercise ON train_set_results(exercise_id, side);
    `,
  },
  {
    version: '0010-taking-a-set-back',
    sql: `
      -- TAKING A SET BACK ----------------------------------------------------
      -- Ten on the left arm that were the right arm's. Until now there was no
      -- way out of that: the set was in the session, in the week's count and in
      -- the symmetry percentage, and all you could do was log the right one too
      -- and live with both.
      --
      -- So a set can be VOIDED, and the void is a ROW OF ITS OWN — because
      -- train_set_results says nothing there is ever updated or deleted, and
      -- that promise is worth more than the column this would have cost. The
      -- set stays exactly as it was logged, with who logged it and when; a row
      -- here says it was taken back, by whom, and when. Every read of what was
      -- performed filters through this table (NOT_VOIDED, in module.ts), so a
      -- voided set counts for nothing — not in adherence, not in the week's
      -- schedule, not on a curve — while still being there to be read.
      --
      -- One void per set: taking the same set back twice is the same fact
      -- twice, so the set's own id is the key and a repeat is a no-op.
      --
      -- What a void does NOT undo is the EARNING. Performing an exercise linked
      -- it to the trainee for ever and ctx.link has no un-link — "yours
      -- forever" is literal, and taking a set back is not a claim never to have
      -- met the movement.
      CREATE TABLE train_set_voids (
        set_id    TEXT PRIMARY KEY REFERENCES train_set_results(id),
        voided_by TEXT NOT NULL,
        voided_at TEXT NOT NULL
      );
    `,
  },
  {
    version: '0011-phased-programmes',
    sql: `
      CREATE TABLE train_plan_sequences (
        template_id TEXT PRIMARY KEY REFERENCES train_templates(id),
        plan_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE train_program_sequences (
        program_id TEXT PRIMARY KEY,
        plan_json TEXT NOT NULL,
        timezone TEXT NOT NULL,
        start_date TEXT NOT NULL,
        track_key TEXT NOT NULL,
        unlocked_phase INTEGER NOT NULL,
        paused_on TEXT,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE train_program_days (
        id TEXT PRIMARY KEY,
        program_id TEXT NOT NULL REFERENCES train_program_sequences(program_id),
        phase_index INTEGER NOT NULL,
        day_index INTEGER NOT NULL,
        workout_index INTEGER NOT NULL,
        track_key TEXT NOT NULL,
        scheduled_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'rest', 'skipped', 'started', 'done')),
        session_id TEXT UNIQUE REFERENCES train_sessions(id),
        prescription_json TEXT NOT NULL,
        item_ids_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX train_program_days_schedule ON train_program_days(program_id, scheduled_date);
    `,
  },
  {
    version: '0012-wearables',
    sql: `
      -- What a wearable recorded, mirrored from a provider (today only Withings).
      --
      -- Unlike set results and measurements these rows ARE rewritten: the provider
      -- revises a night after the fact and a day's steps grow until midnight, so a
      -- sync is an upsert on the PROVIDER'S id (unique below), not an append. Every
      -- insert and every change that alters a value still emits a fat event, so the
      -- history of what was believed when stays in the audit spine, not in a column.
      --
      -- Keyed by trainee and nothing else: no foreign key to a session or a programme.
      -- A run is not a workout of ours, and tying the two together is the next change.
      -- Read and written under result:read / result:log on the TRAINEE record, exactly
      -- as measurements are, so no permission key is added.

      -- One workout the device recorded: a run, a ride, a swim.
      CREATE TABLE train_activities (
        id               TEXT PRIMARY KEY,
        trainee_id       TEXT NOT NULL REFERENCES train_trainees(id),
        source           TEXT NOT NULL,
        external_id      TEXT NOT NULL,
        kind             TEXT NOT NULL,
        started_at       TEXT NOT NULL,
        ended_at         TEXT NOT NULL,
        duration_seconds INTEGER NOT NULL,
        distance_m       TEXT,
        calories         TEXT,
        steps            INTEGER,
        elevation_m      TEXT,
        hr_avg           INTEGER,
        hr_min           INTEGER,
        hr_max           INTEGER,
        hr_zone0_seconds INTEGER,
        hr_zone1_seconds INTEGER,
        hr_zone2_seconds INTEGER,
        hr_zone3_seconds INTEGER,
        recorded_by      TEXT NOT NULL,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        UNIQUE (trainee_id, source, external_id)
      );
      CREATE INDEX train_activities_when ON train_activities(trainee_id, started_at);

      -- One night's sleep, summarised by the device.
      CREATE TABLE train_sleep_nights (
        id                TEXT PRIMARY KEY,
        trainee_id        TEXT NOT NULL REFERENCES train_trainees(id),
        source            TEXT NOT NULL,
        external_id       TEXT NOT NULL,
        night             TEXT NOT NULL,
        started_at        TEXT NOT NULL,
        ended_at          TEXT NOT NULL,
        in_bed_seconds    INTEGER,
        asleep_seconds    INTEGER,
        light_seconds     INTEGER,
        deep_seconds      INTEGER,
        rem_seconds       INTEGER,
        awake_seconds     INTEGER,
        score             INTEGER,
        efficiency        TEXT,
        hr_avg            INTEGER,
        hr_min            INTEGER,
        hr_max            INTEGER,
        rr_avg            INTEGER,
        recorded_by       TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        UNIQUE (trainee_id, source, external_id)
      );
      CREATE INDEX train_sleep_nights_when ON train_sleep_nights(trainee_id, night);

      -- One calendar day of movement.
      CREATE TABLE train_activity_days (
        trainee_id       TEXT NOT NULL REFERENCES train_trainees(id),
        source           TEXT NOT NULL,
        day              TEXT NOT NULL,
        steps            INTEGER,
        distance_m       TEXT,
        calories         TEXT,
        total_calories   TEXT,
        active_seconds   INTEGER,
        hr_avg           INTEGER,
        hr_min           INTEGER,
        hr_max           INTEGER,
        recorded_by      TEXT NOT NULL,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (trainee_id, source, day)
      );
    `,
  },

  {
    version: '0013-provider-payload',
    sql: `
      -- Keep what a provider sent, not only what we mapped from it.
      --
      -- Each wearable row and each device measurement gets the provider's own record as JSON
      -- text, so a field we did not map (a sleep latency, a pool length, a pulse-wave reading)
      -- is a backfill away rather than lost. The mapped columns stay the contract; this is the
      -- escape hatch, bounded in the operation (20 000 characters) and returned only on request.
      --
      -- Measurements also learn WHERE they came from. Until now a Withings weight was told apart
      -- from a typed one by the word 'Withings' in the note; a second provider cannot be told
      -- apart that way. Both columns are NULL for a measurement a person typed, and for every
      -- row already here. Measurements stay append-only: no key is added, nothing is rewritten.
      ALTER TABLE train_activities     ADD COLUMN payload TEXT;
      ALTER TABLE train_sleep_nights   ADD COLUMN payload TEXT;
      ALTER TABLE train_activity_days  ADD COLUMN payload TEXT;

      ALTER TABLE train_measurements   ADD COLUMN source      TEXT;
      ALTER TABLE train_measurements   ADD COLUMN external_id TEXT;
      ALTER TABLE train_measurements   ADD COLUMN payload     TEXT;
    `,
  },

  {
    version: '0014-hybrid-training',
    sql: `
      -- Strength AND cardio in one plan. Additive only; every column is NULL (or 0) for the rows
      -- that are already here, and means "as before".
      --
      -- A trainee's own maximum heart rate. NULL = not set, and zones are then read off the
      -- highest rate a wearable ever saw. Read and written under the narrowed result:read /
      -- result:log on the trainee record, like every other fact about a body: no new key.
      ALTER TABLE train_trainees ADD COLUMN max_hr INTEGER;

      -- What a cardio row asks for besides a distance, on a template item and on the program
      -- item it is snapshot into:
      --   target_seconds   how long ("45 min"). With target_reps = 0 on a metres row, the time is
      --                    the whole prescription.
      --   target_zone      0..3, the same four zones a wearable splits a workout into
      --   target_hr_min/max a bpm range instead of a zone. A zone and a range are never both set.
      --   work_seconds / rest_seconds
      --                    an INTERVAL block: target_sets rounds of work then rest, as one item.
      --   amrap            1 = as many as possible. target_reps is then the minimum (0 = none),
      --                    so a pull-up test can sit in any session, not only a phased plan.
      ALTER TABLE train_template_items ADD COLUMN target_seconds INTEGER;
      ALTER TABLE train_template_items ADD COLUMN target_zone    INTEGER;
      ALTER TABLE train_template_items ADD COLUMN target_hr_min  INTEGER;
      ALTER TABLE train_template_items ADD COLUMN target_hr_max  INTEGER;
      ALTER TABLE train_template_items ADD COLUMN work_seconds   INTEGER;
      ALTER TABLE train_template_items ADD COLUMN rest_seconds   INTEGER;
      ALTER TABLE train_template_items ADD COLUMN amrap          INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE train_program_items  ADD COLUMN target_seconds INTEGER;
      ALTER TABLE train_program_items  ADD COLUMN target_zone    INTEGER;
      ALTER TABLE train_program_items  ADD COLUMN target_hr_min  INTEGER;
      ALTER TABLE train_program_items  ADD COLUMN target_hr_max  INTEGER;
      ALTER TABLE train_program_items  ADD COLUMN work_seconds   INTEGER;
      ALTER TABLE train_program_items  ADD COLUMN rest_seconds   INTEGER;
      ALTER TABLE train_program_items  ADD COLUMN amrap          INTEGER NOT NULL DEFAULT 0;

      -- Per-set effort, the other way round: reps in reserve. A set carries rpe OR rir, never both.
      ALTER TABLE train_set_results ADD COLUMN rir INTEGER;

      -- A set that came from a wearable activity keeps the activity's id and a snapshot of what it
      -- said (the activity row itself is rewritten on sync; a set is append-only). At most one set
      -- per activity, voided or not, so a re-sync can never log the same run twice.
      ALTER TABLE train_set_results ADD COLUMN activity_id      TEXT REFERENCES train_activities(id);
      ALTER TABLE train_set_results ADD COLUMN max_hr           INTEGER;
      ALTER TABLE train_set_results ADD COLUMN hr_zone0_seconds INTEGER;
      ALTER TABLE train_set_results ADD COLUMN hr_zone1_seconds INTEGER;
      ALTER TABLE train_set_results ADD COLUMN hr_zone2_seconds INTEGER;
      ALTER TABLE train_set_results ADD COLUMN hr_zone3_seconds INTEGER;
      CREATE UNIQUE INDEX train_set_results_activity ON train_set_results(activity_id) WHERE activity_id IS NOT NULL;
    `,
  },

  {
    version: '0015-quick-log',
    sql: `
      -- A QUICK LOG: what somebody ate, or did outside a workout — "yoghurt with muesli",
      -- "pull-up x 5". Free text on purpose: it is a diary line, not a catalogue row, so it
      -- earns no exercise and prescribes nothing. The list you repeat from is READ OFF these
      -- rows (the distinct labels, newest first); there is no second table to keep in step.
      --
      --   kind      'food' | 'activity'
      --   quantity  activity only: how many times (a whole number); NULL for food
      --
      -- Append-only, like every other fact about a body. A line logged by mistake is VOIDED
      -- in its own table, never deleted — the logging and the taking back are both in the
      -- audit spine. Read and written under the narrowed result:read / result:log on the
      -- trainee record: no new key.
      CREATE TABLE train_quick_logs (
        id         TEXT PRIMARY KEY,
        trainee_id TEXT NOT NULL REFERENCES train_trainees(id),
        kind       TEXT NOT NULL,
        label      TEXT NOT NULL,
        quantity   INTEGER,
        logged_at  TEXT NOT NULL,
        logged_by  TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX train_quick_logs_trainee ON train_quick_logs(trainee_id, kind, logged_at);

      CREATE TABLE train_quick_log_voids (
        log_id    TEXT PRIMARY KEY REFERENCES train_quick_logs(id),
        voided_by TEXT NOT NULL,
        voided_at TEXT NOT NULL
      );
    `,
  },
  {
    version: '0017-set-note',
    sql: `
      ALTER TABLE train_set_results ADD COLUMN note TEXT;
    `,
  },
  {
    version: '0018-signup',
    sql: `
      -- A GYM OF ONE'S OWN: a signed-in account with no seat here asked for one. One row per
      -- account, keyed on SHA-256(issuer|sub|stride) — never the email, which two identities
      -- may share — so a retry or a second tab answers the same request instead of minting a
      -- second gym. The ids are minted BEFORE the platform request, so a partial failure
      -- resumes on the same tenant, scope and owner. How it stands is read from this scope's
      -- own intent journal, never copied here. No personal data: the address the owner seat
      -- is reserved for rides the platform request only. Written and read only under
      -- signup:provision, which only the signup system principal holds.
      CREATE TABLE train_signups (
        id           TEXT PRIMARY KEY NOT NULL,
        identity_key TEXT NOT NULL,
        tenant_id    TEXT NOT NULL,
        scope_id     TEXT NOT NULL,
        owner_id     TEXT NOT NULL,
        request_id   TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        UNIQUE (identity_key)
      );
    `,
  },
];
