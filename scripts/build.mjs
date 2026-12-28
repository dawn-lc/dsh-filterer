import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.join(root, 'src')
const outDir = path.join(root, 'dist')

function collectSources(directory) {
  const files = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectSources(full))
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      files.push(full)
    }
  }
  return files
}

const clientDir = path.join(srcDir, 'client')
const entryPoints = collectSources(srcDir)
  .filter(file => !file.startsWith(clientDir + path.sep))
  .sort()
if (entryPoints.length === 0) throw new Error('dsh-filterer: no TypeScript sources found in src/')

fs.rmSync(outDir, { recursive: true, force: true })
await build({
  entryPoints,
  outdir: outDir,
  outbase: srcDir,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  bundle: false,
  sourcemap: true,
  charset: 'utf8',
  logLevel: 'info',
})

// The Web shell loads one self-registering browser module. React is provided
// by the page through the lazy factory's `require`, so it stays external.
await build({
  absWorkingDir: root,
  entryPoints: [path.join(clientDir, 'index.ts')],
  outfile: path.join(outDir, 'client.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: false,
  charset: 'utf8',
  logLevel: 'info',
})

// esbuild renames the loader's `require` parameter to `require2` because
// `require` is reserved inside its bundle scope. Restore the documented name
// so the shipped bundle keeps calling the page's module loader for React and
// DSH's shared UI primitives (they are external and never bundled here).
const clientFile = path.join(outDir, 'client.js')
const clientBundle = fs.readFileSync(clientFile, 'utf8')
if (!clientBundle.includes('@deepseek-ai/dsh-client-ui-primitives/client')) {
  throw new Error('dsh-filterer: client bundle lost the DSH primitives require')
}
const restored = clientBundle
  .replace(/\brequire2\b/g, 'require')
  .replace('require("@deepseek-ai/dsh-client-ui-primitives/client")', "require('@deepseek-ai/dsh-client-ui-primitives/client')")
fs.writeFileSync(clientFile, restored, 'utf8')
