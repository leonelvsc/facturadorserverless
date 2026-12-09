// Transpiles the live sync modules (and every module they import at runtime) to browser ES modules, for the WebRTC
// browser test (live-link.mjs). Each file goes through `ts.transpileModule` alone: no type check, no bundler, so a module
// that imports anything but a relative path (Angular, PGlite, any package) is refused rather than shimmed.
import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const COMPILER_OPTIONS = {
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ES2022,
  isolatedModules: true,
  importHelpers: false,
  sourceMap: false,
  inlineSourceMap: false,
};

const isRelative = (spec) => spec.startsWith('./') || spec.startsWith('../');

/** Every module specifier in a file: imports and re-exports (type-only included), `import()` calls and `import('x')` types. */
function specifiers(fileName, text, kind) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const found = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const e = node.moduleReference.expression;
      if (ts.isStringLiteral(e)) found.push(e);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [arg] = node.arguments;
      if (arg && ts.isStringLiteralLike(arg)) found.push(arg);
      else throw new Error(`live modules must not import a computed specifier (in ${fileName})`);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      found.push(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found.map((lit) => ({ spec: lit.text, start: lit.getStart(source), end: lit.end }));
}

function refuseBare(list, rel) {
  for (const { spec } of list) {
    if (!isRelative(spec)) throw new Error(`live modules must not import ${spec} (in ${rel})`);
  }
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The TypeScript file a relative specifier names: `x` → `x.ts` or `x/index.ts`; `x.js` → `x.ts`. */
async function resolveTs(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const stem = base.replace(/\.(?:js|mjs|ts)$/, '');
  for (const candidate of [`${stem}.ts`, join(stem, 'index.ts')]) {
    if (await isFile(candidate)) return candidate;
  }
  throw new Error(`cannot resolve ${spec} (in ${fromFile})`);
}

const toKey = (root, file) => relative(root, file).split(sep).join('/').replace(/\.ts$/, '.js');

/** The specifier rewritten for the browser: the served module's path relative to the importer, with `.js`. */
function browserSpecifier(root, fromFile, target) {
  const rel = relative(dirname(toKey(root, fromFile)), toKey(root, target)).split(sep).join('/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/**
 * Transpiles `entries` (paths relative to `root`, or absolute) and every module they import at runtime. Returns the
 * modules by their path relative to `root`, `.ts` turned to `.js` (`src/app/sync/sync-keys.js`), each with its relative
 * specifiers rewritten to those paths. Throws `live modules must not import <spec>` on a bare specifier anywhere in a
 * loaded module, type-only imports included.
 */
export async function transpileTree(entries, root) {
  const absRoot = resolve(root);
  const out = new Map();
  const queue = entries.map((e) => (isAbsolute(e) ? e : resolve(absRoot, e)));
  const seen = new Set();
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = toKey(absRoot, file);
    if (rel.startsWith('../')) throw new Error(`${file} is outside ${absRoot}`);
    const text = await readFile(file, 'utf8');
    refuseBare(specifiers(file, text, ts.ScriptKind.TS), rel);

    const { outputText } = ts.transpileModule(text, { compilerOptions: COMPILER_OPTIONS, fileName: file, reportDiagnostics: false });
    // What survives transpiling is what the browser loads (type-only imports are gone): rewrite it and follow it.
    const runtime = specifiers(`${file}.js`, outputText, ts.ScriptKind.JS);
    refuseBare(runtime, rel);
    let js = outputText;
    for (const { spec, start, end } of [...runtime].sort((a, b) => b.start - a.start)) {
      const target = await resolveTs(file, spec);
      queue.push(target);
      js = `${js.slice(0, start)}'${browserSpecifier(absRoot, file, target)}'${js.slice(end)}`;
    }
    out.set(rel, js);
  }
  return out;
}
