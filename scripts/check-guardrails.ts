// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Guardrails for the repository rules in `AGENTS.md` §6 (plus the
 * mechanically checkable conventions in §5).
 *
 * Every rule below is one that a machine can decide. The rules that need a
 * human (severity, "is this the right fix", review) stay in review — this
 * script only fails on things that are unambiguously wrong.
 *
 *   bun run check:guardrails                  # check the working tree
 *   bun run check:guardrails -- --base main   # also check the diff vs main
 *   bun run check:guardrails -- --json        # machine-readable output
 *
 * Exit code 1 means at least one violation; the report names the AGENTS.md
 * rule each violation breaks.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type Violation = {
  /** Short rule id, e.g. `secrets`. */
  rule: string
  /** Where AGENTS.md states the rule. */
  reference: string
  file: string
  line?: number
  message: string
}

export type SourceFile = { path: string; text: string }

/* ------------------------------------------------------------------ *
 * Rule: never commit secrets (AGENTS.md §6.5)
 * ------------------------------------------------------------------ */

const SECRET_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: 'Stripe live key', pattern: /\bsk_live_[0-9A-Za-z]{16,}/ },
  { name: 'Stripe webhook secret', pattern: /\bwhsec_[0-9A-Za-z]{16,}/ },
  { name: 'Anthropic API key', pattern: /\bsk-ant-[0-9A-Za-z_-]{20,}/ },
  { name: 'Shogo API key', pattern: /\bshogo_sk_[0-9A-Za-z]{16,}/ },
  { name: 'GitHub token', pattern: /\b(?:gh[pousr]_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{30,})/ },
  { name: 'AWS access key id', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack token', pattern: /\bxox[abposr]-[0-9A-Za-z-]{10,}/ },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'private key block', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'ElevenLabs API key', pattern: /\bELEVENLABS_API_KEY\s*=\s*[0-9a-f]{32}\b/ },
  { name: 'Twilio auth token', pattern: /\bTWILIO_AUTH_TOKEN\s*=\s*[0-9a-f]{32}\b/ },
]

export function checkSecrets(file: SourceFile): Violation[] {
  const violations: Violation[] = []
  file.text.split('\n').forEach((line, index) => {
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line)) {
        violations.push({
          rule: 'secrets',
          reference: 'AGENTS.md §6.5',
          file: file.path,
          line: index + 1,
          message: `${name} looks committed — move it to an env var / secret store`,
        })
      }
    }
  })
  return violations
}

/* ------------------------------------------------------------------ *
 * Rule: no build/runtime artifacts or databases in git (AGENTS.md §6.5, §4)
 * ------------------------------------------------------------------ */

const ALLOWED_ENV_FILES = new Set(['.env.example', '.env.sample', '.env.template'])

export function checkTrackedArtifacts(paths: string[]): Violation[] {
  const violations: Violation[] = []

  for (const path of paths) {
    const base = path.split('/').pop() ?? path
    const push = (message: string) =>
      violations.push({ rule: 'tracked-artifacts', reference: 'AGENTS.md §6.5', file: path, message })

    if (base === '.env' || (base.startsWith('.env.') && !ALLOWED_ENV_FILES.has(base))) {
      push('env file must stay untracked — commit .env.example instead')
    }
    if (/\.(?:db|db-shm|db-wal|sqlite|sqlite3)$/.test(base)) {
      push('database file must stay untracked — data lives with the environment')
    }
    if (/\.(?:pem|key|p12|pfx)$/.test(base) || /^id_(?:rsa|ed25519|ecdsa)$/.test(base)) {
      push('private key material must never be committed')
    }
    if (/^(?:dist|node_modules|\.shogo|\.tmp|chat-files)\//.test(path)) {
      push('build/runtime artifact directory must stay untracked')
    }
  }

  return violations
}

export function checkGitignore(text: string): Violation[] {
  const lines = new Set(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#')),
  )
  const has = (...candidates: string[]) => candidates.some((c) => lines.has(c))

  const missing: string[] = []
  if (!has('.env', '.env*', '.env.*')) missing.push('.env*')
  if (!has('*.db', '*.sqlite', '*.sqlite3')) missing.push('*.db')
  if (!has('.shogo/', '.shogo')) missing.push('.shogo/')

  if (missing.length === 0) return []
  return [
    {
      rule: 'gitignore',
      reference: 'AGENTS.md §6.5',
      file: '.gitignore',
      message: `.gitignore must cover ${missing.join(', ')} so secrets and runtime state stay out of git`,
    },
  ]
}

/* ------------------------------------------------------------------ *
 * Rule: never break the Prisma 7 header (AGENTS.md §5, §6.6)
 * ------------------------------------------------------------------ */

