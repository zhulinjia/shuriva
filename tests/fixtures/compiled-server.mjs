import { registerHooks } from "node:module"

// Only preload in the disposable browser fixture. Its TS helpers must see
// the same module instances as the built app, including shared schemas.
const tests = new URL("../", import.meta.url).href
const root = new URL("../", tests).href
const build = new URL("dist-server/", root)
registerHooks({
    resolve(specifier, context, next) {
        if (context.parentURL?.startsWith(tests) && specifier.startsWith(".")) {
            const target = new URL(specifier, context.parentURL).href
            if (target.startsWith(root + "server/") || target.startsWith(root + "shared/")) {
                return next(new URL(target.slice(root.length), build).href, context)
            }
        }
        return next(specifier, context)
    },
})
