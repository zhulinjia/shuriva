import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { matchesDisplayEdit } from "../../server/ai/display-result.js"
import { aiFailure } from "../../server/ai/failure.js"
import { displayScope } from "../../server/ai/display-scope.js"
import { editPlanSchema } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { compileDisplayPlan } from "../../shared/display-plan/evaluate.js"
import type { AssistantBlock, AssistantContinuation, AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const workspaceId = randomUUID()
const parameters = { p0: "defined-filter" }
const table = { id: "people", type: "table", queryId: "q", title: "人员" }
const email = {
    field: "email", format: "email", label: "邮箱", width: 190,
    hint: "private-hint", rules: [{ when: [{ operator: "contains", value: "private-style" }], color: "gray" }],
    dictionary: [{ value: "private-value", label: "private-label" }],
}
const original = workspaceDocumentSchema.parse({
    version: 2, title: "列表",
    queries: [{
        id: "q",
        datasourceId,
        table: "users",
        fields: ["id", "email", "nickname", "internal"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id, email, nickname, internal FROM users WHERE nickname = :p0",
        parameters,
    }],
    components: [
        { ...table, columns: [email, { field: "internal", hidden: true }] },
        { ...table, id: "sibling", title: "另一张表" },
        { type: "count", id: "count", queryId: "q", title: "人数",
            filters: [{ field: "nickname", operator: "eq", value: "private-filter" }] },
    ],
})
const source = {
    getPublic: () => ({ id: datasourceId, name: "测试", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "users", columns: ["id", "email", "nickname", "internal", "unprojected"].map((name) =>
            ({ name, type: name === "id" ? "INTEGER" : "TEXT" })) }],
    }),
}
const target = { kind: "displayRule", targetId: table.id, field: "email" }
const add = { ...target, operation: "add", conditions: [{ operator: "emailDomain", value: "example.test" }], result: "-" }
const instruction = "人员表的邮箱域名是 example.test 的，整格显示为 -"
type Document = typeof original
type Reference = { targetId: string; field: string; position: number; ruleRef: string; recent?: true }
type Planning = { purpose: string; displayRules?: Reference[] }
type Turn = {
    continuation?: AssistantContinuation
    revision?: number
    revoke?: boolean
}

function savedRule() {
    return {
        id: randomUUID(), when: { op: "text.eq", input: { op: "cell" }, expected: "private-match" },
        then: { op: "literal", value: "private-result" },
    }
}

function withRule(rule: ReturnType<typeof savedRule>, only = false) {
    const column = only ? { field: "email" } : email
    return workspaceDocumentSchema.parse({
        ...original, components: [
            { ...table, columns: [{ ...column, displayPlan: { version: 1, rules: [rule] } }] },
            ...original.components.slice(1),
        ],
    })
}

function draft(block: AssistantBlock) {
    assert.ok(block.kind === "draft" && block.mode === "edit")
    return workspaceDocumentSchema.parse(block.document)
}

function firstTable(current: Document) {
    const item = current.components[0]!
    assert.ok(item.type === "table")
    return item
}

function rules(current: Document) {
    return firstTable(current).columns?.find((item) => item.field === "email")?.displayPlan?.rules ?? []
}

const previous = (id: string) => ({ recentRule: { componentId: table.id, field: "email", ruleId: id } })

