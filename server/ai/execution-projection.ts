import type { AgentLogStep } from "../../shared/schemas/agent-log.js"
import { protocolFields } from "../../shared/schemas/protocol-fields.js"
import { taskProgressSchema } from "../../shared/schemas/task-progress.js"
import { recordViewModes } from "../../shared/schemas/workspace-blocks/record-view.js"
import { modelToolSchema, traceEventSchema, traceIssueSchema } from "../../shared/schemas/assistant-trace.js"
import { layoutConstraintSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { publicDescription } from "./memory-projection.js"
import { diagnosticFields } from "./schemas/diagnostic-fields.js"
import { proposalBindingKindSchema } from "./schemas/proposal-correction.js"

export type Json = AgentLogStep["data"][string]
export type Snapshot = Record<string, Json>

const fields = (names: string) => new Set(names.trim().split(/\s+/))
const reportFields = protocolFields([taskProgressSchema, layoutConstraintSchema, proposalBindingKindSchema,
    ...traceEventSchema.options.filter(event => event.shape.kind.value === "decision")])
const contextKeys = fields(
    `instruction originalInstruction surface dialogue historySize workingMemory knownDatasets workspaceTask pendingTask
    workspaceRules recentEdits lastSavedEdit events directory taskConstraints taskProgress
    componentScope canvas assistantExpanded containers results observations deferred nextCursor nextOffset available
    description sources datasets dataset tables fields sourceId tableName columnName dataType nullable capabilities
    stageIndex stageIndexRemaining task rejectedOperation remainingOperationsOnly scriptContinuation checkpoint
    toolsRemaining callsRemaining budget limits requests remainingCalls remainingRequests requestsRemaining
    reads guidance recovery failure failures primary lastFailure validation constraint actual expected allowed
    allowedProperties property unrecognizedKeys missing required received supported alternatives expectedType
    reason reasonCode stage code callIndex cached checks candidate proposal changes before after current previous
    revision baseRevision proposalRevision correction corrections correctionMemory corrected
    issue issues differences resolved unresolved repeated newIssues failedProposal lastAttempt lastSubmission inspection
    affected dependencies binding bindings conflict conflicts conflictsWith impact candidates repairs positions
    layout grid x y w h offset span width height index itemIndex min max minimum maximum
    purpose facts refs evidence accepted progress item items status verdict
    coverage snapshot limited filtered roles point timeUnit noMatch reusedReads instructionOnReuse repeatRisk lookupStalled
    grouped aggregated grouping dimensions incomplete queryFilters orderField
    stage groups groupIndex index version reviewLayout followUp independent
    suggestion requirement outcome
    queryId componentId taskId componentType data kind tool args calls blocks text title label name role path
    privateContext targetRef check ref result summary decision summaryOnly ok system reused source mode
    action partial allOrNothing changed input output notice notices draft delivered blocker repair feedback
    rule ruleId scope destination error details operations localRevision reviewEdit control operator order direction
    type properties additionalProperties anyOf oneOf allOf enum const parameters schema contracts linkedQuery
    notes focus goal missingFields field columns componentIds outputFields outputColumns selectedTools
    calendar year month day consultation attention question choices optionIndex uniqueDataset warnings restrictedEdit
    standaloneOnly continuingEdit insertion placements newQueriesOnly rebind selection targetComponentId taskProgressPage
    bindingOptions componentIndex queryIndex query consumers shape outputs suggestedRepair editable
    pageFilter pageFilterKind indices systemFacts proposalChecks latestFailure pages diagnosticChanges focusRefs proposalDiff layoutEdits proposalInspection workspaceCheck delta areas
    stillReported newlyReported returned notReported unknownCount consistent truncated checkId change option
    dependsOn pending orderBy inputField inclusive removed
    moreAlternatives ambiguousSource dimension relatedPath missingComponentIndices filterableCount fieldsTruncated
    operators availableFields outputField transformBlocked submissions withheld draftGenerated saved statementExecuted
    inspections section failureSource failedCheck stopped sizeLimit
    preflight executed attempts batch firstInvalid entries reasonCode currentDraft availableTools withheld
    preview pageSize estimatedBytes total length count next more hasMore layoutNodeId nodeId nodes children`)
const protectedKeys = fields(
    `password apiKey token headers authorization credentials cookies session sessionId receipt taskReceipt dialogueRef
    requestId pageRef cursor nextCursor url endpoint connectionString dictionary dictionaryProposal entries mappings
    samples records values distinctValues raw rowsData rawValue filterValue value defaultValue example examples
    parameters params bindingsValues argumentsJson sql sourceCode source script scripts transform transforms fragment
    warning baseline threshold date startDate endDate literal message error stack rawError payload secret`)
const numeric = fields(
    "index callIndex itemIndex revision baseRevision proposalRevision groupIndex version " +
    "stageIndex localRevision componentIndex queryIndex option optionIndex consumers unknownCount x y w h width height span offset columns gap min max minimum maximum count length " +
    "pageSize total nextOffset requests remainingCalls remainingRequests callsRemaining requestsRemaining estimatedBytes " +
    "path relatedPath missingComponentIndices filterableCount indices",
)
const prose = fields(
    "instruction originalInstruction text requirement description title label summary suggestion reason goal intent " +
    "systemFacts guidance decision purpose notice notices scriptContinuation diagnosticChanges correction question",
)
const terminology = fields(
    "create edit saved newDraft step plan labels normal explanation summary local metadata " +
    "call finish question text draft sql proposal contract analysis prepare binding completed in_progress blocked " +
    "aggregate grouped rows explain_failure static_check visible omitted " +
    "pending verified held failed passed validation proposed accepted rejected read write select reuse repair " +
    "string number integer object boolean array null date datetime unknown workspace tool decision execution",
)
const codes = fields("issue code rule reasonCode stage reason status")
const pathFields = fields("path relatedPath allowedProperties required property")
const scopes = new Set<string>(Object.values(recordViewModes).map(view => view.scope))
const restrictions = fields("first missing limited offset snapshot partialView indirectSource filtered distinct")
const hidden = "〔已隐藏〕"

// Per-execution references permit correlation and diffs without storing an identifier,
// a secret, a hash of a low-entropy literal or an arbitrary model-supplied property name.
export class ExecutionProjection {
    private readonly references = new Map<string, string>()
    private readonly publicText: ReturnType<typeof publicDescription>

    constructor(document?: WorkspaceDocument) {
        this.publicText = publicDescription(document)
    }

    private alias(value: unknown) {
        const key = JSON.stringify(value)
        let name = this.references.get(key)
        if (!name) {
            name = "〔引用 " + (this.references.size + 1) + "〕"
            this.references.set(key, name)
        }
        return name
    }

    project(value: unknown, key = "", trusted = false): Json {
        if (value == null) return null
        if (key === "entries" && typeof value === "number" && trusted) return value
        if (protectedKeys.has(key)) return key === "sql" || key === "parameters" || key === "value" || key === "defaultValue"
            ? this.alias(value) : hidden
        if (Array.isArray(value)) return value.map(v => this.project(v, key, trusted))
        if (typeof value === "object") {
            const data: Snapshot = {}
            for (const [name, child] of Object.entries(value)) {
                if (child === undefined) continue
                const known = diagnosticFields.names.has(name) || reportFields.names.has(name) || contextKeys.has(name)
                data[known ? name : this.alias(name)] = this.project(child, known || protectedKeys.has(name) ? name : "", known && trusted)
            }
            return data
        }
        if (typeof value === "boolean") return value
        if (typeof value === "number") return numeric.has(key) && Number.isSafeInteger(value) ? value : this.alias(value)
        if (typeof value !== "string") return hidden
        if (trusted && key === "scope" && scopes.has(value)) return value
        if (trusted && (key === "actual" || key === "expected" || key === "resultGrain") && restrictions.has(value)) return value
        if (pathFields.has(key) && (value === "*" || diagnosticFields.names.has(value) || reportFields.names.has(value) || contextKeys.has(value))) return value
        if (key === "tool") return modelToolSchema.safeParse(value).data ?? this.alias(value)
        if ((codes.has(key) || trusted && key === "actual") && traceIssueSchema.safeParse(value).success) return value
        if (terminology.has(value) || diagnosticFields.choices.has(value) || reportFields.choices.has(value)) return value
        if (trusted && key === "reason" && /^(?:元素数量|字符数|数值)(?:必须等于|必须大于|不能小于|必须小于|不能大于)-?[0-9.]+。$/u.test(value)) return value
        if (trusted && prose.has(key) && !/(?:https?|file):|[<>`]|(?:select|update|delete|insert)\s|(?:api.?key|bearer|password|token|secret|cookie|authorization)/iu.test(value)
            && this.publicText(value.replace(/[\r\n\t]/g, " "))) {
            // Preserve the surrounding requirement or explanation without copying
            // a customer number, fixed date or threshold into the journal.
            return value.replace(/[\d０-９]+(?:[.,:/-][\d０-９]+)*/gu, hidden)
        }
        return this.alias(value)
    }
}

export function differences(before: Json, after: Json) {
    const changes: Snapshot[] = []
    function compare(left: Json | undefined, right: Json | undefined, path: (string | number)[]) {
        if (left === right) return
        if (left && right && typeof left === "object" && typeof right === "object") {
            if (Array.isArray(left) && Array.isArray(right)) {
                for (let i = 0; i < Math.max(left.length, right.length); i++) compare(left[i], right[i], [...path, i])
                return
            }
            if (!Array.isArray(left) && !Array.isArray(right)) {
                for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) compare(left[key], right[key], [...path, key])
                return
            }
        }
        changes.push({ path, ...(left !== undefined && { before: left }), ...(right !== undefined && { after: right }) })
    }
    compare(before, after, [])
    return changes
}
