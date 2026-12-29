// Probe disclosure, stored dictionary size and string length have independent
// purposes. Changing the storage ceiling never grants permission to read more.
export const dictionaryLimits = {
    distinct: 20, extended: 50, fields: 5, turnValues: 100, transientRetries: 1,
    valueLength: 64, capacity: 100,
} as const
