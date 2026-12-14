// dsh-remote-ssh — 客户端打包脚本
// 产出 client/client.js：CJS 包在 window.__ModuleLoader__.load({ id, factory }) 里。
// 依赖（xterm / codemirror / esbuild）装在 ../dsh-remote-ssh-build/node_modules，不进插件包。

import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const buildRoot = resolve(root, '..', 'dsh-remote-ssh-build')

// esbuild 只装在构建目录，用 createRequire 从那里解析（插件包本身不带构建依赖）。
const requireFromBuild = createRequire(join(buildRoot, 'package.json'))
const { build } = requireFromBuild('esbuild')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const outFile = join(root, 'client', 'client.js')

const banner = `// ${pkg.name} ${pkg.version} — 由 scripts/build.mjs 生成，请勿手改。
window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
`

const footer = `
    return Object.defineProperty({ ...module.exports }, Symbol.toStringTag, { value: 'Module' });
  }
});
`

mkdirSync(join(root, 'client'), { recursive: true })

const result = await build({
  entryPoints: [join(root, 'src', 'client', 'entry.js')],
  outfile: outFile,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['chrome110'],
  external: ['react'],
  loader: { '.css': 'text' },
  nodePaths: [join(buildRoot, 'node_modules')],
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: { js: banner },
  footer: { js: footer },
  legalComments: 'none',
  minify: true,
  sourcemap: false,
  charset: 'utf8',
  metafile: true,
  logLevel: 'warning'
})

const size = statSync(outFile).size

// 守卫：插件注入的 CSS 会进入宿主页面全局作用域，任何未加 .lssh 前缀的选择器都会污染整个 UI
// （曾经因此把 display:inline-flex / line-height:0 打到 <html> 上，整页被压成居中收缩的盒子）。
const cssSources = ['src/client/styles.css', 'src/client/styles-panel.css', 'src/client/styles-files.css', 'src/client/styles-editor.css']
for (const rel of cssSources) {
  let css = ''
  try {
    css = readFileSync(join(root, rel), 'utf8')
  } catch {
    continue
  }
  css = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const match of css.matchAll(/(?:^|\})\s*([^{}@]+)\{/g)) {
    for (const rawPart of match[1].split(',')) {
      const selector = rawPart.trim()
      if (!selector) continue
      if (/^\.lssh|^\.xterm|^from$|^to$|^\d|^[-+>~*|]|^@/.test(selector)) continue
      console.error('[build] CSS 泄漏：' + rel + ' 里的选择器 "' + selector + '" 没有 .lssh 前缀，会污染宿主 UI')
      process.exit(1)
    }
  }
}
const outputs = (result.metafile && result.metafile.outputs) || {}
const entryOut = Object.keys(outputs)[0]
const inputs = (entryOut && outputs[entryOut] && outputs[entryOut].inputs) || {}
const rows = Object.entries(inputs)
  .map(([file, info]) => [file.replace(/^.*node_modules[\\/]/, 'nm/'), info.bytesInOutput || 0])
  .sort((a, b) => b[1] - a[1])
  .slice(0, 12)

console.log('[build] ' + pkg.name + ' -> client/client.js  ' + (size / 1024).toFixed(1) + ' KiB')
for (const [file, bytes] of rows) {
  console.log('        ' + (bytes / 1024).toFixed(1).padStart(8) + ' KiB  ' + file)
}
if (!size) {
  console.error('[build] 产物为空')
  process.exit(1)
}

// ── 独立窗口（popout）────────────────────────────────────────────────────────
// 另一个文档里没有宿主的 React / ModuleLoader，所以打 IIFE 并把 react + react-dom 一起打进去。
const popoutOut = join(root, 'client', 'popout.js')
const popoutResult = await build({
  entryPoints: [join(root, 'src', 'client', 'popout.js')],
  outfile: popoutOut,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome110'],
  loader: { '.css': 'text' },
  nodePaths: [join(buildRoot, 'node_modules')],
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: { js: '// ' + pkg.name + ' ' + pkg.version + ' — 独立窗口（由 scripts/build.mjs 生成，请勿手改）' },
  legalComments: 'none',
  minify: true,
  sourcemap: false,
  charset: 'utf8',
  logLevel: 'warning'
})

// popout 是独立文档，可以写 html/body 级样式（不会注入宿主 UI）。
const popoutCss = `/* ${pkg.name} ${pkg.version} — 独立窗口基础样式（生成物，请勿手改） */
html, body { margin: 0; padding: 0; height: 100%; background: #10121d; color: #d8ddef; }
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft YaHei', system-ui, sans-serif; font-size: 13px; overflow: hidden; }
#root { height: 100%; display: flex; flex-direction: column; min-height: 0; }
`
writeFileSync(join(root, 'client', 'popout.css'), popoutCss, 'utf8')

const popoutSize = statSync(popoutOut).size
console.log('[build] ' + pkg.name + ' -> client/popout.js  ' + (popoutSize / 1024).toFixed(1) + ' KiB')
if (!popoutSize) {
  console.error('[build] popout 产物为空')
  process.exit(1)
}
