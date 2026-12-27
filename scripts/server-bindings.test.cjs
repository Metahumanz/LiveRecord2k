'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

// The client tsconfig excludes CommonJS, including rarely exercised
// recovery paths. Check lexical bindings without requiring TypeScript
// annotations on the service's dynamically injected dependencies.
test('server modules have no unresolved names, duplicate declarations or block-scoped reads before declaration', () => {
  const root = path.resolve(__dirname, '..', 'src', 'server');
  const files = ts.sys.readDirectory(root, ['.cjs']);
  assert.ok(files.some(file => path.resolve(file) === path.join(root, 'app', 'routes.cjs')));
  const program = ts.createProgram(files, {
    noEmit: true, checkJs: true, allowJs: true, skipLibCheck: true,
    types: ['node'], lib: ['lib.es2023.d.ts'],
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext
  });
  const bindings = new Set([2300, 2304, 2393, 2448, 2451, 2552, 2588]);
  const errors = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics().filter(diagnostic => bindings.has(diagnostic.code))
  ];
  assert.equal(errors.length, 0, ts.formatDiagnostics(errors, {
    getCanonicalFileName: name => name, getCurrentDirectory: () => root, getNewLine: () => '\n'
  }));
});
