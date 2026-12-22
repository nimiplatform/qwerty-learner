import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite'
import react from '@vitejs/plugin-react'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getLastCommit } from 'git-last-commit'
import jotaiDebugLabel from 'jotai/babel/plugin-debug-label'
import jotaiReactRefresh from 'jotai/babel/plugin-react-refresh'
import { visualizer } from 'rollup-plugin-visualizer'
import Icons from 'unplugin-icons/vite'
import { defineConfig, type Plugin, type PluginOption } from 'vite'

const repoRoot = path.dirname(fileURLToPath(import.meta.url))

const UNUSED_PUBLIC_ROOT_FILES = [
  '404.html',
  '926.json',
  'default.conf',
  'og-image.png',
  'service-worker.js',
  'sw.js',
  'weChat-dev-group.jpg',
  'weChat-group.jpg',
  'weChat-group.png',
]

const UNREFERENCED_DICT_FILES = [
  'GaoZhongluan_2_T.json',
  'ChuZhongluan_2_T.json',
  'IELTSLiuHongbo538.json',
  'Node-fs.json',
  'Node-path.json',
]

/**
 * Minifies copied dictionary JSON files in the build output (preserving 100% of
 * referenced built-in dictionaries) and removes unreferenced public/marketing
 * leftovers so the packaged managed-web bundle stays strictly within Nimi's
 * 64 MiB unpacked desktop-universal budget.
 */
function optimizeBuiltPublicAssetsPlugin(outDir: string, isWebRelease: boolean): Plugin {
  return {
    name: 'qwerty-optimize-built-public-assets',
    apply: 'build',
    async closeBundle() {
      for (const file of UNUSED_PUBLIC_ROOT_FILES) {
        await fs.rm(path.join(outDir, file), { force: true })
      }
      if (isWebRelease) {
        await fs.rm(path.join(outDir, '__nimi'), { recursive: true, force: true })
      }

      const dictsDir = path.join(outDir, 'dicts')
      let entries: string[]
      try {
        entries = await fs.readdir(dictsDir)
      } catch {
        return
      }

      const unreferencedSet = new Set(UNREFERENCED_DICT_FILES)
      for (const entry of entries) {
        const fullPath = path.join(dictsDir, entry)
        if (unreferencedSet.has(entry)) {
          await fs.rm(fullPath, { force: true })
          continue
        }
        if (!entry.endsWith('.json')) continue
        try {
          const raw = await fs.readFile(fullPath, 'utf8')
          const minified = JSON.stringify(JSON.parse(raw))
          if (minified.length < raw.length) {
            await fs.writeFile(fullPath, minified, 'utf8')
          }
        } catch {
          // Leave any non-standard JSON file untouched rather than failing silently.
        }
      }
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig(async ({ mode }) => {
  const isWebRelease = mode === 'web-release'
  const isWebCarrier = mode === 'web' || isWebRelease || process.env.NIMI_APP_CARRIER === 'web'
  const outDir = path.resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer')

  const latestCommitHash = await new Promise<string>((resolve) => {
    getLastCommit((err, commit) => resolve(err || !commit ? 'unknown' : commit.shortHash))
  })

  const plugins: PluginOption[] = [
    nimiAppVitePlugin({
      root: repoRoot,
      ...(isWebRelease ? { release: true } : {}),
      ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
    }),
    react({ babel: { plugins: [jotaiDebugLabel, jotaiReactRefresh] } }),
    Icons({
      compiler: 'jsx',
      jsx: 'react',
      customCollections: {
        'my-icons': {
          xiaohongshu: () => fs.readFile(path.resolve(repoRoot, 'src/assets/xiaohongshu.svg'), 'utf-8'),
        },
      },
    }),
    optimizeBuiltPublicAssetsPlugin(outDir, isWebRelease),
  ]

  if (process.env.ANALYZE === '1') {
    plugins.push(visualizer() as PluginOption)
  }

  return {
    base: isWebCarrier ? '/' : './',
    plugins,
    build: {
      minify: true,
      outDir,
      emptyOutDir: true,
      sourcemap: false,
    },
    esbuild: {
      drop: mode === 'development' || mode === 'test' ? [] : ['console', 'debugger'],
    },
    define: {
      'import.meta.env.VITE_NIMI_MODE': JSON.stringify('1'),
      'import.meta.env.VITE_NIMI_CARRIER': JSON.stringify(isWebCarrier ? 'web' : 'managed-web'),
      REACT_APP_DEPLOY_ENV: JSON.stringify(process.env.REACT_APP_DEPLOY_ENV ?? ''),
      LATEST_COMMIT_HASH: JSON.stringify(
        latestCommitHash + (mode === 'production' || mode === 'web' || isWebRelease ? '' : ' (dev)'),
      ),
    },
    resolve: {
      alias: {
        '@': path.resolve(repoRoot, 'src'),
      },
    },
    css: {
      modules: {
        localsConvention: 'camelCaseOnly',
      },
    },
  }
})
