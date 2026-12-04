import test from 'node:test'
import assert from 'node:assert/strict'

import { AutorunnerDriver, conditionForParticipant } from '../../src/service-worker.mts'
import type { AutorunnerDriverDeps, AutorunnerState } from '../../src/service-worker.mts'

const DAY = 86400
const DAY_MS = DAY * 1000

// A three-phase study: onboarding (1d) -> randomized arm (7d) -> observation
// (all: 7d AND data-push) -> offboarding (terminal). Weighted arm so we can
// assert the pin is stable.
const AUTORUNNER_BLOCK = {
  autorunner_version: 1,
  phases: [
    { phase: 'onboarding', condition_id: 'onboarding', triggers: [{ type: 'timer', duration_seconds: DAY }] },
    { phase: 'arm', condition_ids: [{ id: 'arm-a', weight: 1 }, { id: 'arm-b', weight: 1 }], triggers: [{ type: 'timer', duration_seconds: 7 * DAY }] },
    {
      phase: 'observation',
      condition_id: 'observation',
      trigger_mode: 'all',
      triggers: [{ type: 'timer', duration_seconds: 7 * DAY }, { type: 'data-push-complete' }],
    },
    { phase: 'offboarding', condition_id: 'offboarding', triggers: [] },
  ],
}

// A minimal in-memory harness standing in for the driver's chrome/rex-core
// seams. Records every applied phase config so tests can assert what was
// applied (and how many times).
class Harness {
  storage: { [key: string]: unknown } = {}
  now = 1_000_000_000_000
  dataPushComplete = false
  rngValue = 0.0
  applied: string[] = []
  emitted: Array<{ from: string; to: string; condition_id: string }> = []
  fetchCalls: Array<{ studyId: string; conditionId: string }> = []

  deps(overrides: Partial<AutorunnerDriverDeps> = {}): AutorunnerDriverDeps {
    return {
      getAutorunnerBlock: async () => AUTORUNNER_BLOCK,
      getStudyId: async () => 'STUDY_FOO',
      getEnrollmentTime: async () => this.now - 0, // enrollment == construction "now" by default
      getInstallTime: async () => this.now,
      readState: async () => (this.storage.state as AutorunnerState | undefined) ?? null,
      writeState: async (state: AutorunnerState) => { this.storage.state = state },
      fetchPhaseConfig: async (studyId: string, conditionId: string) => {
        this.fetchCalls.push({ studyId, conditionId })
        return { name: `cfg-${conditionId}` }
      },
      applyPhaseConfig: async (config: { name?: unknown }) => { this.applied.push(String(config.name)) },
      isDataPushComplete: async () => this.dataPushComplete,
      emitPhaseEntered: async (event) => { this.emitted.push({ from: event.from, to: event.to, condition_id: event.condition_id }) },
      now: () => this.now,
      rng: () => this.rngValue,
      ...overrides,
    }
  }
}

test('first run: initializes at phases[0], anchors entry at enrollment, applies onboarding config', async () => {
  const h = new Harness()
  const enrollment = h.now - 2 * DAY_MS
  const driver = new AutorunnerDriver(h.deps({ getEnrollmentTime: async () => enrollment }))

  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.study_id, 'STUDY_FOO')
  // enrollment was 2 days ago and onboarding lasts 1 day, so first tick should
  // already advance past onboarding — but it must first initialize phase[0]'s
  // entry at enrollment (the anchor), then catch-up forward.
  assert.equal(state.phaseEnteredAt.onboarding, enrollment)
  // arm is the next phase; onboarding due -> lands on arm and pins a condition.
  assert.equal(state.currentPhase, 'arm')
  assert.ok(state.pinnedCondition === 'arm-a' || state.pinnedCondition === 'arm-b')
})

test('first run with no enrollment falls back to install time', async () => {
  const h = new Harness()
  const install = h.now - 100
  const driver = new AutorunnerDriver(h.deps({
    getEnrollmentTime: async () => null,
    getInstallTime: async () => install,
  }))

  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.phaseEnteredAt.onboarding, install)
  assert.equal(state.currentPhase, 'onboarding') // not enough time elapsed to advance
})

