// Thin service-worker driver for the lifecycle engine.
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

import {
  furthestReachablePhase,
  parseAutorunnerConfig,
  pickCondition,
} from './autorunner.mts'
import type { AutorunnerConfig, AutorunnerState, ConditionId, Phase } from './types.mts'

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
  // Apply a fetched phase config as the active configuration (updateConfiguration
  // full-replace + refreshConfiguration on the consumer side).
  applyPhaseConfig: (config: { [key: string]: unknown }) => Promise<void>

  // Whether the terminal data-push completion set is satisfied. The consumer
  // maps its own completion-event set (including any watchdog-recovered variant)
  // to this boolean so the module never hardcodes the consumer's spider names.
  isDataPushComplete: () => Promise<boolean>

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
    await this.advanceFrom(config, state)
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
  private async enterPhase(
    state: AutorunnerState,
    phase: Phase,
    from: string,
    enteredAt: number,
  ): Promise<void> {
    const conditionId = this.resolveConditionId(phase, state)
    state.pinnedCondition = phase.conditionIds !== undefined ? conditionId : state.pinnedCondition

    // Persist owned state BEFORE the fetch/apply side effects, so a worker kill
    // mid-apply leaves the state advanced (idempotent re-apply on next tick)
    // rather than stranded on the old phase.
    await this.deps.writeState(state)

    const fetched = await this.deps.fetchPhaseConfig(state.study_id, conditionId)
    if (fetched !== null) {
      await this.deps.applyPhaseConfig(fetched)
    } else {
      console.warn(`[rex-autorunner] phase "${phase.phase}" config fetch failed for condition "${conditionId}"`)
    }

    if (this.deps.emitPhaseEntered) {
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
  // randomized phase — the already-pinned choice, or a fresh pin rolled once.
  private resolveConditionId(phase: Phase, state: AutorunnerState): ConditionId {
    if (phase.conditionIds !== undefined) {
      if (state.pinnedCondition !== null) return state.pinnedCondition
      return pickCondition(phase.conditionIds, this.deps.rng)
    }
    return phase.conditionId!
  }
}
