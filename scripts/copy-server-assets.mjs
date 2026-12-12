import { cp } from "node:fs/promises"

await cp(new URL("../server/ai/prompts/", import.meta.url), new URL("../dist-server/server/ai/prompts/", import.meta.url), { recursive: true })