test('randomized arm is pinned once and never re-rolled on later ticks', async () => {
  const h = new Harness()
  // Start already in the arm phase, pinned to arm-a.
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'arm',
    phaseEnteredAt: { onboarding: h.now - 8 * DAY_MS, arm: h.now - 7.5 * DAY_MS },
    pinnedCondition: 'arm-a',
  } satisfies AutorunnerState
  // Flip rng so a re-roll would pick arm-b, proving no re-roll happens.
  h.rngValue = 0.99
  const driver = new AutorunnerDriver(h.deps())

  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.pinnedCondition, 'arm-a', 'pin must be stable')
})

// -------------------------------------------------------------------------
// forced_condition: deterministic arm for testing
// -------------------------------------------------------------------------

test('forced_condition pins the forced arm without consulting rng', async () => {
  const h = new Harness()
  const enrollment = h.now - 2 * DAY_MS // past onboarding's 1-day timer
  // rng set to what would pick arm-a if consulted; forced_condition must win.
  h.rngValue = 0.0
  const driver = new AutorunnerDriver(h.deps({
    getEnrollmentTime: async () => enrollment,
    getAutorunnerBlock: async () => ({
      ...AUTORUNNER_BLOCK,
      phases: AUTORUNNER_BLOCK.phases.map((p) =>
        p.phase === 'arm' ? { ...p, forced_condition: 'arm-b' } : p,
      ),
    }),
  }))

  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.currentPhase, 'arm')
  assert.equal(state.pinnedCondition, 'arm-b', 'forced_condition must win over rng')
  assert.equal(h.applied[h.applied.length - 1], 'cfg-arm-b')
})

test('forced_condition only affects the initial pin, not later ticks (state stays authoritative)', async () => {
  const h = new Harness()
  // Already pinned to arm-a from a prior tick, before forced_condition existed
  // in the config (or before it changed) — the central invariant says state,
  // not config, drives progress; a later config edit must not re-pin.
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'arm',
    phaseEnteredAt: { onboarding: h.now - 8 * DAY_MS, arm: h.now - 1000 },
    pinnedCondition: 'arm-a',
  } satisfies AutorunnerState
  const driver = new AutorunnerDriver(h.deps({
    getAutorunnerBlock: async () => ({
      ...AUTORUNNER_BLOCK,
      phases: AUTORUNNER_BLOCK.phases.map((p) =>
        p.phase === 'arm' ? { ...p, forced_condition: 'arm-b' } : p,
      ),
    }),
  }))

  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.pinnedCondition, 'arm-a', 'existing pin must not be overridden by a later forced_condition')
})

// -------------------------------------------------------------------------
// Catch-up must not skip past the randomized phase unpinned
// -------------------------------------------------------------------------

const FAST_RANDOMIZED_BLOCK = {
  autorunner_version: 1,
  phases: [
    { phase: 'p0', condition_id: 'c0', triggers: [{ type: 'timer', duration_seconds: 60 }] },
    { phase: 'arm', condition_ids: ['arm-a', 'arm-b'], triggers: [{ type: 'timer', duration_seconds: 60 }] },
    { phase: 'p2', condition_id: 'c2', triggers: [] },
  ],
}

test('a tick whose elapsed time satisfies both p0 and arm lands on arm, pinned, not p2', async () => {
  const h = new Harness()
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'p0',
    phaseEnteredAt: { p0: h.now - 180_000 }, // 3 minutes elapsed; both 60s timers satisfied
    pinnedCondition: null,
  } satisfies AutorunnerState
  const driver = new AutorunnerDriver(h.deps({ getAutorunnerBlock: async () => FAST_RANDOMIZED_BLOCK }))

  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.currentPhase, 'arm', 'must stop ON arm, not skip past it to p2')
  assert.ok(state.pinnedCondition === 'arm-a' || state.pinnedCondition === 'arm-b', 'arm must be pinned')
  assert.equal(h.applied[h.applied.length - 1], `cfg-${state.pinnedCondition}`)
})

