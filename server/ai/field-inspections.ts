import { randomBytes } from "node:crypto"
import { inspectionOutcome, inspectionStatusSchema, type ToolResultDetail } from "../../shared/schemas/assistant-activity.js"
import { dictionaryLimits } from "../../shared/dictionary-limits.js"
import { tableTones } from "../../shared/schemas/workspace-blocks/table-format.js"
import { inspectionCatalog, inspectionField, unavailable } from "./field-inspection-scope.js"
import type { FieldValues, InspectionMode, ScriptInspectionMode, ScriptInspectionTarget } from "../datasources/inspect-field.js"
import { structuralEvidence, scriptMode, type SelectShapes } from "./script-evidence.js"
import { aiFailure } from "./failure.js"
import { publicTimeCaptions } from "./time-projection.js"
import { bindingIssue } from "./tools/diagnostic.js"
import { type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { FieldDictionaries, type Dictionary, type FieldTarget as Target } from "./field-dictionaries.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import type { GenerationScope } from "./generation-sources.js"
import type { RegisteredTool } from "./workspace-tools.js"
import type { InspectionReference, WorkspaceToolResult } from "./tools/types.js"
import { inspectFieldSchema, applyFieldDictionarySchema } from "./schemas/field-inspection.js"

type Result = WorkspaceToolResult<unknown>
const handle = () => randomBytes(6).toString("hex")
const dictionaryConflict = () => bindingIssue(["targetRef"], "原值类型冲突或字典超限，请检查已有映射。", "dictionary_conflict")
type InspectionStatus = NonNullable<ToolResultDetail["inspection"]>
type FailedInspection = Exclude<InspectionStatus, "success">
type Probe = { ref: string; mode: InspectionMode; retries: number; status: FieldValues["status"] }
const physical = (target: Target) => JSON.stringify([target.id, target.table, target.field])
function failedInspection(status: FailedInspection, mode: InspectionMode, reusedDictionary = false) {
    return { status, complete: false, valuesReturned: false, ...(reusedDictionary && { reusedDictionary: true }),
        ...(status === "too_many_values" && { valueLimit: dictionaryLimits[mode] }),
        reason: inspectionOutcome(status, dictionaryLimits[mode], reusedDictionary) }
}

export class FieldInspections {
    readonly dictionaries: FieldDictionaries
    readonly #targets = new Map<string, Target>()
    readonly #cache = new Map<string, Result>()
    readonly #probes = new Map<string, Probe>()
    readonly #scriptTargets = new Map<string, { target: ScriptInspectionTarget; only: boolean }>()
    readonly #scriptReads = new Map<string, { ref: string; modes: Set<ScriptInspectionMode> }>()
    readonly #structures = new Map<string, Partial<Record<ScriptInspectionMode, ReturnType<typeof structuralEvidence>>>>()
    readonly #progress = new Map<string, { status: InspectionStatus; mapped: boolean }>()
    #remaining: number = dictionaryLimits.turnValues
    #precharged = false
    exhausted = false
    readonly #values = new Map<string, Map<string, Dictionary[number]["value"]>>()
    readonly #sourceRefs = new Map<string, InspectionReference>()
    readonly #mappings = new Map<string, Dictionary>()
    #staging?: string
    readonly creation: boolean
    readonly directory: (Partial<InspectionReference> & { componentId: string; field: string; label?: string;
        hasDictionary: boolean; canInspect: boolean; blockedReason?: string })[] = []
    get active() { return this.#values.size > 0 }

    constructor(private readonly scope: GenerationScope, document?: WorkspaceDocument, full = document) {
        this.dictionaries = new FieldDictionaries(scope)
        this.creation = !document && !full && !scope.target?.componentQuery && scope.canInspect
        if (!document || !full) return
        const projectionFor = inspectionCatalog(scope)
        for (const component of document.components) {
            if (component.type === "placeholder" || component.type === "count") continue
            const original = full.components.find(c => c.id === component.id)
            const query = document.queries.find(q => q.id === component.queryId)
            if (!query || original?.type !== component.type || original.queryId !== query.id || containingSubview(full, original) ||
                !scope.bindings.has(query.datasourceId)) continue
            // A component projection strips links. Check the full binding before
            // considering a scan of its physical table.
            const projection = original.type === "table" ? projectionFor(query, original) : undefined
            const scripts = projectionFor(query, original, true)
            for (const field of query.fields) {
                const column = original.type === "table" ? original.columns?.find(c => c.field === field) : undefined
                const origin = projection && inspectionField(scope, query, projection, field, !!column?.hidden)
                const input = inspectionField(scope, query, scripts, field, !!column?.hidden)
                const sample = "field" in input && scope.canSampleInspection({
                    id: query.datasourceId, table: query.table, field: input.field,
                })
                const only = !origin || !("field" in origin)
                const selected = only && sample ? input : origin ?? ("field" in input ? unavailable("sample") : input)
                const target = !("field" in selected) ? selected :
                    this.target(query.datasourceId, query.table, selected.field, {
                        componentId: component.id, output: field, queryId: query.id,
                    })
                if (sample && "targetRef" in target) {
                    target.allowSample = true
                    if (only) {
                        target.scriptOnly = true
                        delete target.allowExtended
                        delete target.sourceDictionary
                        delete target.dictionaryHint
                        delete target.dictionaryReuse
                    }
                    const read = original.type === "detail" || original.type === "metric" ? { ...query, limit: 1 } : query
                    this.#scriptTargets.set(target.targetRef, { only, target: { ...this.#targets.get(target.targetRef)!,
                        scope: { query: read, output: field, period: original.period } } })
                }
                const entry = { componentId: component.id, field, label: column?.label, hasDictionary: "sourceDictionary" in target && !!target.sourceDictionary,
                    canInspect: "targetRef" in target, ...target }
                this.directory.push(entry)
            }
        }
        this.directory = publicTimeCaptions(full, this.directory)
    }

    sourceRef(id: string, table: string, field: string, preview = false) {
        if (!this.creation) return
        const key = JSON.stringify([id, table, field])
        const prior = this.#sourceRefs.get(key)
        if (prior) return prior
        const ref = this.target(id, table, field, undefined, preview)
        if ("blockedReason" in ref) return
        if (this.scope.canSampleInspection({ id, table, field })) {
            ref.allowSample = true
            if (!preview) this.#scriptTargets.set(ref.targetRef, { only: false, target: this.#targets.get(ref.targetRef)! })
        }
        if (!preview) this.#sourceRefs.set(key, ref)
        return ref
    }

    private target(id: string, table: string, field: string,
        component?: Pick<Target, "componentId" | "output" | "queryId">, preview = false): InspectionReference | ReturnType<typeof unavailable> {
        const source = this.scope.bindings.get(id)
        if (!source || isApiEngine(source.engine)) return unavailable("source")
        if (!fieldPolicy(tablePolicy(source.access, table), field)?.allowAiValues) return unavailable("grant")
        if (source.warnings.some(w => w === "tables_truncated" || w === "columns_truncated") ||
            !this.scope.getDataset(id, table)?.columns.some(c => c.name === field)) return unavailable("metadata")
        const { engine, metadataRevision, fileRevision } = source
        const targetRef = handle()
        if (!preview) this.#targets.set(targetRef, { id, engine, table, field, metadataRevision, fileRevision, ...component })
        const info = this.scope.dictionaryInfo(id, table, field)
        return { targetRef, ...(this.scope.canExtendInspection({ id, table, field }) && { allowExtended: true as const }),
            ...(info && { dictionaryHint: info.disabled ? "disabled" : info.eligibility }),
            ...(info?.count && !info.disabled && info.eligibility === "recommended" && { sourceDictionary: info.count,
                ...(info.reuse && { dictionaryReuse: info.reuse }) }) }
    }

    lookup(componentId: string, field: string) {
        this.scope.assertScopeCurrent()
        for (const [ref, entries] of this.#mappings) {
            const target = this.#targets.get(ref)
            if (target?.componentId === componentId && target.output === field) return entries
        }
    }

    private options(ref: string, status = this.#progress.get(ref)?.status) {
        const target = this.#targets.get(ref)
        const probe = target && this.#probes.get(physical(target))
        if (!probe || probe.ref !== ref || probe.status !== status || !this.#remaining) return {}
        const retryable = ["timeout", "unavailable"].includes(probe.status) && probe.retries < dictionaryLimits.transientRetries
        const allowExtended = probe.status === "too_many_values" && probe.mode === "distinct" && this.scope.canExtendInspection(target)
        return { ...(retryable && { retryable: true }), ...(allowExtended && { allowExtended: true }) }
    }

    private get fieldCount() {
        return new Set([...this.#probes.keys(), ...this.#scriptReads.keys()]).size
    }

    get progress() {
        if (!this.#progress.size) return
        const inspected = Array.from(this.#progress, ([targetRef, detail]) => ({ targetRef, ...detail, ...this.options(targetRef) }))
        return { inspected, inspectionBudget: { fieldsRemaining: dictionaryLimits.fields - this.fieldCount, valuesRemaining: this.#remaining } }
    }

    pending() {
        for (const [ref, { status }] of [...this.#progress].reverse()) {
            const target = this.#targets.get(ref)
            if (target?.componentId && target.output && status !== "success" && status !== "access_denied" && status !== "scope_changed")
                return { componentId: target.componentId, field: target.output, status }
        }
    }

    blocked(ref: string, mode: unknown, display?: unknown) {
        if (scriptMode(mode)) {
            const target = this.#targets.get(ref)
            return !!target && !!this.#scriptReads.get(physical(target))?.modes.has(mode)
        }
        if (!this.#cache.has(ref)) return false
        const target = this.#targets.get(ref)!
        const probe = this.#probes.get(physical(target))
        if (!probe && this.#mappings.has(ref) && this.dictionaries.changesDisplay(ref, display)) return false
        const options = this.options(ref)
        if (options.retryable) return mode !== probe?.mode
        return mode !== "extended" || !options.allowExtended
    }

    private remember(ref: string, result: Result) {
        this.#cache.set(ref, result)
        if (result.ok && result.data && typeof result.data === "object" && "status" in result.data) {
            const status = inspectionStatusSchema.parse(result.data.status)
            const mapped = "mapped" in result.data && result.data.mapped === true
            this.#progress.delete(ref)
            this.#progress.set(ref, { status, mapped })
        }
        return result
    }

    evidence(componentId: string, field: string) {
        return this.#structures.get(JSON.stringify([componentId, field]))
    }

    private async inspectForScript(ref: string, mode: ScriptInspectionMode, signal: AbortSignal, select?: SelectShapes): Promise<Result> {
        const request = this.#scriptTargets.get(ref)
        const fail = (status: FailedInspection): Result => {
            this.#progress.set(ref, { status, mapped: false })
            return { ok: true, data: { targetRef: ref, mode, status, complete: false, valuesReturned: false,
                reason: status === "unsupported" ? "当前字段不符合脚本取样授权或范围要求。" : inspectionOutcome(status) } }
        }
        if (!request || !this.scope.canSampleInspection(request.target)) return fail("access_denied")
        const key = physical(request.target)
        const prior = this.#scriptReads.get(key)
        const dictionary = this.#probes.get(key)
        if (prior && (prior.ref !== ref || prior.modes.has(mode)) || dictionary && dictionary.ref !== ref) return fail("previously_inspected")
        if (!prior && !dictionary && this.fieldCount >= dictionaryLimits.fields) return fail("field_budget_exhausted")
        if (!this.#remaining) return fail("value_budget_exhausted")
        const record = prior ?? { ref, modes: new Set<ScriptInspectionMode>() }
        record.modes.add(mode)
        this.#scriptReads.set(key, record)
        const read = await this.scope.inspectScript({ ...request.target, remaining: this.#remaining }, signal, mode)
        if (read.status !== "success") return fail(read.status)
        if (read.profile.examined > this.#remaining) return fail("value_budget_exhausted")
        this.#remaining -= read.profile.examined
        let firstSend = true
        const representatives = read.values.length ? await select?.(read.values, count => {
            if (!firstSend && count > this.#remaining) {
                this.exhausted = true
                throw aiFailure("ai_no_progress")
            }
            if (!firstSend) this.#remaining -= count
            firstSend = false
        }) : undefined
        this.scope.assertScopeCurrent()
        signal.throwIfAborted()
        if (read.values.length && !representatives) return fail("unavailable")
        const { componentId, output } = this.#targets.get(ref)!
        if (componentId && output) {
            const slot = JSON.stringify([componentId, output])
            this.#structures.set(slot, { ...this.#structures.get(slot), [mode]: structuralEvidence(read, representatives) })
        }
        this.#progress.set(ref, { status: "success", mapped: false })
        return { ok: true, data: { targetRef: ref, mode, status: "success", complete: false, valuesReturned: false,
            valueCount: read.profile.examined, mapped: false, next: componentId ?
                "有限输入结构已核对，plan_transform 可使用对应字段的结构证据。没有建立字典，未核实全部取值。" :
                "有限输入结构已核对。生成草稿后按实际组件绑定重新核对，不沿用来源取样凭据。" } }
    }

    async inspect(input: unknown, signal: AbortSignal, select?: SelectShapes): Promise<Result> {
        const parsed = inspectFieldSchema.parse(input)
        const { targetRef, mode } = parsed
        const target = this.#targets.get(targetRef)
        if (!target) return bindingIssue(["targetRef"], "目标引用无效，请使用本轮可取值字段的 targetRef。", "inspection_target")
        signal.throwIfAborted()
        this.scope.assertScopeCurrent()
        if (scriptMode(mode)) {
            if (parsed.correction || parsed.display || parsed.classification)
                return bindingIssue(["mode"], "脚本核对只需 targetRef 和 mode，字典操作请单独提交。", "inspection_mode")
            return this.inspectForScript(targetRef, mode, signal, select)
        }
        if (this.#scriptTargets.get(targetRef)?.only) return bindingIssue(["mode"], "此引用只允许 sample、profile 或 statistics。", "inspection_mode")
        if (this.blocked(targetRef, mode, parsed.display)) return this.#cache.get(targetRef)!
        if (mode === "extended" && !this.scope.canExtendInspection(target)) return bindingIssue(["mode"],
            "该字段未开放扩展取值。可按已有授权使用 distinct 核对，或选择其他合法方案。", "inspection_mode")
        // A different display request supersedes the prepared snapshot even
        // when no physical read can start because the turn is out of budget.
        this.#mappings.delete(targetRef)
        this.#cache.delete(targetRef)
        this.#progress.delete(targetRef)
        const fail = (status: FailedInspection) => this.remember(targetRef, { ok: true, data: {
            targetRef, mode, mapped: false, ...failedInspection(status, mode), ...this.options(targetRef, status),
        } })
        const resolved = await this.dictionaries.resolve(target, parsed, signal)
        this.scope.assertScopeCurrent()
        if (resolved === "classify") return bindingIssue(["classification"],
            "请先依据字段结构在 classification 中判断 sensitivity 和 dictionary，只有明确的普通分类字段才可建立字典。", "inspection_classification")
        if (resolved === "skip") return fail("unsupported")
        if (resolved === "unknown") return bindingIssue(["correction", "current"], "未能唯一匹配原值或显示名称，请核实该字段已有的映射。", "dictionary_ambiguous")
        if (resolved === "collision") return dictionaryConflict()
        if (resolved === "proposal") return { ok: true, data: { targetRef, status: "success" } }
        if (resolved === "disabled") return bindingIssue(["targetRef"], "该字段已手动关闭字典，保留现有展示。", "dictionary_disabled")
        if (resolved?.length) return this.stage(targetRef, target, resolved)
        const key = physical(target)
        const previous = this.#probes.get(key)
        if (previous && previous.ref !== targetRef) {
            // A second component is not a fresh permission or retry. Reuse only
            // explicitly reusable mappings, never another component's snapshot.
            const reusable = this.dictionaries.reusableEntries(previous.ref)
            if (!reusable) return fail("previously_inspected")
            const existing = this.dictionaries.combine(targetRef, reusable)
            if (existing === "collision") return dictionaryConflict()
            return this.stage(targetRef, target, existing)
        }
        const script = this.#scriptReads.get(key)
        if (script && script.ref !== targetRef) return fail("previously_inspected")
        if (!previous && !script && this.fieldCount >= dictionaryLimits.fields) {
            this.#progress.set(targetRef, { status: "field_budget_exhausted", mapped: false })
            return bindingIssue(["targetRef"], `本轮最多核对 ${dictionaryLimits.fields} 个字段。已有字典仍可复用，未核对项可后续继续。`, "inspection_limit")
        }
        if (!this.#remaining) return fail("value_budget_exhausted")
        const result = await this.scope.inspect(target, signal, mode, parsed.classification)
        this.scope.assertScopeCurrent()
        const retries = previous ? previous.retries + Number(previous.mode === mode) : 0
        this.#probes.set(key, { ref: targetRef, mode, status: result.status, retries })
        if (result.status !== "success") {
            if (!["access_denied", "scope_changed"].includes(result.status) && this.dictionaries.canReuse(targetRef, target)) {
                const existing = this.dictionaries.combine(targetRef, [])
                if (Array.isArray(existing) && existing.length) return this.stage(targetRef, target, existing, result.status, mode)
            }
            return fail(result.status)
        }
        const entries = new Map<string, Dictionary[number]["value"]>()
        const missing = this.dictionaries.missing(targetRef, result.values)
        if (missing === "collision") return fail("dictionary_conflict")
        if (!missing.length) {
            const prior = this.dictionaries.combine(targetRef, [])
            if (Array.isArray(prior) && prior.length) return this.stage(targetRef, target, prior)
            return fail(prior === "collision" ? "dictionary_conflict" : "no_new_mappings")
        }
        if (!this.dictionaries.fits(targetRef, missing)) return fail("dictionary_full")
        if (missing.length > this.#remaining) return fail("value_budget_exhausted")
        this.#remaining -= missing.length
        this.#precharged = true
        const values = missing.map(value => {
            const ref = handle()
            entries.set(ref, value)
            return { ref, value }
        })
        this.#values.set(targetRef, entries)
        const success = { ok: true as const, data: { targetRef, mode, status: result.status, complete: true,
            source: result.source ?? "distinct", values, colorLimit: tableTones.length } }
        this.#cache.set(targetRef, success)
        return success
    }

    // The initial disclosure is charged when the complete set is issued. A
    // regenerated private request must charge all its values again before send.
    chargeMapping() {
        if (this.#precharged) {
            this.#precharged = false
            return
        }
        const size = [...this.#values.values()].reduce((n, values) => n + values.size, 0)
        if (size > this.#remaining) {
            this.exhausted = true
            throw aiFailure("ai_no_progress")
        }
        this.#remaining -= size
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
        this.remember(targetRef, receipt)
    }

    private apply(input: unknown): Result {
        const { targetRef, mappings, reusable } = applyFieldDictionarySchema.parse(input)
        const target = this.#targets.get(targetRef)
        const values = this.#values.get(targetRef)
        if (!target || !values || this.#staging !== targetRef) return bindingIssue(["targetRef"], "请使用本轮已取值字段的 targetRef。", "inspection_target")
        if (values.size !== mappings.length || new Set(mappings.map(m => m.ref)).size !== values.size)
            return bindingIssue(["mappings"], "请对同一字段的每个取值引用各提交一次映射。", "dictionary_mappings")
        const generated: Dictionary = []
        for (const [index, { ref, label, color }] of mappings.entries()) {
            const value = values.get(ref)
            if (value === undefined) return bindingIssue(["mappings", index, "ref"], "请使用当前字段返回的取值引用。", "dictionary_reference")
            generated.push({ value, label, ...(color && { color }) })
        }
        const entries = this.dictionaries.combine(targetRef, generated)
        if (entries === "collision") return dictionaryConflict()
        if (reusable) this.dictionaries.stage(targetRef, target, generated)
        return this.stage(targetRef, target, entries)
    }

    private stage(targetRef: string, target: Target, entries: Dictionary, failure?: FailedInspection, mode: InspectionMode = "distinct"): Result {
        const { componentId, output: field } = target
        this.#mappings.set(targetRef, entries)
        const colors = entries.flatMap(e => e.color ?? [])
        const palette = this.dictionaries.distinctColors(targetRef) && entries.length > tableTones.length
        const result = { ok: true as const, data: { targetRef, ...(failure ? failedInspection(failure, mode, true) :
            palette ? { status: "palette_limit", reason: inspectionOutcome("palette_limit") } : { status: "success" }),
            ...this.options(targetRef, failure ?? "success"), colorLimit: tableTones.length,
            mapped: true, valueCount: entries.length,
            colorCount: colors.length, distinctColors: new Set(colors).size,
            ...(componentId && { componentId, field }),
            next: this.creation ? "字典已核对。草稿仅投影原字段，按实际绑定重新核对后再生成脚本。" :
                "字典已核对，尚未转换。按需用 plan_transform 为同一组件同一字段生成脚本，lookup=true 可在脚本中查询。勿填写原值。" } }
        return this.remember(targetRef, result)
    }

    tools(): RegisteredTool[] {
        if (!this.creation && !this.#targets.size) return []
        return [{
            name: "inspect_field", rawInput: true, inputSchema: inspectFieldSchema,
            description: "按需使用 inspectionTargets 或 describe_dataset 的 targetRef 核对字段。完整分类映射可供同目标脚本以 lookup=true 查询，取样仅返回结构证据。两者均不会修改展示。",
            execute: input => ({ ok: true, data: input }),
        }, {
            name: "apply_field_dictionary", rawInput: true, inputSchema: applyFieldDictionarySchema,
            description: "取值成功后提交同一 targetRef 下每个 ref 的简洁译名 label，用户要求区分颜色时给每项不同的 color，明确取消颜色时传 null。语义完全不明时保留原文，不臆测。仅为当前字段准备可查询字典。",
            execute: input => this.apply(input),
        }]
    }
}
