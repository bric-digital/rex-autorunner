import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SUPPORTED_AUTORUNNER_VERSION,
  parseAutorunnerConfig,
  isAdvanceSatisfied,
  pickCondition,
  conditionForParticipant,
  participantArm,
  furthestReachablePhase,
} from '../../src/service-worker.mts'

// A deterministic rng that walks a fixed sequence of [0,1) values.
function seededRng(values: number[]): () => number {
  let i = 0
  return () => values[i++ % values.length]
}

const HOUR = 3600
const DAY = 86400

// -------------------------------------------------------------------------
// Parser / validator
// -------------------------------------------------------------------------

test('parser: a well-formed block parses into a typed model', () => {
  const { config, errors } = parseAutorunnerConfig({
    autorunner_version: 1,
    phases: [
      { phase: 'onboarding', condition_id: 'onboarding', triggers: [{ type: 'timer', duration_seconds: DAY }] },
      { phase: 'arm', condition_ids: ['a', 'b'], triggers: [{ type: 'timer', duration_seconds: 7 * DAY }] },
      { phase: 'offboarding', condition_id: 'offboarding', triggers: [] },
    ],
  })
  assert.equal(errors.length, 0)
  assert.ok(config)
  assert.equal(config!.version, 1)
  assert.equal(config!.phases.length, 3)
  assert.equal(config!.phases[0].triggerMode, 'any') // default
})

test('parser: absent version is treated as v1', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'p', condition_id: 'c', triggers: [] }],
  })
  assert.equal(errors.length, 0)
  assert.equal(config!.version, 1)
})

test('version gate: version above supported disables the engine', () => {
  const { config, errors } = parseAutorunnerConfig({
    autorunner_version: SUPPORTED_AUTORUNNER_VERSION + 1,
    phases: [{ phase: 'p', condition_id: 'c', triggers: [] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /version/i.test(e)))
})

test('validator: rejects more than one condition_ids phase', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [
      { phase: 'a', condition_ids: ['x'], triggers: [] },
      { phase: 'b', condition_ids: ['y'], triggers: [] },
    ],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /condition_ids/.test(e)))
})

test('validator: rejects a phase with both condition_id and condition_ids', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'a', condition_id: 'x', condition_ids: ['y'], triggers: [] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /both/i.test(e)))
})

test('validator: rejects duplicate phase labels', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [
      { phase: 'dup', condition_id: 'x', triggers: [] },
      { phase: 'dup', condition_id: 'y', triggers: [] },
    ],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /duplicate/i.test(e)))
})

test('validator: warns (not errors) on two phases sharing a condition_id', () => {
  const { config, errors, warnings } = parseAutorunnerConfig({
    phases: [
      { phase: 'a', condition_id: 'same', triggers: [] },
      { phase: 'b', condition_id: 'same', triggers: [] },
    ],
  })
  assert.equal(errors.length, 0)
  assert.ok(config)
  assert.ok(warnings.some((w) => /condition_id/.test(w)))
})

test('validator: forced_condition on the randomized phase parses into phase.forcedCondition', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'arm', condition_ids: ['a', 'b'], forced_condition: 'b', triggers: [] }],
  })
  assert.equal(errors.length, 0)
  assert.equal(config!.phases[0].forcedCondition, 'b')
})

test('validator: rejects forced_condition on a fixed condition_id phase', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'p', condition_id: 'c', forced_condition: 'c', triggers: [] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /forced_condition/.test(e)))
})

test('validator: rejects a forced_condition not present in condition_ids', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'arm', condition_ids: ['a', 'b'], forced_condition: 'nope', triggers: [] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /forced_condition/.test(e)))
})

test('validator: a valid forced_condition warns rather than errors', () => {
  const { config, errors, warnings } = parseAutorunnerConfig({
    phases: [{ phase: 'arm', condition_ids: ['a', 'b'], forced_condition: 'a', triggers: [] }],
  })
  assert.equal(errors.length, 0)
  assert.ok(config)
  assert.ok(warnings.some((w) => /forced_condition/.test(w)))
})