test('the following tick advances past the now-pinned arm normally (one tick of latency, not a stall)', async () => {
  const h = new Harness()
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'p0',
    phaseEnteredAt: { p0: h.now - 180_000 },
    pinnedCondition: null,
  } satisfies AutorunnerState
  const driver = new AutorunnerDriver(h.deps({ getAutorunnerBlock: async () => FAST_RANDOMIZED_BLOCK }))

  await driver.tick() // lands on arm, pins it
  const armEntered = (h.storage.state as AutorunnerState).phaseEnteredAt.arm
  assert.equal(typeof armEntered, 'number')

  h.now = armEntered! + 61_000 // arm's own 60s timer now satisfied from its real entry time
  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.currentPhase, 'p2', 'second tick advances past the pinned arm as normal')
})

// -------------------------------------------------------------------------
// Adversarial MV3 lifecycle: cold worker start mid-sequence
// -------------------------------------------------------------------------

test('cold worker start mid-sequence advances correctly, does not re-enter or re-roll or strand', async () => {
  const h = new Harness()
  // Persisted state as it would survive a worker kill: in the arm phase, past
  // its 7-day timer, pinned to arm-b.
  const armEntered = h.now - 8 * DAY_MS
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'arm',
    phaseEnteredAt: { onboarding: h.now - 9 * DAY_MS, arm: armEntered },
    pinnedCondition: 'arm-b',
  } satisfies AutorunnerState
  h.rngValue = 0.0 // a re-roll would pick arm-a; assert it stays arm-b
  h.dataPushComplete = false

  // Simulate a *fresh* worker: construct a brand-new driver instance (in-memory
  // guard cleared) and call its tick.
  const driver = new AutorunnerDriver(h.deps())
  await driver.tick()

  const state = h.storage.state as AutorunnerState
  // arm's timer elapsed -> advance to observation (all-mode, data not drained
  // -> stop there, do not skip to offboarding).
  assert.equal(state.currentPhase, 'observation')
  assert.equal(state.pinnedCondition, 'arm-b', 'pin not re-rolled')
  // onboarding entry preserved, not rewritten
  assert.equal(state.phaseEnteredAt.onboarding, h.now - 9 * DAY_MS)
  assert.equal(state.phaseEnteredAt.arm, armEntered, 'already-entered phase entry not rewritten')
  assert.ok(typeof state.phaseEnteredAt.observation === 'number', 'observation stamped on entry')
  // observation config applied (not offboarding)
  assert.equal(h.applied[h.applied.length - 1], 'cfg-observation')
})

// -------------------------------------------------------------------------
// Refresh-storm during a phase (the central-invariant bug)
// -------------------------------------------------------------------------

test('refresh storm mid-phase leaves clock, pin, and phase untouched; advances at original due time', async () => {
  const h = new Harness()
  const armEntered = h.now
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'arm',
    phaseEnteredAt: { onboarding: h.now - DAY_MS, arm: armEntered },
    pinnedCondition: 'arm-a',
  } satisfies AutorunnerState

  const driver = new AutorunnerDriver(h.deps())

  // Fire many ticks BEFORE the 7-day timer is due, advancing the clock a little
  // each time (simulating routine alarm ticks / refreshes swapping the active
  // config out from under us — the driver never reads its progress from config).
  for (let i = 1; i <= 20; i++) {
    h.now = armEntered + i * 1000 // seconds, nowhere near 7 days
    await driver.tick()
  }

  let state = h.storage.state as AutorunnerState
  assert.equal(state.currentPhase, 'arm', 'phase unchanged during storm')
  assert.equal(state.phaseEnteredAt.arm, armEntered, 'entry time unchanged during storm')
  assert.equal(state.pinnedCondition, 'arm-a', 'pin unchanged during storm')

  // Now cross the original 7-day boundary: it must still advance exactly there.
  h.now = armEntered + 7 * DAY_MS
  await driver.tick()
  state = h.storage.state as AutorunnerState
  assert.equal(state.currentPhase, 'observation', 'advances at the ORIGINAL due time')
})

// -------------------------------------------------------------------------
// Study-identity guard
// -------------------------------------------------------------------------

test('study change re-initializes the engine at the new study phases[0] and logs it', async () => {
  const h = new Harness()
  // Persisted state belongs to STUDY_FOO, mid-sequence.
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'observation',
    phaseEnteredAt: { onboarding: h.now - 30 * DAY_MS, arm: h.now - 29 * DAY_MS, observation: h.now - 20 * DAY_MS },
    pinnedCondition: 'arm-a',
  } satisfies AutorunnerState

  // Present a config for a DIFFERENT study.
  const driver = new AutorunnerDriver(h.deps({ getStudyId: async () => 'STUDY_BAR' }))
  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.study_id, 'STUDY_BAR')
  assert.equal(state.currentPhase, 'onboarding', 'reset to new study phases[0]')
  assert.equal(state.pinnedCondition, null, 'stale pin dropped')
  // FOO's stale per-phase timers not carried forward
  assert.equal(state.phaseEnteredAt.arm, undefined)
})

