import type { AiSettingsService } from "../../ai/settings-service.js"

export async function listAiProviders(settings: AiSettingsService) {
    return settings.listProviders()
}
