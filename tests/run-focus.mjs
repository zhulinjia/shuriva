import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { enableCompileCache } from "node:module"
import { fileURLToPath } from "node:url"

// Each group owns its direct checks. Compose groups without starting a
// second instance of the same test. The full CI suite remains independent.
const groups = {
    delivery: {
        server: ["assistant-tool-policy", "assistant-replanning", "workspace-check", "binding-correction",
            "delivery-review-trace", "assistant-delivery-statistics",
            "turn-progress", "assistant-request-window", "workspace-stage", "partial-delivery", "assistant-explanation",
            "agent-projection", "task-increments", "delivery-wire", "proposal-trace", "assistant-outcome",
            "assistant-diagnostics", "assistant-batch-recovery", "assistant-query-recovery", "recovery-window", "field-inspection", "task-progress-page"],
        browser: ["assistant-diagnostics", "assistant-followup", "repeated-repair", "field-inspection", "workspace-increment"],
    },
    progress: {
        server: ["turn-progress", "assistant-budget", "assistant-stall-recovery", "assistant-request-window"],
        browser: ["assistant-repair"],
    },
    format: {
        server: ["display-contract", "value-format", "transform-boundaries"],
        browser: ["table-format", "table-display", "dictionary-controls", "chart-settings"],
    },
    count: {
        server: ["count-display-contract", "query-row-count"],
        browser: ["workspace-count", "workspace-card-edit"],
    },
    failure: {
        server: ["assistant-explanation", "assistant-batch-recovery", "assistant-stall-recovery", "assistant-query-recovery", "assistant-repair", "recovery-window", "turn-locality-behavior",
            "component-knowledge", "correction-memory", "proposal-inspection", "proposal-object-correction",
            "layout-diagnosis", "layout-correction", "binding-diagnosis", "binding-correction",
            "proposal-difference", "context-replay-cost"],
        browser: ["assistant-repair", "assistant-traces"],
    },
    tools: {
        server: ["assistant-tool-policy", "assistant-metadata-tool", "assistant-progress", "turn-progress", "tool-contract",
            "assistant-evidence", "assistant-diagnostics", "assistant-batch-recovery", "assistant-execution", "assistant-native-read"],
        browser: ["assistant-focus", "assistant-followup"],
    },
    dialect: {
        server: ["query-dialects", "query-row-count", "sql-dataset", "sql-syntax", "table-query-exact"],
        browser: ["table-pagination", "table-export"],
    },
    access: {
        server: ["source-access", "api-legacy-isolation", "file-source-isolation", "datasource-session", "source-policy-qa"],
        browser: ["table-permissions", "file-datasource"],
    },
    script: {
        server: ["transform-contract", "transform-policy", "transform-ai", "transform-boundaries", "transform-repair"],
        browser: ["transform-ai", "transform-batch", "transform-bindings", "transform-components", "transform-fields", "transform-views"],
    },
    replay: {
        server: ["assistant-followup", "assistant-explanation", "assistant-request-window", "assistant-working-memory", "assistant-batch-recovery",
            "transform-ai", "turn-locality-behavior", "assistant-task-state", "display-turn"],
        browser: ["assistant-followup", "assistant-repair", "assistant-memory", "transform-ai"],
    },
    chart: {
        server: ["chart-series", "chart-series-runtime", "value-format"],
        browser: ["chart-settings", "chart-series", "chart-analysis"],
    },
}

const root = fileURLToPath(new URL("../", import.meta.url))
const args = new Set(process.argv.slice(2))
const browser = args.delete("--browser")
const list = args.delete("--list")
if ((!args.size && !list) || [...args].some(name => !Object.hasOwn(groups, name))) {
    console.error("pnpm test:focus <" + Object.keys(groups).join("|") + "> […] [--browser] [--list]")
    process.exit(1)
}
const selected = args.size ? [...args] : Object.keys(groups)
const suites = selected.map(name => groups[name])
const serverFiles = [...new Set(suites.flatMap(g => g.server))].map(name => "tests/server/" + name + ".test.ts")
const scenarios = [...new Set(suites.flatMap(g => g.browser))]
for (const path of [...serverFiles, ...scenarios.map(name => "tests/" + name + ".browser.js")]) {
    if (!existsSync(new URL("../" + path, import.meta.url))) throw new Error("未找到定向回归用例 " + path)
}
if (list) {
    for (const name of selected) console.log(name, groups[name])
} else {
    // Only compiled modules are cached. Node still starts a fresh process
    // per test file and the browser runner owns each scenario's resources.
    const env = { ...process.env }
    if (!browser && !env.NODE_COMPILE_CACHE) {
        const { directory } = enableCompileCache()
        if (directory) env.NODE_COMPILE_CACHE = directory
    }
    const command = browser ? ["tests/run-browser.mjs", ...scenarios] : ["--import", "tsx", "--test", ...serverFiles]
    const result = spawnSync(process.execPath, command, { cwd: root, stdio: "inherit", env })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
}
