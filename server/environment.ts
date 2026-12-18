import { parseEnv } from "node:util"

// Local settings are opt-in. An explicit empty origin list also overrides the file.
export function applyLocalEnvironment(environment: NodeJS.ProcessEnv, text: string) {
    const local = parseEnv(text)
    environment.SHURIVA_BROWSER_TRANSFORMS ??= local.SHURIVA_BROWSER_TRANSFORMS ?? "1"
    environment.SHURIVA_BROWSER_TRANSFORMS_AI ??= local.SHURIVA_BROWSER_TRANSFORMS_AI ?? "1"
    environment.SHURIVA_API_ALLOWED_ORIGINS ??= local.SHURIVA_API_ALLOWED_ORIGINS ?? ""
}
