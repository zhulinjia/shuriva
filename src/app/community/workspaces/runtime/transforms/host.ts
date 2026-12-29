import { createContext } from "react"
import type { ScriptSubmission } from "@/services/api/transform-write"
import type { TrialTarget } from "./trial"
import type { TransformCandidate } from "@shared/schemas/transform-edit"

export type LiveTarget = TrialTarget & { updatedAt: number }
export type Host = {
    enabled: boolean
    locked: boolean
    commit: (write: ScriptSubmission) => Promise<void>
    register?: (target: LiveTarget) => () => void
    candidate?: TransformCandidate
    proposalRef?: string
    note?: string
    dismiss?: (applied?: boolean) => void
}
export const TransformHost = createContext<Host | null>(null)
export const PreviewLeases = createContext<((leases: string[]) => () => void) | null>(null)
