import { transformLimits } from "@shared/schemas/browser-transform"

// Static guest code, evaluated before any candidate. Only the Worker holds the
// closure. Never splice an application value or untrusted source into this code.
const bootstrap = `
(() => {
    const parse = JSON.parse, encode = JSON.stringify
    const getPrototype = Object.getPrototypeOf, functionPrototype = Function.prototype
    const finite = Number.isFinite
    // A legacy script may install its approved entry indirectly. Check the
    // actual guest binding before accepting any inferred function handle.
    const entry = candidate => {
        const fn = typeof transform === "undefined" ? candidate : transform
        return typeof fn === "function" && getPrototype(fn) === functionPrototype ? fn : null
    }
    functionPrototype.constructor = undefined
    delete getPrototype(function*(){}).constructor
    delete getPrototype(async()=>{}).constructor
    delete getPrototype(async function*(){}).constructor
    const proto = Promise.prototype
    proto.constructor = proto.then = proto.catch = proto.finally = undefined
    globalThis.eval = globalThis.Function = globalThis.Promise = Math.random = undefined
`

// Only the small scalar gate is compiled in per-row contexts. Number safety and
// byte length are checked in the Worker before accepting any batch.
export const scalarBridge = bootstrap + `
    return (candidate, input) => {
        const fn = entry(candidate)
        if (!fn) return false
        const value = fn(parse(input))
        if (value === null || finite(value)) return encode(value)
        if (typeof value !== "string") return false
        return value.length > ${transformLimits.textBytes} ? true : encode(value)
    }
})()`

export const pageBridge = bootstrap + `
    const isArray = Array.isArray, arrayPrototype = Array.prototype, objectPrototype = Object.prototype
    const descriptor = Object.getOwnPropertyDescriptor, hasOwn = Object.hasOwn, keys = Reflect.ownKeys

    // Read only own data properties. Neither an accessor nor a prototype can supply a cell.
    function ownValue(object, key) {
        const info = descriptor(object, key)
        return info && hasOwn(info, "value") ? info.value : undefined
    }
    function scalar(value) {
        if (value === null) return "null"
        if (!finite(value)) {
            if (typeof value !== "string") return false
            if (value.length > ${transformLimits.textBytes}) return true
        }
        // JSON is used only to quote a primitive, never to visit guest object graphs.
        return encode(value)
    }
    return (candidate, input) => {
        const fn = entry(candidate)
        if (!fn) return false
        const rows = parse(input), pageLength = rows.length
        const result = fn(rows)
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
            const value = scalar(ownValue(pair, "value"))
            if (typeof value !== "string") return value
            if (output.length + value.length > ${transformLimits.outputBytes}) return true
            output += (i ? "," : "") + value
        }
        return output + "]"
    }
})()`