test('validator: missing/invalid block disables the engine without throwing', () => {
  for (const bad of [null, undefined, {}, { phases: 'nope' }, { phases: [] }]) {
    const result = parseAutorunnerConfig(bad)
    assert.equal(result.config, null)
    assert.ok(result.errors.length > 0)
  }
})

test('validator: a non-numeric duration_seconds is a parse error, not an instant timer', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'p', condition_id: 'c', triggers: [{ type: 'timer', duration_seconds: '7 days' }] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /duration_seconds/.test(e)))
})

test('validator: a negative duration_seconds is a parse error', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'p', condition_id: 'c', triggers: [{ type: 'timer', duration_seconds: -60 }] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /duration_seconds/.test(e)))
})

test('validator: a weighted condition_ids entry missing its id is a parse error', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'arm', condition_ids: [{ weight: 3 }, { id: 'b', weight: 1 }], triggers: [] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /condition_ids/.test(e)))
})

test('validator: a missing triggers key is a parse error (terminal must be an explicit [])', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'p', condition_id: 'c' }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /triggers/.test(e)))
})

test('validator: a non-array triggers value is a parse error', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'p', condition_id: 'c', triggers: { type: 'timer', duration_seconds: DAY } }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /triggers/.test(e)))
})

test('validator: a trigger entry without a string type is a parse error', () => {
  const { config, errors } = parseAutorunnerConfig({
    phases: [{ phase: 'p', condition_id: 'c', triggers: [{ duration_seconds: DAY }] }],
  })
  assert.equal(config, null)
  assert.ok(errors.some((e) => /trigger/.test(e)))
})

// -------------------------------------------------------------------------
// Trigger evaluator
// -------------------------------------------------------------------------

test('timer: fires at/after per-phase-elapsed boundary, not before', () => {
  const triggers = [{ type: 'timer' as const, duration_seconds: DAY }]
  const entered = 1_000_000_000_000
  // one ms before due
  assert.equal(isAdvanceSatisfied(triggers, 'any', { phaseEnteredAt: entered, now: entered + DAY * 1000 - 1, dataPushComplete: false }), false)
  // exactly due
  assert.equal(isAdvanceSatisfied(triggers, 'any', { phaseEnteredAt: entered, now: entered + DAY * 1000, dataPushComplete: false }), true)
  // well after
  assert.equal(isAdvanceSatisfied(triggers, 'any', { phaseEnteredAt: entered, now: entered + DAY * 5000, dataPushComplete: false }), true)
})

test('timer: elapsed is measured from phase entry, not enrollment (late entry still gets full duration)', () => {
  const triggers = [{ type: 'timer' as const, duration_seconds: DAY }]
  const lateEntry = 5_000_000_000_000
  assert.equal(isAdvanceSatisfied(triggers, 'any', { phaseEnteredAt: lateEntry, now: lateEntry + DAY * 1000 - 1, dataPushComplete: false }), false)
  assert.equal(isAdvanceSatisfied(triggers, 'any', { phaseEnteredAt: lateEntry, now: lateEntry + DAY * 1000, dataPushComplete: false }), true)
})

test('trigger_mode all: requires every trigger', () => {
  const triggers = [
    { type: 'timer' as const, duration_seconds: DAY },
    { type: 'data-push-complete' as const },
  ]
  const entered = 0
  // time elapsed but data not drained -> must NOT advance
  assert.equal(isAdvanceSatisfied(triggers, 'all', { phaseEnteredAt: entered, now: DAY * 1000, dataPushComplete: false }), false)
  // both satisfied
  assert.equal(isAdvanceSatisfied(triggers, 'all', { phaseEnteredAt: entered, now: DAY * 1000, dataPushComplete: true }), true)
})

test('trigger_mode any (and default): one satisfied trigger advances', () => {
  const triggers = [
    { type: 'timer' as const, duration_seconds: DAY },
    { type: 'data-push-complete' as const },
  ]
  const entered = 0
  // data drained early, timer not yet due -> advance under any
  assert.equal(isAdvanceSatisfied(triggers, 'any', { phaseEnteredAt: entered, now: HOUR * 1000, dataPushComplete: true }), true)
})

