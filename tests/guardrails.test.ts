import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  checkBranch,
  checkClientSource,
  checkGeneratedDiff,
  checkGitignore,
  checkPrismaSchema,
  checkSecrets,
  checkTrackedArtifacts,
  formatReport,
  isScannableForSecrets,
  runChecks,
} from '../scripts/check-guardrails'

/**
 * Secret fixtures are assembled at runtime so this file never contains a
 * literal that the scanner (or a GitHub secret scanner) would flag.
 */
const stripeLiveKey = ['sk', 'live', 'x'.repeat(24)].join('_')
const githubToken = ['ghp', 'y'.repeat(36)].join('_')
const privateKeyHeader = ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ')

const rulesOf = (violations: { rule: string }[]) => violations.map((violation) => violation.rule)

describe('checkSecrets', () => {
  test('flags a committed Stripe live key with its line number', () => {
    const violations = checkSecrets({
      path: 'src/lib/stripe.ts',
      text: ['const ok = 1', `const key = '${stripeLiveKey}'`].join('\n'),
    })

    expect(violations).toHaveLength(1)
    expect(violations[0].rule).toBe('secrets')
    expect(violations[0].line).toBe(2)
    expect(violations[0].message).toContain('Stripe live key')
    // The report must not echo the secret itself.
    expect(violations[0].message).not.toContain(stripeLiveKey)
  })

  test('flags a GitHub token and a private key block', () => {
    const violations = checkSecrets({
      path: '.env.example',
      text: [`GITHUB_TOKEN=${githubToken}`, privateKeyHeader].join('\n'),
    })

    expect(rulesOf(violations)).toEqual(['secrets', 'secrets'])
  })

  test('accepts env var names with no value and documented placeholders', () => {
    const violations = checkSecrets({
      path: 'README.md',
      text: ['STRIPE_SECRET_KEY=sk_live_...', 'ELEVENLABS_API_KEY=<your key>', 'ANTHROPIC_API_KEY'].join('\n'),
    })

    expect(violations).toEqual([])
  })
})

describe('checkTrackedArtifacts', () => {
  test('flags env files, databases, key material and artifact directories', () => {
    const violations = checkTrackedArtifacts([
      '.env',
      '.env.production',
      'prisma/dev.db',
      'prisma/dev.db-wal',
      'certs/server.pem',
      '.shogo/logs/build.log',
      'dist/assets/index.js',
    ])

    expect(violations).toHaveLength(7)
    expect(new Set(rulesOf(violations))).toEqual(new Set(['tracked-artifacts']))
  })

  test('allows the committed template and ordinary source files', () => {
    const violations = checkTrackedArtifacts([
      '.env.example',
      'src/App.tsx',
      'scripts/check-guardrails.ts',
      'prisma/schema.prisma',
    ])

    expect(violations).toEqual([])
  })
})

describe('checkGitignore', () => {
  test('passes when env, db and runtime state are ignored', () => {
    expect(checkGitignore(['.env*', '*.db', '.shogo/', 'node_modules'].join('\n'))).toEqual([])
  })

  test('names every missing pattern', () => {
    const violations = checkGitignore('node_modules\ndist')

    expect(violations).toHaveLength(1)
    expect(violations[0].rule).toBe('gitignore')
    expect(violations[0].message).toContain('.env*')
    expect(violations[0].message).toContain('*.db')
    expect(violations[0].message).toContain('.shogo/')
  })
})

describe('checkPrismaSchema', () => {
  const header = [
    '// SHOGO:CUSTOM-START prisma-header',
    'generator client {',
    '  provider = "prisma-client"',
    '  output   = "../src/generated/prisma"',
    '}',
    '',
    'datasource db {',
    '  provider = "sqlite"',
    '}',
    '// SHOGO:CUSTOM-END',
  ].join('\n')

  test('accepts the managed Prisma 7 header', () => {
    expect(checkPrismaSchema(`${header}\n\nmodel User {\n  id String @id\n}`)).toEqual([])
  })

  test('rejects a datasource url (P1012 on Prisma 7)', () => {
    const schema = header.replace('  provider = "sqlite"', '  provider = "sqlite"\n  url      = env("DATABASE_URL")')
    const violations = checkPrismaSchema(schema)

    expect(rulesOf(violations)).toEqual(['prisma-header'])
    expect(violations[0].message).toContain('prisma.config.ts')
  })

  test('rejects the legacy generator provider', () => {
    const violations = checkPrismaSchema(header.replace('"prisma-client"', '"prisma-client-js"'))

    expect(rulesOf(violations)).toEqual(['prisma-header'])
    expect(violations[0].message).toContain('prisma-client')
  })

  test('rejects a rewritten schema with no managed markers', () => {
    const violations = checkPrismaSchema('datasource db {\n  provider = "sqlite"\n}\n')

    expect(violations.length).toBeGreaterThanOrEqual(3)
    expect(violations.some((violation) => violation.message.includes('prisma-header'))).toBe(true)
  })
})

describe('checkGeneratedDiff', () => {
  test('flags generated surface and managed files', () => {
    const violations = checkGeneratedDiff([
      'src/generated/routes.ts',
      'src/generated/prisma/client.ts',
      'server.tsx',
      'src/main.tsx',
    ])

    expect(violations).toHaveLength(4)
    expect(new Set(rulesOf(violations))).toEqual(new Set(['generated-code']))
  })

  test('allows model hooks, custom routes and ordinary source', () => {
    expect(
      checkGeneratedDiff(['src/generated/user.hooks.ts', 'custom-routes.ts', 'src/App.tsx', 'tests/x.test.ts']),
    ).toEqual([])
  })
})