test("a legal but wrong reference cannot redirect a recent edit, nor disambiguate multiple rules on its own", async () => {
    const first = savedRule()
    const current = draft(await turn(withRule(first), instruction, [add]))
    const second = rules(current)[1]!
    const options = { continuation: previous(second.id) }
    for (const operation of ["remove", "replace"]) {
        const text = operation === "remove" ? "删除刚才那条显示规则" : "刚才那条改成 暂无"
        const wrong = ({ displayRules }: Planning) => [{
            ...target, operation, ruleRef: displayRules![0]!.ruleRef, rulePosition: "recent", ...(operation === "replace" && { result: "暂无" }),
        }]
        assert.equal((await turn(current, text, wrong, options)).kind, "question")
        assert.equal((await turn(current, text.replace("刚才那条", "邮箱列的"), wrong)).kind, "question")
    }
    const changed = draft(await turn(current, "删除第一条显示规则", ({ displayRules }) => {
        assert.deepEqual(displayRules?.map(rule => rule.position), [1, 2])
        const first = displayRules![0]!
        return [{ ...target, operation: "remove", ruleRef: first.ruleRef, rulePosition: first.position }]
    }, options))
    assert.deepEqual(rules(changed), [second])
    for (const text of ["删除这些显示规则", "删除这几条显示规则", "把这些规则的显示结果改成 暂无", "把这两条都改成 暂无"]) {
        assert.equal((await turn(current, text, ({ displayRules }) => [{
            ...target, ...(text.includes("暂无") ? { operation: "replace", result: "暂无" } : { operation: "remove" }),
            ruleRef: displayRules![1]!.ruleRef,
        }], options)).kind, "question")
    }
    const other = withRule(first)
    firstTable(other).columns!.push({ field: "nickname", displayPlan: { version: 1, rules: [second] } })
    for (const text of ["删除这条显示规则", "删除这两条显示规则", "把这条显示规则改成 暂无", "删除显示规则"]) {
        const request = ({ displayRules }: Planning) => [{
            ...target, ...(text.includes("暂无") ? { operation: "replace", result: "暂无" } : { operation: "remove" }),
            ruleRef: displayRules![0]!.ruleRef,
        }]
        const recent = { recentRule: { componentId: table.id, field: "nickname", ruleId: second.id } }
        assert.equal((await turn(other, text, request, { continuation: recent })).kind, "question")
        assert.equal((await turn(other, text, request)).kind, "question")
    }
})

test("only the structured target selects the column, regardless of other table and column names in the request", async () => {
    for (const text of [instruction + "，不要改另一张表和 nickname", "另一张表不动，" + instruction]) {
        const doc = draft(await turn(original, text, [add]))
        assert.equal(rules(doc)[0]?.then.value, "-")
        assert.deepEqual(doc.components.slice(1), original.components.slice(1))
    }
    const condition = { operator: "eq", value: "另一张表" }
    const doc = draft(await turn(original, "人员表邮箱等于「另一张表」时显示 -", [{ ...add, conditions: [condition] }]))
    assert.equal(rules(doc)[0]?.then.value, "-")
    assert.deepEqual(doc.components.slice(1), original.components.slice(1))
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ ...add, targetId: "sibling" }] }) },
        async request() { throw Error("An out-of-scope display request cannot be sent to a general tool") },
    }))
    const [wrong] = await assistant.turn(assistantInput({
        current: original, targetComponentId: table.id, instruction, datasourceIds: [datasourceId],
    }), turnOptions)
    assert.equal(wrong?.kind, "question")
})

