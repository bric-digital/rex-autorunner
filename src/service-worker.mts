// Config-driven study lifecycle engine.
//
// This module is a single source file on purpose: consumers compile the raw
// `.mts` through their own toolchain, and a cross-file relative import (e.g.
// `./types.mts`) trips consumers that lack `allowImportingTsExtensions`
// (TS5097). Keeping everything in one file sidesteps that and matches how the
// sibling rex-* modules are structured (single-file entry points).
//
// Two layers live here:
//   - The PURE core (types, parser/validator, trigger evaluator, assignment,
//     catch-up). Decidable from data alone — config JSON, timestamps, an event
//     boolean, an injected rng. No chrome.* dependency. This is what the
//     adversarial tests hit.
//   - The thin AutorunnerDriver at the bottom, whose only outside contact is
//     the injected AutorunnerDriverDeps callbacks (it never imports chrome.*).

import { sha256 } from '@bric/rex-core/common'

// -------------------------------------------------------------------------
// Data model
// -------------------------------------------------------------------------

export type ConditionId = string

// A weighted arm entry in a randomized phase's `condition_ids`.
export interface WeightedCondition {
  id: ConditionId
  weight: number
}

export interface TimerTrigger {
  type: 'timer'
  duration_seconds: number
}

export interface DataPushCompleteTrigger {
  type: 'data-push-complete'
}

// Unknown-type triggers are preserved so the evaluator can treat them as
// "not satisfied" rather than silently dropping them (a same-version config
// carrying an unknown type is a config bug, not a reason to advance).
export interface UnknownTrigger {
  type: string
}

export type Trigger = TimerTrigger | DataPushCompleteTrigger | UnknownTrigger

export type TriggerMode = 'any' | 'all'

// A single lifecycle phase. Either `conditionId` (fixed) or `conditionIds`
// (the one randomized arm) is set, never both — enforced by the validator.
// `forcedCondition` is a testing-only override of the randomized phase's roll
// (see resolveConditionId); it is only ever set alongside `conditionIds`.
export interface Phase {
  phase: string
  conditionId?: ConditionId
  conditionIds?: Array<ConditionId | WeightedCondition>
  forcedCondition?: ConditionId
  triggerMode: TriggerMode
  triggers: Trigger[]
}

export interface AutorunnerConfig {
  version: number
  phases: Phase[]
}

// The engine's OWNED source of truth for progress (see the central invariant in
// the spec). The consumer persists it under its own storage key. Never
// re-derived from the active REXConfiguration.
export interface AutorunnerState {
  study_id: string
  currentPhase: string
  phaseEnteredAt: { [phaseLabel: string]: number }
  pinnedCondition: ConditionId | null
  // The last phase whose config artifact was actually fetched + applied.
  // Distinct from currentPhase: currentPhase is stamped before the fetch/apply
  // side effects run, so a worker killed between the two leaves this behind —
  // the mismatch is what tells the next tick to retry the apply instead of
  // treating the phase as already handled. Absent (undefined) for state
  // persisted by an older engine version; treated as "never applied".
  lastAppliedPhase?: string
}

// Inputs the driver feeds the pure trigger evaluator. `now` and
// `dataPushComplete` are supplied by the driver (the module never reads the
// clock or the consumer's completion-event set itself).
export interface TriggerContext {
  phaseEnteredAt: number
  now: number
  dataPushComplete: boolean
}

// Outcome of parsing/validating an `autorunner` config block. `errors` disable
// the engine (first-phase-only, no advance); `warnings` are advisory.
export interface ParseResult {
  config: AutorunnerConfig | null
  errors: string[]
  warnings: string[]
}

// Narrow a Trigger to a timer. The UnknownTrigger member's `type: string`
// overlaps the literal members, so a bare `t.type === 'timer'` check does not
// narrow the union under strict TS — this predicate does.
function isTimer(trigger: Trigger): trigger is TimerTrigger {
  return trigger.type === 'timer'
}

// The config<->engine contract version this engine understands. See the spec's
// §2 version-gate: a config declaring a version above this is refused wholesale
// so the engine never guesses the semantics of a newer contract.
export const SUPPORTED_AUTORUNNER_VERSION = 1

// -------------------------------------------------------------------------
// Parser / validator
// -------------------------------------------------------------------------

