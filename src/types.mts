// Data model for the config-driven study lifecycle engine.
//
// Everything here is plain data: an `autorunner` config block parses into an
// AutorunnerConfig, the engine's owned progress lives in AutorunnerState, and
// triggers/phases mirror the config stanza documented in the spec. No chrome.*
// types appear here — the pure core in autorunner.mts operates only on these.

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
export interface Phase {
  phase: string
  conditionId?: ConditionId
  conditionIds?: Array<ConditionId | WeightedCondition>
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