export function checkPrismaSchema(text: string): Violation[] {
  const violations: Violation[] = []
  const push = (message: string) =>
    violations.push({ rule: 'prisma-header', reference: 'AGENTS.md §5', file: 'prisma/schema.prisma', message })

  if (!text.includes('// SHOGO:CUSTOM-START prisma-header')) {
    push('the managed `// SHOGO:CUSTOM-START prisma-header` block is missing')
  }
  if (!text.includes('// SHOGO:CUSTOM-END')) {
    push('the managed `// SHOGO:CUSTOM-END` marker is missing')
  }

  const datasource = text.match(/datasource\s+\w+\s*\{([\s\S]*?)\}/)
  if (!datasource) {
    push('no `datasource` block found — the schema must keep the managed header intact')
  } else if (/(^|\n)\s*url\s*=/.test(datasource[1])) {
    push('`datasource` must not declare `url` — it lives in prisma.config.ts (Prisma 7 raises P1012)')
  }

  const generator = text.match(/generator\s+\w+\s*\{([\s\S]*?)\}/)
  if (!generator) {
    push('no `generator` block found')
  } else if (!/provider\s*=\s*"prisma-client"/.test(generator[1])) {
    push('generator provider must be "prisma-client" (the legacy "prisma-client-js" is Prisma 6 only)')
  }

  return violations
}

/* ------------------------------------------------------------------ *
 * Rule: never edit generated surface (AGENTS.md §5)
 * ------------------------------------------------------------------ */

const GENERATED_EXCEPTION = /^src\/generated\/.*\.hooks\.ts$/
const MANAGED_FILES = new Set(['server.tsx', 'src/main.tsx'])

export function checkGeneratedDiff(changedPaths: string[]): Violation[] {
  const violations: Violation[] = []

  for (const path of changedPaths) {
    if (MANAGED_FILES.has(path)) {
      violations.push({
        rule: 'generated-code',
        reference: 'AGENTS.md §5',
        file: path,
        message: 'managed file — put custom logic in custom-routes.ts or a `*.hooks.ts` file instead',
      })
      continue
    }
    if (path.startsWith('src/generated/') && !GENERATED_EXCEPTION.test(path)) {
      violations.push({
        rule: 'generated-code',
        reference: 'AGENTS.md §5',
        file: path,
        message: 'generated file — regenerate with `bun run generate`; only `*.hooks.ts` is hand-editable',
      })
    }
  }

  return violations
}

/* ------------------------------------------------------------------ *
 * Rule: branch before you commit (AGENTS.md §6.1, §6.2)
 * ------------------------------------------------------------------ */

