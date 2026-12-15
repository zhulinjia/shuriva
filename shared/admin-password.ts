// Match two Unicode code points. A single emoji can occupy two UTF-16 units.
export function hasValidAdminPasswordLength(password: string) {
    return /^.{2}/su.test(password)
}
