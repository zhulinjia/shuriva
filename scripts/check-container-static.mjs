import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { posix } from "node:path"
import { parse } from "yaml"

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8")
const dockerfile = read("Dockerfile")
const runtime = dockerfile.slice(dockerfile.lastIndexOf("FROM "))
assert.doesNotMatch(dockerfile, /^COPY\s+\.\s/m)
assert.match(runtime, /^USER node\s*$/m)
assert.match(runtime, /^HEALTHCHECK .*"scripts\/health.mjs"/m)
assert.match(runtime, /^COPY package.json /m)
assert.match(runtime, /^COPY --from=build \/app\/dist-server /m)
assert.match(runtime, /^CMD \["node", "dist-server\/server\/main.js"\]/m)
assert.doesNotMatch(runtime, /SHURIVA_(?:AI_|PRODUCTION)/)

// Sanity check the restricted, glob-only rules in this repository. Docker's
// own context filtering and the image contents are exercised by the Linux job.
const rules = read(".dockerignore").trim().split(/\r?\n/)
assert.equal(rules[0], "**")
function included(file) {
    const parts = file.split("/")
    const prefixes = parts.map((_, index) => parts.slice(0, index + 1).join("/"))
    const rule = rules.findLast(pattern => prefixes.some(name => posix.matchesGlob(name, pattern.replace(/^!/, ""))))
    return rule?.startsWith("!") === true
}
for (const file of [
    ...dockerfile.split(/\r?\n/).filter(line => /^COPY (?!-)/.test(line)).flatMap(line => line.split(" ").slice(1, -1))
        .filter(name => !name.endsWith("/")),
    ...Object.values(parse(read("pnpm-workspace.yaml")).patchedDependencies),
    ...readdirSync(new URL("../server/ai/prompts/", import.meta.url)).map(file => "server/ai/prompts/" + file),
    "src/main.tsx", "src/index.css", "server/tsconfig.json", "server/main.ts", "shared/transform-csp.ts", "public/favicon.svg",
]) assert.ok(included(file), "Missing build input " + file)
for (const file of [
    ".env", ".env.local", ".git/config", ".shuriva/key", "backups/example.db", "tests/browser-fixture.ts",
    "public/example.svg", "src/example.csv", "server/example.json", "server/.env", "src/settings.key", "shared/example.sqlite-wal",
    "server/backups/index.ts", "src/.shuriva/file.ts", "src/node_modules/lib/index.ts", "server/file-sources/test.ts", "server/api-cache/test.ts",
]) assert.ok(!included(file), "Unexpected build input " + file)

const service = parse(read("compose.yaml")).services.shuriva
assert.equal(service.build, ".")
assert.deepEqual(service.volumes, ["shuriva-data:/data"])
assert.deepEqual(service.ports, ["127.0.0.1:${SHURIVA_PORT:-3000}:3000"])
assert.equal(service.read_only, true)
assert.equal(service.env_file, undefined)
assert.deepEqual(service.environment.sort(), [
    "SHURIVA_PRODUCTION", "SHURIVA_ORIGIN", "SHURIVA_SECURE_COOKIE", "SHURIVA_BROWSER_TRANSFORMS", "SHURIVA_BROWSER_TRANSFORMS_AI",
    "SHURIVA_API_ALLOWED_ORIGINS", "SHURIVA_AI_ALLOWED_ORIGINS", "SHURIVA_AI_DAILY_REQUESTS", "SHURIVA_AI_DAILY_TOKENS",
    "SHURIVA_AI_EXTENDED_FIELDS", "SHURIVA_AI_SAMPLE_FIELDS",
    "SHURIVA_AI_TOOL_CALLS", "SHURIVA_AI_MODEL_REQUESTS", "SHURIVA_AI_TIMEOUT_SECONDS", "SHURIVA_AI_REPAIRS",
    "SHURIVA_AI_EXPLANATION_SECONDS", "SHURIVA_AI_EXPLANATION_TOKENS",
    "SHURIVA_AI_INPUT_TOKENS", "SHURIVA_AI_OUTPUT_TOKENS",
    "SHURIVA_AI_STALL_LIMIT", "SHURIVA_AI_PROMPT_KIB", "SHURIVA_AI_REQUEST_KIB", "SHURIVA_AI_TOOL_INPUT_BYTES",
    "SHURIVA_AI_TOOL_OUTPUT_BYTES", "SHURIVA_AI_TOTAL_TOOL_OUTPUT_BYTES",
].sort())
const workflow = parse(read(".github/workflows/container-acceptance.yml"))
assert.equal(workflow.on, "workflow_dispatch")
assert.deepEqual(workflow.permissions, { contents: "read" })
assert.ok(workflow.jobs.acceptance.steps.some(step => step.run === "pnpm check:container"))
console.log("Container configuration checks passed. Image build and runtime acceptance require Docker.")
