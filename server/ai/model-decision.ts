import { asSchema, jsonSchema, type ToolSet } from "ai"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import { toolScope } from "./tool-policy.js"
import { decisionEnvelope, failureStepSchema, modelStepSchema, replyStepSchema, requiredCallSchema, structuredStepSchema } from "./schemas/model-output.js"
import { explainFailure, finishTurn, summarizeTurn } from "./tools/finish-turn.js"
import { attemptKey, batchAttempt } from "./turn-progress.js"
import { batchMode, checkBatch } from "./decision-capabilities.js"
import { rejectedInput, rejectionFeedback, parseToolInput, type Feedback } from "./validation-feedback.js"
import type { WorkspaceModelOptions } from "./workspace-model.js"

type WireCall = { toolName: string; input: unknown; invalid?: boolean }
type DecisionOptions = Pick<WorkspaceModelOptions, "tools" | "allowFinish" | "allowProgress" | "finishMode" | "allowBatch" | "onRejectedSubmission" |
    "excludedByGoal">

type Catalog = Awaited<ReturnType<typeof wireContract>>

// The turn has not yet seen a decision if the transport rejected the envelope.
// Fingerprint only decoded arguments of declared tools. Ignore SDK errors,
// provider call IDs, malformed JSON, undeclared tools and response messages.
const rejectedAttempts = new WeakMap<object, string>()
export function modelAttempt(error: unknown) {
    return error && typeof error === "object" ? rejectedAttempts.get(error) : undefined
}

function decoded<T>(value: unknown, parse: () => T): T {
    try {
        return parse()
    } catch (error) {
        if (value && typeof value === "object" && error instanceof Error && !rejectedAttempts.has(error) && rejectionFeedback(error)?.some(issue => issue.tool)) {
            rejectedAttempts.set(error, attemptKey(value))
        }
        throw error
    }
}

// Publish the same contract for all adapters. No SDK validator or executor can
// consume the arguments before the task checks them against the live registry.
async function wireContract(tools: ToolSet) {
    return Promise.all(Object.entries(tools).map(async ([name, { description, inputSchema }]) =>
        ({ name, description, parameters: await asSchema(inputSchema).jsonSchema })))
}

function nativeTools(catalog: Catalog, allowBatch?: boolean): ToolSet {
    return Object.fromEntries(catalog.map(({ name, description, parameters }) => {
        const rule = allowBatch === undefined ? "" : allowBatch && batchMode(name) === "parallel" ? "【可并行读取】" :
            allowBatch && batchMode(name) === "select" ? "【仅 SELECT/WITH 可并行预检】" :
            allowBatch && batchMode(name) === "inspection" ? "【仅同修订查看可合并】" : "【单独调用】"
        return [name, { description: rule ? rule + (description ?? "") : description, inputSchema: jsonSchema(parameters) }]
    }))
}

function invalid(code: string, path: string[], reason: string, callIndex?: number, tool?: string) {
    return rejectedInput([{ code, path, reason, stage: "contract", ...(tool && { tool }),
        ...(callIndex !== undefined && { callIndex }) }])
}

function unavailable(options: DecisionOptions, name: string, index?: number) {
    const tool = modelToolSchema.safeParse(name).data
    if (tool && options.excludedByGoal?.has(tool)) return invalid("destination", ["tool"],
        "当前操作范围不允许这项操作。请使用与目标相符的工具，或说明冲突和未生效的部分。", index, tool)
    return invalid("unavailable_tool", ["tool"], "请选择本次提供的工具，按当前调用范围提交。", index)
}

function malformed(issues: Feedback[], raw: unknown, options: DecisionOptions) {
    const envelope = raw && typeof raw === "object" ? raw : undefined
    const tool = envelope && "kind" in envelope && envelope.kind === "finish" ? "finish_turn" :
        envelope && "tool" in envelope && typeof envelope.tool === "string" && Object.hasOwn(options.tools, envelope.tool)
            ? envelope.tool : undefined
    return rejectedInput(tool ? issues.map(issue => ({ ...issue, tool })) : issues, "ai_invalid_response")
}

function decodeStructured(raw: unknown, options: DecisionOptions) {
    const parsed = parseToolInput(structuredStepSchema, raw)
    if (!parsed.success) throw malformed(parsed.validation, raw, options)
    const { argsJson, ...step } = parsed.data
    if (argsJson === undefined && step.kind === "finish") return step
    if (step.kind === "finish") throw invalid("unexpected_argument", ["argsJson"], "结束时不能同时提交工具参数。")
    if (argsJson !== undefined) {
        try {
            const args: unknown = JSON.parse(argsJson)
            if (args && typeof args === "object" && !Array.isArray(args)) return { ...step, args }
        } catch { /* never forward parser text */ }
    }
    throw invalid("invalid_json", ["argsJson"], "将工具的参数对象序列化为完整合法的 JSON 字符串。")
}

