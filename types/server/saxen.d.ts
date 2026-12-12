declare module "saxen" {
    export class Parser {
        on(event: "openTag", callback: (name: string, attrs: () => Record<string, string>, decode: (value: string) => string) => void): void
        on(event: "closeTag", callback: (name: string) => void): void
        on(event: "text", callback: (value: string, decode: (value: string) => string) => void): void
        parse(xml: string): void
    }
}
