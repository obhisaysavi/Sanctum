#!/usr/bin/env node
/**
 * 1. Copies the build-time Node.js binary alongside `apps/daemon/dist/cli.js`
 *    so the packaged Windows installer bundles the exact ABI-matched Node runtime
 *    for `better_sqlite3.node` (zero system Node.js dependency on target PCs).
 * 2. Stages `@huggingface/transformers` and its production transitive runtime
 *    dependencies into `apps/daemon/dist/stt_deps` for `electron-builder` to
 *    copy into `resources/daemon/node_modules/` so built-in local STT works
 *    out of the box in the packaged `.exe`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const destDir = path.join(root, 'apps', 'daemon', 'dist');
const binName = process.platform === 'win32' ? 'node.exe' : 'node';
const dest = path.join(destDir, binName);

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(process.execPath, dest);
if (process.platform !== 'win32') {
  fs.chmodSync(dest, 0o755);
}
console.log(`Staged daemon Node runtime (${process.version}, ABI ${process.versions.modules}) -> ${dest}`);

// Stage @huggingface/transformers + transitive runtime dependencies
const SKIP_PACKAGES = new Set([
  '@types/node',
  'undici-types',
  'onnxruntime-web',
]);

const nodeModulesRoot = path.join(root, 'node_modules');
const sttDepsDir = path.join(destDir, 'stt_deps');
fs.rmSync(sttDepsDir, { recursive: true, force: true });
fs.mkdirSync(sttDepsDir, { recursive: true });

const seen = new Set();
function collectDeps(pkgName) {
  if (seen.has(pkgName) || SKIP_PACKAGES.has(pkgName)) return;
  const pkgDir = path.join(nodeModulesRoot, ...pkgName.split('/'));
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return;
  seen.add(pkgName);
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
  for (const depName of Object.keys(deps)) {
    collectDeps(depName);
  }
}

collectDeps('@huggingface/transformers');

for (const pkgName of seen) {
  const srcPkgDir = path.join(nodeModulesRoot, ...pkgName.split('/'));
  const dstPkgDir = path.join(sttDepsDir, ...pkgName.split('/'));
  fs.mkdirSync(path.dirname(dstPkgDir), { recursive: true });
  fs.cpSync(srcPkgDir, dstPkgDir, { recursive: true, dereference: true });
}

console.log(`Staged ${seen.size} local STT runtime packages -> ${sttDepsDir}`);
