import { AssertionError, strict as assert } from "node:assert"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { readConfiguration } from "../server/ai/config-store.js"
import { ConfiguredWorkspaceModel } from "../server/ai/provider.js"
import { WORKSPACE_SYSTEM_PROMPT, workspaceActions, workspaceGuides } from "../server/ai/prompt.js"
import type { AiConfig } from "../server/ai/schemas/configuration.js"
import { WorkspaceAssistant } from "../server/ai/service.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import { createApplication, type Application } from "../server/application.js"
import { ServiceError } from "../server/errors.js"
import { createStorage } from "../server/storage.js"
import { readInstanceConfiguration } from "../server/operations/read-instance.js"
import { AI_PROVIDER_PRESETS } from "../shared/ai-settings.js"
import { assistantTurnSchema, type AssistantTurn } from "../shared/schemas/assistant-turn.js"
import { assistantInput, turnOptions } from "./fixtures/assistant-input.js"
import { createWorkspacePromptCases, type WorkspacePromptEvalCase } from "./workspace-prompt-eval-cases.js"
import { createWorkspaceToolboxCases } from "./workspace-toolbox-eval-cases.js"
import { createReleaseCases, type ReleaseCase } from "./release-cases.js"
import { prepareRelease, type ReleaseObservation } from "./release-score.js"

function requestFor(sample: WorkspacePromptEvalCase | ReleaseCase, model?: AssistantTurn["aiModel"]) {
    const turn = assistantInput(sample.input, model)
    if ("continuation" in sample) turn.continuation = sample.continuation
    return assistantTurnSchema.parse(turn)
}

class EvaluationInputError extends Error {}

type Target = {
    config: AiConfig
    selection: AssistantTurn["aiModel"]
    assertCurrent(): void
}

function savedSettings(directory: string) {
    try {
        return readInstanceConfiguration(directory, readConfiguration)
    } catch {
        throw new EvaluationInputError("无法只读打开指定的 Shuriva 验收配置目录。")
    }
}

function evaluationTarget(directory?: string, serviceId?: string, model?: string, deepseek = false): Target {
    if (!directory) {
        if (deepseek) throw new EvaluationInputError("请指定 DeepSeek 验收配置目录。")
        const preset = AI_PROVIDER_PRESETS.openai
        const apiKey = process.env.OPENAI_API_KEY?.trim()
        if (!apiKey || serviceId) throw new EvaluationInputError("请指定 --config-dir 选择验收实例，或配置 OPENAI_API_KEY。")
        const modelId = model ?? preset.defaultModel
        return {
            config: { provider: "openai", baseUrl: preset.baseUrl, model: modelId, apiKey },
            selection: { provider: "openai", serviceId: randomUUID(), modelId, serviceRevision: 0 },
            assertCurrent() {},
        }
    }

    const state = savedSettings(directory)
    const matches = Object.keys(state.profiles).filter(key => state.profiles[key]?.provider === "deepseek")
    const id = serviceId ?? (deepseek && matches.length === 1 ? matches[0] : state.activeServiceId)
    const profile = id && Object.hasOwn(state.profiles, id) && state.profiles[id]
    if (!id || !profile) throw new EvaluationInputError("验收实例没有指定的服务，请核对 --service-id。")
    const selection = {
        provider: profile.provider, serviceId: id, modelId: model ?? profile.defaultModel, serviceRevision: profile.revision,
    }
    const config = selectConfig(state, selection)
    if (deepseek && (profile.provider !== "deepseek" || new URL(config.baseUrl).origin !== "https://api.deepseek.com")) {
        throw new EvaluationInputError("未选中官方 DeepSeek 服务。")
    }
    return {
        config,
        selection,
        assertCurrent() {
            const live = selectConfig(savedSettings(directory), selection)
            if (live.baseUrl !== config.baseUrl || live.apiKey !== config.apiKey) {
                throw new EvaluationInputError("验收实例配置变化，请核对后重新执行。")
            }
        },
    }
}

function loadPrompt(variant: string, path?: string) {
    if (path === undefined) {
        // Use the live tool-dependent projection. An explicit file remains a
        // complete override, including when comparing two fixed variants.
        const instructions = JSON.stringify([WORKSPACE_SYSTEM_PROMPT, workspaceGuides, workspaceActions])
        return { variant, content: undefined, sha256: createHash("sha256").update(instructions).digest("hex"), passed: 0, failed: 0 }
    }
    let content: string
    try {
        content = readFileSync(path, "utf8").trim()
    } catch {
        throw new EvaluationInputError("无法读取评测提示词，请检查 Markdown 文件路径。")
    }
    if (!content) throw new EvaluationInputError("评测提示词文件为空。")
    return { variant, content, sha256: createHash("sha256").update(content).digest("hex"), passed: 0, failed: 0 }
}

function writeResult(result: object) {
    process.stdout.write(JSON.stringify(result) + "\n")
}

