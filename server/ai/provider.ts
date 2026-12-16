import { createAnthropic } from "@ai-sdk/anthropic"
import { createDeepSeek } from "@ai-sdk/deepseek"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { z } from "zod"
import {
    APICallError, asSchema, generateText, InvalidToolInputError, JSONParseError, jsonSchema, NoObjectGeneratedError, NoOutputGeneratedError, Output,
    stepCountIs, ToolChoiceViolationError, type ToolSet,
} from "ai"
import type { AiConnectionResult } from "../../shared/schemas/ai-settings.js"
import { workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import { aiFailure, cancellationFailure, MissingModelStep } from "./failure.js"
import {
    CONNECTION_TEST_SYSTEM_PROMPT, EDIT_PLAN_PROMPT, SOURCE_DESCRIPTIONS_PROMPT, STATISTIC_LABELS_PROMPT, TRANSFORM_PLAN_PROMPT,
    TRANSFORM_SOURCE_PROMPT, WORKSPACE_SYSTEM_PROMPT,
} from "./prompt.js"
import { generatedDescriptionsSchema, type DescriptionGenerator } from "./schemas/source-descriptions.js"
import type { AiConfig } from "./schemas/configuration.js"
import {
    connectionReplySchema, countEditSchema, finishTurnSchema, modelStepSchema, stepEnvelopeSchema, structuredStepSchema,
} from "./schemas/model-output.js"
import { confirmModelConnection } from "./tools/confirm-model-connection.js"
import { metadataRead } from "./turn-reads.js"
import type { WorkspaceModel, WorkspaceModelOptions } from "./workspace-model.js"

type UsageObserver = (tokens: { inputTokens?: number; outputTokens?: number }) => void

const MAX_RESPONSE_BYTES = 2_000_000
const CONNECTION_TEST_TIMEOUT_MS = 15_000

function createLanguageModel(config: AiConfig, beforeSend?: WorkspaceModelOptions["beforeSend"]) {
    let sent = false
    const settings = {
        baseURL: config.baseUrl.replace(/\/+$/, ""),
        apiKey: config.apiKey,
        fetch(input: RequestInfo | URL, init?: RequestInit) {
            if (sent || typeof init?.body !== "string") throw aiFailure("ai_invalid_response")
            sent = true
            init.signal?.throwIfAborted()
            beforeSend?.(Buffer.byteLength(init.body, "utf8"))
            return boundedFetch(input, init)
        },
    }
    switch (config.provider) {
        case "deepseek":
            return createDeepSeek(settings).chat(config.model)
        case "openai":
            return createOpenAI(settings).chat(config.model)
        case "anthropic":
            return createAnthropic(settings).chat(config.model)
        case "custom":
            return createOpenAICompatible({ ...settings, name: "shuriva" }).chatModel(config.model)
    }
}

/** Both AI operations share response limits and never follow redirects with a credential. */
async function boundedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const response = await fetch(input, { ...init, redirect: "manual" })
    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw aiFailure("ai_endpoint_redirect")
    }
    const reader = response.body?.getReader()
    if (!reader) return response

    const chunks: Uint8Array[] = []
    let size = 0
    try {
        for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            size += chunk.value.length
            if (size > MAX_RESPONSE_BYTES) {
                await reader.cancel()
                throw aiFailure("ai_response_too_large")
            }
            chunks.push(chunk.value)
        }
    } finally {
        reader.releaseLock()
    }

    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(Buffer.concat(chunks).toString("utf8"), {
        status: response.status,
        statusText: response.statusText,
        headers,
    })
}

/** Inspect only error types and status codes; provider messages can contain secrets. */
function classifyProviderFailure(error: unknown, signal: AbortSignal): ServiceError {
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
    if (chain.some((item) => NoObjectGeneratedError.isInstance(item) || NoOutputGeneratedError.isInstance(item))) {
        return aiFailure("ai_invalid_response")
    }
    return aiFailure("ai_connection_failed")
}

const nextAction = {
    description: "选择可用工具并提供参数，或用结果引用组成最终答复。",
    inputSchema: stepEnvelopeSchema,
}
const finishTurn = {
    description: "提供有依据的答复或澄清问题。用本轮已核实的引用展示结果或工作台预览。",
    inputSchema: finishTurnSchema,
}

const candidateSchemas = {
    document: asSchema(workspaceProposalSchema).jsonSchema,
    operations: asSchema(workspaceOperationsSchema).jsonSchema,
    count: asSchema(countEditSchema).jsonSchema,
}