// Parse and validate a raw `autorunner` config block into a typed model.
// Errors disable the engine (the study runs first-phase-only, never advances);
// warnings are advisory. This never throws — the alarm path must stay safe.
export function parseAutorunnerConfig(raw: unknown): ParseResult {
  const errors: string[] = []
  const warnings: string[] = []

  if (raw === null || typeof raw !== 'object') {
    errors.push('autorunner block missing or not an object')
    return { config: null, errors, warnings }
  }

  const block = raw as { autorunner_version?: unknown; phases?: unknown }

  // Version gate comes first: an unsupported contract is refused before we try
  // to interpret any phase. Missing version is this spec's baseline (v1).
  const version = block.autorunner_version === undefined ? 1 : Number(block.autorunner_version)
  if (!Number.isInteger(version)) {
    errors.push(`autorunner_version must be an integer, got ${String(block.autorunner_version)}`)
    return { config: null, errors, warnings }
  }
  if (version > SUPPORTED_AUTORUNNER_VERSION) {
    errors.push(`autorunner_version ${version} exceeds supported version ${SUPPORTED_AUTORUNNER_VERSION}; staying put`)
    return { config: null, errors, warnings }
  }

  if (!Array.isArray(block.phases) || block.phases.length === 0) {
    errors.push('autorunner.phases must be a non-empty array')
    return { config: null, errors, warnings }
  }

  const phases: Phase[] = []
  const seenLabels = new Set<string>()
  const conditionIdCounts = new Map<string, number>()
  let randomizedPhaseCount = 0

  for (let i = 0; i < block.phases.length; i++) {
    const entry = block.phases[i] as Record<string, unknown>
    const label = typeof entry.phase === 'string' ? entry.phase : ''
    if (label.length === 0) {
      errors.push(`phase at index ${i} is missing a string "phase" label`)
      continue
    }
    if (seenLabels.has(label)) {
      errors.push(`duplicate phase label "${label}"`)
      continue
    }
    seenLabels.add(label)

    const hasSingular = entry.condition_id !== undefined
    const hasPlural = entry.condition_ids !== undefined
    if (hasSingular && hasPlural) {
      errors.push(`phase "${label}" has both condition_id and condition_ids`)
      continue
    }
    if (!hasSingular && !hasPlural) {
      errors.push(`phase "${label}" has neither condition_id nor condition_ids`)
      continue
    }

    const hasForced = entry.forced_condition !== undefined
    if (hasForced && hasSingular) {
      errors.push(`phase "${label}" has forced_condition but is not the randomized (condition_ids) phase`)
      continue
    }

    const triggers = parseTriggers(entry.triggers, label, errors)
    if (triggers === null) continue

    const phase: Phase = {
      phase: label,
      triggerMode: entry.trigger_mode === 'all' ? 'all' : 'any',
      triggers,
    }

    if (hasSingular) {
      phase.conditionId = String(entry.condition_id)
      const count = (conditionIdCounts.get(phase.conditionId) ?? 0) + 1
      conditionIdCounts.set(phase.conditionId, count)
    } else {
      randomizedPhaseCount++
      const parsed = parseConditionIds(entry.condition_ids, label, errors)
      if (parsed === null) continue
      phase.conditionIds = parsed

      if (hasForced) {
        const forced = String(entry.forced_condition)
        const known = parsed.some((c) => (typeof c === 'string' ? c : c.id) === forced)
        if (!known) {
          errors.push(`phase "${label}" forced_condition "${forced}" is not one of its condition_ids`)
          continue
        }
        phase.forcedCondition = forced
        warnings.push(`phase "${label}" has forced_condition "${forced}" set — testing override, remove before real participants enroll`)
      }
    }

    phases.push(phase)
  }

  if (randomizedPhaseCount > 1) {
    errors.push(`only one condition_ids (randomized) phase is allowed, found ${randomizedPhaseCount}`)
  }

  for (const [conditionId, count] of conditionIdCounts) {
    if (count > 1) {
      warnings.push(`condition_id "${conditionId}" is used by ${count} phases; condition ids should be unique per study`)
    }
  }

  if (errors.length > 0) {
    return { config: null, errors, warnings }
  }

  const config: AutorunnerConfig = { version, phases }
  return { config, errors, warnings }
}

