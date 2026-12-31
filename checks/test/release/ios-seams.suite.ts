/**
 * The iOS native seams resolved by symbol (spec native-release-config; decision #88): Whim
 * replaces methods on classes React Native and react-native-webview own, by name, and at run time a
 * name an upgrade removed is only logged. This reads which classes and selectors `ios/Whim`
 * replaces from that code itself, and finds each one's implementation in the installed sources.
 *
 * What it can't resolve is reported, not skipped: a replacement written in a form this reader does
 * not know is a finding too, so a new seam can't escape the check by being written differently.
 * Apple's own classes and methods (`WKWebView`, `UIViewController`'s status-bar questions) are not in
 * `node_modules`; for those the compiler checks the name, and only the class they are replaced on is
 * looked up when it is a library's.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert, test } from '../harness';
import { closingParenIndex, maskComments } from './native-network-deny.suite';

const REPO_ROOT = process.cwd();
const IOS_SOURCES = 'ios/Whim';
/** The installed packages whose classes Whim's native code reaches into. */
const LIBRARY_SOURCES = ['node_modules/react-native/React', 'node_modules/react-native/Libraries', 'node_modules/react-native-webview/apple'];
/** Same-named empty classes React Native compiles on other Apple platforms only (its CoreModules podspec
 *  excludes the folder on iOS). They define the selectors too, so they would hide a real loss. */
const NOT_BUILT_ON_IOS = `${path.sep}PlatformStubs${path.sep}`;

/** One replaced method. `selector` is `undefined` when it is Apple's, declared on a superclass. */
interface Seam {
  readonly file: string;
  readonly className: string;
  readonly selector: string | undefined;
}

interface Finding {
  readonly file: string;
  readonly message: string;
}

function filesUnder(root: string, relDir: string, extension: RegExp): string[] {
  const absolute = path.join(root, relDir);
  if (!fs.existsSync(absolute)) return [];
  return fs
    .readdirSync(absolute, { recursive: true, encoding: 'utf8' })
    .filter((name) => extension.test(name))
    .map((name) => path.join(relDir, name))
    .sort((a, b) => a.localeCompare(b));
}

/** The arguments of each `callee(...)` call in `code`, split at top-level commas. */
function callsTo(code: string, callee: RegExp): string[][] {
  return [...code.matchAll(callee)].map((match) => {
    const open = match.index + match[0].length - 1;
    const inner = code.slice(open + 1, closingParenIndex(code, open));
    const args: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i <= inner.length; i++) {
      if ('([{'.includes(inner[i] ?? ' ')) depth++;
      else if (')]}'.includes(inner[i] ?? ' ')) depth--;
      else if (i === inner.length || (inner[i] === ',' && depth === 0)) {
        args.push(inner.slice(start, i).trim());
        start = i + 1;
      }
    }
    return args;
  });
}

const unreadable = (file: string, args: string[]): Finding => ({
  file,
  message: `replaces a method in a form this check can't read (${args.slice(0, 2).join(', ')}): name the class and the selector literally`,
});

