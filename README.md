# @bric/rex-autorunner

Current release: `v1.0.0`. Versions follow rex-core's rule: [RELEASING.md](https://github.com/bric-digital/rex-core/blob/main/RELEASING.md).

Config-driven study lifecycle engine for REX extensions. A study's lifecycle is
a flat, ordered list of phases in config; the engine advances a participant
through them on the extension side (the extension is authoritative — it owns the
study clock and requests the config for whatever phase it wants). No lifecycle
shape is hardcoded, so one engine serves multiple studies.

## What it does (and doesn't)

The engine decides **which phase a participant is in** and **which config that
phase should apply**. That's all. It does not fetch config, write storage, talk
to a server, or know your study's condition ids, spider names, or URL shapes —
those are all inputs you supply. The engine is a pure decision core plus a thin
driver whose entire contact with the outside world is a set of callbacks you
inject.

Two layers live in `src/service-worker.mts`:

- **Pure core** — data model, config parser/validator, trigger evaluator,
  condition assignment, catch-up walk. No `chrome.*`, no clock, no rng of its
  own. Decidable from data alone. This is what the adversarial tests hit.
- **Thin driver** (`AutorunnerDriver`) — reads config + owned state, computes
  the furthest reachable phase each tick, applies that phase's config, persists
  progress. All outside contact is through injected `AutorunnerDriverDeps`
  callbacks.

## Install

```jsonc
// package.json
"@bric/rex-autorunner": "github:bric-digital/rex-autorunner#v0.5.0"
```

Source ships as raw `.mts`; your toolchain compiles it. Pin a tag, not `#main`.

> Upgrading from v0.3.0 or earlier? The entry point moved: import
> `@bric/rex-autorunner/service-worker` (was `@bric/rex-autorunner/autorunner`).

## Consuming this module

The module never touches the world directly — **you wire every seam**. A
consuming extension does four things:

### 1. Put an `autorunner` block in the study's onboarding config

One top-level block. Without it the engine stays disabled: each `tick()` logs
a config warning and does nothing (deliberately noisy — an extension that
doesn't want the engine just doesn't ship the module). The module itself
ignores the `enabled` field: if you want a config kill switch (recommended),
enforce it in your `getAutorunnerBlock` callback by returning the block only
when `enabled === true` and `undefined` otherwise (see step 2).

```json
"autorunner": {
  "enabled": true,
  "autorunner_version": 1,
  "phases": [
    { "phase": "onboarding", "condition_id": "onboarding",
      "triggers": [ { "type": "timer", "duration_seconds": 86400 } ] },
    { "phase": "arm", "condition_ids": ["a", "b", "c"],
      "triggers": [ { "type": "timer", "duration_seconds": 604800 } ] },
    { "phase": "observation", "condition_id": "observation", "trigger_mode": "all",
      "triggers": [ { "type": "timer", "duration_seconds": 604800 },
                    { "type": "data-push-complete" } ] },
    { "phase": "offboarding", "condition_id": "offboarding", "triggers": [] }
  ]
}
```

### 2. Build the deps and construct the driver in your service worker

`AutorunnerDriverDeps` is the whole contract. Every field is a callback you own.
Config and identifier access **must** route through rex-core
(`rexCorePlugin.fetchConfiguration()` / `rexCorePlugin.updateConfiguration()` /
the `getIdentifier` message). The module
never reads `REXConfiguration` or `rexIdentifier` from `chrome.storage` itself.

