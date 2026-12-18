import type { ValueFormat } from "@shared/schemas/workspace-blocks/value-format"
import { displayValue } from "./display-value.js"
import { parseISO } from "date-fns/parseISO"
import type { TableFormatOptions } from "@shared/schemas/workspace-blocks/table-format"

import { decimal } from "@shared/decimal"
export { decimal }

const power = (exponent: number) => 10n ** BigInt(exponent)

export function compareNumbers(a: unknown, b: unknown) {
    const left = decimal(a)
    const right = decimal(b)
    if (!left || !right) return
    const scale = Math.max(left.scale, right.scale)
    const diff = left.units * power(scale - left.scale) - right.units * power(scale - right.scale)
    return diff > 0n ? 1 : diff < 0n ? -1 : 0
}

const symbols = { CNY: "¥", USD: "$", EUR: "€", GBP: "£", JPY: "JP¥", HKD: "HK$" }

export function formatNumber(value: unknown, options: TableFormatOptions) {
    const decimalValue = decimal(value)
    if (!decimalValue) return
    const { format, currency = "CNY", scale } = options
    const percentage = format === "percent" || format === "progress"
    const adjustment = percentage ? (format === "percent" && scale !== "percent" ? -2 : 0)
        : scale === "cents" ? 2 : scale === "wan" ? 4 : 0
    const places = decimalValue.scale + adjustment
    const exactPrecision = options.precision ?? (format === "currency" ? (currency === "JPY" ? 0 : 2) : undefined)
    const precision = exactPrecision ?? Math.max(0, places)
    const magnitude = decimalValue.units < 0n ? -decimalValue.units : decimalValue.units
    const shift = precision - places
    const divisor = shift < 0 ? power(-shift) : 1n
    const rounded = shift >= 0 ? magnitude * power(shift) : (magnitude + divisor / 2n) / divisor
    const digits = rounded.toString().padStart(precision + 1, "0")
    const point = digits.length - precision
    const integer = digits.slice(0, point).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
    const fraction = exactPrecision === undefined ? digits.slice(point).replace(/0+$/, "") : digits.slice(point)
    const sign = rounded && decimalValue.units < 0n ? "-" : ""
    const prefix = format === "currency" ? symbols[currency] : ""
    const suffix = percentage ? "%" : scale === "wan" ? "万" : ""
    return sign + prefix + integer + (fraction ? "." + fraction : "") + suffix
}

const timestamp = /^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d)(\.\d+)?)?(Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?)?$/i
const china = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium" })
const local = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium" })

export function parseTimestamp(value: unknown) {
    if (typeof value !== "string" || value.length > 64) return
    const parts = timestamp.exec(value)
    if (!parts) return
    const [, day, time, seconds, fraction, zone] = parts
    // Keep naive database times independent of the browser timezone and DST.
    const date = parseISO(day + "T" + (time ?? "00:00") + ":" + (seconds ?? "00") + (fraction ?? "") + (zone?.toUpperCase() ?? "Z"))
    if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) return
    return { date, zone }
}

export function displayTimestamp(value: unknown, { format, timeZone = "UTC" }: TableFormatOptions) {
    const result = parseTimestamp(value)
    if (!result) return
    const { date, zone } = result
    const dateOnly = format === "date"
    const iso = date.toISOString().slice(0, 19)
    const wall = !zone || timeZone === "UTC" ? iso.replace("T", " ") : (timeZone === "local" ? local : china).format(date)
    const label = timeZone === "Asia/Shanghai" ? "北京时间" : timeZone === "local" ? "本地" : "UTC"
    const text = (dateOnly ? wall.slice(0, 10) : format === "datetimeMinute" ? wall.slice(0, 16) : wall) + (zone ? " " + label : "")
    const dateTime = dateOnly ? wall.slice(0, 10) : iso + (zone ? "Z" : "")
    return { text, dateTime }
}

const dayMs = 86_400_000

export function relativeTime(value: unknown, now: number) {
    const result = parseTimestamp(value)
    if (!result) return
    const offset = result.date.getTime() - now
    const distance = Math.abs(offset)
    if (distance < 1000) return "现在"
    const [size, label] = distance >= dayMs ? [dayMs, "天"] as const
        : distance >= 3600000 ? [3600000, "小时"] as const
            : distance >= 60000 ? [60000, "分钟"] as const : [1000, "秒"] as const
    const count = offset < 0 ? Math.floor(distance / size) : Math.ceil(distance / size)
    return offset < 0 ? count + " " + label + "前" : "剩余 " + count + " " + label
}

export function secondsText(value: unknown) {
    if (!decimal(value)) return
    const seconds = Number(value)
    if (!Number.isSafeInteger(seconds) || seconds < 0) return
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor(seconds % 3600 / 60)
    return [hours, minutes, seconds % 60].map((n) => String(n).padStart(2, "0")).join(":")
}

export function formattedValue(value: unknown, options?: ValueFormat) {
    if (!options || value == null || options.format === "plain") return displayValue(value)
    const text = options.format === "date" || options.format === "datetime"
        ? displayTimestamp(value, options)?.text : formatNumber(value, options)
    return text ?? displayValue(value)
}