test('a lone timer with mode all still fires on time', () => {
  const triggers = [{ type: 'timer' as const, duration_seconds: DAY }]
  assert.equal(isAdvanceSatisfied(triggers, 'all', { phaseEnteredAt: 0, now: DAY * 1000, dataPushComplete: false }), true)
})

test('unknown trigger type is never satisfied', () => {
  const triggers = [{ type: 'moon-phase' }]
  assert.equal(isAdvanceSatisfied(triggers, 'any', { phaseEnteredAt: 0, now: DAY * 99999 * 1000, dataPushComplete: true }), false)
  // under all, an unknown type also blocks
  const mixed = [{ type: 'timer' as const, duration_seconds: DAY }, { type: 'moon-phase' }]
  assert.equal(isAdvanceSatisfied(mixed, 'all', { phaseEnteredAt: 0, now: DAY * 1000, dataPushComplete: true }), false)
})

test('empty triggers is a terminal phase (never advances)', () => {
  assert.equal(isAdvanceSatisfied([], 'any', { phaseEnteredAt: 0, now: DAY * 1000, dataPushComplete: true }), false)
  assert.equal(isAdvanceSatisfied([], 'all', { phaseEnteredAt: 0, now: DAY * 1000, dataPushComplete: true }), false)
})

// -------------------------------------------------------------------------
// Assignment
// -------------------------------------------------------------------------

test('assignment: single-element list is always chosen', () => {
  assert.equal(pickCondition(['only'], seededRng([0.0])), 'only')
  assert.equal(pickCondition(['only'], seededRng([0.999999])), 'only')
})

test('assignment: uniform picks by rng bucket', () => {
  const ids = ['a', 'b', 'c', 'd']
  assert.equal(pickCondition(ids, seededRng([0.0])), 'a')
  assert.equal(pickCondition(ids, seededRng([0.26])), 'b')
  assert.equal(pickCondition(ids, seededRng([0.5])), 'c')
  assert.equal(pickCondition(ids, seededRng([0.99])), 'd')
})

test('assignment: weighted respects weights', () => {
  const ids = [
    { id: 'rare', weight: 1 },
    { id: 'common', weight: 3 },
  ]
  // total weight 4; rng < 0.25 -> rare, else common
  assert.equal(pickCondition(ids, seededRng([0.1])), 'rare')
  assert.equal(pickCondition(ids, seededRng([0.24])), 'rare')
  assert.equal(pickCondition(ids, seededRng([0.26])), 'common')
  assert.equal(pickCondition(ids, seededRng([0.99])), 'common')
})

test('assignment: malformed weight defaults to 1', () => {
  const ids = [
    { id: 'a', weight: NaN as unknown as number },
    { id: 'b' } as { id: string; weight: number },
  ]
  // both default to weight 1 -> total 2, boundary at 0.5
  assert.equal(pickCondition(ids, seededRng([0.4])), 'a')
  assert.equal(pickCondition(ids, seededRng([0.6])), 'b')
})

test('assignment: distribution roughly matches weights over many draws', () => {
  const ids = [
    { id: 'a', weight: 1 },
    { id: 'b', weight: 4 },
  ]
  // deterministic sweep across [0,1)
  let a = 0
  let b = 0
  for (let i = 0; i < 1000; i++) {
    const pick = pickCondition(ids, seededRng([i / 1000]))
    if (pick === 'a') a++
    else b++
  }
  // a should be ~1/5, b ~4/5
  assert.ok(a > 150 && a < 250, `a=${a}`)
  assert.ok(b > 750 && b < 850, `b=${b}`)
})

// -------------------------------------------------------------------------
// Catch-up: furthest reachable phase
// -------------------------------------------------------------------------

const CATCHUP_PHASES = [
  { phase: 'p0', condition_id: 'c0', triggers: [{ type: 'timer', duration_seconds: DAY }] },
  { phase: 'p1', condition_id: 'c1', triggers: [{ type: 'timer', duration_seconds: DAY }] },
  {
    phase: 'p2',
    condition_id: 'c2',
    trigger_mode: 'all',
    triggers: [{ type: 'timer', duration_seconds: DAY }, { type: 'data-push-complete' }],
  },
  { phase: 'p3', condition_id: 'c3', triggers: [] },
]

