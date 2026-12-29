import { refundConfirmationLabel } from "../../shared/action-operations.js"
import { refundPreviewSchema, type RefundConfirm, type RefundRequest, type RefundStatus } from "../../shared/schemas/workflow.js"
import { unavailable, type ActionCaller } from "./bindings.js"
import type { ActionLocation, RefundReader, WorkflowPilot } from "./workflow-policy.js"
import type { RefundLedger } from "./refund-ledger.js"
import type { RefundRecord } from "./schemas/refund-ledger.js"
import { SandboxApi, SandboxNotSent, type ServiceEndpoint } from "./sandbox-api.js"

/** A registered sandbox application. No SQL mutation and no transport selected by the client. */
export class RefundService {
    readonly #api: SandboxApi
    readonly #endpoint: ServiceEndpoint

    constructor(private readonly ledger: RefundLedger, private readonly readRow: RefundReader, private readonly pilot: WorkflowPilot) {
        const { protocol, serviceId, port, secret } = pilot.refunds ?? unavailable()
        this.#endpoint = { protocol, serviceId, port, secret }
        this.#api = new SandboxApi(this.#endpoint)
    }

    private assertEndpoint(serviceId: string) {
        const configured = this.pilot.refunds
        if (this.pilot.reviewer !== "local-operator" || !configured || configured.protocol !== this.#endpoint.protocol || configured.serviceId !== serviceId ||
            this.#endpoint.serviceId !== serviceId || this.#endpoint.port !== configured.port || this.#endpoint.secret !== configured.secret) unavailable()
    }

    async prepare(location: ActionLocation, input: RefundRequest, caller: ActionCaller) {
        const row = await this.readRow(location, input, caller, "page")
        row.assertCurrent()
        this.assertEndpoint(this.#endpoint.serviceId)
        return refundPreviewSchema.parse({
            ...this.ledger.prepare(location, input, caller.session, row, this.#endpoint.serviceId),
            sourceId: row.sourceId, sourceName: row.sourceName, table: row.table, keyField: row.keyField, key: input.key,
            actionName: refundConfirmationLabel,
        })
    }

    async execute(location: ActionLocation, body: RefundConfirm, caller: ActionCaller): Promise<RefundStatus> {
        const row = await this.readRow(location, body, caller, "page")
        const check = () => {
            row.assertCurrent()
            this.assertEndpoint(this.#endpoint.serviceId)
        }
        check()
        const { record, dispatch, status } = this.ledger.claim(location, body, caller.session, row, this.#endpoint.serviceId)
        if (!dispatch) return status
        if (caller.progress) caller.progress.dispatched = true
        // After the durable claim only an authenticated response can establish acceptance or rejection.
        let outcome: "accepted" | "rejected" | "unknown" | "not_sent" = "unknown"
        let prevented = false
        try {
            outcome = await this.#api.submit(this.ledger.command(record), () => {
                try { check() } catch (error) {
                    prevented = true
                    throw error
                }
            })
        } catch (error) {
            if (prevented || error instanceof SandboxNotSent) outcome = "not_sent"
        }
        const result = this.ledger.finish(record.executionId, outcome)
        await this.authorized(record, caller)
        return result
    }

    private async authorized(record: RefundRecord, caller: ActionCaller) {
        caller.assertCurrent()
        const row = await this.readRow(record.location, record.input, caller, "status")
        this.assertEndpoint(record.serviceId)
        if (row.sourceId !== record.sourceId || row.resourceId !== record.resourceId || row.stamp !== record.stamp) unavailable()
        row.assertCurrent()
        return row
    }

    async status(id: string, caller: ActionCaller): Promise<RefundStatus> {
        caller.assertCurrent()
        try {
            const { record, status } = this.ledger.get(id)
            const row = await this.authorized(record, caller)
            if (status.state !== "unknown") return this.ledger.get(id).status
            const outcome = await this.#api.status(this.ledger.command(record), () => {
                row.assertCurrent()
                this.assertEndpoint(record.serviceId)
            })
            const result = this.ledger.finish(id, outcome, "admin:1")
            await this.authorized(record, caller)
            return result
        } catch {
            caller.assertCurrent()
            unavailable()
        }
    }

    /** Trusted local operator only, even when a source grant has been disabled. Never accepts a verdict. */
    async reconcile(id: string) {
        const { record, status } = this.ledger.get(id)
        const check = () => this.assertEndpoint(record.serviceId)
        check()
        const outcome = status.state === "unknown" ? await this.#api.status(this.ledger.command(record), check) : "unknown"
        const result = this.ledger.finish(id, outcome, "local-operator")
        check()
        return result
    }

    close() { return this.#api.close() }
}
