import { AssertionError, strict as assert } from "node:assert"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { readConfiguration } from "../server/ai/config-store.js"
import { ConfiguredWorkspaceModel } from "../server/ai/provider.js"
import type { AiConfig } from "../server/ai/schemas/configuration.js"
import { WorkspaceAssistant } from "../server/ai/service.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import { createApplication, type Application } from "../server/application.js"
import { ServiceError } from "../server/errors.js"
import { createStorage, openStorageReadOnly } from "../server/storage.js"
import { AI_PROVIDER_PRESETS } from "../shared/ai-settings.js"
import { assistantTurnSchema, type AssistantTurn } from "../shared/schemas/assistant-turn.js"
import { assistantInput, turnOptions } from "./fixtures/assistant-input.js"
import { createWorkspacePromptCases, type WorkspacePromptEvalCase } from "./workspace-prompt-eval-cases.js"
import { createWorkspaceToolboxCases } from "./workspace-toolbox-eval-cases.js"

class EvaluationInputError extends Error {}

type Target = {
    config: AiConfig
    selection: AssistantTurn["aiModel"]
    assertCurrent(): void
}

function savedSettings(directory: string) {
    try {
        const storage = openStorageReadOnly(directory)
        try {
            return readConfiguration(storage)
        } finally {
            storage.close()
        }
    } catch {
        throw new EvaluationInputError("无法只读打开指定的 Shuriva 验收配置目录。")
    }
}

function evaluationTarget(directory?: string, serviceId?: string, model?: string): Target {
    if (!directory) {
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
    const id = serviceId ?? state.activeServiceId
    const profile = id && Object.hasOwn(state.profiles, id) && state.profiles[id]
    if (!id || !profile) throw new EvaluationInputError("验收实例没有指定的服务，请核对 --service-id。")
    const selection = {
        provider: profile.provider, serviceId: id, modelId: model ?? profile.defaultModel, serviceRevision: profile.revision,
    }
    const config = selectConfig(state, selection)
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

function loadPrompt(variant: string, path: string) {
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
    sample: WorkspacePromptEvalCase,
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
    let usage: import("../server/ai/turn-loop.js").TurnUsage | undefined
    let kinds: string[] = []
    let rejections = 0
    let failure: string | undefined
    try {
        const blocks = await assistant.turn(assistantInput(sample.input, target.selection), {
            ...turnOptions,
            assertCurrent: target.assertCurrent,
            onUsage(stats) { usage = stats },
            onToolEvent({ tool, code, elapsedMs }) { tools.push({ tool, code, elapsedMs }) },
            onDraftRejected() { rejections++ },
        })
        kinds = blocks.map(({ kind }) => kind)
        const draft = blocks.find((block) => block.kind === "draft")
        if ("verifyAnswer" in sample) {
            assert.ok(!draft && !kinds.includes("question") && !tools.some(({ tool }) => tool === "propose_workspace"))
            sample.verifyAnswer(blocks)
        } else {
            assert.ok(draft)
            assert.equal(draft.mode, sample.input.current ? "edit" : "create")
            const saved = await workspaces.create(draft.document)
            const reopened = workspaces.requireWorkspace(saved.id)
            assert.deepEqual(reopened.document, draft.document)
            await sample.verify(reopened.document, blocks)
        }
        prompt.passed++
    } catch (error) {
        // Only continue after an evaluable reply. Stop immediately on connection,
        // authentication or service changes instead of multiplying failed requests.
        if (error instanceof AssertionError) failure = "unexpected_result"
        else if (error instanceof ServiceError && error.reason && /^ai_(invalid_|unconfirmed_|tool_budget|no_progress)/.test(error.reason)) {
            failure = error.reason
        } else throw error
        prompt.failed++
    }
    writeResult({
        ...result, kinds, tools, usage, tokens, rejections, failure, passed: !failure,
        elapsedMs: Math.round(performance.now() - started),
    })
}

async function main() {
    const { values } = parseArgs({
        options: {
            baseline: { type: "string" },
            candidate: { type: "string", default: fileURLToPath(new URL("../server/ai/prompts/workspace-prompt.md", import.meta.url)) },
            model: { type: "string" },
            "config-dir": { type: "string" },
            "service-id": { type: "string" },
            runs: { type: "string", default: "1" },
            "check-fixtures": { type: "boolean", default: false },
            toolbox: { type: "boolean", default: false },
            case: { type: "string" },
        },
    })
    const runs = Number(values.runs)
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
                const suite = values.toolbox ? "toolbox" : "workflow"
                const prepare = values.toolbox ? createWorkspaceToolboxCases : createWorkspacePromptCases
                const available = await prepare(directory, app.sources)
                const cases = available.filter(({ id }) => !values.case || id === values.case)
                if (!cases.length) throw new EvaluationInputError("找不到指定的评测用例。")
                for (const sample of cases) assistantTurnSchema.parse(assistantInput(sample.input))
                const code = createHash("sha256")
                for (const folder of ["../server/ai/", "../shared/schemas/workspace-blocks/"]) {
                    const root = fileURLToPath(new URL(folder, import.meta.url))
                    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
                        if (!/\.(ts|md)$/.test(path) || path.endsWith("workspace-prompt.md")) continue
                        code.update(folder + path.replaceAll("\\", "/")).update(readFileSync(join(root, path)))
                    }
                }
                const codeSha256 = code.digest("hex")
                writeResult({
                    suite, runs, cases: cases.map(({ id }) => id), codeSha256,
                    prompts: prompts.map(({ variant, sha256 }) => ({ variant, sha256 })),
                })
                if (values["check-fixtures"]) return
                const target = evaluationTarget(values["config-dir"]?.trim(), values["service-id"]?.trim(), values.model?.trim())
                writeResult({ target: target.selection })
                for (let run = 1; run <= runs; run++) {
                    for (const sample of cases) {
                        for (const prompt of prompts) await evaluateCase(app, target, prompt, sample, run)
                    }
                }
                writeResult({ totals: prompts.map(({ variant, passed, failed }) => ({ variant, passed, failed })) })
                if (prompts.some(({ variant, failed }) => variant === "candidate" && failed > 0)) process.exitCode = 1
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
    if (error instanceof ServiceError) {
        process.stderr.write(`评测中止（${error.reason ?? error.code}）。${error.message}\n`)
    } else if (error instanceof EvaluationInputError) {
        process.stderr.write(`${error.message}\n`)
    } else {
        process.stderr.write("评测中止，请检查命令参数和本地评测环境。\n")
    }
    process.exitCode = 1
})