test("a display clarification uses only a sealed partial add from the same workspace and revision", async () => {
    const missing = { ...target, operation: "add", conditions: add.conditions }
    const answer = { ...target, operation: "add", result: "-" }
    for (const forward of [true, false]) {
        const condition = "邮箱域名是 example.test 时替换一下"
        const result = "邮箱整格显示为 -"
        const originalText = forward ? condition : result
        let response: object = forward ? missing : answer
        let calls = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit(input) {
                calls++
                if (Reflect.get(input as object, "instruction") === "已更新版本") {
                    assert.equal(Reflect.get(input as object, "pendingDisplay"), undefined)
                } else if ((input as { instruction?: string }).instruction !== originalText) {
                    const context = input as Record<string, unknown>
                    assert.deepEqual(context.pendingDisplay, { targetId: table.id, field: "email", missing: forward ? "result" : "conditions" })
                    for (const key of ["goal", "previousInstruction", "clarification", "question"]) assert.equal(context[key], undefined)
                    assert.ok(!JSON.stringify(input).includes(originalText))
                    if (forward) assert.doesNotMatch(JSON.stringify(input), /example\.test/)
                }
                return toolCall("plan_workspace", { actions: [response] })
            },
            async request() { throw new Error("Unexpected model request") },
        }))
        const editor = { kind: "saved" as const, workspaceId, revision: 4, localRevision: 0, document: original }
        const input = { ...assistantInput({ instruction: originalText, current: original, datasourceIds: [datasourceId] }), editor, conversationId: randomUUID() }
        let dialogueRef: string | undefined
        const [question] = await assistant.turn(input, { ...turnOptions, onDialogue(ref) { dialogueRef = ref } })
        assert.ok(question?.kind === "question" && question.privateContext && !question.choicesRef)
        assert.match(question.text, /「人员」的「邮箱」列/)
        assert.doesNotMatch(JSON.stringify(question), /example\.test|partial/)
        assert.ok(dialogueRef)
        const next = { ...input, dialogueRef, instruction: forward ? result : condition }
        await assert.rejects(assistant.turn({ ...next, editor: { ...editor, workspaceId: randomUUID() } }, turnOptions), { reason: "ai_dialogue_unavailable" })
        await assert.rejects(assistant.turn(next, { ...turnOptions, session: "another" }), { reason: "ai_dialogue_unavailable" })
        assert.equal(calls, 1)
        response = { ...(forward ? answer : missing), usePending: true }
        const stale = new WorkspaceAssistant(source, () => ({
            async planEdit(ctx) {
                assert.equal(Reflect.get(ctx as object, "pendingDisplay"), undefined)
                return toolCall("plan_workspace", { actions: [response] })
            },
            async request() { throw new Error("Unexpected general request") },
        }))
        await assert.rejects(stale.turn(next, turnOptions), { reason: "ai_dialogue_unavailable" })
        const refreshed = await assistant.turn({ ...next, editor: { ...editor, revision: 5 }, instruction: "已更新版本" }, turnOptions)
        assert.ok(!refreshed.some(b => b.kind === "draft"))
        response = { ...(forward ? answer : missing), usePending: true, targetId: "sibling" }
        assert.equal((await assistant.turn(next, turnOptions))[0]?.kind, "question")
        response = { ...(forward ? answer : missing), usePending: true, rulePosition: "recent" }
        assert.equal((await assistant.turn(next, turnOptions))[0]?.kind, "question")
        response = { ...(forward ? answer : missing), usePending: true }
        const doc = draft((await assistant.turn(next, turnOptions))[0]!)
        assert.equal(rules(doc)[0]!.then.value, "-")
        assert.match(JSON.stringify(rules(doc)[0]!.when), /example\.test/)
        if (forward) {
            response = add
            const [complete] = await assistant.turn(input, turnOptions)
            assert.equal(rules(draft(complete!))[0]?.then.value, "-")
            const before = calls
            for (const instruction of ["「暂无」", "-"]) {
                response = { ...answer, usePending: true, result: instruction === "「暂无」" ? "暂无" : "-" }
                const [reply] = await assistant.turn({ ...next, instruction }, turnOptions)
                assert.equal(rules(draft(reply!))[0]?.then.value, instruction === "「暂无」" ? "暂无" : "-")
            }
            assert.equal(calls, before + 2)
            response = { kind: "clarify", question: "还需确认什么？" }
            for (const instruction of ["先别修改", "？", "🤔", "「等等」"]) {
                const [uncertain] = await assistant.turn({ ...next, instruction }, turnOptions)
                assert.ok(uncertain?.kind === "question" && !uncertain.privateContext)
            }
            assert.equal(calls, before + 6)
        }
    }
})

test("a placeholder or short literal does not drop an unrelated date or longer identifier", () => {
    const goal = "查询 A123 在 2026-12-01 到 2026-12-07 的充值金额"
    for (const value of ["-", "0", "A"]) {
        const rule = savedRule()
        rule.when.expected = "A"
        rule.then.value = value
        const { project } = displayScope(withRule(rule))
        assert.equal(project(goal), goal)
        assert.equal(project("匹配 A 的内容"), undefined)
        if (value !== "-") assert.equal(project("改为 " + value), undefined)
    }
})

test("a word used in a different context cannot trigger a display rule repair", async () => {
    let calls = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() {
            calls++
            return toolCall("plan_workspace", { actions: [{ kind: "clarify", question: "要替换哪张图？" }] })
        },
        async request() { throw Error("Unexpected general request") },
    }))
    const [answer] = await assistant.turn(assistantInput({ current: original, instruction: "替换一张图", datasourceIds: [datasourceId] }), turnOptions)
    assert.equal(answer?.kind, "question")
    assert.equal(calls, 1)
})

