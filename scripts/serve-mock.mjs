#!/usr/bin/env node
// 起一个常驻的假 SSH 服务器，供「测试连接 / 连接 / 终端 / 文件面板」手动验证用。
//
//   node scripts/serve-mock.mjs [--port 23422]
//
// 默认账号 tester / test-pass，家目录 /home/tester（预置 hello.txt、notes.md、pic.bin、sub/）。
// 只监听 127.0.0.1，不对外网暴露。

import { startMockServer, MOCK_HOME, MOCK_PASSWORD } from './mock-ssh-server.mjs'

const argv = process.argv.slice(2)
let port = 23422
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--port' && argv[index + 1]) port = Number(argv[index + 1])
}

const server = await startMockServer({ port })
const actual = server.port
console.log('假 SSH 服务器已启动：127.0.0.1:' + actual)
console.log('  用户名：tester   密码：' + MOCK_PASSWORD)
console.log('  家目录：' + MOCK_HOME + '（hello.txt / notes.md / pic.bin / sub/）')
console.log('  Ctrl+C 结束')

const stop = () => {
  try {
    server.close()
  } catch {
    // ignore
  }
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
