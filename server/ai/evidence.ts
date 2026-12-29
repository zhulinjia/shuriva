import { createHash } from "node:crypto"
import type { AssistantContinuation, EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { EvidenceReferences, type EvidenceSelection, type FilterChoice } from "./evidence-references.js"
import { aiFailure } from "./failure.js"
import { prepareSources, type GenerationScope, type GenerationSources } from "./generation-sources.js"
import { describeDataset } from "./tools/describe-dataset.js"
import { listDatasets } from "./tools/list-datasets.js"

export type { EvidenceSelection } from "./evidence-references.js"

type Choices = readonly { label: string; ref?: string }[]

function choicesDigest(choices: Choices) {
    const ordered = choices.map(({ label, ref }) => [label, ref ?? null])
    return createHash("sha256").update(JSON.stringify(ordered)).digest("base64url")
}

export class AssistantEvidence {
    readonly #sources: GenerationSources
    readonly #catalog?: ReadActionCatalog
    readonly #refs = new EvidenceReferences()

    constructor(sources: GenerationSources, catalog?: ReadActionCatalog) {
        this.#sources = sources
        this.#catalog = catalog
    }

    // Issuance nonces and the order of tool calls do not distinguish concurrent tasks.
    // Authorization and current scope are still checked separately on every use.
    identity(session: string, continuation?: AssistantContinuation) {
        if (!continuation) return
        const { recentRule, objectRef, pageRef, choices, choicesRef } = continuation
        const object = (ref?: string) => ref ? this.#refs.read(session, ref, "object") : undefined
        const page = pageRef ? this.#refs.read(session, pageRef, "page") : undefined
        const signed = choicesRef ? this.#refs.read(session, choicesRef, "choices") : undefined
        if (signed && (!choices || signed.digest !== choicesDigest(choices))) throw aiFailure("ai_source_scope_changed")
        return {
            recentRule, optionIndex: continuation.optionIndex, object: object(objectRef),
            page: page && { ...page, ref: undefined, sourceIds: [...page.sourceIds].sort() },
            scope: signed?.scope, componentId: signed?.componentId, question: signed?.question, editing: signed?.editing, filter: signed?.filter,
            choices: choices?.map(({ label, ref }) => [label, object(ref)]),
        }
    }

    resolve(session: string, ref: string, selectedIds: ReadonlySet<string>, type: EvidenceSelection["type"] = "object") {
        const selection = this.#refs.read(session, ref, type)
        if (selection.sourceIds.some((id) => !selectedIds.has(id) || !this.#sources.getPublic(id))) {
            throw aiFailure("ai_source_scope_changed")
        }
        return selection
    }

    assertCurrent(scope: GenerationScope, selection: EvidenceSelection) {
        scope.assertScopeCurrent()
        if (selection.type === "page" && !!scope.target !== !!selection.target) throw aiFailure("ai_source_scope_changed")
        const fingerprint = selection.target ? scope.objectFingerprint(selection.target) : scope.fingerprint()
        if (selection.fingerprint !== fingerprint) throw aiFailure("ai_source_scope_changed")
    }

    bindChoices(session: string, choices: Choices, scope: GenerationScope, text?: string, editing?: boolean,
        filter?: FilterChoice, componentId?: string, conversationId?: string, workspaceId?: string): string {
        // Keep the whole question or omit it. Bound the encrypted reference even
        // for multibyte text and JSON escapes. Do not replay an entire transcript.
        const question = text && Buffer.byteLength(JSON.stringify(text)) <= 8_192 ? text : undefined
        return this.#refs.issue(session, { type: "choices", digest: choicesDigest(choices), scope: scope.fingerprint(), question, editing, filter, componentId, conversationId, workspaceId })
    }

    resolveChoices(
        session: string,
        choicesRef: string,
        choices: Choices,
        selectedIds: ReadonlySet<string>,
        scope: GenerationScope,
        componentId?: string, conversationId?: string, workspaceId?: string,
    ) {
        scope.assertScopeCurrent()
        const signed = this.#refs.read(session, choicesRef, "choices")
        if (signed.conversationId !== conversationId || signed.workspaceId !== workspaceId ||
            signed.componentId !== componentId || signed.digest !== choicesDigest(choices) || signed.scope !== scope.fingerprint()) {
            throw aiFailure("ai_source_scope_changed")
        }
        const options = choices.map(({ label, ref }) => {
            if (!ref) return { label }
            const selection = this.resolve(session, ref, selectedIds)
            this.assertCurrent(scope, selection)
            return { label, target: selection.target }
        })
        return { question: signed.question, editing: signed.editing, filter: signed.filter, options }
    }

    async page(session: string, pageRef: string, signal: AbortSignal): Promise<EvidenceBlock> {
        signal.throwIfAborted()
        const selection = this.#refs.read(session, pageRef, "page")
        const { sourceIds, target, page, ref } = selection
        if (!page || !ref) throw aiFailure("ai_source_scope_changed")
        const scope = await prepareSources(this.#sources, new Set(sourceIds), signal, target, this.#catalog)
        this.assertCurrent(scope, selection)
        const block = this.block(session, scope, page.tool, page.args, ref)
        if (!block) throw aiFailure("ai_source_scope_changed")
        return block
    }

    #objectRef(session: string, scope: GenerationScope, sourceId: string, tableName: string) {
        const target = { sourceId, tableName }
        return this.#refs.issue(session, {
            type: "object",
            sourceIds: [sourceId],
            target,
            fingerprint: scope.objectFingerprint(target),
        })
    }

    /** Rebuild from the same authorized snapshot, never from a model-provided table or tool response. */
    block(session: string, scope: GenerationScope, tool: string, args: unknown, ref: string, issued?: unknown): EvidenceBlock | undefined {
        if (tool !== listDatasets.name && tool !== describeDataset.name) return undefined
        scope.assertScopeCurrent()
        const warning = scope.warnings.join(" ") || undefined
        const names = new Map(scope.scopeSummary().map(({ id, name }) => [id, name]))
        const getDataset = (id: string, name: string) => scope.getDataset(id, name)
        // A targeted page remains restricted to the base table. Never serialize editor fields or lookup aliases.
        const target = scope.target && { sourceId: scope.target.sourceId, tableName: scope.target.tableName }
        const sourceIds = scope.sourceIds()
        const fingerprint = target ? scope.objectFingerprint(target) : scope.fingerprint()
        const pageRef = (page: NonNullable<EvidenceSelection["page"]>) => this.#refs.issue(session, {
            type: "page", ref, sourceIds, target, fingerprint, page,
        })
        if (tool === listDatasets.name) {
            const input = listDatasets.inputSchema.safeParse(args)
            if (!input.success) throw aiFailure("ai_invalid_tool_call")
            const result = listDatasets.execute(input.data, { sources: scope.toolSources(), getDataset })
            if (!result.ok) throw aiFailure("ai_source_scope_changed")
            const { nextCursor, datasets } = result.data
            return {
                kind: "evidence",
                ref,
                title: datasets.some(({ sourceId }) => scope.bindings.get(sourceId)?.tables.some(t => t.api)) ? "可用数据集" : "数据表与视图",
                warning,
                columns: ["数据源", "名称", "类型", "说明"],
                pageRef: nextCursor === null ? undefined : pageRef({ tool, args: { ...input.data, cursor: nextCursor } }),
                rows: datasets.map(({ sourceId, tableName, kind, description }) => ({
                    cells: [names.get(sourceId) ?? "", tableName, kind === "view" ? "视图" : kind === "table" ? "表" :
                        scope.bindings.get(sourceId)?.engine === "rest" ? "REST API" :
                        scope.bindings.get(sourceId)?.engine === "graphql" ? "GraphQL" : "未知", description ?? ""],
                    ...(tableName.length <= 255 && {
                        focus: { sourceId, tableName },
                        objectRef: this.#objectRef(session, scope, sourceId, tableName),
                        pageRef: pageRef({ tool: "describe_dataset", args: { sourceId, tableName } }),
                    }),
                })),
            }
        }
        const input = describeDataset.inputSchema.safeParse(args)
        if (!input.success) throw aiFailure("ai_invalid_tool_call")
        const result = describeDataset.execute(input.data, { getDataset })
        if (!result.ok) throw aiFailure("ai_source_scope_changed")
        const { sourceId, name, primaryKey } = result.data
        // A reduced tool budget can shorten either stream. Rebuild all content
        // from this scope and use only the issued counts to bound the evidence.
        const columns = result.data.columns.slice(0, issued && typeof issued === "object" &&
            "columns" in issued && Array.isArray(issued.columns) ? issued.columns.length : undefined)
        const relations = result.data.relations.slice(0, issued && typeof issued === "object" &&
            "relations" in issued && Array.isArray(issued.relations) ? issued.relations.length : undefined)
        const more = result.data.nextCursor !== null || result.data.nextRelationCursor !== null ||
            columns.length < result.data.columns.length || relations.length < result.data.relations.length
        const api = !!getDataset(sourceId, name)?.api
        // The two cursors advance independently. Pin an exhausted stream at its end so it cannot restart.
        const nextPage = !more ? undefined : pageRef({
            tool,
            args: {
                ...input.data,
                cursor: (input.data.cursor ?? 0) + columns.length,
                relationCursor: (input.data.relationCursor ?? 0) + relations.length,
            },
        })
        const rows = columns.map((column) => {
            const position = primaryKey?.indexOf(column.name) ?? -1
            const nullable = column.nullable == null ? "未知" : column.nullable ? "是" : "否"
            return { cells: [column.name, column.type, nullable, ...api ? [] : [position < 0 ? "" : String(position + 1)], column.description ?? ""] }
        })
        for (const { fromTable, toTable, mappings, description } of relations) {
            const fields = mappings.map(({ from, to }) => `${fromTable}.${from} → ${toTable}.${to}`).join("，")
            rows.push({ cells: ["关联", fields, "", "", description ?? ""] })
        }
        return {
            kind: "evidence",
            ref,
            title: `${names.get(sourceId)} · ${name}`,
            focus: { sourceId, tableName: name },
            objectRef: this.#objectRef(session, scope, sourceId, name),
            pageRef: nextPage,
            ...(api && { isApi: true as const }),
            columns: ["字段", "类型", "允许空值", ...api ? [] : ["主键顺序"], "说明"],
            rows,
            warning,
        }
    }
}
