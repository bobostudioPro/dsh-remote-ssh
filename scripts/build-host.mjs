// dsh-remote-ssh — 宿主打包脚本
// 把 index.js + lib/*.js + ssh2 及其纯 JS 依赖打成单文件 host/index.js（ESM），
// 让发布包 **零运行期 npm 依赖**：用户 `dsh plugin add dsh-remote-ssh` 时不会触发
// ssh2 / cpu-features 的 install 脚本（pnpm 会因 ERR_PNPM_IGNORED_BUILDS 阻断安装）。
//
// ssh2 的两个原生可选依赖被标记为 external：
//   require('cpu-features') 与 require('./crypto/build/Release/sshcrypto.node')
// 源码里都在 try/catch 内，运行时解析失败会被吞掉，ssh2 自动回退纯 JS 实现。

import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const buildRoot = resolve(root, '..', 'dsh-remote-ssh-build')
const requireFromBuild = createRequire(join(buildRoot, 'package.json'))
const { build } = requireFromBuild('esbuild')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const outFile = join(root, 'host', 'index.js')
mkdirSync(join(root, 'host'), { recursive: true })

const result = await build({
  entryPoints: [join(root, 'index.js')],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node22'],
  // 纯 JS 依赖（asn1 / bcrypt-pbkdf / tweetnacl 等）全部内联；
  // 原生可选依赖保持外部引用，按 ssh2 的 try/catch 回退。
  external: ['cpu-features', '*.node'],
  nodePaths: [join(root, 'node_modules'), join(buildRoot, 'node_modules')],
  // ssh2 是 CJS，打包成 ESM 后它的 require('net') 会走 esbuild 的 __require 兜底而抛
  // 「Dynamic require of "net" is not supported」。在 banner 里把 require 定义成真的
  // createRequire，__require 就能正常解析到 Node 内置模块。
  banner: {
    js:
      '// ' + pkg.name + ' ' + pkg.version + ' — 宿主 bundle，由 scripts/build-host.mjs 生成，请勿手改。\n' +
      "import { createRequire as __dshRemoteSshCreateRequire } from 'node:module';\n" +
      "import { fileURLToPath as __dshRemoteSshFileURLToPath } from 'node:url';\n" +
      "import { dirname as __dshRemoteSshDirname } from 'node:path';\n" +
      'const require = __dshRemoteSshCreateRequire(import.meta.url);\n' +
      'const __filename = __dshRemoteSshFileURLToPath(import.meta.url);\n' +
      'const __dirname = __dshRemoteSshDirname(__filename);',
  },
  legalComments: 'none',
  minify: false,
  charset: 'utf8',
  metafile: true,
  logLevel: 'warning',
})

const size = statSync(outFile).size
const outputs = (result.metafile && result.metafile.outputs) || {}
const entryOut = Object.keys(outputs)[0]
const inputs = (entryOut && outputs[entryOut] && outputs[entryOut].inputs) || {}
const rows = Object.entries(inputs)
  .map(([file, info]) => [file.replace(/^.*node_modules[\\/]/, 'nm/'), info.bytesInOutput || 0])
  .sort((a, b) => b[1] - a[1])
  .slice(0, 10)

console.log('[build-host] ' + pkg.name + ' -> host/index.js  ' + (size / 1024).toFixed(1) + ' KiB')
for (const [file, bytes] of rows) {
  console.log('             ' + (bytes / 1024).toFixed(1).padStart(8) + ' KiB  ' + file)
}
if (!size) {
  console.error('[build-host] 产物为空')
  process.exit(1)
}
