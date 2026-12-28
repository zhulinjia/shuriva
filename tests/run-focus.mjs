import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { enableCompileCache } from "node:module"
import { fileURLToPath } from "node:url"

// Each group owns its direct checks. Compose groups without starting a
// second instance of the same test. The full CI suite remains independent.
const groups = {
    progress: {
        server: ["turn-progress"],
        browser: ["assistant-repair"],
    },
    format: {
        server: ["table-format", "value-format", "column-format", "delivery-match"],
        browser: ["table-format", "chart-settings"],
    },
    count: {
        server: ["count-display-contract", "query-row-count"],
        browser: ["workspace-count", "workspace-card-edit"],
    },
    failure: {
        server: ["assistant-explanation", "assistant-batch-recovery", "assistant-repair", "recovery-window", "turn-locality-behavior"],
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
        browser: ["transform-ai", "transform-components"],
    },
    replay: {
        server: ["assistant-followup", "assistant-explanation", "assistant-request-window", "assistant-batch-recovery",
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
