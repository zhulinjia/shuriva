import { readFileSync } from "node:fs"
import type { WorkspaceModelOptions } from "./workspace-model.js"
import type { toolScope } from "./tool-policy.js"

export const SPECIALIST_PROMPT = readFileSync(new URL("./prompts/specialist.md", import.meta.url), "utf8").trim()

export const WORKSPACE_SYSTEM_PROMPT = readFileSync(new URL("./prompts/workspace-prompt.md", import.meta.url), "utf8").trim()
export const workspaceGuides = {
    continuity: readFileSync(new URL("./prompts/workspace-continuity.md", import.meta.url), "utf8").trim(),
    edit: readFileSync(new URL("./prompts/workspace-edit.md", import.meta.url), "utf8").trim(),
    inspection: readFileSync(new URL("./prompts/workspace-inspection.md", import.meta.url), "utf8").trim(),
    batch: readFileSync(new URL("./prompts/workspace-batch.md", import.meta.url), "utf8").trim(),
    stage: readFileSync(new URL("./prompts/workspace-stage.md", import.meta.url), "utf8").trim(),
    recovery: readFileSync(new URL("./prompts/workspace-recovery.md", import.meta.url), "utf8").trim(),
    summary: readFileSync(new URL("./prompts/workspace-summary.md", import.meta.url), "utf8").trim(),
}

// A heading lists alternative tool names. Include its text once when at
// least one is actually available, independent of the catalog's ordering.
export const workspaceActions = readFileSync(new URL("./prompts/workspace-actions.md", import.meta.url), "utf8")
    .split(/^## /mu).slice(1).map(section => {
        const [heading, ...body] = section.split("\n")
        const [names, scope] = heading!.trim().split(" @")
        return { tools: names!.split(" "), scope, text: body.join("\n").trim() }
    })

// Select only from trusted instructions. User content, field names and task
// wording never decide which actions are available or what the model must do.
export function workspacePrompt(context: unknown, tools: Record<string, unknown>,
    options: Pick<WorkspaceModelOptions, "allowBatch" | "finishMode" | "allowStage"> & Partial<ReturnType<typeof toolScope>> = {}) {
    const view = context && typeof context === "object" ? context : {}
    const present = (key: string) => Object.hasOwn(view, key) && Reflect.get(view, key) != null
    const sections = [WORKSPACE_SYSTEM_PROMPT]
    if (options.finishMode === "summary") return [...sections, workspaceGuides.summary].join("\n\n")
    if (["dialogue", "historySize", "workingMemory", "knownDatasets", "workspaceTask", "pendingTask",
        "workspaceRules", "recentEdits", "lastSavedEdit", "events"].some(present))
        sections.push(workspaceGuides.continuity)
    const { modes, destinations } = options
    const document = !!tools.propose_workspace && (!modes || modes.some(mode => mode !== "count"))
    const edit = document && (!modes || modes.includes("operations"))
    for (const action of workspaceActions) {
        if (!action.tools.some(name => Object.hasOwn(tools, name))) continue
        if (action.scope === "document" && !document) continue
        if (action.scope === "layout" && (!document || modes && !modes.includes("create") && !modes.includes("replace"))) continue
        if (action.scope === "read" && !document && (!tools.validate_query && !tools.propose_sql ||
            destinations?.every(destination => destination === "mutation"))) continue
        if (action.scope === "mutation" && destinations && !destinations.includes("mutation")) continue
        sections.push(action.text)
    }
    if (options.allowBatch) sections.push(workspaceGuides.batch)
    if (options.allowStage && document) sections.push(workspaceGuides.stage)
    if (edit && !present("checkpoint") && (tools.describe_workspace || "surface" in view && view.surface === "edit"))
        sections.push(workspaceGuides.edit)
    if (tools.inspect_field)
        sections.push(workspaceGuides.inspection)
    if (present("validation") || present("correctionMemory")) sections.push(workspaceGuides.recovery)
    return sections.join("\n\n")
}
export const FAILURE_EXPLANATION_PROMPT = readFileSync(new URL("./prompts/failure-explanation.md", import.meta.url), "utf8").trim()
export const CONNECTION_TEST_SYSTEM_PROMPT = readFileSync(new URL("./prompts/connection-test-prompt.md", import.meta.url), "utf8").trim()
export const STATISTIC_LABELS_PROMPT = readFileSync(new URL("./prompts/statistic-labels.md", import.meta.url), "utf8").trim()
export const TRANSFORM_PLAN_PROMPT = readFileSync(new URL("./prompts/transform-plan.md", import.meta.url), "utf8").trim()
export const TRANSFORM_SOURCE_PROMPT = readFileSync(new URL("./prompts/transform-source.md", import.meta.url), "utf8").trim()
export const SOURCE_DESCRIPTIONS_PROMPT = readFileSync(new URL("./prompts/source-descriptions.md", import.meta.url), "utf8").trim()
export const SOURCE_DICTIONARY_PROMPT = readFileSync(new URL("./prompts/source-dictionary.md", import.meta.url), "utf8").trim()