async function evaluateCase(
    { sources, workspaces }: Application,
    target: Target,
    prompt: ReturnType<typeof loadPrompt>,
    sample: WorkspacePromptEvalCase | ReleaseCase,
    run: number,
) {
    const started = performance.now()
    const result = { run, case: sample.id, variant: prompt.variant, expected: "verifyAnswer" in sample ? "answer" : "preview" }
    const tools: { tool: string; code: string; elapsedMs: number }[] = []
    const tokens = { input: 0, output: 0, measured: 0 }
    const model = new ConfiguredWorkspaceModel(target.config, prompt.content, (usage) => {
        if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
            tokens.input += usage.inputTokens
            tokens.output += usage.outputTokens
            tokens.measured++
        }
    })
    const assistant = new WorkspaceAssistant(sources, () => model)
    let usage: import("../server/ai/turn-state.js").TurnUsage | undefined
    let kinds: string[] = []
    let rejections = 0
    const rejected = new Set<string>()
    let check: string | undefined
    let components: string[] | undefined
    let failure: string | undefined
    try {
        const blocks = await assistant.turn(requestFor(sample, target.selection), {
            ...turnOptions,
            assertCurrent: target.assertCurrent,
            onUsage(stats) { usage = stats },
            onToolEvent({ tool, code, elapsedMs }) { tools.push({ tool, code, elapsedMs }) },
            onDraftRejected(issues) {
                rejections++
                for (const issue of issues) rejected.add(issue.code + "/" + issue.path.join("/"))
            },
        })
        kinds = blocks.map(({ kind }) => kind)
        const draft = blocks.find((block) => block.kind === "draft")
        if ("verifyAnswer" in sample) {
            assert.ok(!draft && !tools.some(({ tool }) => tool === "propose_workspace"))
            if (!("category" in sample)) assert.ok(!kinds.includes("question"))
            sample.verifyAnswer(blocks)
        } else {
            assert.ok(draft)
            components = draft.document.components.map(b => b.type)
            assert.equal(draft.mode, sample.input.current ? "edit" : "create")
            const saved = await workspaces.create(draft.document)
            const reopened = workspaces.requireWorkspace(saved.id)
            // Persistence uses JSON, which omits optional object keys set to undefined.
            assert.deepEqual(JSON.parse(JSON.stringify(reopened.document)), JSON.parse(JSON.stringify(draft.document)))
            await sample.verify(reopened.document, blocks)
        }
        prompt.passed++
    } catch (error) {
        // Only continue after an evaluable reply. Stop immediately on connection,
        // authentication or service changes instead of multiplying failed requests.
        if (error instanceof AssertionError) {
            failure = "unexpected_result"
            check = error.stack?.match(/(?:release-[a-z-]+|workspace-prompt-eval)\.ts:\d+/)?.[0]
        }
        else if (error instanceof ServiceError && error.reason && /^ai_(invalid_|unconfirmed_|tool_budget|no_progress|query_|timeout)/.test(error.reason)) {
            failure = error.reason
        } else throw error
        prompt.failed++
    }
    const elapsedMs = Math.round(performance.now() - started)
    const observation = "category" in sample ? {
        id: sample.id, category: sample.category, holdout: sample.holdout, passed: !failure, elapsedMs,
        incorrectDraft: !!failure && kinds.includes("draft"),
    } : undefined
    writeResult({ ...result, ...observation, kinds, components, tools, usage, tokens, rejections, rejected: [...rejected], check, failure, passed: !failure, elapsedMs })
    return observation
}

async function runBatch<T>(items: T[], jobs: number, evaluate: (item: T) => Promise<void>) {
    let index = 0
    let stopped = false
    async function worker() {
        while (!stopped && index < items.length) {
            try { await evaluate(items[index++]!) }
            catch (error) { stopped = true; throw error }
        }
    }
    // All in-flight turns must settle before closing the sources and removing their directory.
    const results = await Promise.allSettled(Array.from({ length: jobs }, worker))
    const failed = results.find(result => result.status === "rejected")
    if (failed) throw failed.reason
}