// Malformed trigger input is a parse error, never a silent coercion: a typo'd
// timer that coerced to duration 0 would advance the phase instantly, and a
// missing/mistyped `triggers` key that coerced to [] would silently make the
// phase terminal — both fail forward when the engine's promise is to fail
// safe. Terminal phases must therefore say `"triggers": []` explicitly.
function parseTriggers(raw: unknown, label: string, errors: string[]): Trigger[] | null {
  if (!Array.isArray(raw)) {
    errors.push(`phase "${label}" triggers must be an array (use [] for a terminal phase)`)
    return null
  }
  const triggers: Trigger[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') {
      errors.push(`phase "${label}" has a non-object trigger entry`)
      return null
    }
    const type = (entry as { type?: unknown }).type
    if (typeof type !== 'string') {
      errors.push(`phase "${label}" has a trigger entry without a string type`)
      return null
    }
    if (type === 'timer') {
      const duration = (entry as { duration_seconds?: unknown }).duration_seconds
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
        errors.push(`phase "${label}" timer duration_seconds must be a non-negative number, got ${String(duration)}`)
        return null
      }
      triggers.push({ type: 'timer', duration_seconds: duration })
    } else if (type === 'data-push-complete') {
      triggers.push({ type: 'data-push-complete' })
    } else {
      triggers.push({ type })
    }
  }
  return triggers
}

function parseConditionIds(
  raw: unknown,
  label: string,
  errors: string[],
): Array<ConditionId | WeightedCondition> | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`phase "${label}" condition_ids must be a non-empty array`)
    return null
  }
  const out: Array<ConditionId | WeightedCondition> = []
  for (const item of raw) {
    if (typeof item === 'string' || typeof item === 'number') {
      out.push(String(item))
    } else if (item !== null && typeof item === 'object') {
      const id = (item as { id?: unknown }).id
      // Without this check a weighted entry missing its id would silently
      // become the literal condition "undefined".
      if (typeof id !== 'string' && typeof id !== 'number') {
        errors.push(`phase "${label}" has a weighted condition_ids entry without an id`)
        return null
      }
      const weight = Number((item as { weight?: unknown }).weight)
      out.push({ id: String(id), weight: Number.isFinite(weight) && weight > 0 ? weight : 1 })
    } else {
      errors.push(`phase "${label}" has an invalid condition_ids entry`)
      return null
    }
  }
  return out
}

// -------------------------------------------------------------------------
// Trigger evaluator (single pure function — the deferred nested-boolean grammar
// slots in here without touching callers).
// -------------------------------------------------------------------------

// Is a single trigger satisfied given the per-phase context?
function isTriggerSatisfied(trigger: Trigger, context: TriggerContext): boolean {
  if (isTimer(trigger)) {
    const elapsedMs = context.now - context.phaseEnteredAt
    return elapsedMs >= trigger.duration_seconds * 1000
  }
  if (trigger.type === 'data-push-complete') {
    return context.dataPushComplete
  }
  // Unknown type: never satisfied (a same-version config carrying it is a bug,
  // not a reason to advance).
  return false
}

// Should the engine leave this phase? Combines the phase's triggers by mode.
// An empty trigger list is a terminal phase — never advances.
export function isAdvanceSatisfied(triggers: Trigger[], mode: TriggerMode, context: TriggerContext): boolean {
  if (triggers.length === 0) return false
  if (mode === 'all') {
    return triggers.every((t) => isTriggerSatisfied(t, context))
  }
  return triggers.some((t) => isTriggerSatisfied(t, context))
}

// -------------------------------------------------------------------------
// Assignment (uniform + weighted, injectable rng for deterministic tests)
// -------------------------------------------------------------------------

// Pick one condition from a randomized phase's `condition_ids`. rng() must
// return a value in [0, 1). Weighted entries with a missing/invalid weight
// default to 1 (enforced at parse time, re-guarded here for direct callers).
export function pickCondition(
  conditionIds: Array<ConditionId | WeightedCondition>,
  rng: () => number = Math.random,
): ConditionId {
  const weights = conditionIds.map((c) => {
    if (typeof c === 'string') return 1
    return Number.isFinite(c.weight) && c.weight > 0 ? c.weight : 1
  })
  const ids = conditionIds.map((c) => (typeof c === 'string' ? c : c.id))

  const total = weights.reduce((sum, w) => sum + w, 0)
  const target = rng() * total
  let cumulative = 0
  for (let i = 0; i < ids.length; i++) {
    cumulative += weights[i]
    if (target < cumulative) return ids[i]
  }
  return ids[ids.length - 1]
}

