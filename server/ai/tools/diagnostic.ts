import type { Feedback } from "../validation-feedback.js"

// All text is owned by the tool. Do not include identifiers, unknown values
// or provider/driver messages in these binding diagnostics.
export function bindingIssue(path: Feedback["path"], reason: string, code = "binding", restricted = false) {
    const validation: Feedback[] = [{ code, path, reason, stage: "binding" }]
    return { ok: false, code: restricted ? "scope_restricted" : "invalid_input", message: reason, validation } as const
}