test("display binding errors return a safe field path to the planner before a draft is emitted", async () => {
    const calls: string[] = []
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(context) {
            calls.push(JSON.stringify(context))
            if (calls.length === 1) return toolCall("plan_workspace", { actions: [{ ...add, field: "private-guess" }] })
            const { validation } = context as { validation: { path: string[] }[] }
            assert.deepEqual(validation[0]?.path, ["actions", 0, "field"])
            assert.doesNotMatch(calls[1]!, /private-|unprojected|displayPlan/)
            return toolCall("plan_workspace", { actions: [add] })
        },
        async request() { throw Error("unexpected general request") },
    }))
    const [result] = await assistant.turn(assistantInput({ current: original, instruction, datasourceIds: [datasourceId] }), turnOptions)
    assert.equal(calls.length, 2)
    assert.equal(rules(draft(result!))[0]?.then.value, "-")
})

test("a budget failure while checking missing display slots keeps the reply private", async () => {
    let requests = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() {
            if (++requests === 1) return toolCall("plan_workspace", { actions: [
                { kind: "clarify", incomplete: "displayRule", question: "private-question" },
            ] })
            throw aiFailure("ai_response_too_large")
        },
        async request() { throw new Error("Unexpected general request") },
    }))
    const task = assistantInput({ current: original, instruction: "private-rule", datasourceIds: [datasourceId] })
    const [question] = await assistant.turn(task, turnOptions)
    assert.ok(question?.kind === "question" && !question.choicesRef && question.privateContext)
    assert.doesNotMatch(question.text, /private/)
    assert.equal(requests, 2)
})

test("an incomplete display rule gets one bounded slot check without wording triggers or repeating a private question", async () => {
    let requests = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            requests++
            if (requests === 1) return toolCall("plan_workspace", { actions: [{ kind: "clarify", incomplete: "displayRule", question: "private-question" }] })
            if (requests === 3) {
                assert.doesNotMatch(JSON.stringify(input), /private-question|example\.test/)
                return toolCall("plan_workspace", { actions: [{ ...target, usePending: true, operation: "add", result: "-" }] })
            }
            assert.equal(requests, 2)
            assert.equal((input as { invalidPlan?: string }).invalidPlan, "display_slots")
            assert.doesNotMatch(JSON.stringify(input), /private-question/)
            return toolCall("plan_workspace", { actions: [{ ...target, operation: "add", conditions: add.conditions }] })
        },
        async request() { throw new Error("Unexpected general request") },
    }))
    const task = { ...assistantInput({ current: original, instruction: "邮箱域名是 example.test 的那批换个文案", datasourceIds: [datasourceId] }), conversationId: randomUUID() }
    let dialogueRef: string | undefined
    const [question] = await assistant.turn(task, { ...turnOptions, onDialogue(ref) { dialogueRef = ref } })
    assert.ok(question?.kind === "question" && question.privateContext && !question.choicesRef)
    const [reply] = await assistant.turn({
        ...task, instruction: "显示为短横线", dialogueRef,
    }, turnOptions)
    assert.equal(rules(draft(reply!))[0]!.then.value, "-")
    assert.equal(requests, 3)
})

// The model is scripted at its public boundary. Every request traverses the normal assistant and authorization checks.
async function turn(current: Document, text: string, actions: object[] | ((context: Planning) => object[]), options: Turn = {}) {
    const snapshot = structuredClone(current)
    let planned = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input, model) {
            planned++
            const context = input as Planning
            assert.equal(context.purpose, "edit_plan")
            assert.deepEqual(new Set(Object.keys(model.tools)), new Set([
                "plan_workspace", "replan", "list_workspace_capabilities", "list_datasets", "describe_dataset",
                "describe_workspace", "propose_workspace", "update_task_progress",
                "validate_query", "propose_sql",
            ]))
            // Only the authorized SQL definition includes static parameters. Component filters stay private.
            assert.partialDeepStrictEqual(context, { queries: [{ id: "q", datasourceId, parameters }] })
            const payload = JSON.stringify(input)
            assert.doesNotMatch(payload, /private-|display-rule:|bindingFingerprint|unprojected/)
            for (const rule of rules(current)) assert.ok(!payload.includes(rule.id))
            return toolCall("plan_workspace", { actions: typeof actions === "function" ? actions(context) : actions })
        },
        async request() { throw Error("A direct display action must not enter the general model/tool loop") },
    }))
    const input: AssistantTurn = {
        ...assistantInput({ current, instruction: text, datasourceIds: [datasourceId] }),
        editor: { kind: "saved", workspaceId, revision: options.revision ?? 4, localRevision: 0, document: current },
        continuation: options.continuation,
    }
    const blocks = await assistant.turn(input, {
        ...turnOptions, assertCurrent() { if (options.revoke && planned) throw Error("session revoked") },
    })
    assert.deepEqual(current, snapshot)
    assert.equal(blocks.length, 1)
    const result = blocks[0]!
    // The script repeats the same action on every correction. Only identical
    // invalid submissions can reach the stall limit, never a successful edit.
    if (planned > 1) {
        assert.equal(planned, 1 + defaultAssistantLimits.stallLimit)
        assert.ok(result.kind === "question" && result.blocked === "no_progress")
        assert.ok(result.privateContext && !result.choicesRef)
        assert.doesNotMatch(result.text, /private-|unprojected|example\.test/)
    } else {
        assert.equal(planned, 1)
    }
    return result
}