// The condition for a participant in a randomized phase. The same identifier
// gets the same condition in a study every time, so a participant who
// reinstalls returns to their condition. Different studies assign the same
// identifier independently.
export async function conditionForParticipant(
  identifier: string,
  studyId: string,
  conditionIds: Array<ConditionId | WeightedCondition>,
): Promise<ConditionId> {
  const digest = await sha256(JSON.stringify(['rex-autorunner-condition', studyId, identifier]))
  const fraction = parseInt(digest.slice(0, 8), 16) / 4294967296
  return pickCondition(conditionIds, () => fraction)
}

// The condition a participant gets in the study's randomized phase: the
// phase's forced_condition when set, otherwise their identifier's condition.
// Null when the study has no randomized phase.
export async function participantArm(config: AutorunnerConfig, identifier: string, studyId: string): Promise<ConditionId | null> {
  const arm = config.phases.find((phase) => phase.conditionIds !== undefined)
  if (arm === undefined) return null
  if (arm.forcedCondition !== undefined) return arm.forcedCondition
  return conditionForParticipant(identifier, studyId, arm.conditionIds!)
}

// -------------------------------------------------------------------------
// Catch-up: furthest reachable phase in a single tick.
// -------------------------------------------------------------------------

export interface CatchUpContext {
  currentPhase: string
  phaseEnteredAt: { [phaseLabel: string]: number }
  now: number
  dataPushComplete: boolean
}

// Walk forward from the current phase through consecutive advance-satisfied
// phases and return the furthest reachable phase label. Walking STOPS at the
// first phase whose advance is not satisfied — in particular an `all`-mode
// phase still awaiting `data-push-complete` blocks the walk and is never
// time-skipped. Only the current phase's persisted entry time is known; each
// step past a phase assumes the phase would have been entered the instant its
// predecessor's advance was satisfied (per-phase clocks accumulate, they do not
// share an enrollment offset). We therefore only step past a phase whose own
// duration fits inside the elapsed budget.
export function furthestReachablePhase(config: AutorunnerConfig, context: CatchUpContext): string {
  const index = config.phases.findIndex((p) => p.phase === context.currentPhase)
  if (index < 0) return context.currentPhase

  let currentIndex = index
  // Entry time of the phase we are evaluating. Seeded from the persisted entry
  // of the current phase; advanced by each stepped phase's duration.
  let enteredAt = context.phaseEnteredAt[context.currentPhase]
  if (typeof enteredAt !== 'number') enteredAt = context.now

  while (currentIndex < config.phases.length - 1) {
    const phase = config.phases[currentIndex]
    const satisfied = isAdvanceSatisfied(phase.triggers, phase.triggerMode, {
      phaseEnteredAt: enteredAt,
      now: context.now,
      dataPushComplete: context.dataPushComplete,
    })
    if (!satisfied) break

    // The randomized phase is only ever pinned by enterPhase, which the walk
    // never calls for phases it steps OVER (only the final landed-on phase is
    // entered). Stepping past it here — even though its own advance is
    // satisfied — would strand it unpinned forever. Stop the walk here
    // instead: land ON it (enterPhase pins it this tick) and catch up further
    // from there on the next tick. Does not apply to currentIndex === index
    // (we are leaving the CURRENT phase, already pinned on a prior entry).
    if (phase.conditionIds !== undefined && currentIndex !== index) break

    // We can only assume the next phase's entry time for a pure `timer`
    // advance (entry = enteredAt + duration). If a non-timer trigger (e.g.
    // data-push-complete) is what satisfied this phase, we cannot know when it
    // fired, so we stop advancing the simulated clock and land on the next
    // phase now.
    const timerAdvance = phase.triggerMode === 'all'
      ? phase.triggers.every((t) => t.type === 'timer')
      : firstSatisfiedIsTimer(phase, enteredAt, context)

    currentIndex++
    if (timerAdvance) {
      enteredAt += maxTimerDuration(phase) * 1000
    } else {
      // Non-timer advance: the newly entered phase's clock starts now.
      enteredAt = context.now
    }
  }

  return config.phases[currentIndex].phase
}

