export function chatToolReply(output: unknown, name: string) {
    return {
        choices: [
            {
                index: 0,
                message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                        {
                            id: "call_workspace_draft",
                            type: "function",
                            function: { name, arguments: JSON.stringify(output) },
                        },
                    ],
                },
                finish_reason: "tool_calls",
            },
        ],
    }
}