function catchupConfig() {
  const { config } = parseAutorunnerConfig({ phases: CATCHUP_PHASES })
  assert.ok(config)
  return config!
}

test('catch-up: walks forward across several elapsed timer boundaries in one tick', () => {
  const config = catchupConfig()
  // entered p0 at t=0; 2.5 days elapsed; data not drained.
  // p0 (1d) satisfied, p1 (1d) satisfied, p2 blocked by data-push. Land on p2.
  const target = furthestReachablePhase(config, {
    currentPhase: 'p0',
    phaseEnteredAt: { p0: 0 },
    now: 2.5 * DAY * 1000,
    dataPushComplete: false,
  })
  assert.equal(target, 'p2')
})

test('catch-up: stops at an all-mode phase awaiting data-push-complete (never time-skipped)', () => {
  const config = catchupConfig()
  // 100 days elapsed but data never drained: must still stop at p2, not reach p3.
  const target = furthestReachablePhase(config, {
    currentPhase: 'p0',
    phaseEnteredAt: { p0: 0 },
    now: 100 * DAY * 1000,
    dataPushComplete: false,
  })
  assert.equal(target, 'p2')
})

test('catch-up: once data drains, the all-mode phase releases to the terminal phase', () => {
  const config = catchupConfig()
  const target = furthestReachablePhase(config, {
    currentPhase: 'p0',
    phaseEnteredAt: { p0: 0 },
    now: 100 * DAY * 1000,
    dataPushComplete: true,
  })
  assert.equal(target, 'p3')
})

test('catch-up: not enough time elapsed stays put', () => {
  const config = catchupConfig()
  const target = furthestReachablePhase(config, {
    currentPhase: 'p0',
    phaseEnteredAt: { p0: 0 },
    now: HOUR * 1000,
    dataPushComplete: false,
  })
  assert.equal(target, 'p0')
})

test('catch-up: uses the CURRENT phase entry time, only stepping past phases whose own duration fits', () => {
  const config = catchupConfig()
  // Already in p1, entered at t=1d. 1.5d elapsed since then -> p1 satisfied,
  // p2 blocked. Land on p2. p0 is behind us and never revisited.
  const target = furthestReachablePhase(config, {
    currentPhase: 'p1',
    phaseEnteredAt: { p0: 0, p1: DAY * 1000 },
    now: DAY * 1000 + 1.5 * DAY * 1000,
    dataPushComplete: false,
  })
  assert.equal(target, 'p2')
})

test('catch-up: terminal phase stays terminal', () => {
  const config = catchupConfig()
  const target = furthestReachablePhase(config, {
    currentPhase: 'p3',
    phaseEnteredAt: { p3: 0 },
    now: 100 * DAY * 1000,
    dataPushComplete: true,
  })
  assert.equal(target, 'p3')
})

// -------------------------------------------------------------------------
// Catch-up must never skip PAST the randomized phase unpinned (it may land
// on it, but the walk must not step beyond it in the same tick).
// -------------------------------------------------------------------------

const RANDOMIZED_MIDWALK_PHASES = [
  { phase: 'p0', condition_id: 'c0', triggers: [{ type: 'timer', duration_seconds: HOUR }] },
  { phase: 'arm', condition_ids: ['a', 'b'], triggers: [{ type: 'timer', duration_seconds: HOUR }] },
  { phase: 'p2', condition_id: 'c2', triggers: [] },
]

function randomizedMidwalkConfig() {
  const { config } = parseAutorunnerConfig({ phases: RANDOMIZED_MIDWALK_PHASES })
  assert.ok(config)
  return config!
}