function firstSatisfiedIsTimer(phase: Phase, enteredAt: number, context: CatchUpContext): boolean {
  // Under `any`, advance was satisfied by at least one trigger. If a timer is
  // among the satisfied ones, treat entry-time as deterministic.
  return phase.triggers.some((t) =>
    isTimer(t) && context.now - enteredAt >= t.duration_seconds * 1000,
  )
}

function maxTimerDuration(phase: Phase): number {
  let max = 0
  for (const t of phase.triggers) {
    if (isTimer(t) && t.duration_seconds > max) max = t.duration_seconds
  }
  return max
}

// -------------------------------------------------------------------------
// Thin service-worker driver.
//
// The driver is the ONLY part of the module that talks to the outside world,
// and even that is through injected callbacks — it never imports chrome.* or
// any consumer specific (study ids, condition ids, spider event names, URL
// shapes). The consumer supplies those as the AutorunnerDriverDeps below, so
// the module stays client-agnostic and every seam is a plain function the
// adversarial tests can fake without a browser.
//
// The central invariant (see spec §2): the engine reads its progress ONLY from
// its own persisted AutorunnerState, never from the active configuration. A
// config refresh from any source is a separate concern the driver does not act
// on — `tick()` advances from state + clock, and applying a phase config is a
// one-way side effect of *entering* a phase.
// -------------------------------------------------------------------------

export interface PhaseEnteredEvent {
  from: string
  to: string
  condition_id: ConditionId
  phase_entered_at: number
  elapsed_seconds: number
}

// The consumer-provided seams. Everything the driver needs from the outside is
// a callback here; the module supplies none of it. Config/identifier access
// MUST route through rex-core on the consumer side (getIdentifier /
// fetchConfiguration / updateConfiguration / refreshConfiguration) — the driver
// never reads chrome.storage for rexIdentifier or REXConfiguration itself.
export interface AutorunnerDriverDeps {
  // The raw `autorunner` block from the onboarding config (consumer pulls it via
  // rex-core fetchConfiguration and hands us the block).
  getAutorunnerBlock: () => Promise<unknown>
  // The study this config belongs to (drives the study-identity guard).
  getStudyId: () => Promise<string>
  // Enrollment timestamp (rexOnboardingQualified.timestamp) anchoring phase[0];
  // null when not yet enrolled (falls back to install time).
  getEnrollmentTime: () => Promise<number | null>
  getInstallTime: () => Promise<number | null>

  // Owned progress persistence (the consumer's autorunner-state storage key).
  // The single source of truth — never re-derived from the active config.
  readState: () => Promise<AutorunnerState | null>
  writeState: (state: AutorunnerState) => Promise<void>

  // Fetch a phase's resolved config artifact (study+condition GET). The
  // consumer owns the URL shape and returns the parsed config (or null on
  // failure).
  fetchPhaseConfig: (studyId: string, conditionId: ConditionId) => Promise<{ name?: unknown; [key: string]: unknown } | null>
  // Apply a fetched phase config as the active configuration. On the consumer
  // side this is a full-replace via rex-core updateConfiguration — NOT
  // refreshConfiguration, which would re-pull configuration_url and clobber
  // the phase config just applied.
  applyPhaseConfig: (config: { [key: string]: unknown }) => Promise<void>

  // Whether the terminal data-push completion set is satisfied. The consumer
  // maps its own completion-event set (including any watchdog-recovered variant)
  // to this boolean so the module never hardcodes the consumer's spider names.
  isDataPushComplete: () => Promise<boolean>

  // An assignment of record made OUTSIDE the engine (e.g. a consent-time roll
  // the panel already keys on). Consulted once, when the randomized phase
  // needs a fresh pin: an existing pin always wins, then forcedCondition (the
  // loudly-warned testing override), then a non-null seed, then the
  // participant's condition, then the rng roll.
  // A seed missing from the phase's condition_ids is honored with a warning —
  // re-rolling would silently break the assignment of record, whereas the
  // resulting fetch failures are visible and fail-safe. Optional.
  getConditionSeed?: () => Promise<ConditionId | null>

