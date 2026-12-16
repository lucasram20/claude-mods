import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const cliRoot = resolve(__dirname, '..')
const outFile = join(cliRoot, 'dist', 'cli.mjs')
const pkg = JSON.parse(readFileSync(join(cliRoot, 'package.json'), 'utf8'))

mkdirSync(dirname(outFile), { recursive: true })

// Ink conditionally imports `react-devtools-core` only when DEV=true; stubbing it avoids runtime lookup errors in the standalone bundle.
const stubDevtoolsPlugin = {
  name: 'stub-react-devtools-core',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^react-devtools-core$/ }, () => ({
      path: 'react-devtools-core',
      namespace: 'stub-devtools',
    }))
    pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-devtools' }, () => ({
      contents: 'export default { connectToDevTools() {} }',
      loader: 'js',
    }))
  },
}

await build({
  entryPoints: [join(cliRoot, 'src', 'index.tsx')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  jsx: 'automatic',
  minify: false,
  sourcemap: false,
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __abCreateRequire } from 'node:module'",
      'const require = __abCreateRequire(import.meta.url)',
    ].join('\n'),
  },
  define: {
    'process.env.NODE_ENV': '"production"',
    __AGENT_BRIDGE_CLI_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [stubDevtoolsPlugin],
})

try {
  chmodSync(outFile, 0o755)
} catch {
  // Windows ignores POSIX mode bits.
}

console.log(`Built ${outFile} (v${pkg.version})`)