// -------------------------------------------------------------------------
// Disabled engine (invalid/missing block) — first-phase-only, no throw
// -------------------------------------------------------------------------

test('invalid autorunner block disables the engine without throwing', async () => {
  const h = new Harness()
  const driver = new AutorunnerDriver(h.deps({ getAutorunnerBlock: async () => ({ phases: 'nope' }) }))
  await assert.doesNotReject(() => driver.tick())
  // No state written (engine disabled) — or state left untouched.
  assert.equal(h.storage.state, undefined)
})

test('version above supported disables the engine (no advance, no throw)', async () => {
  const h = new Harness()
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'onboarding',
    phaseEnteredAt: { onboarding: h.now - 30 * DAY_MS },
    pinnedCondition: null,
  } satisfies AutorunnerState
  const driver = new AutorunnerDriver(h.deps({
    getAutorunnerBlock: async () => ({ ...AUTORUNNER_BLOCK, autorunner_version: 999 }),
  }))
  await driver.tick()
  const state = h.storage.state as AutorunnerState
  assert.equal(state.currentPhase, 'onboarding', 'unsupported version stays put')
})

// -------------------------------------------------------------------------
// Idempotent apply on entry + transition event
// -------------------------------------------------------------------------

test('entering a phase fetches + applies its config and emits a phase-entered event', async () => {
  const h = new Harness()
  const enrollment = h.now - 2 * DAY_MS // past onboarding's 1-day timer
  const driver = new AutorunnerDriver(h.deps({ getEnrollmentTime: async () => enrollment }))

  await driver.tick()

  // Landed on arm; the arm's pinned condition config was applied.
  const pinned = (h.storage.state as AutorunnerState).pinnedCondition!
  assert.equal(h.applied[h.applied.length - 1], `cfg-${pinned}`)
  assert.ok(h.emitted.some((e) => e.to === 'arm' && e.condition_id === pinned))
})

// -------------------------------------------------------------------------
// Kill-mid-apply: worker dies after state is advanced but before the fetch/
// apply side effects complete. A fresh worker's next tick must retry the
// apply for the phase it is already sitting on, not skip it as "no advance."
// -------------------------------------------------------------------------

test('cold worker start after kill-mid-apply retries the stranded phase config', async () => {
  const h = new Harness()
  // Persisted exactly as enterPhase leaves it right after writeState() but
  // before fetchPhaseConfig/applyPhaseConfig ran: currentPhase already reads
  // "observation", nothing has been applied yet.
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'observation',
    phaseEnteredAt: { onboarding: h.now - 9 * DAY_MS, arm: h.now - 8 * DAY_MS, observation: h.now },
    pinnedCondition: 'arm-a',
  } satisfies AutorunnerState
  h.dataPushComplete = false // observation's own advance must stay blocked

  const driver = new AutorunnerDriver(h.deps())
  await driver.tick()

  assert.ok(
    h.applied.includes('cfg-observation'),
    'a fresh worker must retry the apply for the phase it is already on, not skip it',
  )
  assert.equal(h.fetchCalls[h.fetchCalls.length - 1]?.conditionId, 'observation')
})

// -------------------------------------------------------------------------
// getConditionSeed: an assignment of record made outside the engine.
//
// A study where the randomized arm is phases[0]. Fresh
// state reaches the roll on the very first enterPhase, before any
// consumer-side write can intervene — the 2026-08-28 field double-assignment
// (consent reported one arm, the engine delivered another). The seed dep is
// the explicit channel for the consent-time roll.
// -------------------------------------------------------------------------

const ARM_FIRST_BLOCK = {
  autorunner_version: 1,
  phases: [
    { phase: 'arm', condition_ids: ['1', '2'], triggers: [{ type: 'timer', duration_seconds: 14 * DAY }] },
    { phase: 'offboarding', condition_id: 'offboarding', triggers: [] },
  ],
}

