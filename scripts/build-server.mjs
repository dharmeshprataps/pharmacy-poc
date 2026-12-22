import { build } from 'esbuild'
import { rmSync } from 'node:fs'

rmSync('dist/server.mjs', { force: true })
await build({
  entryPoints: ['src/server/index.ts'],
  outfile: 'dist/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: false,
  external: ['node:sqlite'],
  banner: {
    js: "import { createRequire as __pharmacyCreateRequire } from 'node:module'; const require = __pharmacyCreateRequire(import.meta.url);",
  },
})
console.log('Built dist/server.mjs')