async function main() {
    const { values } = parseArgs({
        options: {
            baseline: { type: "string" },
            candidate: { type: "string" },
            model: { type: "string" },
            "config-dir": { type: "string" },
            "service-id": { type: "string" },
            runs: { type: "string", default: "1" },
            "check-fixtures": { type: "boolean", default: false },
            toolbox: { type: "boolean", default: false },
            release: { type: "string" },
            jobs: { type: "string", default: "1" },
            deepseek: { type: "boolean" },
            case: { type: "string" },
        },
    })
    const runs = Number(values.runs)
    const jobs = Number(values.jobs)
    if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw new EvaluationInputError("--jobs 取值为 1 到 8。")
    if (values.release !== undefined && (values.toolbox || !["all", "sample", "holdout"].includes(values.release))) {
        throw new EvaluationInputError("--release 支持 all、sample、holdout，不能与 --toolbox 合用。")
    }
    if (!Number.isSafeInteger(runs) || runs < 1) throw new EvaluationInputError("--runs 必须为正整数。")
    for (const key of ["model", "service-id", "config-dir", "case"] as const) {
        if (values[key] !== undefined && !values[key].trim()) throw new EvaluationInputError(`--${key} 不能为空。`)
    }

    const prompts = [
        ...(values.baseline ? [loadPrompt("baseline", values.baseline)] : []),
        loadPrompt("candidate", values.candidate),
    ]
    const directory = mkdtempSync(join(tmpdir(), "shuriva-prompt-eval-"))
    try {
        const storage = createStorage(join(directory, "app"))
        try {
            const app = createApplication(storage)
            try {
                const suite = values.release ?? (values.toolbox ? "toolbox" : "workflow")
                const prepare = values.toolbox ? createWorkspaceToolboxCases : createWorkspacePromptCases
                const release = values.release
                    ? prepareRelease(await createReleaseCases(directory, app.sources), values.release)
                    : undefined
                const available: (WorkspacePromptEvalCase | ReleaseCase)[] = release?.cases ?? await prepare(directory, app.sources)
                const requested = new Set(values.case?.split(","))
                const cases = available.filter(({ id }) => !requested.size || requested.has(id))
                if (requested.size && cases.length !== requested.size) throw new EvaluationInputError("存在未知用例。")
                if (!cases.length) throw new EvaluationInputError("找不到指定的评测用例。")
                let fixturesChecked = 0
                await runBatch(cases, Math.min(jobs, 3), async sample => {
                    try {
                        requestFor(sample)
                        if ("checkFixture" in sample) {
                            await sample.checkFixture()
                            fixturesChecked++
                        }
                    } catch {
                        // Assertions can contain the full response or a diff of returned records.
                        throw new EvaluationInputError("基准核验失败 " + sample.id)
                    }
                })
                const inputOnly = cases.length - fixturesChecked
                if (suite !== "workflow" && inputOnly) throw new EvaluationInputError("部分题目缺少基准结果核验。")
                const code = createHash("sha256")
                for (const folder of ["../server/", "../shared/", "./"]) {
                    const root = fileURLToPath(new URL(folder, import.meta.url))
                    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
                        const name = path.replaceAll("\\", "/")
                        if (folder === "./" && !/^(?:fixtures\/(?:release-|assistant-input|workspace-scenario-data)|release-|workspace-(?:prompt|toolbox)-eval)/.test(name)) continue
                        if (!/\.(ts|md)$/.test(name) || name.endsWith("workspace-prompt.md")) continue
                        code.update(folder + name + "\0").update(readFileSync(join(root, path))).update("\0")
                    }
                }
                code.update(readFileSync(new URL("../pnpm-lock.yaml", import.meta.url)))
                const codeSha256 = code.digest("hex")
                writeResult({
                    suite, runs, count: cases.length, fixturesChecked, inputOnly,
                    offline: values["check-fixtures"], cases: cases.map(({ id }) => id), codeSha256,
                    prompts: prompts.map(({ variant, sha256 }) => ({ variant, sha256 })),
                })
                if (values["check-fixtures"]) return
                const target = evaluationTarget(values["config-dir"]?.trim(), values["service-id"]?.trim(), values.model?.trim(), values.deepseek)
                writeResult({ target: target.selection })
                const scores = prompts.map((): ReleaseObservation[] => [])
                for (let run = 1; run <= runs; run++) {
                    await runBatch(cases, jobs, async sample => {
                        for (const [index, prompt] of prompts.entries()) {
                            const observed = await evaluateCase(app, target, prompt, sample, run)
                            if (observed) scores[index]!.push(observed)
                        }
                    })
                }
                const fullRelease = values.release === "all" && !values.case
                const totals = prompts.map(({ variant, passed, failed }, i) => ({
                    variant, passed, failed, release: release?.score(scores[i]!, fullRelease && runs === 1),
                }))
                writeResult({ totals })
                if (totals.some(t => t.variant === "candidate" &&
                    (fullRelease ? t.release?.status !== "pass" : t.failed > 0))) process.exitCode = 1
            } finally {
                await app.sources.close()
            }
        } finally {
            storage.close()
        }
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
}

main().catch((error: unknown) => {
    if (process.argv.includes("--check-fixtures") && error instanceof Error) {
        const location = error.stack?.split("\n").filter(line => /^\s+at .*release-/.test(line)).slice(0, 2)
        process.stderr.write([error.name, ...location ?? []].join("\n") + "\n")
    }
    if (error instanceof ServiceError) {
        process.stderr.write(`评测中止（${error.reason ?? error.code}）。${error.message}\n`)
    } else if (error instanceof EvaluationInputError) {
        process.stderr.write(`${error.message}\n`)
    } else {
        process.stderr.write("评测中止，请检查命令参数和本地评测环境。\n")
    }
    process.exitCode = 1
})
