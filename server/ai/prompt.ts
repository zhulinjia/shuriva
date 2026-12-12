import { readFileSync } from "node:fs"

export const WORKSPACE_SYSTEM_PROMPT = readFileSync(new URL("./prompts/workspace-prompt.md", import.meta.url), "utf8").trim()
export const CONNECTION_TEST_SYSTEM_PROMPT = readFileSync(new URL("./prompts/connection-test-prompt.md", import.meta.url), "utf8").trim()