test('fresh state pins the getConditionSeed value for a randomized phases[0], never rolling', async () => {
  const h = new Harness()
  h.rngValue = 0.99 // a roll would land on '2'
  const driver = new AutorunnerDriver(h.deps({
    getAutorunnerBlock: async () => ARM_FIRST_BLOCK,
    getConditionSeed: async () => '1',
  }))

  await driver.tick()

  const state = h.storage.state as AutorunnerState
  assert.equal(state.pinnedCondition, '1', 'the seed is the assignment of record; the engine must not roll')
  assert.equal(h.fetchCalls[0].conditionId, '1')
  assert.equal(h.emitted[0].condition_id, '1')
})

test('an existing pin wins: the repair path never consults the seed', async () => {
  const h = new Harness()
  // Stranded apply: currentPhase advanced, lastAppliedPhase absent, pin set.
  h.storage.state = {
    study_id: 'STUDY_FOO',
    currentPhase: 'arm',
    phaseEnteredAt: { arm: h.now - 1000 },
    pinnedCondition: '2',
  } satisfies AutorunnerState
  let seedCalls = 0
  const driver = new AutorunnerDriver(h.deps({
    getAutorunnerBlock: async () => ARM_FIRST_BLOCK,
    getConditionSeed: async () => { seedCalls += 1; return '1' },
  }))

  await driver.tick()

  assert.equal(h.fetchCalls[0].conditionId, '2')
  assert.equal((h.storage.state as AutorunnerState).pinnedCondition, '2')
  assert.equal(seedCalls, 0, 'a pinned arm must never consult the seed')
})

test('a null seed falls through to the rng roll', async () => {
  const h = new Harness()
  h.rngValue = 0.99
  const driver = new AutorunnerDriver(h.deps({
    getAutorunnerBlock: async () => ARM_FIRST_BLOCK,
    getConditionSeed: async () => null,
  }))

  await driver.tick()

  assert.equal((h.storage.state as AutorunnerState).pinnedCondition, '2')
})

test('forced_condition (testing override) beats the seed', async () => {
  const h = new Harness()
  const forcedBlock = {
    autorunner_version: 1,
    phases: [
      { phase: 'arm', condition_ids: ['1', '2'], forced_condition: '2', triggers: [{ type: 'timer', duration_seconds: 14 * DAY }] },
      { phase: 'offboarding', condition_id: 'offboarding', triggers: [] },
    ],
  }
  const driver = new AutorunnerDriver(h.deps({
    getAutorunnerBlock: async () => forcedBlock,
    getConditionSeed: async () => '1',
  }))

  await driver.tick()

  assert.equal((h.storage.state as AutorunnerState).pinnedCondition, '2')
})

test('with an identifier, the arm pin is the participant condition, so a reinstall gets the same arm', async () => {
  const expected = await conditionForParticipant('participant-7', 'STUDY_FOO', AUTORUNNER_BLOCK.phases[1].condition_ids!)
  for (const rngValue of [0.0, 0.99]) {
    const h = new Harness()
    h.rngValue = rngValue
    const driver = new AutorunnerDriver(h.deps({
      getIdentifier: async () => 'participant-7',
      getEnrollmentTime: async () => h.now - 2 * DAY_MS,
    }))
    await driver.tick()
    assert.equal((h.storage.state as AutorunnerState).pinnedCondition, expected)
  }
})

test('a seed beats the identifier condition', async () => {
  const h = new Harness()
  const driver = new AutorunnerDriver(h.deps({
    getIdentifier: async () => 'participant-7',
    getConditionSeed: async () => 'arm-b',
    getEnrollmentTime: async () => h.now - 2 * DAY_MS,
  }))
  await driver.tick()
  assert.equal((h.storage.state as AutorunnerState).pinnedCondition, 'arm-b')
})

test('without an identifier the arm is rolled', async () => {
  const h = new Harness()
  h.rngValue = 0.99
  const driver = new AutorunnerDriver(h.deps({
    getIdentifier: async () => null,
    getEnrollmentTime: async () => h.now - 2 * DAY_MS,
  }))
  await driver.tick()
  assert.equal((h.storage.state as AutorunnerState).pinnedCondition, 'arm-b')
})
