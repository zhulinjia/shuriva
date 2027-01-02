import { modelDecision } from "./model-decision.js"
import { createModelRequest, type UsageObserver } from "./model-transport.js"
import { providerRequest, type SourceTool } from "./provider-options.js"
import { batchMode } from "./decision-capabilities.js"
import type { ModelPolicy } from "./model-policy.js"
import {
    APICallError, generateText, NoObjectGeneratedError, NoOutputGeneratedError, Output,
    ToolChoiceViolationError,
} from "ai"
import type { AiConnectionResult } from "../../shared/schemas/ai-settings.js"
import { ServiceError } from "../errors.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { rejectedInput } from "./validation-feedback.js"
import { CONNECTION_TEST_SYSTEM_PROMPT, SOURCE_DESCRIPTIONS_PROMPT, SOURCE_DICTIONARY_PROMPT, workspacePrompt } from "./prompt.js"
import { generatedDictionarySchema, type DictionaryGenerator } from "./schemas/source-dictionary.js"
import { generatedDescriptionsSchema, type DescriptionGenerator } from "./schemas/source-descriptions.js"
import type { AiConfig } from "./schemas/configuration.js"
import { connectionReplySchema } from "./schemas/model-output.js"
import { confirmModelConnection } from "./tools/confirm-model-connection.js"
import type { WorkspaceModel, WorkspaceModelOptions } from "./workspace-model.js"

const CONNECTION_TEST_TIMEOUT_MS = 15_000

/** Inspect only error types and status codes; provider messages can contain secrets. */
function classifyProviderFailure(error: unknown, signal: AbortSignal, decision = false): ServiceError {
    const chain: unknown[] = []
    for (let current = error; current && chain.length < 8 && !chain.includes(current); ) {
        chain.push(current)
        current = typeof current === "object" && "cause" in current ? current.cause : undefined
    }
    const known = chain.find((item): item is ServiceError => item instanceof ServiceError)
    if (known) return known
    if (signal.aborted) return cancellationFailure(signal)
    const apiError = chain.find(APICallError.isInstance)
    if (apiError) {
        const status = apiError.statusCode
        if (status === 401) return aiFailure("ai_authentication_failed")
        if (status === 403) return aiFailure("ai_access_denied")
        if (status === 404) return aiFailure("ai_model_unavailable")
        if (status === 429) return aiFailure("ai_rate_limited")
        if (status === 408 || status === 504) return aiFailure("ai_timeout")
        if (status !== undefined && status >= 500) return aiFailure("ai_provider_unavailable")
        if (status !== undefined && status >= 400) return aiFailure("ai_request_rejected")
        if (status !== undefined && status >= 200 && status < 300) return aiFailure("ai_invalid_response")
    }
    const violation = chain.find(ToolChoiceViolationError.isInstance)
    if (violation) {
        if (!decision) return aiFailure("ai_invalid_response")
        const missing = !violation.content.some(item => item.type === "tool-call")
        return rejectedInput([{
            code: missing ? "missing_step" : "unavailable_tool", stage: "contract", path: missing ? [] : ["tool"],
            reason: missing ? "上一步没有工具调用。只通过本次提供的工具提交完整参数。" : "使用本次要求的工具返回结果。",
        }])
    }
    if (chain.some(item => NoObjectGeneratedError.isInstance(item) || NoOutputGeneratedError.isInstance(item))) {
        if (!decision) return aiFailure("ai_invalid_response")
        return rejectedInput([{ code: "invalid_json", path: [], stage: "contract",
            reason: "上一步没有完整的结构化输出。按照声明提交一个 JSON 对象。" }], "ai_invalid_response")
    }
    return aiFailure("ai_connection_failed")
}

// One outbound request. Tool execution, correction and re-planning belong to
// the task engine, even when the SDK rejects an invalid response envelope.
async function sendDecision(config: AiConfig, override: string | undefined, context: unknown,
    options: WorkspaceModelOptions, policy?: ModelPolicy, dedicated?: SourceTool) {
    const { signal, beforeSend, onDispatch, onTokens } = options
    const parallel = options.finishMode === "normal"
        ? options.allowBatch && Object.keys(options.tools).some(name => batchMode(name) !== "single")
        : !options.finishMode && options.allowBatch
    const { protocol, maxOutputTokens, generation, allowBatch } = providerRequest(config.provider, dedicated ?? "workspace",
        options.maxOutputTokens, parallel)
    const decision = await modelDecision(context, { ...options, allowBatch }, protocol)
    const system = override ?? workspacePrompt(context, options.tools, {
        ...decision.scope, allowBatch, allowStage: options.allowStage, finishMode: options.finishMode,
    })
    const { settleUsage, ...transport } = createModelRequest(config, {
        policy, maxOutputTokens, beforeSend, onDispatch, onUsage: onTokens, catalogBytes: decision.catalogBytes,
        toolCatalog: decision.toolCatalog,
        published: options.onPresentation && (tools => options.onPresentation!({ protocol, system, prompt: decision.prompt, tools })),
    })
    const request = {
        ...transport, ...generation, system, prompt: decision.prompt, abortSignal: signal,
    }
    try {
        if (protocol === "structured") {
            const result = await generateText({
                ...request,
                output: Output.object({ schema: decision.inputSchema!, name: "assistant_step", description: decision.description }),
            })
            return decision.structured(result.output)
        }
        const forced = dedicated ?? (protocol === "catalog" ? "assistant_step" : undefined)
        const result = await generateText({
            ...request, tools: decision.tools,
            toolChoice: forced ? { type: "tool", toolName: forced } : "required",
        })
        return decision.calls(result.toolCalls)
    } catch (error) {
        throw classifyProviderFailure(error, signal, true)
    } finally {
        settleUsage()
    }
}

