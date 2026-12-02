// dsh-remote-ssh — CodeMirror 扩展兜底（无依赖，可在 Node 里单测）
//
// Compartment.of / reconfigure 只接受扩展，不收 null：null 会被 CodeMirror 当作扩展对象
// 去读 .extension，抛 “Cannot read properties of null (reading 'extension')”，
// 错误边界会把整个远程服务器面板渲染成失败页。
//
// 语法识别不出时（例如无扩展名的 Caddyfile、纯文本 notes）应退回空扩展，
// 让编辑器按纯文本打开，而不是把 null 传进去。

export function languageExtensionOrEmpty(extension) {
  return extension || []
}
