import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { Datasource } from "./contracts.js"

type Credentials = { user: string; password: string }

/** Resolved from a saved query and a trusted server grant. Never serialize the target. */
export type NoteTarget = {
    source: Extract<Datasource, { engine: "postgresql" }>
    resourceId: string
    table: string
    keyField: string
    noteField: string
    versionField: string
    scopeField: string
    scopeValue: string
    filters: WorkspaceQuery["filters"]
    writer: Credentials
    verifier: Credentials
}

export type NoteSnapshot = { before: string | null; version: number; fingerprint: string }
/** The expected version before the single update. */
export type NoteReceipt = { executionId: string; digest: string; version: number }

export interface NoteDriver {
    inspect(target: NoteTarget, key: number): Promise<NoteSnapshot>
    commit(
        target: NoteTarget,
        key: number,
        note: string,
        snapshot: NoteSnapshot,
        receipt: NoteReceipt,
        assertCurrent: () => void,
    ): Promise<"succeeded" | "failed" | "unknown">
    /** Only a matching external receipt proves success. False leaves the outcome unknown. */
    verify(target: NoteTarget, receipt: NoteReceipt): Promise<boolean>
    close(): Promise<void>
}