test("a domain rule alters exactly one existing column and never substitutes a gray formatting rule", async () => {
    const added = draft(await turn(original, instruction, [add]))
    const [rule] = rules(added)
    assert.ok(rule)
    assert.equal(rules(added).length, 1)
    const displayPlan = { version: 1, rules: [{ id: rule.id, when: {
        op: "text.eq", input: { op: "text.afterOnce", input: { op: "cell" }, separator: "@" },
        expected: "example.test", case: "asciiInsensitive",
    }, then: { op: "literal", value: "-" } }] }
    const expected = structuredClone(original)
    Object.assign(firstTable(expected).columns![0]!, { displayPlan })
    assert.deepEqual(added, expected)
    const action = editPlanSchema.parse({ actions: [add] }).actions[0]!
    assert.ok(action.kind === "displayRule")
    assert.ok(matchesDisplayEdit(original, added, action, new Map()))
    const widened = structuredClone(added)
    rules(widened)[0]!.when = { op: "text.contains", input: { op: "cell" }, expected: "example.test" }
    assert.ok(!matchesDisplayEdit(original, widened, action, new Map()))
    assert.deepEqual(compileDisplayPlan(displayPlan).page(["A@EXAMPLE.TEST", "B@sub.example.test", "a@b@example.test"]), [
        { kind: "text", value: "-", ruleId: rule.id }, { kind: "inherit" }, { kind: "inherit" },
    ])
    assert.equal((await turn(added, instruction, [add])).kind, "text")
    assert.equal((await turn(added, "人员表邮箱域名是 example.test 时新增显示为 未知", [{ ...add, result: "未知" }])).kind, "question")
})

test("an email domain is selected by the structured operator, never by sentence spelling", async () => {
    for (const text of ['以 @example.test 结尾的系统邮箱，整个邮箱就用 "-" 占位', 'Domain @example.test → "-"']) {
        const expected = rules(draft(await turn(original, text, [add])))[0]!.when
        const domain = { ...add, conditions: [{ operator: "emailDomain", value: "@example.test" }] }
        assert.deepEqual(rules(draft(await turn(original, text, [domain])))[0]!.when, expected)
        assert.deepEqual(rules(draft(await turn(original, text.replace("@example.test", "a@example.test"), [domain])))[0]!.when, expected)
    }
})

test("explicit substring or case constraints do not become domain equality", async () => {
    const value = "@example.test"
    const contains = { ...add, conditions: [{ operator: "contains", value }] }
    const ends = { ...add, conditions: [{ operator: "endsWith", value }] }
    const substring = "邮箱包含 @example.test 的显示为 -"
    const sensitive = "邮箱以 @example.test 结尾且区分大小写，显示为 -"
    const compile = (doc: Document) => compileDisplayPlan({ version: 1, rules: rules(doc) })
    const exactDomain = compile(draft(await turn(original, substring, [add])))
    assert.equal(exactDomain.evaluate("a@example.test.xx").kind, "inherit")
    assert.equal(exactDomain.evaluate("a@EXAMPLE.test").kind, "text")
    assert.equal(compile(draft(await turn(original, substring, [ends]))).evaluate("a@example.test.xx").kind, "inherit")
    assert.equal(compile(draft(await turn(original, substring, [contains]))).evaluate("a@example.test.xx").kind, "text")
    const exact = compile(draft(await turn(original, sensitive, [ends])))
    assert.equal(exact.evaluate("a@EXAMPLE.test").kind, "inherit")
    assert.equal(exact.evaluate("a@example.test").kind, "text")
})

