import { readFileSync } from "node:fs"

export const SPECIALIST_PROMPT = readFileSync(new URL("./prompts/specialist.md", import.meta.url), "utf8").trim()

export const WORKSPACE_SYSTEM_PROMPT = readFileSync(new URL("./prompts/workspace-prompt.md", import.meta.url), "utf8").trim()
export const REVIEW_SYSTEM_PROMPT = readFileSync(new URL("./prompts/review-delivery.md", import.meta.url), "utf8").trim()
export const FAILURE_EXPLANATION_PROMPT = readFileSync(new URL("./prompts/failure-explanation.md", import.meta.url), "utf8").trim()
export const CONNECTION_TEST_SYSTEM_PROMPT = readFileSync(new URL("./prompts/connection-test-prompt.md", import.meta.url), "utf8").trim()
export const EDIT_PLAN_PROMPT = readFileSync(new URL("./prompts/edit-plan.md", import.meta.url), "utf8").trim()
export const STATISTIC_LABELS_PROMPT = readFileSync(new URL("./prompts/statistic-labels.md", import.meta.url), "utf8").trim()
export const TRANSFORM_PLAN_PROMPT = readFileSync(new URL("./prompts/transform-plan.md", import.meta.url), "utf8").trim()
export const TRANSFORM_SOURCE_PROMPT = readFileSync(new URL("./prompts/transform-source.md", import.meta.url), "utf8").trim()
export const SOURCE_DESCRIPTIONS_PROMPT = readFileSync(new URL("./prompts/source-descriptions.md", import.meta.url), "utf8").trim()
export const SOURCE_DICTIONARY_PROMPT = readFileSync(new URL("./prompts/source-dictionary.md", import.meta.url), "utf8").trim()