  // The participant's identifier, through rex-core getIdentifier. When there is
  // one, a fresh pin is conditionForParticipant(identifier, study, condition_ids)
  // rather than an rng roll. Optional.
  getIdentifier?: () => Promise<string | null>

  // Emit a record-of-transition event (autorunner-phase-entered). Optional.
  emitPhaseEntered?: (event: PhaseEnteredEvent) => Promise<void>

  // Injectable clock + rng for deterministic tests.
  now: () => number
  rng: () => number
}

export class AutorunnerDriver {
  private readonly deps: AutorunnerDriverDeps
  // In-memory guard so a mid-flight advance cannot double-fire within one worker
  // lifetime. Deliberately NOT persisted (MV3 rule): a fresh worker clears it,
  // so a suspend-mid-advance can never strand the engine. The persisted state
  // (AutorunnerState) is the only durable thing, and it is safe to re-read.
  private advancing = false

  constructor(deps: AutorunnerDriverDeps) {
    this.deps = deps
  }

  // Evaluate advancement once. Called on every alarm tick and after relevant
  // completion events. Safe to call concurrently — the in-memory guard drops
  // overlapping calls within one worker.
  async tick(): Promise<void> {
    if (this.advancing) return
    this.advancing = true
    try {
      await this.run()
    } catch (error) {
      // Never let the alarm path throw.
      console.warn('[rex-autorunner] tick failed:', error)
    } finally {
      this.advancing = false
    }
  }

  private async run(): Promise<void> {
    const block = await this.deps.getAutorunnerBlock()
    const { config, errors, warnings } = parseAutorunnerConfig(block)
    for (const warning of warnings) console.warn('[rex-autorunner] config warning:', warning)
    if (config === null) {
      for (const error of errors) console.warn('[rex-autorunner] config disabled:', error)
      return // engine disabled: first-phase-only, no advance, no throw
    }

    const studyId = await this.deps.getStudyId()
    const state = await this.ensureState(config, studyId)
    await this.repairStrandedApply(config, state)
    await this.advanceFrom(config, state)
  }

  // A worker killed between enterPhase's writeState and its fetch/apply left
  // currentPhase advanced but lastAppliedPhase behind. advanceFrom only acts
  // when the target phase differs from currentPhase, so without this repair
  // the stranded phase's config would never be (re)applied.
  private async repairStrandedApply(config: AutorunnerConfig, state: AutorunnerState): Promise<void> {
    if (state.lastAppliedPhase === state.currentPhase) return
    const phase = config.phases.find((p) => p.phase === state.currentPhase)
    if (phase === undefined) return
    const enteredAt = state.phaseEnteredAt[state.currentPhase] ?? this.deps.now()
    await this.enterPhase(state, phase, state.currentPhase, enteredAt, { emitEvent: false })
  }

  // Load the owned state, initializing it on first run and re-initializing it
  // when the study changed underneath the participant (stale per-phase timers
  // are meaningless across studies). Entering phases[0] applies its config.
  private async ensureState(config: AutorunnerConfig, studyId: string): Promise<AutorunnerState> {
    const existing = await this.deps.readState()
    const firstPhase = config.phases[0]

    if (existing !== null && existing.study_id === studyId) {
      return existing
    }

    if (existing !== null && existing.study_id !== studyId) {
      console.warn(`[rex-autorunner] study changed from "${existing.study_id}" to "${studyId}"; re-initializing at phases[0]`)
    }

    const anchor = await this.firstPhaseAnchor()
    const state: AutorunnerState = {
      study_id: studyId,
      currentPhase: firstPhase.phase,
      phaseEnteredAt: { [firstPhase.phase]: anchor },
      pinnedCondition: null,
    }
    await this.enterPhase(state, firstPhase, '', anchor)
    return state
  }

  // First phase's entry anchors at enrollment, falling back to install time,
  // finally to now — preserving the old maybeSwitchConfiguration anchor logic.
  private async firstPhaseAnchor(): Promise<number> {
    const enrollment = await this.deps.getEnrollmentTime()
    if (typeof enrollment === 'number') return enrollment
    const install = await this.deps.getInstallTime()
    if (typeof install === 'number') return install
    return this.deps.now()
  }