test("style changes cannot bypass the review using model-supplied evidence", async () => {
    for (const text of ["把人员表里邮箱包含 example.test 的标为灰色", "把该域名标灰", "Show it in gray"]) {
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() {
                return toolCall("plan_workspace", { actions: [{ kind: "update", aspect: "columns", targetId: "people", effect: "style" }] })
            },
            async request(context) {
                assert.doesNotMatch(JSON.stringify(context), /private-/)
                const column = { field: "email", rules: [{ when: [{ operator: "contains", value: "example.test" }], color: "gray" }] }
                return toolCall("propose_workspace", { mode: "operations", candidate: {
                    operations: [{ type: "table.columns", componentId: "people", columns: [column] }],
                } })
            },
        }))
        const input = assistantInput({ current: original, instruction: text, datasourceIds: [datasourceId] })
        const [result] = await assistant.turn(input, turnOptions)
        assert.ok(result?.kind === "draft")
        assert.ok(!Object.hasOwn(result, "styleConfirmed"))
        assert.deepEqual(firstTable(result.document).columns?.[0]?.rules,
            [{ when: [{ operator: "contains", value: "example.test" }], color: "gray" }])
    }
})

test("changing only conditions retains the private text, rule identity and all unaffected settings", async () => {
    const first = savedRule()
    const current = withRule(first)
    const changed = draft(await turn(current, "把刚才的邮箱规则改为以 team 开头或以 .org 结尾，保留原来的显示文字",
        ({ displayRules }) => [{
            ...target, operation: "replace", ruleRef: displayRules![0]!.ruleRef, rulePosition: "recent", join: "any",
            conditions: [{ operator: "startsWith", value: "team" }, { operator: "endsWith", value: ".org" }],
        }], { continuation: previous(first.id) }))
    const expected = structuredClone(current)
    rules(expected)[0]!.when = { op: "any", items: [
        { op: "text.startsWith", input: { op: "cell" }, expected: "team" },
        { op: "text.endsWith", input: { op: "cell" }, expected: ".org" },
    ] }
    assert.deepEqual(changed, expected)
})

test("a recent rule reference supports replacing only its text and removing only that rule", async () => {
    const first = savedRule()
    const current = withRule(first)
    const options = { continuation: previous(first.id) }
    const updated = draft(await turn(current, "把刚才的显示结果改为 暂无", ({ displayRules }) => {
        assert.equal(displayRules?.length, 1)
        const ref = displayRules![0]!
        assert.ok(ref.ruleRef && ref.ruleRef !== first.id)
        assert.deepEqual(ref, { targetId: "people", field: "email", position: 1, ruleRef: ref.ruleRef, recent: true })
        return [{ ...target, operation: "replace", ruleRef: ref.ruleRef, rulePosition: "recent", result: "暂无" }]
    }, options))
    const expected = structuredClone(current)
    rules(expected)[0]!.then.value = "暂无"
    assert.deepEqual(updated, expected)
    const withTwo = draft(await turn(updated, instruction, [add]))
    const removed = draft(await turn(withTwo, "删除刚才那条显示规则", ({ displayRules }) => {
        assert.equal(displayRules?.length, 2)
        const ref = displayRules!.find((entry) => entry.recent)
        assert.ok(ref)
        return [{ ...target, operation: "remove", ruleRef: ref.ruleRef, rulePosition: "recent" }]
    }, { ...options, revision: 5 }))
    const remaining = structuredClone(withTwo)
    rules(remaining).shift()
    assert.deepEqual(removed, remaining)
})

test("deleting the last rule removes an otherwise empty column definition", async () => {
    const first = savedRule()
    const current = withRule(first, true)
    const clean = draft(await turn(current, "删除邮箱列的这条显示规则", ({ displayRules }) => [
        { ...target, operation: "remove", ruleRef: displayRules![0]!.ruleRef, rulePosition: 1 },
    ], { continuation: previous(first.id) }))
    const expected = structuredClone(current)
    delete firstTable(expected).columns
    assert.deepEqual(clean, expected)
})