export function checkBranch(headRef: string | undefined): Violation[] {
  if (!headRef) return []
  const branch = headRef.replace(/^refs\/heads\//, '')
  if (branch === 'main' || branch === 'master') {
    return [
      {
        rule: 'branch',
        reference: 'AGENTS.md §6.1',
        file: '-',
        message: `head branch is \`${branch}\` — branch first (\`git switch -c feat/<slug>\`) and open a PR`,
      },
    ]
  }
  return []
}

/* ------------------------------------------------------------------ *
 * Client conventions (AGENTS.md §5 UI + the integrations rules)
 * ------------------------------------------------------------------ */

const CLIENT_EXCLUDED = [/^src\/generated\//, /^src\/components\/ui\//, /^src\/main\.tsx$/]

function isClientSource(path: string): boolean {
  if (!/^src\/.*\.(?:ts|tsx)$/.test(path)) return false
  return !CLIENT_EXCLUDED.some((pattern) => pattern.test(path))
}

const BARE_GRID_COLUMNS = /(?<![\w:-])grid-cols-([3-9]|1[0-2])\b/
const RESPONSIVE_GRID_COLUMNS = /(?:sm|md|lg|xl|2xl):grid-cols-/

/** Class-list string literals, so a responsive sibling in the same literal counts. */
function classLiterals(text: string): string[] {
  const literals: string[] = []
  const pattern = /'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? ''
    if (value.includes('grid-cols-')) literals.push(value)
  }
  return literals
}

export function checkClientSource(file: SourceFile): Violation[] {
  if (!isClientSource(file.path)) return []
  const violations: Violation[] = []
  const push = (reference: string, rule: string, message: string, line?: number) =>
    violations.push({ rule, reference, file: file.path, line, message })

  file.text.split('\n').forEach((line, index) => {
    if (/https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/.test(line)) {
      push('AGENTS.md §1', 'absolute-api-url', 'call `/api/...` relatively — Vite proxies it to the API', index + 1)
    }
    if (/\bwindow\.(?:alert|confirm)\s*\(/.test(line)) {
      push('AGENTS.md §5', 'browser-dialog', 'no `window.alert`/`window.confirm` — use an <AlertDialog>', index + 1)
    }
    if (/<(?:table|select|input|textarea)\b/.test(line)) {
      push('AGENTS.md §5', 'raw-form-control', 'use the shadcn/ui primitive instead of a raw HTML control', index + 1)
    }
    if (/new Error\(\s*['"`]Failed to load/.test(line)) {
      push('AGENTS.md §5', 'generic-client-error', "surface the server's `error` field, not a generic message", index + 1)
    }
    if (/JSON\.parse\(\s*(?:result|res|response)\.data\s*\)/.test(line)) {
      push('AGENTS.md §5', 'double-parsed-tool-data', 'the SDK already parses tool `data` — do not JSON.parse it again', index + 1)
    }
  })

  const seen = new Set<string>()
  for (const literal of classLiterals(file.text)) {
    if (BARE_GRID_COLUMNS.test(literal) && !RESPONSIVE_GRID_COLUMNS.test(literal) && !seen.has(literal)) {
      seen.add(literal)
      push(
        'AGENTS.md §5',
        'responsive-grid',
        `"${literal}" uses a bare \`grid-cols-3+\` — add \`grid-cols-1 sm:grid-cols-2 lg:grid-cols-3\` so ~390px phones fit`,
      )
    }
  }

  return violations
}

/* ------------------------------------------------------------------ *
 * Runner
 * ------------------------------------------------------------------ */

export type CheckInput = {
  trackedFiles: string[]
  changedFiles?: string[]
  headRef?: string
  /** Reads a tracked file. Tests inject a map; the CLI reads from disk. */
  readFile: (path: string) => string
}

const SKIPPED_PATHS = /^(?:node_modules|dist|\.git|\.shogo|\.tmp|chat-files)\//
const LOCKFILES = new Set(['bun.lock', 'bun.lockb', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'])
const BINARY_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|pdf|zip|gz|tgz|woff2?|ttf|otf|mp[34]|mov|webm|db|sqlite3?)$/i

export function isScannableForSecrets(path: string): boolean {
  if (SKIPPED_PATHS.test(path)) return false
  if (LOCKFILES.has(path)) return false
  return !BINARY_FILE.test(path)
}

export function runChecks(input: CheckInput): Violation[] {
  const violations: Violation[] = [
    ...checkTrackedArtifacts(input.trackedFiles),
    ...checkBranch(input.headRef),
  ]

  if (input.changedFiles) violations.push(...checkGeneratedDiff(input.changedFiles))

  const seen = new Set<string>()
  for (const path of input.trackedFiles) {
    if (seen.has(path)) continue
    seen.add(path)

    if (path === '.gitignore') violations.push(...checkGitignore(input.readFile(path)))
    if (path === 'prisma/schema.prisma') violations.push(...checkPrismaSchema(input.readFile(path)))

    if (!isScannableForSecrets(path)) continue
    const text = input.readFile(path)
    violations.push(...checkSecrets({ path, text }))
    violations.push(...checkClientSource({ path, text }))
  }

  return violations
}

export function formatReport(violations: Violation[], summary: { files: number; changed: number }): string {
  if (violations.length === 0) {
    return [
      'AGENTS.md guardrails: OK',
      `  ${summary.files} tracked file(s) scanned, ${summary.changed} changed file(s) checked against the generated-code rule`,
    ].join('\n')
  }

  const byRule = new Map<string, Violation[]>()
  for (const violation of violations) {
    const list = byRule.get(violation.rule) ?? []
    list.push(violation)
    byRule.set(violation.rule, list)
  }

  const lines = [`AGENTS.md guardrails: ${violations.length} violation(s)`]
  for (const [rule, list] of byRule) {
    lines.push('', `${rule} (${list[0].reference})`)
    for (const violation of list) {
      const where = violation.line ? `${violation.file}:${violation.line}` : violation.file
      lines.push(`  ✗ ${where} — ${violation.message}`)
    }
  }
  return lines.join('\n')
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function git(args: string[]): string | null {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) return null
  return result.stdout.toString()
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const root = process.cwd()

  const tracked = git(['ls-files', '-z'])
  if (tracked === null) {
    console.error('check-guardrails: not a git repository (or git is unavailable)')
    return 2
  }
  const trackedFiles = tracked.split('\0').filter((path) => path.length > 0)

  const base = flagValue(argv, '--base')
  let changedFiles: string[] | undefined
  if (base) {
    const diff = git(['diff', '--name-only', `${base}...HEAD`])
    if (diff === null) {
      console.error(`check-guardrails: could not diff against \`${base}\` — run \`git fetch origin ${base}\` first`)
      return 2
    }
    changedFiles = diff.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  }

  const headRef = process.env.GITHUB_HEAD_REF ?? (argv.includes('--branch') ? (git(['rev-parse', '--abbrev-ref', 'HEAD']) ?? '').trim() : undefined)

  const violations = runChecks({
    trackedFiles,
    changedFiles,
    headRef: headRef || undefined,
    readFile: (path) => readFileSync(join(root, path), 'utf8'),
  })

  const summary = { files: trackedFiles.length, changed: changedFiles?.length ?? 0 }
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ ok: violations.length === 0, summary, violations }, null, 2))
  } else {
    console.log(formatReport(violations, summary))
  }

  return violations.length === 0 ? 0 : 1
}

if (import.meta.main) {
  process.exit(main())
}
