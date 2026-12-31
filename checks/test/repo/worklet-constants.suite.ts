/**
 * Worklet constants — a worklet the module declares reads the module's constants as they are where it
 * is declared. The worklets Babel plugin turns `function f() { 'worklet'; … C … }`, or an arrow, into a call that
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
function isWorklet(node: ts.Node): node is ts.FunctionLikeDeclaration {
  const body = ts.isFunctionLike(node) && 'body' in node ? node.body : undefined;
  const first = body && ts.isBlock(body) ? body.statements[0] : undefined;
  return first !== undefined && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === 'worklet';
}

/** The worklets made as the module loads, however they are written: declared, held in a constant, or
 *  handed to a call. One inside another function is made when that function runs. */
function moduleWorklets(node: ts.Node): ts.FunctionLikeDeclaration[] {
  if (isWorklet(node)) return [node];
  return ts.isFunctionLike(node) ? [] : node.getChildren().flatMap(moduleWorklets);
}

/** What a worklet is called: its own name, or that of the constant it is given to. */
function nameOf(worklet: ts.FunctionLikeDeclaration): string {
  let node: ts.Node = worklet;
  while (!ts.isSourceFile(node)) {
    if ((ts.isFunctionLike(node) || ts.isVariableDeclaration(node)) && node.name) return node.name.getText();
    node = node.parent;
  }
  return 'a worklet';
}

/** Where the module declares each of its constants and worklets. */
function declarations(file: ts.SourceFile): Map<string, number> {
  const at = new Map<string, number>();
  for (const statement of file.statements) {
    if (isWorklet(statement) && statement.name) at.set(statement.name.getText(), statement.getStart());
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
  return moduleWorklets(file).flatMap((worklet) =>
    [...new Set(worklet.body ? namesRead(worklet.body) : [])]
      .filter((name) => (declared.get(name) ?? 0) > worklet.getStart())
      .map((name) => `${nameOf(worklet)} → ${name}`),
  );
}

const HOST = path.join(process.cwd(), 'src/host');

export async function run(): Promise<void> {
  await test('repo: a module-level worklet reads only constants declared above it (one below reaches it as undefined)', () => {
    const late = "function fade(v) { 'worklet'; v.value = withTiming(0, FADE); }\nconst FADE = { duration: 120 };\n";
    assert(lateWorkletConstants(late).join() === 'fade → FADE', 'the scan sees a constant declared under its worklet');
    assert(lateWorkletConstants(late.split('\n').reverse().join('\n')).length === 0, 'and passes one declared above it');
    assert(lateWorkletConstants("function a() { 'worklet'; b(); }\nfunction b() { 'worklet'; }\n").join() === 'a → b', 'a worklet declared under the one that calls it is seen too');
    const arrow = "const fade = (v) => { 'worklet'; v.value = withTiming(0, FADE); };\nconst FADE = { duration: 120 };\n";
    assert(lateWorkletConstants(arrow).join() === 'fade → FADE', 'an arrow held in a constant is a worklet too');
    assert(lateWorkletConstants(arrow.split('\n').reverse().join('\n')).length === 0, 'and passes with its constant above it');
    assert(lateWorkletConstants("const go = runOnUI(function () { 'worklet'; use(C); });\nconst C = 1;\n").join() === 'go → C', 'so is one handed to a call');
    assert(lateWorkletConstants("const useFade = () => useAnimatedStyle(() => { 'worklet'; return C; });\nconst C = 1;\n").length === 0, 'one made inside a function reads the constant once the module has loaded');
    const files = fs.readdirSync(HOST, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !f.includes('test/') && !f.includes('generated/'));
    const found = files.flatMap((f) => lateWorkletConstants(fs.readFileSync(path.join(HOST, f), 'utf8')).map((what) => `${f}: ${what}`));
    assert(files.length > 100 && found.length === 0, `no late constant in src/host (${files.length} files): ${found.join('; ')}`);
  });
}