/** `WhimStatusBar`'s `replace("Class", <selector>, …)` calls. */
function swiftSeams(file: string, code: string, findings: Finding[]): Seam[] {
  return callsTo(code, /(?<!func )\breplace\(/g).flatMap((args) => {
    const className = /^"(\w+)"$/.exec(args[0] ?? '')?.[1];
    const named = /^NSSelectorFromString\("([\w:]+)"\)$/.exec(args[1] ?? '')?.[1];
    const inherited = /^#selector\((?:getter: ?)?UI\w+\.\w+\)$/.test(args[1] ?? '');
    if (className === undefined || (named === undefined && !inherited)) {
      findings.push(unreadable(file, args));
      return [];
    }
    return [{ file, className, selector: named }];
  });
}

/** Objective-C replacements: `WhimReplaceMethod(cls, sel, …)` on a class looked up by name, and
 *  `class_getInstanceMethod(X.class, …)` on one the compiler knows, which has to be Apple's. */
function objcSeams(file: string, code: string, findings: Finding[]): Seam[] {
  const classes = new Map([...code.matchAll(/\bClass\s+(\w+)\s*=\s*NSClassFromString\(@"(\w+)"\)/g)].map((m) => [m[1], m[2]]));
  const selectors = new Map([...code.matchAll(/\bSEL\s+(\w+)\s*=\s*@selector\(([\w:]+)\)/g)].map((m) => [m[1], m[2]]));
  const seams = callsTo(code, /(?<!static IMP )\bWhimReplaceMethod\(/g).flatMap((args) => {
    const className = classes.get(args[0]);
    const selector = selectors.get(args[1]) ?? /^@selector\(([\w:]+)\)$/.exec(args[1] ?? '')?.[1];
    if (className === undefined || selector === undefined) {
      findings.push(unreadable(file, args));
      return [];
    }
    return [{ file, className, selector }];
  });
  for (const args of callsTo(code, /\bclass_getInstanceMethod\(/g)) {
    const ofApple = /^(?:WK|UI|NS)\w+\.class$/.test(args[0]) && /^@selector\([\w:]+\)$/.test(args[1]);
    const insideHelper = args[0] === 'cls' && args[1] === 'selector' && /\bWhimReplaceMethod\(Class cls, SEL selector\b/.test(code);
    if (!ofApple && !insideHelper) findings.push(unreadable(file, args));
  }
  return seams;
}

/** Every method Whim's iOS code replaces on a class it doesn't own, read from that code. */
function iosSeams(root: string, findings: Finding[]): Seam[] {
  return filesUnder(root, IOS_SOURCES, /\.(?:swift|mm?)$/).flatMap((file) => {
    const code = maskComments(fs.readFileSync(path.join(root, file), 'utf8'));
    const seams = file.endsWith('.swift') ? swiftSeams(file, code, findings) : objcSeams(file, code, findings);
    const replaces = /\b(?:class_replaceMethod|class_addMethod|method_exchangeImplementations|method_setImplementation)\(/.test(code);
    if (replaces && seams.length === 0 && !/\bclass_getInstanceMethod\(\s*(?:WK|UI|NS)\w+\.class/.test(code)) {
      findings.push({ file, message: 'replaces methods at run time, but this check finds no class and selector in it' });
    }
    return seams;
  });
}

/** The selector a method signature declares: parameter types dropped, innermost parentheses first
 *  because block types nest, then the name parts joined. */
function selectorOf(signature: string): string {
  let bare = signature;
  for (let before = ''; before !== bare; ) {
    before = bare;
    bare = bare.replaceAll(/\([^()]*\)/g, ' ');
  }
  const parts = bare.split(':').slice(0, -1).map((part) => `${part.trimEnd().split(/\W/).at(-1) ?? ''}:`);
  return parts.length > 0 ? parts.join('') : (/\w+/.exec(bare)?.[0] ?? '');
}

/** The selectors an `@implementation` body defines, `RCT_EXPORT_METHOD` ones included. */
function definedSelectors(body: string): string[] {
  return body.split('\n').flatMap((line, index, lines) => {
    if (!/^(?:- ?\(|RCT_EXPORT_(?:BLOCKING_SYNCHRONOUS_)?METHOD\()/.test(line)) return [];
    // A signature may run over several lines, up to the brace that opens its body.
    const signature = lines.slice(index).join('\n').split(/[{;]/, 1)[0];
    return [selectorOf(signature.replace(/^RCT_EXPORT_\w+\(/, '- '))];
  });
}

/** The `@implementation` blocks of a comment-free Objective-C source: class name and body. */
function implementationBlocks(code: string): { name: string; body: string }[] {
  return code.split(/^@implementation /m).slice(1).map((rest) => ({
    name: /^\w+/.exec(rest)?.[0] ?? '',
    body: rest.split(/^@end/m, 1)[0],
  }));
}

/** For each class in `wanted` the installed sources implement: its files and the selectors it defines. */
function implementations(root: string, wanted: ReadonlySet<string>): Map<string, { files: Set<string>; selectors: Set<string> }> {
  const found = new Map<string, { files: Set<string>; selectors: Set<string> }>();
  const sources = LIBRARY_SOURCES.flatMap((dir) => filesUnder(root, dir, /\.mm?$/)).filter((file) => !file.includes(NOT_BUILT_ON_IOS));
  for (const file of sources) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    if (![...wanted].some((name) => text.includes(name))) continue;
    for (const { name, body } of implementationBlocks(maskComments(text)).filter((block) => wanted.has(block.name))) {
      const entry = found.get(name) ?? { files: new Set<string>(), selectors: new Set<string>() };
      entry.files.add(file);
      definedSelectors(body).forEach((selector) => entry.selectors.add(selector));
      found.set(name, entry);
    }
  }
  return found;
}

function checkIosSeams(root: string): { seams: Seam[]; files: string[]; findings: Finding[] } {
  const findings: Finding[] = [];
  const seams = iosSeams(root, findings);
  const installed = implementations(root, new Set(seams.map((seam) => seam.className)));
  for (const { file, className, selector } of seams) {
    const target = installed.get(className);
    if (target === undefined) findings.push({ file, message: `replaces a method of ${className}, which the installed libraries no longer implement` });
    else if (selector !== undefined && !target.selectors.has(selector)) {
      findings.push({ file, message: `replaces ${className} -${selector}, which ${[...target.files].join(', ')} no longer defines` });
    }
  }
  return { seams, files: [...installed.values()].flatMap((entry) => [...entry.files]), findings };
}

/** Runs the check on a copy of the real iOS sources and of the library files they reach into, with
 *  `edit` applied to one of them (which it must change). */
function findingsAfter(file: string, edit: (text: string) => string): Finding[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-ios-seams-'));
  try {
    for (const rel of new Set([...filesUnder(REPO_ROOT, IOS_SOURCES, /\.(?:swift|mm?)$/), ...checkIosSeams(REPO_ROOT).files])) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const written = rel === file ? edit(text) : text;
      if (rel === file && written === text) throw new Error(`the edit changes nothing in ${rel}`);
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), written, 'utf8');
    }
    return checkIosSeams(dir).findings;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const STATUS_BAR_MANAGER = 'node_modules/react-native/React/CoreModules/RCTStatusBarManager.mm';
const MODAL_CONTROLLER = 'node_modules/react-native/React/Fabric/Mounting/ComponentViews/Modal/RCTFabricModalHostViewController.mm';
const WEBVIEW_IMPL = 'node_modules/react-native-webview/apple/RNCWebViewImpl.m';

const CASES: readonly { name: string; file: string; edit: (text: string) => string; expect: readonly string[] }[] = [
  {
    name: 'React Native renaming the status bar setter',
    file: STATUS_BAR_MANAGER,
    edit: (t) => t.replace('- (void)setStyle:(NSString *)style animated:', '- (void)setStyle:(NSString *)style withAnimation:'),
    expect: ['AppDelegate.swift', 'RCTStatusBarManager', 'setStyle:animated:'],
  },
  {
    name: 'React Native dropping the other setter, its old name left in a comment and in a call',
    file: STATUS_BAR_MANAGER,
    edit: (t) => t.replace('- (void)setHidden:(BOOL)hidden', '// - (void)setHidden:(BOOL)hidden withAnimation:(NSString *)a\n- (void)hide:(BOOL)hidden'),
    expect: ['AppDelegate.swift', 'RCTStatusBarManager', 'setHidden:withAnimation:'],
  },
  {
    name: 'React Native renaming the Modal controller',
    file: MODAL_CONTROLLER,
    edit: (t) => t.replace('@implementation RCTFabricModalHostViewController', '@implementation RCTModalController'),
    expect: ['AppDelegate.swift', 'RCTFabricModalHostViewController'],
  },
  {
    name: 'the web view class losing its script-message method, which another class in that file still has,',
    file: WEBVIEW_IMPL,
    edit: (t) => t.replace(/(- \(void\)userContentController:\(WKUserContentController \*\)userContentController\n\s*)didReceiveScriptMessage:/, '$1didReceiveMessage:'),
    expect: ['WhimWebViewMainFrame.m', 'RNCWebViewImpl', 'userContentController:didReceiveScriptMessage:'],
  },
  {
    name: 'the web view class losing its navigation-policy method',
    file: WEBVIEW_IMPL,
    edit: (t) => t.replaceAll('decidePolicyForNavigationAction:', 'decidePolicyForAction:'),
    expect: ['WhimWebViewMainFrame.m', 'RNCWebViewImpl', 'webView:decidePolicyForNavigationAction:decisionHandler:'],
  },
  {
    name: 'a new Swift seam on a class React Native does not have',
    file: 'ios/Whim/AppDelegate.swift',
    edit: (t) => t.replace('replace("RCTStatusBarManager", NSSelectorFromString("setHidden', 'replace("RCTGone", NSSelectorFromString("go:"), setHidden, "v@:B@")\n    replace("RCTStatusBarManager", NSSelectorFromString("setHidden'),
    expect: ['AppDelegate.swift', 'RCTGone'],
  },
  {
    name: 'a Swift seam whose class is not written literally',
    file: 'ios/Whim/AppDelegate.swift',
    edit: (t) => t.replace('replace("RCTStatusBarManager", NSSelectorFromString("setHidden', 'replace(managerName, NSSelectorFromString("setHidden'),
    expect: ['AppDelegate.swift', 'managerName'],
  },
  {
    name: 'an Objective-C file that replaces a method without this check seeing which',
    file: 'ios/Whim/WhimToneModule.mm',
    edit: (t) => `${t}\nstatic void WhimSwap(Class c, SEL s, IMP i) { class_replaceMethod(c, s, i, "v@:"); }\n`,
    expect: ['WhimToneModule.mm', 'no class and selector'],
  },
];

export async function run(): Promise<void> {
  await test('ios-seams: every class and selector our iOS code replaces exists in the installed libraries', () => {
    const { seams, findings } = checkIosSeams(REPO_ROOT);
    assert(findings.length === 0, `expected no findings, got ${JSON.stringify(findings)}`);
    const files = new Set(seams.map((seam) => path.basename(seam.file)));
    assert(files.has('AppDelegate.swift') && files.has('WhimWebViewMainFrame.m'), `the seams of both files were read, got ${JSON.stringify(seams)}`);
  });

  for (const c of CASES) {
    await test(`ios-seams: ${c.name} fails, naming it`, () => {
      const findings = findingsAfter(c.file, c.edit).map((f) => `${f.file}: ${f.message}`);
      assert(findings.some((text) => c.expect.every((token) => text.includes(token))), `expected a finding naming [${c.expect.join(', ')}], got ${JSON.stringify(findings)}`);
    });
  }
}
