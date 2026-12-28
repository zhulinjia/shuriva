import { asSchema, type JSONSchema7, type ToolSet } from "ai"
import {
    draftRuleSchema, draftTracePath, traceComponentSchema, type TraceProposalIssue,
} from "../../shared/schemas/assistant-trace.js"
import { contracts } from "./schemas/capability-contracts.js"
import { objectFields } from "./schemas/diagnostic-fields.js"
import { versionOf } from "./turn-trace.js"
import type { Feedback } from "./validation-feedback.js"

// Inspect only the model-facing static declaration. An opaque object or a
// descriptive signature alone does not declare its allowed properties.
function isInline(root: JSONSchema7, path: Feedback["path"]) {
    function visit(node: JSONSchema7 | boolean | undefined, at: number, depth: number): boolean {
        if (!node || typeof node === "boolean" || depth > 40) return false
        if (node.$ref?.startsWith("#/definitions/"))
            return visit(root.definitions?.[node.$ref.slice("#/definitions/".length)], at, depth + 1)
        for (const variants of [node.anyOf, node.oneOf, node.allOf])
            if (variants?.some(option => visit(option, at, depth + 1))) return true
        const key = path[at]
        if (key === undefined) return node.properties ? node.additionalProperties === false : !!node.type
        const child = typeof key === "number" ? node.items : node.properties?.[key]
        return !Array.isArray(child) && visit(child, at + 1, depth + 1)
    }
    return visit(root, 0, 0)
}

// Discriminators must come from a recognized component/operation position.
// Never traverse the rejected values or copy arbitrary keys into events.
function owner(input: unknown, path: Feedback["path"], read: Set<string>, componentType?: (id: string) => string | undefined) {
    if (!input || typeof input !== "object" || !("candidate" in input) || path[0] !== "candidate") return
    const candidate = input.candidate
    const [, group, index] = path
    if (!candidate || typeof candidate !== "object" || typeof index !== "number") return
    if (group === "queries") return { detailRead: read.has("query") }
    if (group !== "components" && group !== "operations") return
    const entries: unknown = Reflect.get(candidate, group)
    const entry: unknown = Array.isArray(entries) ? entries[index] : undefined
    if (!entry || typeof entry !== "object" || !("type" in entry) || typeof entry.type !== "string") return
    const operation = group === "operations" ? "operation." + entry.type : undefined
    const fields = operation ? objectFields(contracts.get(operation)) : undefined
    if (operation && !fields) return
    const block = operation ? path[3] === "component" && fields?.includes("component") && "component" in entry && entry.component : entry
    const type = block && typeof block === "object" && "type" in block ? block.type :
        fields?.includes("componentId") && "componentId" in entry && typeof entry.componentId === "string" ?
            componentType?.(entry.componentId) : undefined
    const component = traceComponentSchema.safeParse(type).data
    if (component) return { component, detailRead: read.has("component." + component) || !!operation && read.has(operation) }
    if (operation) return { detailRead: read.has(operation) }
}

export function proposalTrace(tool: ToolSet[string] | undefined, input: unknown, read: Set<string>,
    validation?: Feedback[], componentType?: (id: string) => string | undefined) {
    const schema = tool && asSchema(tool.inputSchema).jsonSchema
    const declaration = schema && !("then" in schema) ? schema : undefined
    const proposalVersion = declaration && versionOf(JSON.stringify(declaration))
    const parameterIssues: TraceProposalIssue[] = []
    for (const issue of validation?.slice(0, 6) ?? []) {
        const rule = draftRuleSchema.safeParse(issue.code).data
        if (!rule || issue.stage !== "contract") continue
        const path = draftTracePath(issue.path[0] === "candidate" ? issue.path.slice(1) : issue.path)
        parameterIssues.push({ rule, path, ...owner(input, issue.path, read, componentType),
            ...(declaration && { inline: isInline(declaration, issue.path) }),
            ...(rule === "unrecognized_keys" && issue.unknownCount && { unknownCount: issue.unknownCount }) })
    }
    return { ...(proposalVersion && { proposalVersion }), ...(parameterIssues.length && { parameterIssues }) }
}
