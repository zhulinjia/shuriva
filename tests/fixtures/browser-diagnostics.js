const operators = new Set(["strictEqual", "notStrictEqual", "deepStrictEqual", "notDeepStrictEqual", "match", "doesNotMatch",
    "==", "!=", "throws", "rejects", "fail"])

function failureSite(stack) {
    // Ignore the message, Playwright call log, HTTP bodies and assertion values.
    if (typeof stack !== "string") return
    return stack.match(/^\s+at [^\r\n]*?[/\\]tests[/\\]((?:fixtures[/\\])?[\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?\s*$/mu)?.[1]
}

// Node's default reporter expands Error.cause and the actual/expected diff.
// Keep the original available to a local debugger without exposing either in CI.
export class BrowserFailure extends Error {
    #original
    constructor(file, phase, error, fixtureLog = "") {
        const code = error?.code === "ERR_ASSERTION" ? "ERR_ASSERTION"
            : error?.name === "TimeoutError" ? "TimeoutError" : "Error"
        const operator = operators.has(error?.operator) ? error.operator : undefined
        const fixtureSite = failureSite(fixtureLog)
        const childFailure = fixtureLog.includes("ERR_ASSERTION") ? "fixture ERR_ASSERTION" : undefined
        super([file, phase, code, operator, failureSite(error?.stack), childFailure, fixtureSite].filter(Boolean).join(" · "))
        this.#original = error
    }
    get original() { return this.#original }
}
