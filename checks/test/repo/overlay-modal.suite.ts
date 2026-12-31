/**
 * One way onto the screen for the shell's overlays (`src/host/ui/OverlayModal.tsx`). iOS refuses a
 * React Native `Modal` presented while another is up, and leaves its host in the tree taking every
 * touch until the app is started again, so overlays take turns through the one `Modal` there. This
 * scan fails when any other file under `src/host` gets hold of React Native's `Modal`, by whatever
 * import. Test directories are left out: the launcher's React Native double defines a `Modal`.
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { test, assert } from '../harness';

const ROOT = process.cwd();
const HOST = path.join(ROOT, 'src/host');
const OVERLAY_MODAL = path.join(HOST, 'ui/OverlayModal.tsx');

/** React Native itself, or its Modal by its own path. */
const REACT_NATIVE = 'react-native';
const MODAL_MODULE = /^react-native\/.*\/Modal$/;

const literal = (node: ts.Node | undefined): string | undefined => (node && ts.isStringLiteralLike(node) ? node.text : undefined);

/** The module a `require('…')` or `import('…')` call names. */
function calledModule(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const loads = node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require');
  return loads ? literal(node.arguments[0]) : undefined;
}

/** The module `node` loads at run time, if it loads one: type-only imports and exports load nothing. */
function loadedModule(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node)) return node.importClause?.isTypeOnly ? undefined : literal(node.moduleSpecifier);
  if (ts.isExportDeclaration(node)) return node.isTypeOnly ? undefined : literal(node.moduleSpecifier);
  return calledModule(node);
}

/** The names `node`, an import or re-export, lists; `undefined` when it takes the whole module. */
function listedNames(node: ts.Node): readonly (ts.ImportSpecifier | ts.ExportSpecifier)[] | undefined {
  if (ts.isExportDeclaration(node)) return node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined;
  if (!ts.isImportDeclaration(node) || node.importClause?.name) return undefined;
  const bindings = node.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) ? bindings.elements : undefined;
}

/** `Modal` read off some object: `x.Modal`, or `Modal` destructured. */
function readsModal(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'Modal';
  return ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'Modal';
}

/** The 1-based lines of `source` that take React Native's `Modal`: a named import or re-export of it, a
 *  `Modal` read off the whole module, or its own path. */
function modalLines(source: string): number[] {
  const file = ts.createSourceFile('scanned.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const nodes: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, collect);
  };
  collect(file);
  const byPath = nodes.filter((node) => MODAL_MODULE.test(loadedModule(node) ?? ''));
  const loads = nodes.filter((node) => loadedModule(node) === REACT_NATIVE);
  const byName = loads.flatMap((node) => listedNames(node) ?? []).filter((name) => !name.isTypeOnly && (name.propertyName ?? name.name).text === 'Modal');
  const byRead = loads.some((node) => listedNames(node) === undefined) ? nodes.filter(readsModal) : [];
  return [...byPath, ...byName, ...byRead].map((node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
}

/** Every source file under `dir` but the test directories'. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'test' ? [] : sourceFiles(full);
    return /\.[jt]sx?$/.test(entry.name) ? [full] : [];
  });
}

export async function run(): Promise<void> {
  await test('overlay modal: the scan finds every way to take React Native’s Modal, and nothing else', () => {
    const taken: readonly string[] = [
      "import { View, Modal } from 'react-native';",
      "import { Modal as Window } from 'react-native';",
      "import * as RN from 'react-native';\nconst a = <RN.Modal />;",
      "const { Modal } = require('react-native');",
      "const Window = require('react-native').Modal;",
      "import Modal from 'react-native/Libraries/Modal/Modal';",
      "export { Modal } from 'react-native';",
    ];
    for (const source of taken) assert(modalLines(source).length > 0, `not found: ${source}`);
    const clean: readonly string[] = [
      "import { View } from 'react-native';\nimport { OverlayModal } from '../ui/OverlayModal';",
      "import type { Modal } from 'react-native';",
      "import { type Modal, View } from 'react-native';",
      "import { Modal } from './kit';",
      "// import { Modal } from 'react-native';\nconst said = 'a Modal';",
    ];
    for (const source of clean) assert(modalLines(source).length === 0, `wrongly found: ${source}`);
  });

  await test('overlay modal: under src/host only OverlayModal.tsx takes React Native’s Modal', () => {
    const files = sourceFiles(HOST);
    assert(files.includes(OVERLAY_MODAL) && modalLines(fs.readFileSync(OVERLAY_MODAL, 'utf8')).length > 0, 'the scan reaches OverlayModal.tsx and sees the Modal it takes');
    const hits = files
      .filter((file) => file !== OVERLAY_MODAL)
      .flatMap((file) => modalLines(fs.readFileSync(file, 'utf8')).map((line) => `${path.relative(ROOT, file)}:${line}`));
    assert(hits.length === 0, `present overlays through src/host/ui/OverlayModal.tsx (or a Sheet), so that they take turns: ${hits.join(', ')}`);
  });
}
