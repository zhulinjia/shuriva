import type { AiSettingsService } from "../../ai/settings-service.js"

export async function getAiSettings(settings: AiSettingsService) {
    return settings.get()
}
