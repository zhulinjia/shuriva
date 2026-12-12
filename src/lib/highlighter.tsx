import * as React from "react"
import {
  createHighlighterCore,
  type GrammarState,
  type HighlighterCore,
} from "shiki/core"
import { createJavaScriptRegexEngine } from "shiki/engine/javascript"

// Add the languages you need. Each one loads the first time it is used.
const languages = {
  bash: () => import("shiki/langs/shellscript.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
}

const aliases: Record<string, keyof typeof languages> = {
  js: "javascript",
  md: "markdown",
  py: "python",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  ts: "typescript",
  yml: "yaml",
  zsh: "bash",
}

let highlighter: Promise<HighlighterCore> | undefined

function getHighlighter() {
  highlighter ??= createHighlighterCore({
    themes: [
      import("shiki/themes/github-light.mjs"),
      import("shiki/themes/github-dark.mjs"),
    ],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  })

  return highlighter
}

function getLanguage(language: string) {
  const name = language.toLowerCase()

  if (name === "ansi") {
    return name
  }

  if (name in languages) {
    return name as keyof typeof languages
  }

  return aliases[name] ?? null
}

// Loads a language and returns a highlighter for it, or null for a language
// that is not listed.
export async function loadHighlighter(language: string) {
  const lang = getLanguage(language)

  if (!lang) {
    return null
  }

  const shiki = await getHighlighter()

  if (lang !== "ansi" && !shiki.getLoadedLanguages().includes(lang)) {
    await shiki.loadLanguage(languages[lang])
  }

  return new LanguageHighlighter(shiki, lang)
}

class LanguageHighlighter {
  readonly #shiki: HighlighterCore
  readonly #lang: keyof typeof languages | "ansi"

  constructor(shiki: HighlighterCore, lang: keyof typeof languages | "ansi") {
    this.#shiki = shiki
    this.#lang = lang
  }

  // Pass the grammar state of the previous chunk to continue highlighting a stream.
  highlight(code: string, state?: GrammarState) {
    const options = {
      lang: this.#lang,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false as const,
      grammarState: state,
    }

    // ANSI has no grammar state. Tokenizing line by line gives streamed and complete output the same colors.
    const tokens = this.#lang === "ansi"
      ? code.split("\n").flatMap((line) => this.#shiki.codeToTokens(line, options).tokens)
      : this.#shiki.codeToTokens(code, options).tokens

    return {
      lines: tokens.map((line) =>
        line.map((token, index) => (
          <span
            key={index}
            style={token.htmlStyle as React.CSSProperties}
            className="text-(--shiki-light) dark:text-(--shiki-dark)"
          >
            {token.content}
          </span>
        ))
      ),
      state: this.#shiki.getLastGrammarState(tokens),
    }
  }
}

// Returns one React node per line, or null for a language that is not listed.
export async function highlightCode(code: string, language: string) {
  const highlighter = await loadHighlighter(language)

  return highlighter ? highlighter.highlight(code).lines : null
}