describe('checkBranch', () => {
  test('rejects main and master, in ref form too', () => {
    expect(rulesOf(checkBranch('main'))).toEqual(['branch'])
    expect(rulesOf(checkBranch('refs/heads/main'))).toEqual(['branch'])
    expect(rulesOf(checkBranch('master'))).toEqual(['branch'])
  })

  test('accepts a topic branch and an unknown head', () => {
    expect(checkBranch('ci/agents-md-guardrails')).toEqual([])
    expect(checkBranch(undefined)).toEqual([])
  })
})

describe('checkClientSource', () => {
  test('flags an absolute localhost API url', () => {
    const violations = checkClientSource({
      path: 'src/components/Users.tsx',
      text: "const res = await fetch('http://localhost:3001/api/users')",
    })

    expect(rulesOf(violations)).toEqual(['absolute-api-url'])
  })

  test('flags browser dialogs and raw HTML controls', () => {
    const violations = checkClientSource({
      path: 'src/components/Form.tsx',
      text: ['if (ok) window.confirm("sure?")', 'window.alert("done")', '<input value={name} />'].join('\n'),
    })

    expect(rulesOf(violations)).toEqual(['browser-dialog', 'browser-dialog', 'raw-form-control'])
  })

  test('flags generic client errors and double-parsed tool data', () => {
    const violations = checkClientSource({
      path: 'src/components/Issues.tsx',
      text: [
        "if (!res.ok) throw new Error('Failed to load issues')",
        'const issues = JSON.parse(result.data)',
      ].join('\n'),
    })

    expect(rulesOf(violations)).toEqual(['generic-client-error', 'double-parsed-tool-data'])
  })

  test('flags a bare grid-cols-3 but accepts the mobile-first row', () => {
    const bare = checkClientSource({
      path: 'src/components/Kpis.tsx',
      text: '<div className="grid grid-cols-3 gap-4" />',
    })
    expect(rulesOf(bare)).toEqual(['responsive-grid'])

    const responsive = checkClientSource({
      path: 'src/components/Kpis.tsx',
      text: '<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4" />',
    })
    expect(responsive).toEqual([])
  })

  test('ignores shadcn primitives and generated files, which legitimately use raw elements', () => {
    const file = { path: 'src/components/ui/input.tsx', text: '<input {...props} />' }
    expect(checkClientSource(file)).toEqual([])
    expect(checkClientSource({ path: 'src/generated/user.routes.ts', text: '<input />' })).toEqual([])
    expect(checkClientSource({ path: 'server.tsx', text: '<input />' })).toEqual([])
  })
})

describe('runChecks', () => {
  const files: Record<string, string> = {
    '.gitignore': ['.env*', '*.db', '.shogo/'].join('\n'),
    'prisma/schema.prisma': [
      '// SHOGO:CUSTOM-START prisma-header',
      'generator client {',
      '  provider = "prisma-client"',
      '}',
      'datasource db {',
      '  provider = "sqlite"',
      '}',
      '// SHOGO:CUSTOM-END',
    ].join('\n'),
    'src/App.tsx': 'export default function App() {\n  return <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3" />\n}\n',
  }

  const run = (overrides: Partial<Parameters<typeof runChecks>[0]> = {}) =>
    runChecks({
      trackedFiles: Object.keys(files),
      readFile: (path) => files[path] ?? '',
      ...overrides,
    })

  test('a clean tree reports nothing', () => {
    expect(run()).toEqual([])
  })

  test('collects violations from several rules at once', () => {
    const violations = run({
      trackedFiles: [...Object.keys(files), '.env', 'prisma/dev.db'],
      changedFiles: ['src/generated/routes.ts'],
      headRef: 'main',
    })

    expect(new Set(rulesOf(violations))).toEqual(new Set(['tracked-artifacts', 'branch', 'generated-code']))
  })

  test('formatReport summarises a clean run and groups a failing one', () => {
    expect(formatReport([], { files: 3, changed: 1 })).toContain('AGENTS.md guardrails: OK')

    const report = formatReport(
      [{ rule: 'secrets', reference: 'AGENTS.md §6.5', file: 'src/a.ts', line: 4, message: 'GitHub token looks committed' }],
      { files: 3, changed: 1 },
    )
    expect(report).toContain('1 violation(s)')
    expect(report).toContain('src/a.ts:4')
    expect(report).toContain('AGENTS.md §6.5')
  })
})

describe('isScannableForSecrets', () => {
  test('skips lockfiles, binaries and build output', () => {
    expect(isScannableForSecrets('bun.lock')).toBe(false)
    expect(isScannableForSecrets('public/logo.png')).toBe(false)
    expect(isScannableForSecrets('dist/assets/index.js')).toBe(false)
    expect(isScannableForSecrets('src/App.tsx')).toBe(true)
  })
})

describe('this repository', () => {
  test('passes its own guardrails', () => {
    const root = join(import.meta.dir, '..')
    const listed = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    if (listed.exitCode !== 0) return // no git checkout (e.g. an exported tarball)

    const trackedFiles = listed.stdout.toString().split('\0').filter((path) => path.length > 0)
    const violations = runChecks({
      trackedFiles,
      readFile: (path) => readFileSync(join(root, path), 'utf8'),
    })

    expect(formatReport(violations, { files: trackedFiles.length, changed: 0 })).toContain('AGENTS.md guardrails: OK')
  })
})