export async function modelDecision(context: unknown, options: DecisionOptions, protocol: "native" | "catalog" | "structured") {
    const { allowFinish, allowBatch, allowProgress = true } = options
    const mode = allowFinish ? options.finishMode ?? "normal" : undefined
    const tools = mode === "explanation" ? {} : options.tools
    const catalog = await wireContract(tools)
    const scope = toolScope(catalog)
    const reply = mode === "summary" ? summarizeTurn : finishTurn
    const finish = mode === "explanation" ? explainFailure : !mode ? undefined : allowProgress ? reply :
        { ...reply, inputSchema: reply.inputSchema.omit({ taskProgress: true }) }
    const native = protocol === "native"
    const toolCatalog = native ? [] : catalog
    if (native && finish) catalog.push(...await wireContract({ finish_turn: finish }))
    const description = !mode ? "从 toolCatalog 选择一个工具并提交参数。"
        : toolCatalog.length ? "从 toolCatalog 选择一个工具并提交参数，或用 finish 结束本轮。" : "用 finish 结束本轮。"
    const envelope = native ? undefined : decisionEnvelope(protocol === "structured", mode, !!toolCatalog.length, allowProgress)
    const inputSchema = envelope && jsonSchema(await asSchema<unknown>(envelope).jsonSchema)

    function read(call: WireCall, index?: number) {
        const { toolName, input } = call
        if (!Object.hasOwn(tools, toolName)) throw unavailable(options, toolName, index)
        if (call.invalid) throw invalid("invalid_json", ["args"], "工具参数必须是合法的 JSON 对象。", index, toolName)
        const parsed = parseToolInput(requiredCallSchema, { kind: "call", tool: toolName, args: input })
        if (!parsed.success) throw rejectedInput(parsed.validation.map(issue =>
            ({ ...issue, tool: toolName, callIndex: index })), "ai_invalid_response")
        return parsed.data
    }

    function parse(raw: unknown) {
        if (mode === "explanation") {
            const parsed = parseToolInput(failureStepSchema, raw)
            if (!parsed.success) throw rejectedInput(parsed.validation, "ai_invalid_response")
            return parsed.data
        }
        const schema = mode === "summary" ? modelStepSchema : replyStepSchema
        const parsed = parseToolInput(schema, raw)
        if (!parsed.success) throw malformed(parsed.validation, raw, options)
        const step = parsed.data
        if (step.kind === "finish" && !finish) throw invalid("unavailable_finish", ["kind"], "本次只允许调用所列工具。")
        if (step.kind === "finish" && !allowProgress && step.taskProgress)
            throw invalid("unexpected_argument", ["taskProgress"], "本次结束时不可报告任务进度。", undefined, "finish_turn")
        if (step.kind === "call" && !Object.hasOwn(tools, step.tool)) throw unavailable(options, step.tool)
        return step
    }

    function rejected<T>(inspect: (error: unknown) => void, parse: () => T) {
        try {
            return parse()
        } catch (error) {
            inspect(error)
            throw error
        }
    }

    function readCalls(calls: readonly WireCall[]) {
        if (native && calls.length > 1 && (options.finishMode === "normal" || allowBatch)) {
            checkBatch(calls.map(call => call.toolName), !allowBatch, calls.map(call => call.input))
        } else if (native && calls.length > 1 && !allowBatch) {
            const unknown = calls.findIndex(({ toolName }) => !Object.hasOwn(tools, toolName) && !(finish && toolName === "finish_turn"))
            if (unknown >= 0) throw unavailable(options, calls[unknown]!.toolName, unknown)
        }
        if (native && mode !== "explanation" && allowBatch && calls.length > 1) return { kind: "metadata" as const, calls: calls.map(read) }
        const [call] = calls
        if (!call || calls.length !== 1) throw invalid("call_count", [], "本次需要恰好一次工具调用。")
        if (!native) {
            if (call.toolName !== "assistant_step") throw invalid("unavailable_tool", ["tool"], "通过 assistant_step 提交本步。")
            if (call.invalid) throw invalid("invalid_json", [], "本步必须是完整合法的 JSON 对象。")
            return decoded(call.input, () => parse(call.input))
        }
        if (call.toolName !== "finish_turn") return read(call)
        if (!finish) throw invalid("unavailable_finish", ["kind"], "本次只允许调用所列工具。")
        return decoded(call.input, () => {
            const parsed = parseToolInput(finish.inputSchema, call.input)
            if (!parsed.success) throw rejectedInput(parsed.validation.map(issue =>
                ({ ...issue, tool: "finish_turn" })), "ai_invalid_response")
            return { kind: "finish" as const, ...parsed.data }
        })
    }

    // Keep static contracts before user-specific context for prefix caching.
    // Never allow context to shadow the authoritative catalog or finish mode.
    const task = !native && context && typeof context === "object"
        ? Object.fromEntries(Object.entries(context).filter(([key]) => key !== "toolCatalog" && key !== "finish")) : { context }
    const prompt = JSON.stringify(native ? context : { toolCatalog, finish: finish?.description, ...task })
    // Catalog adapters embed the definitions in a JSON string in the user
    // message. Attribute the escaped wire bytes to tools, not conversation.
    const catalogBytes = native ? 0 : Math.max(0, Buffer.byteLength(JSON.stringify(prompt)) -
        Buffer.byteLength(JSON.stringify(JSON.stringify(task))))
    return {
        prompt,
        scope,
        toolCatalog,
        catalogBytes,
        description,
        inputSchema,
        tools: native ? nativeTools(catalog, options.finishMode === "normal" ? !!allowBatch : undefined)
            : { assistant_step: { description, inputSchema: inputSchema! } },
        structured(raw: unknown) {
            if (mode === "explanation") return parse(raw)
            // A decoded correction must receive the same history protection
            // as a native call, even when its envelope is invalid.
            let attempted = raw
            return rejected(() => options.onRejectedSubmission?.(attempted), () => decoded(raw, () => {
                attempted = decodeStructured(raw, options)
                return parse(attempted)
            }))
        },
        calls(calls: readonly WireCall[]) {
            return rejected(error => {
                if (error instanceof Error && rejectionFeedback(error)?.[0]?.batch) {
                    rejectedAttempts.set(error, batchAttempt(calls.map(call => call.toolName)))
                }
                for (const { toolName, input } of calls) {
                    options.onRejectedSubmission?.(native ? { tool: toolName, args: input } : input)
                }
            }, () => readCalls(calls))
        },
    }
}