```ts
import rexCorePlugin from '@bric/rex-core/service-worker'
import { DateString, type REXPersistentEventMessage } from '@bric/rex-core/types'
import { AutorunnerDriver, type AutorunnerDriverDeps } from '@bric/rex-autorunner/service-worker'

const deps: AutorunnerDriverDeps = {
  // The raw `autorunner` block, pulled via rexCorePlugin.fetchConfiguration(). This
  // is also where your enabled-gate lives: return undefined to stay dormant.
  getAutorunnerBlock: async () => {
    const block = (await rexCorePlugin.fetchConfiguration())?.autorunner
    return block?.enabled === true ? block : undefined
  },
  // Study identity — a change re-initializes the engine at phase[0].
  getStudyId:         async () => readStudyId(),
  // phases[0] anchors here (enrollment), falling back to install, then now.
  // Install time comes from the `installed` field of a getInstallTimestamp reply.
  getEnrollmentTime:  async () => readEnrollmentTimestamp(),
  getInstallTime:     async () => readInstallTime(),

  // The engine's OWNED progress record. Single source of truth for progress —
  // persist it under YOUR OWN client-neutral storage key. Never re-derive it
  // from the active config.
  readState:  async ()      => readFromStorage(MY_STATE_KEY),
  writeState: async (state) => writeToStorage(MY_STATE_KEY, state),

  // Resolve + apply a phase's config artifact. You own the URL shape and the
  // "apply" semantics (full-replace via rexCorePlugin.updateConfiguration, NOT
  // refreshConfiguration — that would re-pull configuration_url and clobber
  // what you just applied).
  fetchPhaseConfig: async (studyId, conditionId) => fetchStudyConditionConfig(studyId, conditionId),
  applyPhaseConfig: async (config)               => rexCorePlugin.updateConfiguration(config),

  // Map YOUR completion-event set to one boolean. The module never hardcodes
  // your spider names — you decide what "data has drained" means.
  isDataPushComplete: async () => allExpectedCompletionEventsPresent(),

  // Optional: an assignment of record made outside the engine (e.g. a
  // consent-time roll your panel already keys on). Consulted when the
  // randomized phase needs a fresh pin — an existing pin always wins, then
  // the config's forced_condition testing override, then a non-null seed,
  // then the participant's condition (getIdentifier below), then the rng roll.
  getConditionSeed: async () => readConsentRoll(),

  // Optional: the participant's identifier, through rex-core getIdentifier.
  // With it, the arm is conditionForParticipant(identifier, study, condition_ids),
  // so the same participant gets the same arm after a reinstall.
  getIdentifier: async () => readIdentifierThroughRexCore(),

  // Optional record-of-transition hook, for example a rex-core persistEvent.
  emitPhaseEntered: async (event) => {
    const message: REXPersistentEventMessage = {
      messageType: 'persistEvent',
      name: 'autorunner-phase-entered',
      source: 'rex-autorunner',
      when: new DateString(new Date()),
      payload: event,
    }
    await new Promise((resolve) => rexCorePlugin.handleMessage(message, null, resolve))
  },

  // Injectable for deterministic tests; in production pass the real ones.
  now: () => Date.now(),
  rng: () => Math.random(),
}

const driver = new AutorunnerDriver(deps)
```

### 3. Register an alarm and call `driver.tick()` from it

The module creates no alarm — you own the schedule. Register a `chrome.alarms`
alarm (MV3 minimum period is 30 seconds; 1–15 minutes is typical — the period
is your coarsest acceptable transition delay) and call:

```ts
await driver.tick()
```

Also call `tick()`:

- **on service-worker startup** — a worker that slept across a phase boundary
  shouldn't wait out another alarm period before catching up;
- **after each completion event feeding `isDataPushComplete`** — otherwise a
  `data-push-complete` transition waits for the next alarm.

`tick()` never throws (it swallows and logs) and is safe to call concurrently —
an in-memory guard drops overlapping calls within one worker. It re-parses the
config, ensures state exists, repairs a stranded apply if the last worker died
mid-entry, and advances to the furthest reachable phase. If nothing is due it's
a no-op; a missing or gated-off block logs a config warning and does nothing.

### 4. Own the config-refresh interaction yourself

The engine applies a phase config **once, on entry**. It does not defend that
config against later overwrites. If your backend serves a default config at
`configuration_url` (arm-ignorant), a routine per-identifier refresh will stomp
the applied phase config. Two consumer-side jobs follow from this, and **both
live in your adapter, not in the module** (they depend on your backend's
semantics):

- **Skip the arm-ignorant refresh** once the engine owns config management
  (state exists + block enabled). A refresh could only serve the default, which
  the engine would then have to heal every tick — mislabeling every bundle's
  config lineage in the gap.
- **Re-assert the current phase's config each tick** by re-fetching it (this
  doubles as the server-editability channel: a researcher's edit to a phase
  config propagates on the next tick) and applying only when the active config
  has drifted from what you last applied, or the server artifact changed.

A complete reference adapter exists in a private consuming extension — ask a
maintainer if you want it as a starting point.

## The config stanza in detail

- The order **is** the sequence; advancing always means "next entry."
- `condition_id` (singular) is the opaque `condition=` the phase requests.
- `condition_ids` (plural) marks the **one** randomized phase — pick one
  **once** on entry and pin it, never re-roll. Uniform (`["a","b"]`) or weighted
  (`[{"id":"a","weight":3}, ...]`). See "Assigning a condition" below.