  // Compute the furthest reachable phase in one tick (time catch-up, blocked by
  // unsatisfied all-mode/event phases) and, if it differs from the current
  // phase, enter it. Only the landed-on phase's config is applied — skipped
  // phases are never briefly applied.
  private async advanceFrom(config: AutorunnerConfig, state: AutorunnerState): Promise<void> {
    const dataPushComplete = await this.deps.isDataPushComplete()
    const now = this.deps.now()

    const target = furthestReachablePhase(config, {
      currentPhase: state.currentPhase,
      phaseEnteredAt: state.phaseEnteredAt,
      now,
      dataPushComplete,
    })
    if (target === state.currentPhase) return

    const from = state.currentPhase
    const targetPhase = config.phases.find((p) => p.phase === target)!
    // Stamp entry only if this phase was never entered before (one-directional;
    // a phase is entered at most once).
    if (typeof state.phaseEnteredAt[target] !== 'number') {
      state.phaseEnteredAt[target] = now
    }
    state.currentPhase = target
    await this.enterPhase(state, targetPhase, from, state.phaseEnteredAt[target])
  }

  // Entering a phase: pin the randomized arm if this is that phase (once, never
  // re-rolled), fetch the phase's config artifact, apply it, persist state, and
  // emit the transition event. Re-applying a phase config is idempotent.
  //
  // Persisting state happens BEFORE the fetch/apply side effects, so a worker
  // kill between the two leaves currentPhase advanced but lastAppliedPhase
  // behind — repairStrandedApply detects that mismatch on the next tick and
  // calls back in here (with emitEvent: false, since "from" is meaningless for
  // a retry) to finish the apply that never happened.
  private async enterPhase(
    state: AutorunnerState,
    phase: Phase,
    from: string,
    enteredAt: number,
    options: { emitEvent: boolean } = { emitEvent: true },
  ): Promise<void> {
    const conditionId = await this.resolveConditionId(phase, state)
    state.pinnedCondition = phase.conditionIds !== undefined ? conditionId : state.pinnedCondition
    await this.deps.writeState(state)

    const fetched = await this.deps.fetchPhaseConfig(state.study_id, conditionId)
    if (fetched !== null) {
      await this.deps.applyPhaseConfig(fetched)
      state.lastAppliedPhase = phase.phase
      await this.deps.writeState(state)
    } else {
      console.warn(`[rex-autorunner] phase "${phase.phase}" config fetch failed for condition "${conditionId}"`)
    }

    if (options.emitEvent && this.deps.emitPhaseEntered) {
      await this.deps.emitPhaseEntered({
        from,
        to: phase.phase,
        condition_id: conditionId,
        phase_entered_at: enteredAt,
        elapsed_seconds: Math.round((this.deps.now() - enteredAt) / 1000),
      })
    }
  }

  // The condition id for a phase: the fixed condition_id, or — for the one
  // randomized phase — the already-pinned choice, or a fresh pin (forced by
  // config if `forcedCondition` is set, else the consumer's getConditionSeed
  // assignment of record, else the participant's condition from their
  // identifier, otherwise rolled via rng).
  private async resolveConditionId(phase: Phase, state: AutorunnerState): Promise<ConditionId> {
    if (phase.conditionIds !== undefined) {
      if (state.pinnedCondition !== null) return state.pinnedCondition
      if (phase.forcedCondition !== undefined) return phase.forcedCondition
      const seed = this.deps.getConditionSeed === undefined ? null : await this.deps.getConditionSeed()
      if (seed !== null && seed.length > 0) {
        const known = phase.conditionIds.some((c) => (typeof c === 'string' ? c : c.id) === seed)
        if (!known) {
          console.warn(`[rex-autorunner] condition seed "${seed}" is not among phase "${phase.phase}" condition_ids; honoring it anyway`)
        }
        return seed
      }
      const identifier = this.deps.getIdentifier === undefined ? null : await this.deps.getIdentifier()
      if (identifier !== null && identifier.length > 0) {
        return conditionForParticipant(identifier, state.study_id, phase.conditionIds)
      }
      return pickCondition(phase.conditionIds, this.deps.rng)
    }
    return phase.conditionId!
  }
}
