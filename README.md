# @bric/rex-autorunner

Config-driven study lifecycle engine for REX extensions. A study's lifecycle is
a flat, ordered list of phases in config; the engine advances a participant
through them on the extension side (the extension is authoritative — it owns the
study clock and requests the config for whatever phase it wants). No lifecycle
shape is hardcoded, so one engine serves multiple studies.

## Layout

- `src/service-worker.mts` — the whole module (single file, service-worker
  context; import as `@bric/rex-autorunner/service-worker`). Two layers:
  - **pure core** (data model, parser/validator, trigger evaluator, assignment,
    catch-up). No `chrome.*`. This is what the adversarial tests hit.
  - **thin SW driver** (`AutorunnerDriver`). Reads config + owned state,
    computes the furthest reachable phase each tick, applies the phase config,
    and persists progress. All outside contact is through injected callbacks
    (`AutorunnerDriverDeps`) — the module carries no consumer specifics (study
    ids, condition ids, spider event names, URL shapes are all inputs).
- `tests/specs/` — node test-runner specs.

## The config stanza

One top-level `autorunner` block in the study's onboarding config:

```json
"autorunner": {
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

- The order **is** the sequence; advancing always means "next entry."
- `condition_id` (singular) is the opaque `condition=` the phase requests.
- `condition_ids` (plural) marks the one randomized phase — pick one **once** on
  entry and pin it. Uniform (`["a","b"]`) or weighted
  (`[{"id":"a","weight":3},...]`).
- `triggers` decide when to leave: `timer` (per-phase elapsed) and
  `data-push-complete`. `trigger_mode` (`any` default / `all`) combines them.
  Empty `triggers` = terminal phase. Unknown trigger type ⇒ never satisfied.
- `autorunner_version` gates the config↔engine contract. A version above
  `SUPPORTED_AUTORUNNER_VERSION` disables the engine (fail safe, stay put).

## The central invariant

The engine reads its progress **only** from its owned state (the consumer's
autorunner-state record: `{ study_id, currentPhase, phaseEnteredAt,
pinnedCondition }`), never from the active configuration. The active config is an
**output** the engine writes on phase entry, never an input it reads progress
from. A config refresh from any source does not touch the phase clock or pin.

## MV3

No persisted "advancing now" flag — the mid-flight guard is in-memory, cleared
by a fresh worker. The only durable state is the consumer's autorunner-state
record, always safe to re-read; a cold worker re-derives the due phase from it
and never strands.

## Gates

```
npm run lint
npm test          # node --test --experimental-strip-types tests/specs/*.spec.mts
npm run build     # tsc --noEmit (strict, exactOptionalPropertyTypes)
```

Source is published as raw `.mts` and compiled by the consumer's toolchain, so
stay ES2021-safe (no `new Error(msg, { cause })`, `Object.hasOwn`,
`structuredClone`, private `#fields`, etc.).
