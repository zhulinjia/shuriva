import { tablePolicy } from "../../shared/schemas/source-access.js"
import { createHash } from "node:crypto"
import { exportColumns } from "../datasources/access-policy.js"
import { workflowPageParamsSchema, type ExportRequest } from "../../shared/schemas/workflow.js"
import { exportPageBytes } from "../../shared/table-export-snapshot.js"
import type { WorkflowBinding } from "../../shared/schemas/action-binding.js"
import type { WorkspaceQueryRow } from "../../shared/schemas/workspace-results.js"
import { triggerQuery, unavailable, type ActionCaller } from "../actions/bindings.js"
import type { ActionLocation, PageReader, RefundReader, WorkflowPolicy } from "../actions/workflow-policy.js"
import type { DatasourceService } from "../datasources/service.js"
import type { Storage } from "../storage.js"
import type { WorkspaceService } from "./service.js"

type Scalar = string | number | boolean | null

function cell(row: WorkspaceQueryRow, field: string): Scalar {
    const value = row[field]
    if (!Object.hasOwn(row, field)) unavailable()
    if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) return value
    unavailable()
}

/** Read through the same saved component, including its fixed filters, controls, sort and pagination. */
export class WorkflowPages {
    constructor(private readonly workspaces: Pick<WorkspaceService, "requireWorkspace" | "queryResult" | "assertRevision">,
        private readonly sources: Pick<DatasourceService, "describe" | "isScopeCurrent">, private readonly policy: WorkflowPolicy,
        private readonly storage: Pick<Storage, "fingerprint">) {}

    private async read(operation: WorkflowBinding["operation"], location: ActionLocation, input: ExportRequest, caller: ActionCaller,
        target?: { key: number; purpose: "page" | "status" }) {
        caller.assertCurrent()
        const { id, actionId } = location
        const { revision, params } = input
        if (params !== undefined && !workflowPageParamsSchema.safeParse(params).success) unavailable()
        this.workspaces.assertRevision(id, revision)
        const { document } = this.workspaces.requireWorkspace(id)
        if (document.version !== 2) unavailable()
        const binding = document.actions?.find((action) => action.id === actionId)
        if (!binding || binding.operation !== operation) unavailable()
        const query = triggerQuery(document, binding)
        const { grant, source, stamp } = this.policy.authorize(query, binding)
        const metadata = await this.sources.describe(source.id)
        const access = metadata.preferences.access
        const allowed = "columns" in grant ? exportColumns(access, query, grant.columns) : []
        if (operation === "file.export" && !allowed.length) unavailable()
        if (operation !== "file.export" && tablePolicy(access, query.table)) unavailable()
        if (metadata.warnings.length || !this.policy.describe(source.id, operation, metadata.tables, access)) unavailable()
        const assertCurrent = () => {
            caller.assertCurrent()
            this.workspaces.assertRevision(id, revision)
            if (!this.sources.isScopeCurrent(source.id, metadata.preferences.revision, metadata.fileRevision) ||
                this.policy.stamp(source.id, operation) !== stamp) unavailable()
        }
        assertCurrent()
        const options = target && "keyField" in grant
            ? { target: { purpose: target.purpose, identity: { field: grant.keyField, value: target.key } } }
            : undefined
        const { rows } = await this.workspaces.queryResult(id, revision, binding.trigger.componentId, params, options)
        assertCurrent()
        const { scope } = grant
        if (scope !== "all" && !rows.every((row) => cell(row, scope.field) === scope.value)) unavailable()
        const signature = this.storage.fingerprint(JSON.stringify([stamp, metadata.preferences.revision, metadata.fileRevision,
            metadata.tables.find(({ name }) => name === query.table), query, binding]))
        return { rows, query, grant, source, signature, assertCurrent, allowed }
    }

    readonly refundRow: RefundReader = async (location, input, caller, purpose) => {
        const { grant, source, query, rows, signature, assertCurrent } = await this.read("refund.request", location, input, caller, { key: input.key, purpose })
        if (!("keyField" in grant)) unavailable()
        const matched = rows.filter((row) => cell(row, grant.keyField) === input.key)
        if (matched.length !== 1) unavailable()
        return {
            sourceId: source.id, sourceName: source.name, table: query.table, keyField: grant.keyField,
            resourceId: grant.resourceId, stamp: signature, assertCurrent,
            snapshot: this.storage.fingerprint(JSON.stringify(matched[0])),
        }
    }

    readonly exportPage: PageReader = async (location, input, caller) => {
        const { source, query, rows, signature, allowed: columns } = await this.read("file.export", location, input, caller)
        return {
            sourceId: source.id, sourceName: source.name, table: query.table, columns, stamp: signature,
            snapshot: input.selection && createHash("sha256").update(exportPageBytes(query.fields, rows)).digest("hex"),
            rows: rows.map((row) => Object.fromEntries(columns.map((field) => [field, cell(row, field)]))),
        }
    }
}
