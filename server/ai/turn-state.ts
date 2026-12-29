import type { WorkspaceRecovery } from "./workspace-recovery.js"
import type { Delivery } from "./schemas/delivery.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"
import type { DeliveryFact } from "./delivery-facts.js"
import type { Checkpoint } from "./task-delivery.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import type { AssistantError } from "../../shared/schemas/assistant-turn.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import type { FieldInspections } from "./field-inspections.js"
import type { Candidates } from "./candidates.js"
import type { WorkspaceDraftDiagnostic } from "./draft-validation.js"
import type { AssistantEvidence } from "./evidence.js"
import type { GenerationScope } from "./generation-sources.js"
import type { TurnBudget } from "./model-budget.js"
import type { TurnFailures } from "./turn-failures.js"
import type { EditPlan } from "../workspaces/editing/schemas/edit-plan.js"
import type { ModelStep } from "./schemas/model-output.js"
import type { WorkspaceToolEvent } from "./tools/types.js"
import type { TransformPlan } from "./transform-plan.js"
import type { SqlChecks } from "./turn-proposals.js"
import type { TurnReads, ReadDecision } from "./turn-reads.js"
import type { ProposalStore } from "./proposal-store.js"
import type { TurnResults } from "./turn-results.js"
import type { WorkspaceModel } from "./workspace-model.js"
import type { WorkspaceTools } from "./workspace-tools.js"

export type TurnUsage = { requests: number; bytes: number; repair: "none" | "attempted" | "accepted"; readDecisions?: ReadDecision[] }
export type TurnOptions = {
    onFeedback?(feedback: NonNullable<import("../../shared/schemas/assistant-turn.js").AssistantResponse["feedback"]>): void
    onActivity?(activity: import("../../shared/schemas/assistant-activity.js").AssistantActivity[]): void
    onTranscript?(history: import("../../shared/schemas/assistant-turn.js").AssistantResponse["transcript"]): void
    onDialogue?(reference?: string): void
    record?: import("./turn-trace.js").TraceWriter
    transformProtocol?: boolean
    onProposal?(value: TransformProposal): void
    session: string
    assertCurrent(): void
    signal?: AbortSignal
    onStage?(stage: AssistantError["stage"]): void
    onModel?(model: string): void
    onToolEvent?(event: WorkspaceToolEvent): void
    onDraftRejected?(diagnostics: readonly WorkspaceDraftDiagnostic[], rule?: import("../../shared/schemas/assistant-trace.js").DraftRule,
        detail?: import("./tools/types.js").WorkspaceDraftIssue["diagnostic"]): void
    onUsage?(usage: TurnUsage): void
}

export type Turn = {
    model: WorkspaceModel
    tools: WorkspaceTools
    context: {
        inspectionTargets?: FieldInspections["directory"]; instruction: string; surface: "create" | "edit"; dialogue?: { query?: unknown }[]
        taskProgress?: { items: Partial<TaskProgress["items"][number]>[] }
        taskProgressNeedsReview?: boolean
    }
    // The prompt may contain an index only. Validation uses the full projection for this scope.
    resumed?:import("../../shared/schemas/workspace-memory.js").SavedTask
    priorTaskProgress?: Turn["context"]["taskProgress"]
    inspections?: FieldInspections
    planning?: object
    targetId?: string
    transformPlan?: TransformPlan
    scope: GenerationScope
    candidates: Candidates
    evidence: AssistantEvidence
    signal: AbortSignal
    deadline: number
    budget: TurnBudget
    recovery?: WorkspaceRecovery
    delivery?: Delivery
    targets?: DeliveryTarget[]
    targetCoverage?: Map<string, { controls: number; specific: boolean }>
    singleEffectReview?: Candidates["accepted"]
    reviewedDraft?: Candidates["accepted"]
    reviewedEffects?: { fact: DeliveryFact; local?: string }[]
    reviewRevision?: number
    review?: { instruction: Pick<TaskProgress["items"][number], "id" | "reason" | "suggestion">[] }
    checkpoint?: Checkpoint
    taskProgress?: TaskProgress
    publicTaskProgress?: TaskProgress
    privateContext?: true
    isolatedStep?: "script" | "inspection"
    lastSpecialist?: "script" | "inspection"
    privateReviewBlocked?: true
    privateTask?: "script" | "labels"
    modelInterruption?: string
    preflight?: "select" | "mutation"
    deliveryRequired?: boolean
    readonly failures: TurnFailures
    readonly receipts: import("./activity.js").DeliveryReceipts
    usage: TurnUsage
    options: TurnOptions
    check(): void
}

export type WorkspaceStage = { groups: string[][]; index: number; from?: string; continuing?: string[] }
export type Call = Extract<ModelStep, { kind: "call" }> & { stage?: WorkspaceStage }

// Scoped to a single run. Queued metadata and repairs share the original budgets and evidence.
export type Progress = {
    readonly reads: TurnReads
    readonly results: TurnResults
    readonly onlySource?: string
    editPlan?: EditPlan
    invalidPlan?: string
    pending: ModelStep[]
    readonly proposals: ProposalStore
    batchIndex?: Map<Call, number>
    sql: SqlChecks
    decision?: unknown
}
