import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { requestWorkspace } from "../../server/ai/provider.js"
import { ServiceError } from "../../server/errors.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { documentFor } from "./fixture.js"

test("the AI provider sends the workflow prompt and receives a single validated draft", async (t) => {
    type Request = { messages: { role: string; content: string }[] }
    const requests: Request[] = []
    const document = documentFor(randomUUID())
    const valid = chatToolReply(document, "submit_workspace_draft")
    const replies = [
        valid,
        { choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(document) }, finish_reason: "stop" }] },
        chatToolReply(document, "unknown_tool"),
        {
            choices: valid.choices.map((choice) => ({
                ...choice,
                message: {
                    ...choice.message,
                    tool_calls: choice.message.tool_calls.flatMap((call) => [call, { ...call, id: "call_duplicate" }]),
                },
            })),
        },
    ]
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(typeof init?.body, "string")
        const reply = replies[requests.length]
        requests.push(JSON.parse(String(init?.body)) as Request)
        return Response.json(reply)
    })

    const context = { instruction: "查看记录", sources: [], current: null }
    const generate = () =>
        requestWorkspace({ provider: "custom", baseUrl: "https://model.test/v1", model: "test-model", apiKey: "test-key" }, context)

    assert.deepEqual(await generate(), workspaceDocumentSchema.parse(document))
    assert.equal(requests.length, 1)
    const system = requests[0]?.messages.find((message) => message.role === "system")
    const user = requests[0]?.messages.find((message) => message.role === "user")
    const markdown = await readFile(new URL("../../server/ai/prompts/workspace-prompt.md", import.meta.url), "utf8")
    assert.ok(system)
    assert.equal(system.content, markdown.trim())
    assert.match(system.content, /工作流程/)
    assert.doesNotMatch(system.content, /JSON|queryId|datasourceId/)
    assert.deepEqual(JSON.parse(user?.content ?? "null"), context)

    const invalidWorkspace = (error: unknown) => error instanceof ServiceError && error.reason === "ai_invalid_workspace"
    await assert.rejects(generate(), invalidWorkspace)
    await assert.rejects(generate(), invalidWorkspace)
    await assert.rejects(generate(), invalidWorkspace)
    assert.equal(requests.length, replies.length)
})
