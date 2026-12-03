/**
 * Prose-reads check (spec `ci-change-classification`): no code in the repo reads a prose path that
 * the rules module's exceptions do not cover, and the check is not vacuous: with the exceptions
 * emptied it finds the reads they exist for.
 */

import { test, assert } from '../harness';
import { auditRepo, auditSource, type ProseReadFinding } from './prose-reads';

const show = (findings: readonly ProseReadFinding[]): string => findings.map((f) => `${f.file}:${f.line} ${f.path}`).join('; ') || 'none';

function fixture(file: string, lines: readonly string[]): ProseReadFinding[] {
  return auditSource(file, lines.join('\n'));
}

function assertFlagged(findings: readonly ProseReadFinding[], file: string, line: number, path: string, label: string): void {
  assert(
    findings.some((f) => f.file === file && f.line === line && f.path === path),
    `${label}: expected ${file}:${line} ${path}, got ${show(findings)}`,
  );
}

export async function run(): Promise<void> {
  await test('prose reads: no code in the repo reads a prose path outside the exceptions', () => {
    const { scanned, findings } = auditRepo();
    assert(scanned > 100, `only ${scanned} tracked source files parsed: the scan saw almost nothing`);
    assert(findings.length === 0, `code reads prose with no exception covering it: ${show(findings)}`);
  });

  await test('prose reads: with the exceptions emptied, the reads they cover are found', () => {
    const { findings } = auditRepo({ exceptions: [] });
    const paths = new Set(findings.map((f) => f.path));
    const expected = [
      'docs/sdk-reference.md',
      'docs/content-policy.md',
      'docs/deploy.md',
      'docs/design/system.md',
      'docs/design/mockups/index.html',
      'docs/store/review-notes.md',
      '.claude/agents',
      'AGENTS.md',
    ];
    const missing = expected.filter((p) => !paths.has(p));
    assert(missing.length === 0, `not found with the exceptions emptied: ${missing.join(', ')} (found ${show(findings)})`);
    assertFlagged(findings, 'server/src/generation/prompts/inputs.ts', 42, 'docs/sdk-reference.md', 'the prompt loader');
  });

  await test('prose reads: a join of the repo root with docs/evals.md is flagged with its file, line and path', () => {
    const findings = fixture('server/test/evals.suite.ts', [
      "import fs from 'node:fs';",
      "import { join } from 'node:path';",
      'const ROOT = process.cwd();',
      "const text = fs.readFileSync(join(ROOT, 'docs', 'evals.md'), 'utf8');",
    ]);
    assertFlagged(findings, 'server/test/evals.suite.ts', 4, 'docs/evals.md', 'join read');
  });

  await test('prose reads: a path reached through same-file const bindings is flagged at the read', () => {
    const findings = fixture('scripts/report.mjs', [
      "const DOCS = 'docs';",
      'const FILE = path.posix.join(DOCS, `decisions.md`);',
      '',
      'export const load = (root) => fsp.readFile(path.resolve(root, FILE));',
    ]);
    assertFlagged(findings, 'scripts/report.mjs', 4, 'docs/decisions.md', 'const indirection');
  });

  await test('prose reads: template-literal text around a hole is flagged', () => {
    const findings = fixture('src/host/launcher/test/doc.suite.ts', [
      'const a = readFileSync(`${process.cwd()}/docs/harness.md`);',
      'const b = existsSync(`${ROOT}/openspec/specs/${name}/spec.md`);',
    ]);
    assertFlagged(findings, 'src/host/launcher/test/doc.suite.ts', 1, 'docs/harness.md', 'whole template file');
    assertFlagged(findings, 'src/host/launcher/test/doc.suite.ts', 2, 'openspec/specs', 'directory before a hole');
  });

  await test('prose reads: a new URL relative to the file resolves against its directory', () => {
    const findings = fixture('scripts/lib/banner.mjs', ["const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');"]);
    assertFlagged(findings, 'scripts/lib/banner.mjs', 1, 'README.md', 'relative URL');
    const bare = fixture('openspec/tools/render.mjs', ["const template = await readFile(new URL('template.md', import.meta.url));"]);
    assertFlagged(bare, 'openspec/tools/render.mjs', 1, 'openspec/tools/template.md', 'a bare name is relative to the file too');
    const elsewhere = fixture('scripts/lib/banner.mjs', ["const readme = readFileSync(new URL('../../README.md', base), 'utf8');"]);
    assert(elsewhere.length === 0, `a URL relative to some other base is not resolved against the file: ${show(elsewhere)}`);
  });

  await test('prose reads: a top-level markdown file reached through .. after the root is flagged', () => {
    // sync-codex.mjs's shape; the exceptions are emptied because AGENTS.md is one.
    const source = [
      "const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');",
      "const readme = readFileSync(join(ROOT, '..', 'README.md'), 'utf8');",
      'function assertLink(linkPath) {',
      '  return lstatSync(join(ROOT, linkPath)).isSymbolicLink();',
      '}',
      "assertLink('AGENTS.md');",
    ];
    const findings = auditSource('scripts/sync-mirror.mjs', source.join('\n'), { exceptions: [] });
    assertFlagged(findings, 'scripts/sync-mirror.mjs', 2, 'README.md', 'join(ROOT, .., README.md)');
    assertFlagged(findings, 'scripts/sync-mirror.mjs', 6, 'AGENTS.md', 'a ROOT that ends in ..');
  });

  await test('prose reads: import, require and import() specifiers are reads relative to their file', () => {
    const findings = fixture('scripts/lib/notes.ts', [
      "import guide from '../../docs/guide.md';",
      "export { intro } from './intro.md';",
      "const policy = require('../../docs/policy.md');",
      "const later = await import('../../openspec/specs/x/spec.md');",
      "import data from '../../docs/data.json';",
      "import fs from 'node:fs';",
      "import docs from 'docs/guide.md';",
    ]);
    assertFlagged(findings, 'scripts/lib/notes.ts', 1, 'docs/guide.md', 'static import');
    assertFlagged(findings, 'scripts/lib/notes.ts', 3, 'docs/policy.md', 'require');
    assertFlagged(findings, 'scripts/lib/notes.ts', 4, 'openspec/specs/x/spec.md', 'dynamic import');
    const others = findings.filter((f) => ![1, 3, 4].includes(f.line));
    // Line 2 resolves to scripts/lib/intro.md (not prose); a .json is code by its extension; a bare
    // specifier names a package, not a repo path.
    assert(others.length === 0, `only the relative prose specifiers are reads: ${show(others)}`);
  });

  await test('prose reads: a directory read counts when uncovered prose lies under it', () => {
    const findings = fixture('checks/test/release/notes.suite.ts', [
      "const notes = fs.readdirSync(path.join(ROOT, 'docs', 'research'));",
      "const store = fs.readdirSync(path.join(ROOT, 'docs/store'));",
      "const src = fs.readdirSync(path.join(ROOT, 'src', 'sdk'));",
    ]);
    assertFlagged(findings, 'checks/test/release/notes.suite.ts', 1, 'docs/research', 'uncovered directory');
    const others = findings.filter((f) => f.line !== 1);
    assert(others.length === 0, `docs/store is wholly covered by its exception and src/sdk holds no prose: ${show(others)}`);
  });

  await test('prose reads: a path handed to a same-file function that reads its parameter is flagged at the call', () => {
    const findings = fixture('server/test/runbook.suite.ts', [
      'function readRepoFile(rel: string): string {',
      "  return fs.readFileSync(path.join(ROOT, rel), 'utf8');",
      '}',
      'const section = (rel: string) => readRepoFile(rel).split("## ")[1];',
      "const deploy = readRepoFile('docs/runbook.md');",
      "const alerts = section('docs/alerts.md');",
    ]);
    assertFlagged(findings, 'server/test/runbook.suite.ts', 5, 'docs/runbook.md', 'direct reader call');
    assertFlagged(findings, 'server/test/runbook.suite.ts', 6, 'docs/alerts.md', 'reader reached through another function');
  });

  await test('prose reads: a prose path that is only written, created or removed is not a read', () => {
    const findings = fixture('scripts/test/fixture-repo.test.mjs', [
      'function write(repo, file, text) {',
      '  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });',
      '  fs.writeFileSync(path.join(repo, file), text);',
      '}',
      "write(dir, 'docs/note.md', 'note');",
      "fs.mkdirSync(path.join(dir, 'docs', 'archive'));",
      "fs.rmSync(path.join(dir, 'docs', 'harness.md'));",
    ]);
    assert(findings.length === 0, `writes into a scratch tree are not reads: ${show(findings)}`);
    const read = fixture('scripts/test/fixture-repo.test.mjs', ["const note = fs.readFileSync(path.join(dir, 'docs', 'harness.md'));"]);
    assertFlagged(read, 'scripts/test/fixture-repo.test.mjs', 1, 'docs/harness.md', 'the same join read');
  });

  await test('prose reads: a prose path mentioned outside a read is not flagged', () => {
    const findings = fixture('scripts/lint-docs.mjs', [
      "console.log('see docs/harness.md for the gate split');",
      "const NOTE = 'docs/harness.md';",
      'throw new Error(`stale: ${NOTE}`);',
    ]);
    assert(findings.length === 0, `a log message or an unread const is not a read: ${show(findings)}`);
  });
}
