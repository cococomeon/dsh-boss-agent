/**
 * Build the host half: src/index.ts -> lib/index.js, one bundled ESM file with
 * every bare import left external (the profile's node_modules resolve the SDK),
 * the same host-half recipe dsh-task-board's build.mjs uses.
 *
 * A second entry, src/gateway.ts -> lib/gateway.js, is built dependency-free on
 * purpose: the gateway client is the part that must be provable on its own, and
 * it imports nothing but Node built-ins.
 *
 * esbuild is resolved from this package's own node_modules first and then from
 * the sibling dsh-task-board checkout, so the build needs no network install.
 */
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = dirname(fileURLToPath(import.meta.url))
const SRC = join(ROOT, 'src')
const LIB = join(ROOT, 'lib')

const require = createRequire(join(ROOT, 'package.json'))
const CANDIDATES = ['esbuild', join(ROOT, '..', 'dsh-task-board', 'node_modules', 'esbuild')]

let esbuildPath
for (const candidate of CANDIDATES) {
  try {
    esbuildPath = require.resolve(candidate)
    break
  } catch {
    // Try the next location.
  }
}
if (esbuildPath === undefined) {
  throw new Error('[dsh-boss-agent] esbuild not found; install it (npm i -D esbuild) or keep the sibling dsh-task-board checkout')
}

const esbuild = await import(pathToFileURL(esbuildPath).href)

const result = await esbuild.build({
  entryPoints: [join(SRC, 'index.ts'), join(SRC, 'gateway.ts'), join(SRC, 'preset-worker.ts'), join(SRC, 'worker-tools.ts')],
  outdir: LIB,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
  logLevel: 'warning',
  metafile: true,
})

const externals = new Set()
for (const output of Object.values(result.metafile.outputs)) {
  for (const imported of output.imports ?? []) if (imported.external) externals.add(imported.path)
}
console.log('[dsh-boss-agent] built lib/index.js + lib/gateway.js + lib/preset-worker.js + lib/worker-tools.js')
console.log('[dsh-boss-agent] esbuild: ' + esbuildPath)
console.log('[dsh-boss-agent] external: ' + [...externals].sort().join(', '))
