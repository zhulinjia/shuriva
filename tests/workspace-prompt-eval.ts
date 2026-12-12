import { AssertionError, strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { readAiConfig } from "../server/ai/config-store.js"
import type { AiConfig } from "../server/ai/schemas/configuration.js"
import { WORKSPACE_SYSTEM_PROMPT } from "../server/ai/prompt.js"
import { ConfiguredWorkspaceModel, requestWorkspace } from "../server/ai/provider.js"
import { WorkspaceGenerator } from "../server/ai/service.js"
import { createApplication } from "../server/application.js"
import type { DatasourceService } from "../server/datasources/service.js"
import { ServiceError } from "../server/errors.js"
import { createStorage, openStorageReadOnly } from "../server/storage.js"
import type { WorkspaceService } from "../server/workspaces/service.js"
import { AI_PROVIDER_PRESETS } from "../shared/ai-settings.js"
import type { WorkspaceDocument } from "../shared/schemas/workspace.js"
import { createWorkspacePromptCases } from "./workspace-prompt-eval-cases.js"
import { createWorkspaceToolboxCases } from "./workspace-toolbox-eval-cases.js"

class EvaluationInputError extends Error {}

function readSavedOpenAi(directory: string): AiConfig | null {
    try {
        const storage = openStorageReadOnly(directory)
        try {
            return readAiConfig(storage, "openai")
        } finally {
            storage.close()
        }
    } catch {
        throw new EvaluationInputError("无法读取 Shuriva 数据目录。请用 --config-dir 指定保存了 OpenAI 配置的目录，或设置 OPENAI_API_KEY。")
    }
}

function resolveEvaluationConfig(configDirectory: string | undefined, model: string | undefined): AiConfig {
    const openai = AI_PROVIDER_PRESETS.openai
    const apiKey = process.env.OPENAI_API_KEY?.trim()
    if (configDirectory === undefined && apiKey) {
        return { provider: "openai", baseUrl: openai.baseUrl, model: model ?? openai.defaultModel, apiKey }
    }

    const saved = readSavedOpenAi(configDirectory ?? (process.env.SHURIVA_DATA_DIR || ".shuriva"))
    if (!saved) throw new EvaluationInputError("此 Shuriva 数据目录未保存 OpenAI 配置。请在应用中配置 OpenAI 或指定已有配置的目录。")
    if (saved.baseUrl !== openai.baseUrl) {
        throw new EvaluationInputError("此评测使用 OpenAI 官方地址。请指定保存了官方连接的目录，或设置官方 OPENAI_API_KEY。")
    }
    return { ...saved, model: model ?? saved.model }
}

function loadPrompt(path: string) {
    let content: string
    try {
        content = readFileSync(path, "utf8")
    } catch {
        throw new EvaluationInputError("无法读取评测提示词，请检查 Markdown 文件路径。")
    }
    if (!content.trim()) throw new EvaluationInputError("评测提示词文件为空。")
    return { text: content.trim(), sha256: createHash("sha256").update(content).digest("hex") }
}

function writeResult(result: object) {
    process.stdout.write(JSON.stringify(result) + "\n")
}

function summarizeDocument(document: WorkspaceDocument | undefined) {
    if (!document) return undefined
    return {
        version: document.version,
        queries: document.queries.map(({ id, table, fields, filters, orderBy, limit, offset }) => ({
            id,
            table,
            fields,
            filters: filters.map(({ field, operator }) => ({ field, operator })),
            orderBy,
            limit,
            offset,
        })),
        components: document.components.map((component) =>
            component.type === "placeholder"
                ? { type: component.type }
                : {
                    type: component.type,
                    queryId: component.queryId,
                    controls: "controls" in component
                        ? component.controls?.map(({ field, operator, valueType }) => ({ field, operator, valueType }))
                        : undefined,
                    rowFrom: "rowFrom" in component ? component.rowFrom : undefined,
                },
        ),
    }
}

async function evaluateToolbox(
    workspaces: WorkspaceService,
    sources: DatasourceService,
    directory: string,
    model: string,
    runs: number,
    config?: AiConfig,
    caseId?: string,
) {
    const suite = "toolbox"
    const available = await createWorkspaceToolboxCases(directory, sources)
    const cases = caseId ? available.filter(({ id }) => id === caseId) : available
    if (!cases.length) throw new EvaluationInputError("找不到指定的工具箱用例。")
    const promptSha256 = createHash("sha256").update(WORKSPACE_SYSTEM_PROMPT).digest("hex")
    writeResult({ suite, model, runs, promptSha256, cases: cases.map(({ id }) => id) })
    if (!config) return

    const generator = new WorkspaceGenerator(sources, () => new ConfiguredWorkspaceModel(config))
    let passed = 0
    let failed = 0
    for (let run = 1; run <= runs; run++) {
        for (const testCase of cases) {
            const started = performance.now()
            const result = { run, case: testCase.id }
            const tools: { tool: string; code: string; elapsedMs: number }[] = []
            let document: WorkspaceDocument | undefined
            try {
                document = await generator.generate(testCase.input, {
                    onToolEvent: ({ tool, code, elapsedMs }) => tools.push({ tool, code, elapsedMs }),
                })
                const expectedTool = testCase.input.targetComponentId ? "validate_count_edit" : "describe_dataset"
                assert.ok(tools.some(({ tool, code }) => tool === expectedTool && code === "ok"), `缺少成功的 ${expectedTool} 工具调用。`)
                const saved = await workspaces.create(document)
                const reopened = workspaces.requireWorkspace(saved.id)
                assert.deepEqual(reopened.document, document)
                await testCase.verify(reopened.document)
                passed++
                writeResult({
                    ...result,
                    passed: true,
                    elapsedMs: Math.round(performance.now() - started),
                    tools,
                    bindings: summarizeDocument(document),
                })
            } catch (error) {
                const reason = error instanceof ServiceError ? error.reason : undefined
                if (
                    !(error instanceof AssertionError) &&
                    document === undefined &&
                    !tools.length &&
                    reason !== "ai_invalid_workspace" &&
                    reason !== "ai_invalid_response"
                ) {
                    throw error
                }
                failed++
                writeResult({
                    ...result,
                    passed: false,
                    reason: reason ?? "unexpected_result",
                    elapsedMs: Math.round(performance.now() - started),
                    tools,
                    bindings: summarizeDocument(document),
                })
            }
        }
    }
    writeResult({ suite, passed, failed })
    if (failed) process.exitCode = 1
}

async function main() {
    const openai = AI_PROVIDER_PRESETS.openai
    const fixturePath = (filename: string) => fileURLToPath(new URL(`./fixtures/${filename}`, import.meta.url))
    const { values } = parseArgs({
        options: {
            baseline: { type: "string", default: fixturePath("workspace-prompt-baseline.md") },
            candidate: { type: "string", default: fileURLToPath(new URL("../server/ai/prompts/workspace-prompt.md", import.meta.url)) },
            model: { type: "string" },
            "config-dir": { type: "string" },
            runs: { type: "string", default: "1" },
            "check-fixtures": { type: "boolean", default: false },
            toolbox: { type: "boolean", default: false },
            case: { type: "string" },
        },
    })
    const runs = Number(values.runs)
    if (values.case && !values.toolbox) throw new EvaluationInputError("--case 仅用于工具箱用例。")
    if (!Number.isSafeInteger(runs) || runs < 1) throw new EvaluationInputError("--runs 必须为正整数。")
    const requestedModel = values.model?.trim()
    if (values.model !== undefined && !requestedModel) throw new EvaluationInputError("--model 必须指定有效模型 ID。")
    if (values["config-dir"] !== undefined && !values["config-dir"].trim()) {
        throw new EvaluationInputError("--config-dir 必须指定 Shuriva 数据目录。")
    }
    const config = values["check-fixtures"] ? undefined : resolveEvaluationConfig(values["config-dir"], requestedModel)
    const model = config?.model ?? requestedModel ?? openai.defaultModel

    if (values.toolbox && !(openai.models as readonly string[]).includes(model)) {
        throw new EvaluationInputError("工具箱评测需要使用当前启用工具调用的 OpenAI 预置模型。")
    }
    const directory = mkdtempSync(join(tmpdir(), "shuriva-prompt-eval-"))
    try {
        const storage = createStorage(join(directory, "app"))
        try {
            const { sources, workspaces } = createApplication(storage)
            if (values.toolbox) {
                await evaluateToolbox(workspaces, sources, directory, model, runs, config, values.case)
                return
            }
            const prompts = [
                { variant: "baseline", ...loadPrompt(values.baseline), passed: 0, failed: 0 },
                { variant: "candidate", ...loadPrompt(values.candidate), passed: 0, failed: 0 },
            ]
            const cases = await createWorkspacePromptCases(directory, sources)
            if (!cases.length) throw new EvaluationInputError("评测缺少用例。")
            writeResult({ model, runs, cases: cases.map(({ id }) => id), prompts: prompts.map(({ variant, sha256 }) => ({ variant, sha256 })) })
            if (!config) return

            for (let run = 1; run <= runs; run++) {
                for (const testCase of cases) {
                    for (const prompt of prompts) {
                        const started = performance.now()
                        const result = { run, case: testCase.id, variant: prompt.variant }
                        let document: WorkspaceDocument | undefined
                        try {
                            const generator = new WorkspaceGenerator(sources, () => ({
                                supportsTools: false,
                                request: (context, { signal, beforeSend }) => requestWorkspace(config, context, prompt.text, { signal, beforeSend }),
                            }))
                            document = await generator.generate(testCase.input)
                            await testCase.verify(document)
                            prompt.passed++
                            writeResult({
                                ...result,
                                passed: true,
                                elapsedMs: Math.round(performance.now() - started),
                                bindings: summarizeDocument(document),
                            })
                        } catch (error) {
                            const reason = error instanceof ServiceError ? error.reason : undefined
                            const queryFailed = document !== undefined && error instanceof ServiceError && error.code === "unavailable"
                            if (
                                !(error instanceof AssertionError) &&
                                !queryFailed &&
                                reason !== "ai_invalid_workspace" &&
                                reason !== "ai_invalid_response"
                            ) {
                                throw error
                            }
                            prompt.failed++
                            writeResult({
                                ...result,
                                passed: false,
                                elapsedMs: Math.round(performance.now() - started),
                                reason: reason ?? (queryFailed ? "query_execution_failed" : "unexpected_result"),
                                bindings: summarizeDocument(document),
                            })
                        }
                    }
                }
            }
            writeResult({ totals: prompts.map(({ variant, passed, failed }) => ({ variant, passed, failed })) })
            if (prompts.some(({ variant, failed }) => variant === "candidate" && failed > 0)) process.exitCode = 1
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
