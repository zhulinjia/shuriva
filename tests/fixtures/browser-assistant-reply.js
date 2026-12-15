export function draftReply(route, document) {
    const { requestId, editor } = route.request().postDataJSON()
    return {
        requestId,
        traceId: crypto.randomUUID(),
        blocks: [{ kind: "draft", mode: editor ? "edit" : "create", document }],
    }
}
