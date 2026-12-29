import { transformLimits } from "@shared/schemas/browser-transform"

// Static guest code, evaluated before any candidate. Only the Worker holds the
// closure. Never splice an application value or untrusted source into this code.
const bootstrap = `
(() => {
    const parse = JSON.parse, encode = JSON.stringify
    const getPrototype = Object.getPrototypeOf, functionPrototype = Function.prototype
    const finite = Number.isFinite
    const entry = fn => typeof fn === "function" && getPrototype(fn) === functionPrototype ? fn : null
    functionPrototype.constructor = undefined
    delete getPrototype(function*(){}).constructor
    delete getPrototype(async()=>{}).constructor
    delete getPrototype(async function*(){}).constructor
    const proto = Promise.prototype
    proto.constructor = proto.then = proto.catch = proto.finally = undefined
    globalThis.eval = globalThis.Function = globalThis.Promise = Math.random = undefined
`
export const standardLibrary = `
    const nativeDate = Date, intl = globalThis.__intl
    delete globalThis.__intl
    function FixedDate(...args) {
        if (!new.target || !args.length) throw new TypeError()
        return new nativeDate(...args)
    }
    FixedDate.prototype = nativeDate.prototype
    FixedDate.prototype.constructor = FixedDate
    FixedDate.UTC = nativeDate.UTC
    FixedDate.parse = nativeDate.parse
    globalThis.Date = FixedDate
    function constructor(kind) {
        return function(locale, options = {}) {
            function apply(value, parts) {
                if (typeof value === "bigint") value = String(value)
                if (kind === "DateTimeFormat") value = +value
                const request = encode([kind,locale,options,value,parts])
                if (request.length > 8192) throw new RangeError()
                const result = intl(request)
                if (result === undefined) throw new RangeError()
                return parse(result)
            }
            return { format: v => apply(v,false), formatToParts: v => apply(v,true) }
        }
    }
    globalThis.Intl = { DateTimeFormat: constructor("DateTimeFormat"), NumberFormat: constructor("NumberFormat") }
`

// Inspect only own data properties. Do not let getters, toJSON, prototypes
// or candidate-supplied iterators run during serialization.
const displayBridge = `
    function lookupFor(data) {
        const entries = parse(data)
        return value => {
            for (let i = 0; i < entries.length; i++) {
                const item = entries[i]
                if (item.value === value) return {label:item.label, color:item.color}
            }
            return null
        }
    }
    const create = Object.create, objectPrototype = Object.prototype
    const descriptor = Object.getOwnPropertyDescriptor, hasOwn = Object.hasOwn, keys = Reflect.ownKeys
    function ownValue(object, key) {
        const info = descriptor(object, key)
        return info && info.enumerable && hasOwn(info, "value") ? info.value : undefined
    }
    function cell(value) {
        if (value === null || finite(value)) return encode(value)
        if (typeof value === "string") return value.length > ${transformLimits.textBytes} ? true : encode(value)
        if (typeof value !== "object" || !hasOwn(value, "text")) return false
        const proto = getPrototype(value)
        if (proto !== null && proto !== objectPrototype) return false
        const names = keys(value), copy = create(null)
        if (names.length > 4) return false
        for (let i = 0; i < names.length; i++) {
            const key = names[i], part = ownValue(value, key)
            if (key !== "text" && key !== "tone" && key !== "icon" && key !== "presentation") return false
            if (typeof part !== "string" && !(key === "text" && part === null)) return false
            if (part !== null && part.length > ${transformLimits.textBytes}) return true
            copy[key] = part
        }
        const encoded = encode(copy)
        return encoded.length > ${transformLimits.outputBytes} ? true : encoded
    }
`

const scalarBridge = `
    return (candidate, input, data) => {
        const fn = entry(candidate)
        if (!fn) return false
        return cell(data === undefined ? fn(parse(input)) : fn(parse(input), lookupFor(data)))
    }
})()`

const pageBridge = `
    const isArray = Array.isArray, arrayPrototype = Array.prototype
    return (candidate, input, data) => {
        const fn = entry(candidate)
        if (!fn) return false
        const rows = parse(input), pageLength = rows.length
        const result = data === undefined ? fn(rows) : fn(rows, lookupFor(data))
        if (!isArray(result) || getPrototype(result) !== arrayPrototype ||
            result.length !== pageLength || keys(result).length !== pageLength + 1) return false
        let output = "["
        for (let i = 0; i < pageLength; i++) {
            const pair = ownValue(result, i)
            if (pair === null || typeof pair !== "object") return false
            const proto = getPrototype(pair)
            if ((proto !== objectPrototype && proto !== null) || keys(pair).length !== 2 || ownValue(pair, "index") !== i) {
                return false
            }
            const value = cell(ownValue(pair, "value"))
            if (typeof value !== "string") return value
            if (output.length + value.length > ${transformLimits.outputBytes}) return true
            output += (i ? "," : "") + value
        }
        return output + "]"
    }
})()`

// Only skip initialization when the program cannot reference these globals.
// All isolation controls in bootstrap apply to both paths.
export function guestEnvironment(program: string, page: boolean) {
    const standard = /Date|Intl|globalThis|this|\\/.test(program)
    return { standard, bridge: bootstrap + (standard ? standardLibrary : "") + displayBridge + (page ? pageBridge : scalarBridge) }
}