// Derive the model's catalog from this step's allowed tools. Free-form candidate
// documents still pass through the service's binding and runtime validators.
function instructions(prompt: string, tools: ToolSet, native: boolean) {
    const parts = [prompt]
    if (!native) {
        const catalog = Object.entries(tools).map(([name, definition]) => ({
            name,
            description: definition.description,
            parameters: asSchema(definition.inputSchema).jsonSchema,
        }))
        parts.push(JSON.stringify({ tools: catalog }))
    }
    if (Object.hasOwn(tools, "propose_workspace")) parts.push(JSON.stringify({ candidateSchemas }))
    return parts.join("\n\n")
}

function nativeDeclarations(tools: ToolSet): ToolSet {
    // Never give the SDK an execution function or a tool that could auto-continue.
    const declarations = Object.entries(tools).map(([name, { description, inputSchema }]) => [name, {
        description,
        // Let the query boundary validate the original arguments. SDK defaults
        // would change the plan before the bounded title/target correction.
        inputSchema: name === "query_dataset" ? jsonSchema(asSchema(inputSchema).jsonSchema) : inputSchema,
    }])
    if (Object.hasOwn(tools, "plan_workspace") || Object.hasOwn(tools, "name_fields") || Object.hasOwn(tools, "write_transform")) {
        return Object.fromEntries(declarations)
    }
    return { ...Object.fromEntries(declarations), finish_turn: finishTurn }
}

function decodeStructuredStep(input: z.output<typeof structuredStepSchema>) {
    const { argsJson, ...step } = input
    if (argsJson === undefined) return step
    try {
        return { ...step, args: JSON.parse(argsJson) as unknown }
    } catch {
        throw aiFailure("ai_invalid_tool_call")
    }
}

export class ConfiguredWorkspaceModel implements WorkspaceModel {
    readonly #config: AiConfig
    readonly #prompt: string
    readonly #onUsage?: UsageObserver
    readonly modelId: string

    constructor(config: AiConfig, prompt = WORKSPACE_SYSTEM_PROMPT, onUsage?: UsageObserver) {
        this.#onUsage = onUsage
        this.#config = config
        this.modelId = config.model
        this.#prompt = prompt
    }

    planEdit(context: unknown, options: WorkspaceModelOptions) {
        const prompt = Object.hasOwn(options.tools, "write_transform") ? TRANSFORM_SOURCE_PROMPT
            : Object.hasOwn(options.tools, "plan_transform") ? EDIT_PLAN_PROMPT + "\n\n" + TRANSFORM_PLAN_PROMPT
            : Object.hasOwn(options.tools, "name_fields") ? STATISTIC_LABELS_PROMPT : EDIT_PLAN_PROMPT
        return this.request(context, options, prompt)
    }

