// Keep decimal database strings exact through comparison, unit conversion and rounding.
export function decimal(value: unknown) {
    if (typeof value !== "number" && typeof value !== "string") return
    const text = String(value)
    if (text.length > 160) return
    const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(text)
    if (!match) return
    const [, sign = "", whole = "", fraction = "", exponent = "0"] = match
    const scale = fraction.length - Number(exponent)
    if (Math.abs(scale) > 324) return
    return { units: BigInt(sign + whole + fraction), scale }
}
