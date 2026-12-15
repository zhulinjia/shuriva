import { createContext } from "react"
import type { ScriptWrite } from "@/services/api/transform-write"
import type { TransformCandidate } from "@shared/schemas/transform-edit"

type Host = {
    enabled: boolean
    locked: boolean
    commit: (write: ScriptWrite) => Promise<void>
    candidate?: TransformCandidate
    proposalRef?: string
    note?: string
    dismiss?: (applied?: boolean) => void
}
export const TransformHost = createContext<Host | null>(null)
export const PreviewLeases = createContext<((leases: string[]) => () => void) | null>(null)