export class ConfiguredWorkspaceModel implements WorkspaceModel {
    readonly #config: AiConfig
    readonly modelId: string

    constructor(config: AiConfig, private readonly prompt?: string, private readonly onUsage?: UsageObserver,
        private readonly policy?: ModelPolicy) {
        this.#config = config
        this.modelId = config.model
    }

    request(context: unknown, options: WorkspaceModelOptions) {
        return this.send(context, options, options.allowFinish ?? true)
    }

    private send(context: unknown, options: WorkspaceModelOptions, allowFinish: boolean) {
        return sendDecision(this.#config, options.systemPrompt ?? this.prompt, context, {
            ...options, allowFinish, allowBatch: options.allowBatch ?? (allowFinish && options.finishMode === "normal"),
            onTokens: usage => { this.onUsage?.(usage); options.onTokens?.(usage) },
        }, this.policy)
    }
}

/** No workspace, query tools, records or tool executors are available to the description task. */
export function descriptionGenerator(config: AiConfig, policy?: ModelPolicy): DescriptionGenerator {
    return async (targets, signal, beforeSend, validation, usage) => {
        const name = "fill_descriptions"
        const step = await sendDecision(config, SOURCE_DESCRIPTIONS_PROMPT, {
            purpose: "source_descriptions", targets, validation,
        }, {
            signal, beforeSend, onTokens: usage?.onTokens, maxOutputTokens: usage?.maxOutputTokens,
            tools: { [name]: { description: "按编号提交业务说明和字段分析", inputSchema: generatedDescriptionsSchema } },
        }, policy, name)
        if (step.kind !== "call") throw aiFailure("ai_invalid_response")
        return step.args
    }
}

/** Isolated from the structure-only description task and the workspace model. */
export function dictionaryGenerator(config: AiConfig, policy?: ModelPolicy): DictionaryGenerator {
    return async (input, signal, beforeSend, validation, usage) => {
        const name = "fill_dictionary"
        const step = await sendDecision(config, SOURCE_DICTIONARY_PROMPT, {
            purpose: "source_dictionary", ...input, validation,
        }, {
            signal, beforeSend, onTokens: usage?.onTokens, maxOutputTokens: usage?.maxOutputTokens,
            tools: { [name]: { description: "为本字段按编号提交显示名称及推荐颜色", inputSchema: generatedDictionarySchema } },
        }, policy, name)
        if (step.kind !== "call") throw aiFailure("ai_invalid_response")
        return step.args
    }
}

/** A connection test has no workspace, catalog, user instruction or tool results. */
export async function testAiConnection(config: AiConfig, signal?: AbortSignal, policy?: ModelPolicy): Promise<AiConnectionResult> {
    const started = performance.now()
    const deadline = AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS)
    const abortSignal = signal ? AbortSignal.any([deadline, signal]) : deadline
    const { protocol, maxOutputTokens, generation } = providerRequest(config.provider, "connection")
    const { settleUsage, ...transport } = createModelRequest(config, { policy, maxOutputTokens })
    const request = {
        ...transport, ...generation,
        system: CONNECTION_TEST_SYSTEM_PROMPT,
        prompt: JSON.stringify({ purpose: "connection_test" }),
        abortSignal,
    }
    const { name, tool } = confirmModelConnection
    try {
        if (protocol === "native") {
            const result = await generateText({
                ...request,
                tools: { [name]: tool },
                toolChoice: { type: "tool", toolName: name },
            })
            const [reply] = result.toolCalls
            if (result.toolCalls.length !== 1 || !reply || reply.invalid || reply.toolName !== name ||
                !connectionReplySchema.safeParse(reply.input).success) throw aiFailure("ai_invalid_response")
        } else {
            const result = await generateText({
                ...request,
                output: Output.object({ schema: tool.inputSchema, name, description: tool.description }),
            })
            if (!connectionReplySchema.safeParse(result.output).success) throw aiFailure("ai_invalid_response")
        }
    } catch (error) {
        throw classifyProviderFailure(error, abortSignal)
    } finally {
        settleUsage()
    }
    return { ok: true, provider: config.provider, model: config.model, elapsedMs: Math.round(performance.now() - started) }
}