- `forced_condition` (only valid alongside `condition_ids`) overrides the roll
  with a fixed arm — **testing only**. It emits a warning and must be removed
  before real participants enroll.
- `triggers` decide when to leave: `timer` (per-phase elapsed seconds) and
  `data-push-complete` (your `isDataPushComplete` boolean). `trigger_mode`
  (`any` default / `all`) combines them. The key is **required**: a terminal
  phase must say `"triggers": []` explicitly (so a typo'd key can't silently
  make a phase terminal). Unknown trigger type ⇒ never satisfied (a
  same-version config carrying one is a bug, not a reason to advance).
- `autorunner_version` gates the config↔engine contract. A version above
  `SUPPORTED_AUTORUNNER_VERSION` (currently 1) disables the engine — fail safe,
  stay on phase[0], never guess a newer contract's semantics.
- **Phase labels are durable identifiers.** Progress is persisted by label
  (`currentPhase`, `phaseEnteredAt`); renaming or removing a phase in a live
  study strands enrolled participants on the old label. Change timers or
  append phases freely — never rename a phase a participant may be in.

Any parse error disables the engine (study runs first-phase-only, never
advances); warnings are advisory. Malformed input is an error, never a
coercion: a non-numeric or negative `duration_seconds`, a missing/non-array
`triggers`, a trigger without a string `type`, or a weighted `condition_ids`
entry without an `id` all disable the engine rather than guessing.

## Assigning a condition

When the driver has the participant's identifier (`getIdentifier`), it assigns
the arm with `conditionForParticipant(identifier, studyId, condition_ids)`. That
takes rex-core's `sha256` of the study id and the identifier and maps it onto
the weighted `condition_ids`. So:

- The same identifier always gets the same condition in a study. A participant
  who uninstalls and reinstalls the extension, and enters the same identifier,
  returns to their condition.
- Across many participants the split follows the weights, as a random roll would.
- The same identifier is assigned independently in each study.
- Anyone who has the study id and an identifier can work out that identifier's
  condition. Do not show participants the study id if that matters for a study.

A consumer that needs the condition before the engine runs, for example to
report it to a survey panel at consent, calls `conditionForParticipant` with the
same arguments and gets the same answer.

To find test identifiers for each condition, run
`npm run condition-for-id -- --study <study id> --conditions <id,id> <identifier>...`
in this repo. It prints each identifier's condition, or JSON with `--json`.
Weights are not supported by the command; it treats the conditions as equal.

## The central invariant

The engine reads its progress **only** from its owned state record
(`{ study_id, currentPhase, phaseEnteredAt, pinnedCondition, lastAppliedPhase }`),
never from the active configuration. The active config is an **output** the
engine writes on phase entry, never an input it reads progress from. A config
refresh from any source does not touch the phase clock or the pin.

## Catch-up (a suspended worker misses no phases)

A worker that was asleep across several phase boundaries catches up in one
tick: `tick()` walks forward through consecutive advance-satisfied phases and
lands on the furthest reachable one, applying **only** that phase's config
(skipped phases are never briefly applied). The walk stops at:

- the first phase whose advance is not satisfied (e.g. an `all`-mode phase still
  awaiting `data-push-complete` is never time-skipped);
- the randomized phase, if it isn't the phase being left — the walk lands on it
  and pins it there (stepping over it would leave it unpinned forever);
  catch-up continues past it on the next tick.

## MV3 lifecycle safety

- **No persisted "advancing now" flag.** The mid-flight guard is in-memory,
  cleared by a fresh worker — a suspend-mid-advance can never strand the engine.
- **Owned state is the only durable thing** and is always safe to re-read; a
  cold worker re-derives the due phase from it.
- **Kill-mid-apply self-heals.** State is persisted *before* the fetch/apply
  side effects, so a worker killed between them leaves `currentPhase` ahead of
  `lastAppliedPhase`. The next tick detects the mismatch and re-runs the apply.

## Gates

```
npm run lint
npm test          # node --test --experimental-strip-types tests/specs/*.spec.mts
npm run build     # tsc --noEmit (strict, exactOptionalPropertyTypes)
```

Source is published as raw `.mts` and compiled by the consumer's toolchain, so
stay ES2021-safe (no `new Error(msg, { cause })`, `Object.hasOwn`,
`structuredClone`, private `#fields`, etc.).