test("stale, forged and cross-target references cannot change an existing rule", async () => {
    const first = savedRule()
    const current = withRule(first)
    let previousRef = ""
    const replace = { ...target, operation: "replace", result: "未提供", rulePosition: 1 }
    const request = "把邮箱的显示结果改成 未提供"
    const mismatch = await turn(current, request, ({ displayRules }) => {
        previousRef = displayRules![0]!.ruleRef
        return [{ ...replace, ruleRef: previousRef, targetId: "sibling" }]
    })
    assert.equal(mismatch.kind, "question")
    assert.ok(previousRef)
    for (const ruleRef of [previousRef, first.id, "invented"]) {
        assert.equal((await turn(current, request, [{ ...replace, ruleRef }], { revision: 5 })).kind, "question")
    }
})

test("incomplete requests, incompatible fields and mixed goals never partially apply", async () => {
    for (const actions of [
        [{ ...add, conditions: [{ operator: "emailDomain", value: "example.test" }, { operator: "contains", value: "other" }] }],
        [{ ...target, operation: "add", result: "-" }],
        [{ ...add, targetId: "count" }], [{ ...add, field: "id" }],
        [{ ...add, field: "unprojected" }], [{ ...add, field: "internal" }],
        [add, { kind: "rename", targetId: "sibling", title: "改名" }],
        [add, { ...add, targetId: "sibling" }],
    ]) {
        assert.equal((await turn(original, instruction, actions)).kind, "question", JSON.stringify(actions))
    }
    assert.equal((await turn(original, instruction.replace("example.test", "sub.example.test"), [add])).kind, "draft")
    for (const text of [instruction + "，导出时也一样", instruction.replace("显示为", "不要显示为")]) {
        const mixed = [{ kind: "clarify", question: "是否只调整显示？" }]
        assert.equal((await turn(original, text, mixed)).kind, "question", text)
    }
    const continuation = { recentRule: { componentId: table.id, field: "email", ruleId: "private-result" } }
    const previous = savedRule()
    const attempt = { ...add, result: "N/A" }
    const updated = rules(draft(await turn(withRule(previous), instruction, [attempt], { continuation })))
    assert.deepEqual(updated[0], previous)
    assert.equal(updated[1]?.then.value, "N/A")
})

test("a focused count edit must not forward rule literals from another component to the general model", async () => {
    const current = withRule(savedRule())
    const payloads: string[] = []
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            payloads.push(JSON.stringify(context))
            return { kind: "finish", blocks: [{ kind: "question", text: "需要怎样调整人数？", options: [] }] }
        },
    }))
    const task = { current, targetComponentId: "count", datasourceIds: [datasourceId], instruction: "改下人数" }
    const continuation = { recentRule: { componentId: table.id, field: "email", ruleId: "private-match" } }
    const [response] = await assistant.turn({ ...assistantInput(task), continuation }, turnOptions)
    assert.equal(response?.kind, "question")
    assert.equal(payloads.length, 1)
    assert.doesNotMatch(payloads[0]!, /private-|displayRules|displayPlan/)
})

test("scope checks run before planning and again before returning a successful edit", async () => {
    const denied = new WorkspaceAssistant({
        ...source, describe: async () => {
            const metadata = await source.describe()
            metadata.preferences.access = { version: 3, tables: [{ name: "users", columns: [readableField("id")] }] }
            return metadata
        },
    }, () => ({
        async planEdit() { throw Error("A restricted column reached the model") },
        async request(context) {
            assert.ok(typeof context === "object" && context && "standaloneOnly" in context && context.standaloneOnly === true)
            assert.doesNotMatch(JSON.stringify(context), /private-|defined-filter|people|sibling|displayRules|displayPlan/)
            return { kind: "finish", blocks: [{ kind: "question", text: "需要单独查询可用来源吗？", options: [] }] }
        },
    }))
    const input = assistantInput({ current: original, instruction, datasourceIds: [datasourceId] })
    const [unavailable] = await denied.turn(input, turnOptions)
    assert.equal(unavailable?.kind, "question")
    await assert.rejects(turn(original, instruction, [add], { revoke: true }), /session revoked/)
    const renamed = draft(await turn(original, "把人员表改名为客户列表", [{ kind: "rename", targetId: "people", title: "客户列表" }]))
    const expected = structuredClone(original)
    firstTable(expected).title = "客户列表"
    assert.deepEqual(renamed, expected)
})