    async request(context: unknown, { signal, beforeSend, tools }: WorkspaceModelOptions, prompt = this.#prompt) {
        const config = this.#config
        const native = config.provider === "openai" || config.provider === "deepseek"
        const request = {
            model: createLanguageModel(config, beforeSend),
            system: instructions(prompt, tools, native),
            prompt: JSON.stringify(context),
            maxRetries: 0,
            abortSignal: signal,
            stopWhen: stepCountIs(1),
            onStepEnd: ({ usage }: { usage: Parameters<UsageObserver>[0] }) => this.#onUsage?.(usage),
        }
        try {
            let proposal: unknown
            if (config.provider === "anthropic") {
                const result = await generateText({
                    ...request,
                    output: Output.object({ schema: structuredStepSchema, name: "assistant_step", description: nextAction.description }),
                })
                proposal = decodeStructuredStep(result.output)
            } else {
                const result = await generateText({
                    ...request,
                    tools: native ? nativeDeclarations(tools) : { assistant_step: nextAction },
                    ...(config.provider === "deepseek" && { temperature: 0 }),
                    toolChoice: native ? "required" : { type: "tool", toolName: "assistant_step" },
                    providerOptions: config.provider === "openai" ? { openai: { parallelToolCalls: false, strictJsonSchema: false } }
                        : config.provider === "deepseek" ? { deepseek: { thinking: { type: "disabled" } } } : undefined,
                })
                const [call] = result.toolCalls
                if (config.provider === "deepseek" && result.toolCalls.length > 1) {
                    const calls = result.toolCalls.map((item) => {
                        const step = modelStepSchema.safeParse({ kind: "call", tool: item.toolName, args: item.input })
                        if (item.invalid || !step.success || step.data.kind !== "call" || !Object.hasOwn(tools, item.toolName)
                            || !metadataRead(step.data.tool, step.data.args)) throw aiFailure("ai_invalid_tool_call")
                        return step.data
                    })
                    return { kind: "metadata", calls }
                }
                if (result.toolCalls.length !== 1 || !call) throw aiFailure("ai_invalid_tool_call")
                if (!native && call.toolName !== "assistant_step") throw aiFailure("ai_invalid_tool_call")
                // A malformed decision envelope is different from a rejected tool.
                // No inner tool has been selected or executed at this point.
                if (call.invalid) {
                    const brokenProposal = call.toolName === "propose_workspace" && Object.hasOwn(tools, call.toolName) &&
                        InvalidToolInputError.isInstance(call.error) && JSONParseError.isInstance(call.error.cause)
                    if (!native || call.toolName === "finish_turn" || brokenProposal) throw aiFailure("ai_invalid_response")
                    throw aiFailure("ai_invalid_tool_call")
                }
                if (!native) proposal = call.input
                else if (call.toolName === "finish_turn") proposal = { kind: "finish", ...finishTurnSchema.parse(call.input) }
                else proposal = { kind: "call", tool: call.toolName, args: call.input }
            }
            const parsed = modelStepSchema.safeParse(proposal)
            if (!parsed.success) throw aiFailure("ai_invalid_response")
            if (parsed.data.kind === "call" && !Object.hasOwn(tools, parsed.data.tool)) throw aiFailure("ai_invalid_tool_call")
            return parsed.data
        } catch (error) {
            if (ToolChoiceViolationError.isInstance(error)) {
                if (((error.toolChoice.type === "tool" && error.toolChoice.toolName === "assistant_step") ||
                    (config.provider === "deepseek" && error.toolChoice.type === "required")) &&
                    error.finishReason === "stop" && !error.content.some((item) => item.type === "tool-call")) {
                    throw new MissingModelStep()
                }
                throw aiFailure("ai_invalid_tool_call")
            }
            throw classifyProviderFailure(error, signal)
        }
    }
}

/** The provider can return indexed text only. No query tools or tool executors are registered. */
export function descriptionGenerator(config: AiConfig): DescriptionGenerator {
    return async (targets, signal, beforeSend) => {
        const name = "fill_descriptions"
        try {
            const result = await generateText({
                model: createLanguageModel(config, beforeSend),
                system: SOURCE_DESCRIPTIONS_PROMPT,
                prompt: JSON.stringify({ purpose: "source_descriptions", targets }),
                maxOutputTokens: 4096,
                maxRetries: 0,
                abortSignal: signal,
                tools: { [name]: { description: "按编号提交中文说明", inputSchema: generatedDescriptionsSchema } },
                toolChoice: { type: "tool", toolName: name },
                providerOptions: config.provider === "deepseek" ? { deepseek: { thinking: { type: "disabled" } } }
                    : config.provider === "openai" ? { openai: { parallelToolCalls: false, strictJsonSchema: false } } : undefined,
            })
            const [call] = result.toolCalls
            if (!call || call.invalid || call.toolName !== name || result.toolCalls.length !== 1) throw aiFailure("ai_invalid_response")
            return call.input
        } catch (error) {
            throw classifyProviderFailure(error, signal)
        }
    }
}

/** A connection test has no workspace, catalog, user instruction or tool results. */
export async function testAiConnection(config: AiConfig, signal?: AbortSignal): Promise<AiConnectionResult> {
    const started = performance.now()
    const deadline = AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS)
    const abortSignal = signal ? AbortSignal.any([deadline, signal]) : deadline
    const request = {
        model: createLanguageModel(config),
        system: CONNECTION_TEST_SYSTEM_PROMPT,
        prompt: JSON.stringify({ purpose: "connection_test" }),
        maxOutputTokens: config.provider === "custom" ? 256 : 2_048,
        maxRetries: 0,
        abortSignal,
    }
    const { name, tool } = confirmModelConnection
    try {
        if (config.provider === "deepseek" || config.provider === "custom") {
            const result = await generateText({
                ...request,
                tools: { [name]: tool },
                toolChoice: { type: "tool", toolName: name },
                providerOptions: config.provider === "deepseek" ? { deepseek: { thinking: { type: "disabled" } } } : undefined,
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
        if (ToolChoiceViolationError.isInstance(error)) throw aiFailure("ai_invalid_response")
        throw classifyProviderFailure(error, abortSignal)
    }
    return { ok: true, provider: config.provider, model: config.model, elapsedMs: Math.round(performance.now() - started) }
}
