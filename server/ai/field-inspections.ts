import { randomBytes } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { workspaceDocumentSchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { FieldDictionaries, type Dictionary, type FieldTarget as Target } from "./field-dictionaries.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { resolveQueryTable } from "../datasources/query-binding.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import type { GenerationScope } from "./generation-sources.js"
import type { RegisteredTool } from "./workspace-tools.js"
import type { InspectionReference, WorkspaceToolContext, WorkspaceToolResult } from "./tools/types.js"
import { inspectFieldSchema, applyFieldDictionarySchema } from "./schemas/field-inspection.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>
type Result = WorkspaceToolResult<unknown>
const handle = () => randomBytes(6).toString("hex")
const invalid = (message: string): Result => ({ ok: false, code: "invalid_input", message })

// An optional, unapplied search box does not restrict the source. A fixed
// predicate, linked scope or initial filter still forbids a physical scan.
function directColumns(scope: GenerationScope, query: WorkspaceQuery, table: Table) {
    const source = scope.bindings.get(query.datasourceId)
    if (!source || isApiEngine(source.engine) || !query.sql || query.filters.length ||
        query.timeAxis || query.offset || table.period || table.rowsFrom || table.form?.standalone || table.transforms?.length ||
        table.controls?.some(c => c.defaultValue !== undefined) || table.pageFilters?.some(c => c.defaultValue !== undefined)) return
    const { dataset } = resolveQueryTable(query, source.tables, source.engine, source.relations, "", source.access)
    if (dataset?.inspection && !dataset.inspection.predicate) return dataset.origins
}

export class FieldInspections {
    readonly dictionaries: FieldDictionaries
    readonly #targets = new Map<string, Target>()
    readonly #cache = new Map<string, Result>()
    readonly #values = new Map<string, Map<string, Dictionary[number]["value"]>>()
    readonly #sourceRefs = new Map<string, InspectionReference>()
    readonly #mappings = new Map<string, Dictionary>()
    #staging?: string
    readonly creation: boolean
    readonly directory: (Partial<InspectionReference> & { componentId: string; field: string; label?: string;
        hasDictionary: boolean; canInspect: boolean })[] = []
    get active() { return this.#values.size > 0 }

    constructor(private readonly scope: GenerationScope, document?: WorkspaceDocument,
        full = document, maxBytes = 16000) {
        this.dictionaries = new FieldDictionaries(scope)
        this.creation = !document && !full && !scope.target?.componentQuery && scope.canInspect
        if (!scope.canInspect || !document || !full) return
        let bytes = 0
        for (const component of document.components) {
            if (component.type !== "table") continue
            const original = full.components.find(c => c.id === component.id)
            const query = document.queries.find(q => q.id === component.queryId)
            if (!query?.sql || original?.type !== "table" || containingSubview(full, original)) continue
            const source = scope.bindings.get(query.datasourceId)
            if (!source || isApiEngine(source.engine)) continue
            // A component projection strips links. Check the full binding before
            // considering a scan of its physical table.
            const origins = directColumns(scope, query, original)
            for (const field of query.fields) {
                const column = original.columns?.find(c => c.field === field)
                const origin = origins?.get(field)
                const shadow = origin?.field !== field && scope.getDataset(query.datasourceId, query.table)?.columns.some(c => c.name === field)
                const target = origin?.table === query.table && !shadow && !column?.displayPlan ?
                    this.target(query.datasourceId, query.table, origin.field, { componentId: component.id, output: field,
                        queryId: query.id, prior: column?.dictionary }) : undefined
                const entry = { componentId: component.id, field, label: column?.label, hasDictionary: !!column?.dictionary?.length,
                    canInspect: !!target, ...target }
                bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
                if (bytes > maxBytes) return
                this.directory.push(entry)
            }
        }
    }

    sourceRef(id: string, table: string, field: string) {
        if (!this.creation) return
        const key = JSON.stringify([id, table, field])
        const prior = this.#sourceRefs.get(key)
        if (prior) return prior
        const ref = this.target(id, table, field)
        if (ref) this.#sourceRefs.set(key, ref)
        return ref
    }

    private target(id: string, table: string, field: string,
        component?: Pick<Target, "componentId" | "output" | "queryId" | "prior">): InspectionReference | undefined {
        const source = this.scope.bindings.get(id)
        if (!source || isApiEngine(source.engine) || !fieldPolicy(tablePolicy(source.access, table), field)?.allowAiValues ||
            source.warnings.some(w => w === "tables_truncated" || w === "columns_truncated")) return
        if (!this.scope.getDataset(id, table)?.columns.some(c => c.name === field)) return
        const { engine, metadataRevision, fileRevision } = source
        const targetRef = handle()
        this.#targets.set(targetRef, { id, engine, table, field, metadataRevision, fileRevision, ...component })
        const info = this.scope.dictionaryInfo(id, table, field)
        return { targetRef, ...(info && { dictionaryHint: info.disabled ? "disabled" : info.eligibility }),
            ...(info?.count && !info.disabled && info.eligibility === "recommended" && { sourceDictionary: info.count,
                ...(this.creation && info.reuse && { dictionaryReuse: info.reuse }) }) }
    }

    usesSourceDictionary(ref: unknown) {
        const target = typeof ref === "string" && this.#targets.get(ref)
        return !!target && !!this.scope.dictionaryInfo(target.id, target.table, target.field)
    }

    async inspect(input: unknown, signal: AbortSignal): Promise<Result> {
        const parsed = inspectFieldSchema.parse(input)
        const { targetRef, mode } = parsed
        const target = this.#targets.get(targetRef)
        if (!target) return invalid("目标引用无效，请使用本轮可取值字段的 targetRef。")
        this.scope.assertScopeCurrent()
        const cached = this.#cache.get(targetRef)
        if (cached) return cached
        if (this.#cache.size >= 5) return invalid("本轮最多查看五个字段。")
        const resolved = await this.dictionaries.resolve(target, parsed, signal)
        if (resolved === "classify") return invalid("请先依据字段结构在 classification 中判断 sensitivity 和 dictionary，只有明确的普通分类字段才可建立字典。")
        if (resolved === "skip") {
            const skipped = { ok: true as const, data: { targetRef, mode, status: "unsupported", mapped: false,
                next: "该字段不适合自动建立字典。保留原值，继续交付其他内容。" } }
            this.#cache.set(targetRef, skipped)
            return skipped
        }
        if (resolved === "unknown") return invalid("未能唯一匹配原值或显示名称，请核实该字段已有的映射。")
        if (resolved === "collision") return invalid("原值类型冲突或字典超限，请检查已有映射。")
        if (resolved === "proposal") return { ok: true, data: { targetRef, status: "success" } }
        if (resolved === "disabled") return invalid("该字段已手动关闭字典，保留现有展示。")
        if (resolved?.length) return this.stage(targetRef, target, resolved)
        const result = await this.scope.inspect(target, signal)
        this.scope.assertScopeCurrent()
        const data = { targetRef, mode, status: result.status }
        if (result.status !== "success") {
            if (!["access_denied", "scope_changed"].includes(result.status) && this.dictionaries.canReuse(targetRef, target)) {
                const existing = this.dictionaries.combine(targetRef, target, [])
                if (Array.isArray(existing) && existing.length) return this.stage(targetRef, target, existing)
            }
            const failure = { ok: true as const, data }
            this.#cache.set(targetRef, failure)
            return failure
        }
        const entries = new Map<string, Dictionary[number]["value"]>()
        const missing = this.dictionaries.missing(targetRef, result.values)
        if (!missing.length) {
            const prior = this.dictionaries.combine(targetRef, target, [])
            return Array.isArray(prior) && prior.length ? this.stage(targetRef, target, prior) :
                { ok: true, data: { targetRef, mode, status: "empty", mapped: false } }
        }
        const values = missing.map(value => {
            const ref = handle()
            entries.set(ref, value)
            return { ref, value }
        })
        this.#values.set(targetRef, entries)
        const success = { ok: true as const, data: { ...data, complete: true, source: result.source ?? "distinct", values } }
        this.#cache.set(targetRef, success)
        return success
    }

    beginMapping(targetRef: string) {
        const target = this.#targets.get(targetRef)
        if (!target || this.#staging || !this.#values.has(targetRef)) return
        this.#staging = targetRef
        const { id, table, field } = target
        const column = this.scope.getDataset(id, table)?.columns.find(c => c.name === field)
        return { table, field, description: column?.description?.slice(0, 350), usedColors: this.dictionaries.usedColors(targetRef) }
    }

    // Forget private values and references even after an interrupted model call.
    finishMapping(targetRef: string, receipt: Result) {
        this.#staging = undefined
        this.#values.delete(targetRef)
        this.#cache.set(targetRef, receipt)
    }

    private apply(input: unknown, context: WorkspaceToolContext): Result {
        const { targetRef, mappings, reusable } = applyFieldDictionarySchema.parse(input)
        const target = this.#targets.get(targetRef)
        const values = this.#values.get(targetRef)
        if (!target || !values || values.size !== mappings.length || new Set(mappings.map(m => m.ref)).size !== values.size)
            return invalid("请对同一字段的每个取值引用各提交一次映射。")
        const generated: Dictionary = []
        for (const { ref, label, color } of mappings) {
            const value = values.get(ref)
            if (value === undefined) return invalid("取值引用不属于该字段。")
            const prior = target.prior?.find(row => row.value === value)
            const tone = color === undefined ? prior?.color : color
            generated.push({ value, label, ...(tone && { color: tone }) })
        }
        const entries = this.dictionaries.combine(targetRef, target, generated)
        if (entries === "collision") return invalid("原值类型冲突或字典超限，请检查已有映射。")
        if (reusable && this.#staging === targetRef) this.dictionaries.stage(targetRef, target, generated)
        if (this.#staging === targetRef) return this.stage(targetRef, target, entries)
        const { componentId, output: field } = target
        if (!context.propose || !componentId || !field) return invalid("该组件不可修改。")
        const columns = [{ field, format: "dictionary", dictionary: entries }]
        const issues = context.propose({ mode: "operations", presentation: "live",
            candidate: { operations: [{ type: "table.columns", componentId, columns }] } })
        return issues.length ? { ok: false, code: "invalid_draft", message: "列字典未通过校验。", issues } :
            { ok: true, data: { applied: true } }
    }

    private stage(targetRef: string, target: Target, entries: Dictionary): Result {
        const { componentId, output: field } = target
        this.#mappings.set(targetRef, entries)
        const colors = entries.flatMap(e => e.color ?? [])
        const result = { ok: true as const, data: { targetRef, status: "success", mapped: true, valueCount: entries.length,
            colorCount: colors.length, distinctColors: new Set(colors).size,
            ...(componentId && { componentId, field }),
            next: this.creation ? "字典已准备。用 propose_workspace 提交工作台，直接投影该字段，列只需设置标题等属性，字典由服务端合入。" :
                "字典已准备，尚未生效。用 propose_workspace 的 operations 提交 table.columns，使用此 componentId，columns 填 [{field,format:'dictionary'}]，勿填字典原值。其他需求同批提交。" } }
        this.#cache.set(targetRef, result)
        return result
    }

    // A multi-step edit must explicitly request the dictionary on the same
    // component and output. Resolve inside the parsed operation copy so that
    // normal edit, ownership, plan and replay checks cover the entire change.
    bindEdits(document: WorkspaceDocument, operations: WorkspaceOperation[]) {
        if (this.creation || !this.#mappings.size) return
        this.scope.assertScopeCurrent()
        let changed = false
        for (const op of operations) {
            const columns = op.type === "table.columns" && !op.clearDictionaryColors ? op.columns :
                op.type === "component.update" ? op.changes.columns : undefined
            if (!columns || !("componentId" in op)) continue
            for (const column of columns) {
                if (column.format !== "dictionary" || column.dictionary) continue
                const component = document.components.find(c => c.id === op.componentId)
                if (component?.type !== "table") continue
                for (const [ref, entries] of this.#mappings) {
                    const target = this.#targets.get(ref)!
                    if (target.componentId !== component.id || target.output !== column.field || component.queryId !== target.queryId) continue
                    const replacement = operations.find(edit => edit.type === "query.replace" && edit.query.id === target.queryId)
                    const query = replacement?.type === "query.replace" ? replacement.query :
                        document.queries.find(item => item.id === target.queryId)
                    if (!query || query.datasourceId !== target.id || query.table !== target.table) return "mismatch"
                    const origin = directColumns(this.scope, query, component)?.get(column.field)
                    if (origin?.table !== target.table || origin.field !== target.field) return "mismatch"
                    column.dictionary = entries
                    changed = true
                }
            }
        }
        if (changed) return "bound"
    }

    // Work on the checked server-owned document only. The original proposal
    // remains safe to reuse in repair, review and checkpoint prompts.
    async bind(document: WorkspaceDocument, signal: AbortSignal, goals: readonly DeliveryTarget[] = []) {
        if (this.dictionaries.style === "original" || !this.#sourceRefs.size) return document
        this.scope.assertScopeCurrent()
        const copy = structuredClone(document)
        const outputs = new Map<string, { table: Table; field: string }[]>()
        for (const table of copy.components) {
            if (table.type !== "table" || containingSubview(copy, table)) continue
            const query = copy.queries.find(q => q.id === table.queryId)
            if (!query) continue
            const origins = directColumns(this.scope, query, table)
            for (const field of query.fields) {
                const origin = origins?.get(field)
                if (!origin || origin.table !== query.table || table.columns?.find(c => c.field === field)?.displayPlan) continue
                const ref = this.#sourceRefs.get(JSON.stringify([query.datasourceId, origin.table, origin.field]))?.targetRef
                if (!ref) continue
                const matches = outputs.get(ref) ?? []
                matches.push({ table, field })
                outputs.set(ref, matches)
            }
        }
        const mappings = new Map(this.#mappings)
        await this.dictionaries.defaults(this.#targets, mappings, outputs, signal, goals)
        for (const [ref, matches] of outputs) {
            if (matches.length !== 1 || !mappings.has(ref)) continue
            const { table, field } = matches[0]!
            const columns = table.columns ??= []
            const column = columns.find(c => c.field === field)
            const settings = { field, format: "dictionary" as const, dictionary: mappings.get(ref)! }
            if (column) Object.assign(column, settings)
            else columns.push(settings)
        }
        return workspaceDocumentSchema.safeParse(copy).data
    }

    async commit(document: WorkspaceDocument, signal: AbortSignal, check: () => void) {
        if (!this.dictionaries.pending) return
        const verified = new Set<string>()
        for (const table of document.components) {
            if (table.type !== "table" || containingSubview(document, table)) continue
            const query = document.queries.find(q => q.id === table.queryId)
            if (!query) continue
            const origins = directColumns(this.scope, query, table)
            for (const column of table.columns ?? []) {
                if (!column.dictionary?.length || column.format !== "dictionary" || column.displayPlan) continue
                const origin = origins?.get(column.field)
                for (const [ref, mapping] of this.#mappings) {
                    const target = this.#targets.get(ref)!
                    if (target.id === query.datasourceId && origin?.table === target.table && origin.field === target.field &&
                        (!target.componentId || target.componentId === table.id && column.field === target.output) &&
                        isDeepStrictEqual(column.dictionary, mapping)) verified.add(ref)
                }
            }
        }
        await this.dictionaries.commit(verified, signal, check)
    }

    tools(): RegisteredTool[] {
        if (!this.creation && !this.#targets.size) return []
        return [{
            name: "inspect_field", rawInput: true, inputSchema: inspectFieldSchema,
            description: this.creation ?
                "新建时按需用 describe_dataset 列的 targetRef 生成取值翻译与颜色。隔离核对最多 20 个不同值，成功后继续提交工作台，直接选择该列，字典自动绑定。" :
                "已有字典只需移除颜色时不要调用本工具，用 table.columns、clearDictionaryColors=true、columns:[{field,format:'dictionary'}] 与其他修改同批提交。翻译、配色需核对取值时用 inspectionTargets 的 targetRef，最多 20 个不同值。多项修改收到 mapped=true 后用 table.columns 接收字典并提交其余修改。",
            execute: input => ({ ok: true, data: input }),
        }, {
            name: "apply_field_dictionary", rawInput: true, inputSchema: applyFieldDictionarySchema,
            description: "取值成功后提交同一 targetRef 下每个 ref 的简洁译名 label，用户要求区分颜色时给每项不同的 color，明确取消颜色时传 null。语义完全不明时保留原文，不臆测。只更新当前字段的字典草稿。",
            execute: (input, context) => this.apply(input, context),
        }]
    }
}
