import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { packHostedWeb } from '@nimiplatform/app-tools/web/release'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(repoRoot, 'dist-web')

const archiveEnv = process.env.NIMI_WEB_ARCHIVE?.trim() || ''
const archivePath = archiveEnv ? path.resolve(repoRoot, archiveEnv) : ''

const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'))

function resolvePackageBin(pkgName, binName) {
  const pkgJsonPath = requireFromRoot.resolve(`${pkgName}/package.json`)
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  const rel = typeof pkgJson.bin === 'string' ? pkgJson.bin : pkgJson.bin?.[binName]
  if (!rel) {
    throw new Error(`Unable to resolve "${binName}" CLI entry from ${pkgName}/package.json.`)
  }
  return path.resolve(path.dirname(pkgJsonPath), rel)
}

const tscEntry = resolvePackageBin('typescript', 'tsc')
const viteEntry = resolvePackageBin('vite', 'vite')

const tscResult = spawnSync(process.execPath, [tscEntry, '--noEmit'], {
  cwd: repoRoot,
  env: process.env,
  stdio: 'inherit',
})

if (tscResult.error) {
  throw tscResult.error
}
if (tscResult.status !== 0) {
  process.exit(tscResult.status ?? 1)
}

// Defer archive packing until after Vite post-build dictionary minification and SPA hygiene cleanup.
const buildEnv = {
  ...process.env,
  CI: 'false',
  NODE_ENV: 'production',
  NIMI_APP_CARRIER: 'web',
}
delete buildEnv.NIMI_WEB_ARCHIVE

const buildResult = spawnSync(process.execPath, [viteEntry, 'build', '--mode', 'web-release'], {
  cwd: repoRoot,
  env: buildEnv,
  stdio: 'inherit',
})

if (buildResult.error) {
  throw buildResult.error
}
if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1)
}

// Defense-in-depth cleanup for files incompatible with Hosted Web SPA hosting.
for (const excludedPath of ['404.html', 'service-worker.js', 'sw.js', '__nimi']) {
  const fullPath = path.join(outDir, excludedPath)
  if (existsSync(fullPath)) {
    rmSync(fullPath, { recursive: true, force: true })
  }
}

const indexHtmlPath = path.join(outDir, 'index.html')
const manifestPath = path.join(outDir, 'nimi-web-bundle.json')
if (!existsSync(indexHtmlPath)) {
  throw new Error(`Hosted Web release build missing index.html in ${outDir}`)
}
if (!existsSync(manifestPath)) {
  throw new Error(`Hosted Web release build missing nimi-web-bundle.json in ${outDir}`)
}

const bundleManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const bundleVersion = bundleManifest.version
if (typeof bundleVersion !== 'string' || !bundleVersion.trim()) {
  throw new Error('nimi-web-bundle.json is missing a valid version.')
}

const requiredPaths = [
  `_releases/${bundleVersion}/assets`,
  `_releases/${bundleVersion}/app-icon.png`,
  'dicts/CET4_T.json',
  'sounds/beep.wav',
  'sounds/click.wav',
  'sounds/correct.wav',
  'sounds/key-sound/Default.wav',
]

for (const rel of requiredPaths) {
  if (!existsSync(path.join(outDir, rel))) {
    throw new Error(`Hosted Web release build missing required runtime asset "${rel}" in ${outDir}`)
  }
}

const dictFiles = readdirSync(path.join(outDir, 'dicts')).filter((name) => name.endsWith('.json'))
if (dictFiles.length < 300) {
  throw new Error(`Hosted Web release build expected built-in dictionaries in dist-web/dicts, found ${dictFiles.length}.`)
}

// Hosted Web routes the SPA itself and loads executable JS only from external files.
const html = readFileSync(indexHtmlPath, 'utf8')
const theme = html.match(/<script id="initial-theme">([\s\S]*?)<\/script>/)
if (!theme) {
  throw new Error('Missing initial theme in Hosted Web index.html.')
}
const themePath = `_releases/${bundleVersion}/assets/initial-theme.js`
writeFileSync(path.join(outDir, themePath), theme[1])
writeFileSync(
  indexHtmlPath,
  html
    .replace(/<script [^>]*id="github-pages-redirect">[\s\S]*?<\/script>/, '')
    .replace(theme[0], `<script src="/${themePath}"></script>`),
)

if (archivePath) {
  mkdirSync(path.dirname(archivePath), { recursive: true })
  await packHostedWeb(outDir, archivePath, { root: repoRoot })
}
