import { noteOperation } from "../../shared/action-operations.js"
import { isDeepStrictEqual } from "node:util"
import { notePreviewSchema, type NotePrepare, type NoteExecute } from "../../shared/schemas/note-action.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { NoteDriver, NoteTarget } from "../datasources/note-contracts.js"
import { ServiceError } from "../errors.js"
import type { NoteLedger } from "./note-ledger.js"
import { triggerQuery, type ActionCaller } from "./bindings.js"
import { denied, type NotePolicy } from "./note-policy.js"

type Location = { id: string; actionId: string }
type Dependencies = {
    policy: NotePolicy
    ledger: NoteLedger
    driver: NoteDriver
    workspace(id: string): StoredWorkspace
    access(id: string): SourceAccess
    assertTarget(id: string, revision: number, component: string, field: string, key: number): Promise<void>
}

async function inspect(driver: NoteDriver, target: NoteTarget, key: number) {
    try {
        return await driver.inspect(target, key)
    } catch {
        denied()
    }
}

/** The only dispatch entry is an explicit execute of a saved, confirmed operation. */
export class NoteService {
    constructor(private readonly deps?: Dependencies) {}

    private resolve({ id, actionId }: Location, revision: number, caller: ActionCaller) {
        caller.assertCurrent()
        if (!this.deps) denied()
        const { policy, driver, ledger, workspace } = this.deps
        const saved = workspace(id)
        if (saved.revision !== revision) throw new ServiceError("conflict", "工作台已变更，请刷新后重新预检。", "workspace_revision_conflict")
        const document = saved.document
        const binding = document.actions?.find((item) => item.id === actionId)
        if (binding?.operation !== noteOperation.id) denied()
        const query = triggerQuery(document, binding)
        const { target, stamp } = policy.authorize(query, binding, this.deps.access(query.datasourceId))
        return { target, stamp, driver, ledger, component: binding.trigger.componentId }
    }

    private request(location: Location, body: NotePrepare, caller: ActionCaller) {
        const { target, stamp, driver, ledger, component } = this.resolve(location, body.revision, caller)
        const input = {
            workspaceId: location.id, actionId: location.actionId, revision: body.revision,
            key: body.key, note: body.note, idempotencyKey: body.idempotencyKey, session: caller.session,
            sourceId: target.source.id, table: target.table, resourceId: target.resourceId, policy: stamp,
        }
        const assertCurrent = () => {
            if (this.resolve(location, body.revision, caller).stamp !== stamp) denied()
        }
        const assertTarget = async () => {
            await this.deps!.assertTarget(location.id, body.revision, component, target.keyField, body.key)
            assertCurrent()
        }
        return { target, driver, ledger, input, assertCurrent, assertTarget }
    }

    async prepare(location: Location, body: NotePrepare, caller: ActionCaller) {
        const { target, driver, ledger, input, assertCurrent, assertTarget } = this.request(location, body, caller)
        await assertTarget()
        const snapshot = await inspect(driver, target, body.key)
        assertCurrent()
        if (snapshot.before === body.note) throw new ServiceError("invalid_input", "备注没有变化，请修改后再预检。")
        if (snapshot.version >= 2147483647 || (snapshot.before !== null && snapshot.before.length > 4000)) denied()
        return notePreviewSchema.parse({
            ...ledger.prepare(input, snapshot), actionName: noteOperation.label, sourceId: target.source.id, sourceName: target.source.name, table: target.table,
            keyField: target.keyField, key: body.key, field: target.noteField, affected: 1, before: snapshot.before, after: body.note,
        })
    }

    cancel(location: Location, body: NoteExecute, caller: ActionCaller) {
        const { ledger, input } = this.request(location, body, caller)
        return this.status(ledger.cancel(input, body.confirmation).executionId, caller)
    }

    async execute(location: Location, body: NoteExecute, caller: ActionCaller) {
        const { target, driver, ledger, input, assertCurrent, assertTarget } = this.request(location, body, caller)
        const claim = ledger.claim(input, body.confirmation)
        if (!claim.dispatch) {
            if (caller.progress) caller.progress.dispatched = ["dispatching", "unknown", "succeeded"].includes(claim.status.state)
            return this.status(claim.status.executionId, caller)
        }
        let outcome: "succeeded" | "failed" | "unknown" = "failed"
        try {
            // Recheck the reader independently. The writer also locks and verifies the same snapshot.
            await assertTarget()
            const current = await inspect(driver, target, body.key)
            assertCurrent()
            if (isDeepStrictEqual(current, claim.snapshot)) {
                outcome = "unknown"
                if (caller.progress) caller.progress.dispatched = true
                outcome = await driver.commit(target, body.key, body.note, current, claim.receipt, assertCurrent)
            }
        } catch {
            // Before commit was called there cannot have been a write. Once called, only the driver can prove rollback.
        }
        ledger.finish(claim.receipt.executionId, outcome)
        // Delivery has the same record-level access checks as every later status request.
        return this.status(claim.receipt.executionId, caller)
    }

    async status(executionId: string, caller: ActionCaller) {
        caller.assertCurrent()
        if (!this.deps) denied()
        try {
            const row = this.deps.ledger.get(executionId)
            const location = { id: row.workspaceId, actionId: row.actionId }
            const { target, driver, component, stamp } = this.resolve(location, row.revision, caller)
            if (stamp !== row.policy || target.source.id !== row.sourceId ||
                target.resourceId !== row.resourceId || target.table !== row.table) denied()
            await this.deps.assertTarget(location.id, row.revision, component, target.keyField, row.key)
            if (this.resolve(location, row.revision, caller).stamp !== stamp) denied()
            await inspect(driver, target, row.key)
            if (this.resolve(location, row.revision, caller).stamp !== stamp) denied()
            return this.deps.ledger.get(executionId).status
        } catch {
            caller.assertCurrent()
            denied()
        }
    }

    /** Local operator only. No HTTP route or arbitrary decision can mark an execution successful. */
    async reconcile(executionId: string) {
        if (!this.deps) denied()
        const { ledger, policy, driver } = this.deps
        const row = ledger.get(executionId)
        const target = policy.review(row.sourceId, row.resourceId, row.table)
        let verified = false
        try { verified = await driver.verify(target, row.receipt) } catch { /* inconclusive, keep the lock */ }
        return ledger.auditCheck(executionId, verified)
    }
}
