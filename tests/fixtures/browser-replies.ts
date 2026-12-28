import type { MockContext } from "./assistant-input.js"
import { aliasesStep } from "./aliases-assistant.js"
import { fieldInspectionStep } from "./field-inspection-assistant.js"
import { partialWorkspaceStep } from "./partial-workspace-assistant.js"
import { repeatedRepairStep } from "./repeated-repair-assistant.js"
import { savedMemoryStep } from "./saved-memory-assistant.js"
import { workspaceDictionaryStep } from "./workspace-dictionary-assistant.js"

type Prompt = MockContext & { instruction: string; sources: { id: string }[] }
// A call can need capability discovery. A step already chooses its own call or final response.
type Reply = { call: (context: Prompt) => { tool: string; args: object } } | { step: (context: Prompt) => { kind: string } }

const replies = new Map<string, Reply>([
    ["assistant-saved-memory.browser.js", { step: savedMemoryStep }],
    ["field-inspection.browser.js", { step: fieldInspectionStep }],
    ["workspace-dictionary.browser.js", { call: workspaceDictionaryStep }],
    ["aliases.browser.js", { call: aliasesStep }],
    ["repeated-repair.browser.js", { call: repeatedRepairStep }],
    ["partial-workspace.browser.js", { call: partialWorkspaceStep }],
])

export function browserReply(scenario?: string) {
    return scenario ? replies.get(scenario) : undefined
}
