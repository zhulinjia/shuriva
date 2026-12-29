import { asSchema, jsonSchema, type ToolSet } from "ai"
import { deliverySchema } from "./schemas/delivery.js"
import { isDeepStrictEqual } from "node:util"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import { parseDeclaration } from "./delivery-goal.js"
import type { Call } from "./turn-state.js"
import { publicParameters } from "./tools/declarations.js"
import { decisionEnvelope, failureStepSchema, modelStepSchema, replyStepSchema, requiredCallSchema, structuredStepSchema } from "./schemas/model-output.js"
import { explainFailure, finishTurn, summarizeTurn } from "./tools/finish-turn.js"
import { attemptKey, batchAttempt } from "./turn-progress.js"
import { canBatchRead, canDeferDelivery, checkBatch, isDeliveryTool } from "./turn-reads.js"
import { rejectedInput, rejectionFeedback, parseToolInput, type Feedback } from "./validation-feedback.js"
import type { WorkspaceModelOptions } from "./workspace-model.js"

type WireCall = { toolName: string; input: unknown; invalid?: boolean }
type DecisionOptions = Pick<WorkspaceModelOptions, "tools" | "allowFinish" | "finishMode" | "allowBatch" | "onRejectedSubmission" |
    "declareDelivery" | "reviseDelivery" | "excludedByGoal">

async function declarationTools(tools: ToolSet, first: boolean) {
    // Optional declarations on reads or revisions share one full definition
    // in the current catalog. Never point to a tool unavailable at this step.
    const names = Object.keys(tools)
    const primary = names.find(name => isDeliveryTool(name) && !canDeferDelivery(name)) ?? names[0]
    const full = publicParameters(deliverySchema, true)
    const brief = first && JSON.parse(JSON.stringify(full, (key, value) =>
        key === "description" && typeof value === "string" ? undefined : value))
    const result: ToolSet = {}
    for (const [name, tool] of Object.entries(tools)) {
        if (!first && !isDeliveryTool(name)) {
            result[name] = tool
            continue
        }
        const schema = await asSchema(tool.inputSchema).jsonSchema
        const delivery = name === primary ? full : first && !canDeferDelivery(name) ? brief :
            { type: "object", description: "可省略。格式同本步 " + primary + ".delivery。" }
        result[name] = { ...tool, inputSchema: jsonSchema({ ...schema,
            properties: { delivery, ...schema.properties },
            ...(first && !canDeferDelivery(name) && { required: ["delivery", ...schema.required ?? []] }),
        }) }
    }
    return result
}

// A batch has at most one distinct declaration. Preserve the actual position
// of a malformed or conflicting declaration, including after undeclared reads.
export function checkBatchDeclarations(calls: readonly Call[]) {
    let first: ReturnType<typeof parseDeclaration> | undefined
    for (const [index, call] of calls.entries()) {
        if (!("delivery" in call.args)) continue
        const declaration = parseDeclaration(call, index)
        first ??= declaration
        if (!isDeepStrictEqual(first, declaration)) {
            throw invalid("destination", ["delivery"], "并行读取可省略 delivery，填写时同批声明须一致。",
                index, modelToolSchema.safeParse(call.tool).data)
        }
    }
}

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
        if (value && typeof value === "object" && error instanceof Error && rejectionFeedback(error)?.some(issue => issue.tool)) {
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

async function nativeTools(tools: ToolSet, allowBatch?: boolean): Promise<ToolSet> {
    const catalog = await wireContract(tools)
    return Object.fromEntries(catalog.map(({ name, description, parameters }) => {
        const rule = allowBatch === undefined ? "" : allowBatch && canBatchRead(name) ? "【可并行读取】" : "【单独调用】"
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
        "本轮已声明的目标不允许这项操作。请使用与目标相符的工具，或说明冲突和未生效的部分。", index, tool)
    return invalid("unavailable_tool", ["tool"], "请选择本次提供的工具。批量调用只允许元数据读取。", index)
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
    const { allowFinish, allowBatch } = options
    const mode = allowFinish ? options.finishMode ?? "normal" : undefined
    const tools = mode === "explanation" ? {} : options.declareDelivery || options.reviseDelivery ?
        await declarationTools(options.tools, !!options.declareDelivery) : options.tools
    const finish = mode === "explanation" ? explainFailure : mode === "summary" ? summarizeTurn : mode ? finishTurn : undefined
    const native = protocol === "native"
    const toolCatalog = native ? [] : await wireContract(tools)
    const description = !mode ? "从 toolCatalog 选择一个工具并提交参数。"
        : toolCatalog.length ? "从 toolCatalog 选择一个工具并提交参数，或用 finish 结束本轮。" : "用 finish 结束本轮。"
    const envelope = native ? undefined : decisionEnvelope(protocol === "structured", mode, !!toolCatalog.length)
    const inputSchema = envelope && jsonSchema(await asSchema<unknown>(envelope).jsonSchema)

    function declared<T extends Call | { kind: "finish" } | { kind: "metadata"; calls: Call[] }>(step: T) {
        if (!options.declareDelivery && !options.reviseDelivery) return step
        if (step.kind === "metadata") checkBatchDeclarations(step.calls)
        if (step.kind === "call" && ("delivery" in step.args || options.declareDelivery && !canDeferDelivery(step.tool))) {
            parseDeclaration(step)
        }
        return step
    }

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
        if (native && calls.length > 1 && (options.finishMode === "normal" || options.declareDelivery || options.reviseDelivery)) {
            checkBatch(calls.map(call => call.toolName), !allowBatch)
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
        catalogBytes,
        description,
        inputSchema,
        tools: native ? await nativeTools({ ...tools, ...(finish && { finish_turn: finish }) }, options.finishMode === "normal" ? !!allowBatch : undefined)
            : { assistant_step: { description, inputSchema: inputSchema! } },
        structured(raw: unknown) {
            if (mode === "explanation") return parse(raw)
            return rejected(() => options.onRejectedSubmission?.(raw),
                () => decoded(raw, () => declared(parse(decodeStructured(raw, options)))))
        },
        calls(calls: readonly WireCall[]) {
            return rejected(error => {
                if (error instanceof Error && rejectionFeedback(error)?.[0]?.batch) {
                    rejectedAttempts.set(error, batchAttempt(calls.map(call => call.toolName)))
                }
                for (const { toolName, input } of calls) {
                    options.onRejectedSubmission?.(native ? { tool: toolName, args: input } : input)
                }
            }, () => declared(readCalls(calls)))
        },
    }
}
