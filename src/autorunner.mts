// PURE core of the config-driven study lifecycle engine.
//
// Everything here is decidable from data alone — config JSON, timestamps, an
// event boolean, an injected rng — and carries no chrome.* dependency. The
// driver (autorunner-driver.mts) is the only part that touches storage, alarms
// and rex-core messaging. Keeping this split is what lets the adversarial tests
// hit the whole decision surface without a browser.

import type {
  AutorunnerConfig,
  ConditionId,
  ParseResult,
  Phase,
  TimerTrigger,
  Trigger,
  TriggerContext,
  TriggerMode,
  WeightedCondition,
} from './types.mts'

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

    const phase: Phase = {
      phase: label,
      triggerMode: entry.trigger_mode === 'all' ? 'all' : 'any',
      triggers: parseTriggers(entry.triggers),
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

function parseTriggers(raw: unknown): Trigger[] {
  if (!Array.isArray(raw)) return []
  const triggers: Trigger[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const type = (entry as { type?: unknown }).type
    if (typeof type !== 'string') continue
    if (type === 'timer') {
      const duration = Number((entry as { duration_seconds?: unknown }).duration_seconds)
      triggers.push({ type: 'timer', duration_seconds: Number.isFinite(duration) ? duration : 0 })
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
