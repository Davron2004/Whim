/**
 * Worklet constants — a worklet the module declares reads the module's constants as they are where it
 * is declared. The worklets Babel plugin turns `function f() { 'worklet'; … C … }` into a call that
 * copies `C` into the worklet's closure on that line, and the shell's Babel preset compiles `const` to
 * `var`, as the plugin does a worklet: a constant or a worklet declared further down is copied as
 * `undefined`, with no error where it is declared. A sheet's
 * card faded with Reanimated's default timing in place of its token's that way. Nothing in Node can
 * see it, since only the app's own Babel build makes the copy.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { assert, test } from '../harness';

/** A function the plugin makes a worklet. */
function isWorklet(node: ts.Statement): node is ts.FunctionDeclaration {
  const first = ts.isFunctionDeclaration(node) ? node.body?.statements[0] : undefined;
  return first !== undefined && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === 'worklet';
}

/** Where the module declares each of its constants and worklets. */
function declarations(file: ts.SourceFile): Map<string, number> {
  const at = new Map<string, number>();
  for (const statement of file.statements) {
    if (isWorklet(statement) && statement.name) at.set(statement.name.text, statement.getStart());
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name } of statement.declarationList.declarations) if (ts.isIdentifier(name)) at.set(name.text, statement.getStart());
  }
  return at;
}

/** The names `node` reads: every identifier in it but a property's own name. */
function namesRead(node: ts.Node): string[] {
  const property = ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
  const own = ts.isIdentifier(node) && !property ? [node.text] : [];
  return [...own, ...node.getChildren().flatMap(namesRead)];
}

/** Each constant or worklet a module-level worklet reads that the module declares after it, as
 *  `worklet → constant`. */
function lateWorkletConstants(source: string): string[] {
  const file = ts.createSourceFile('module.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declared = declarations(file);
  const worklets = file.statements.filter(isWorklet);
  return worklets.flatMap((worklet) =>
    [...new Set(worklet.body ? namesRead(worklet.body) : [])]
      .filter((name) => (declared.get(name) ?? 0) > worklet.getStart())
      .map((name) => `${worklet.name?.text} → ${name}`),
  );
}

const HOST = path.join(process.cwd(), 'src/host');

export async function run(): Promise<void> {
  await test('repo: a module-level worklet reads only constants declared above it (one below reaches it as undefined)', () => {
    const late = "function fade(v) { 'worklet'; v.value = withTiming(0, FADE); }\nconst FADE = { duration: 120 };\n";
    assert(lateWorkletConstants(late).join() === 'fade → FADE', 'the scan sees a constant declared under its worklet');
    assert(lateWorkletConstants(late.split('\n').reverse().join('\n')).length === 0, 'and passes one declared above it');
    assert(lateWorkletConstants("function a() { 'worklet'; b(); }\nfunction b() { 'worklet'; }\n").join() === 'a → b', 'a worklet declared under the one that calls it is seen too');
    const files = fs.readdirSync(HOST, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !f.includes('test/') && !f.includes('generated/'));
    const found = files.flatMap((f) => lateWorkletConstants(fs.readFileSync(path.join(HOST, f), 'utf8')).map((what) => `${f}: ${what}`));
    assert(files.length > 100 && found.length === 0, `no late constant in src/host (${files.length} files): ${found.join('; ')}`);
  });
}