test('catch-up: stops ON the randomized phase even though its own timer is also already satisfied', () => {
  const config = randomizedMidwalkConfig()
  // Both p0's and arm's 1-hour timers are satisfied by 3 hours elapsed — the
  // old behavior would walk straight through arm to the terminal p2. The walk
  // must land on arm instead, so the next tick's enterPhase can pin it.
  const target = furthestReachablePhase(config, {
    currentPhase: 'p0',
    phaseEnteredAt: { p0: 0 },
    now: 3 * HOUR * 1000,
    dataPushComplete: false,
  })
  assert.equal(target, 'arm')
})

test('catch-up: a currentPhase already ON the randomized phase still catches up normally past it', () => {
  const config = randomizedMidwalkConfig()
  // Once arm has actually been entered (and thus pinned by enterPhase on a
  // prior tick), further catch-up past it into p2 is unaffected — the
  // mandatory stop only applies to WALKING INTO/THROUGH arm, not leaving it.
  const target = furthestReachablePhase(config, {
    currentPhase: 'arm',
    phaseEnteredAt: { p0: 0, arm: HOUR * 1000 },
    now: HOUR * 1000 + HOUR * 1000,
    dataPushComplete: false,
  })
  assert.equal(target, 'p2')
})

test('conditionForParticipant gives an identifier the same condition every time in a study', async () => {
  const ids = ['control', 'treatment']
  const first = await conditionForParticipant('participant-1', 'study-a', ids)
  for (let i = 0; i < 5; i++) {
    assert.equal(await conditionForParticipant('participant-1', 'study-a', ids), first)
  }
})

test('conditionForParticipant spreads identifiers evenly across equal conditions', async () => {
  const counts: { [id: string]: number } = { control: 0, treatment: 0 }
  for (let i = 0; i < 1000; i++) {
    counts[await conditionForParticipant(`participant-${i}`, 'study-a', ['control', 'treatment'])] += 1
  }
  assert.ok(counts.control > 440 && counts.treatment > 440, JSON.stringify(counts))
})

test('conditionForParticipant follows condition weights', async () => {
  const counts: { [id: string]: number } = { rare: 0, common: 0 }
  const ids = [{ id: 'rare', weight: 1 }, { id: 'common', weight: 3 }]
  for (let i = 0; i < 2000; i++) {
    counts[await conditionForParticipant(`participant-${i}`, 'study-a', ids)] += 1
  }
  assert.ok(counts.rare > 400 && counts.rare < 600, JSON.stringify(counts))
})

test('conditionForParticipant assigns the same identifier independently in another study', async () => {
  let differs = 0
  for (let i = 0; i < 100; i++) {
    const a = await conditionForParticipant(`participant-${i}`, 'study-a', ['control', 'treatment'])
    const b = await conditionForParticipant(`participant-${i}`, 'study-b', ['control', 'treatment'])
    if (a !== b) differs += 1
  }
  assert.ok(differs > 30 && differs < 70, `differs ${differs}`)
})

test('participantArm is the identifier condition in the randomized phase', async () => {
  const { config } = parseAutorunnerConfig({
    autorunner_version: 1,
    phases: [
      { phase: 'onboarding', condition_id: 'onboarding', triggers: [{ type: 'timer', duration_seconds: 60 }] },
      { phase: 'arm', condition_ids: ['1', '2'], triggers: [] },
    ],
  })
  assert.equal(await participantArm(config!, 'participant-1', 'study-a'), await conditionForParticipant('participant-1', 'study-a', ['1', '2']))
})

test('participantArm honors the randomized phase forced_condition', async () => {
  const { config } = parseAutorunnerConfig({
    autorunner_version: 1,
    phases: [{ phase: 'arm', condition_ids: ['1', '2'], forced_condition: '2', triggers: [] }],
  })
  for (let i = 0; i < 10; i++) {
    assert.equal(await participantArm(config!, `participant-${i}`, 'study-a'), '2')
  }
})

test('participantArm is null without a randomized phase', async () => {
  const { config } = parseAutorunnerConfig({
    autorunner_version: 1,
    phases: [{ phase: 'only', condition_id: 'only', triggers: [] }],
  })
  assert.equal(await participantArm(config!, 'participant-1', 'study-a'), null)
})
