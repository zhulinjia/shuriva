import { thresholdAlert } from "@/shared/count-displays/threshold-alert"
import type { InstalledCountDisplayType } from "@/shared/count-displays/registry"
import { registerCountDisplay, type CountDisplayView } from "./count-display-view"
import { ThresholdAlertView } from "./threshold-alert-view"

const views = {
    [thresholdAlert.type]: registerCountDisplay(thresholdAlert, ThresholdAlertView, { threshold: "告警阈值" }),
} satisfies { [Id in InstalledCountDisplayType]: CountDisplayView<Id> }

const byType = new Map<string, CountDisplayView>(Object.entries(views))

export function getCountDisplayView(type: string) {
    return byType.get(type)
}
