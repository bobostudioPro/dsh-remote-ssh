// dsh-remote-ssh — 远程文件编辑器 / 媒体预览
//
// props: { serverId, path, onClose, onToast }
// kind 自动判断：text → CodeMirror6 编辑（Ctrl+S 保存 + 冲突处理）
//              image/video/audio → 内联预览（mediaUrl）
//              其他 → 下载提示
import { useCallback, useEffect, useMemo, useRef, useState } from './react.js'
import { e, Fragment, Badge, Btn, Empty, Icon, IconBtn, Modal, Spinner, useConfirm, injectCss } from './ui.js'
import {
  rpc,
  errorText,
  report,
  mediaUrl,
  fmtBytes,
  fmtAbsTime,
  fileKind,
  fileExt,
  baseNameRemote
} from './api.js'
import { downloadEntries, emitToast } from './file-ops.js'
import { languageExtensionOrEmpty } from './lang-extension.js'
import { useAppearance, editorThemeName, MODES, MODE_LABELS } from './appearance.js'
import { EditorState, Compartment } from '@codemirror/state'
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  highlightSpecialChars
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
  defaultHighlightStyle,
  StreamLanguage
} from '@codemirror/language'
import { oneDark } from '@codemirror/theme-one-dark'
// 语言包（@codemirror/lang-*）：esbuild 会打进 bundle，按需映射后才有开销
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { html } from '@codemirror/lang-html'
import { css } from '@codemirror/lang-css'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { xml } from '@codemirror/lang-xml'
import { sql } from '@codemirror/lang-sql'
import { cpp } from '@codemirror/lang-cpp'
import { java } from '@codemirror/lang-java'
import { rust } from '@codemirror/lang-rust'
import { go } from '@codemirror/lang-go'
import { php } from '@codemirror/lang-php'
// 老式 StreamLanguage 模式（轻量，覆盖 lang-* 没有的语法）
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { yaml } from '@codemirror/legacy-modes/mode/yaml'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { powerShell } from '@codemirror/legacy-modes/mode/powershell'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { diff } from '@codemirror/legacy-modes/mode/diff'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { nginx } from '@codemirror/legacy-modes/mode/nginx'
import editorCss from './styles-editor.css'

injectCss('editor', editorCss)

const MAX_EDIT_BYTES = 5 * 1024 * 1024
// 大文件不加载语法解析器：行级增量解析在 1MB+ 文本上会明显拖慢滚动
const MAX_HIGHLIGHT_BYTES = 1024 * 1024

// ── 语言映射（纯函数，只在打开/切换文件时用）───────────────────────────────
//
// 只依赖文件名，不读内容、不抛异常：识别不了就退回纯文本（通用高亮）。
const LANG_BY_EXT = {
  js: 'jsx',
  mjs: 'jsx',
  cjs: 'jsx',
  jsx: 'jsx',
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  py: 'python',
  pyw: 'python',
  html: 'html',
  htm: 'html',
  vue: 'html',
  css: 'css',
  scss: 'css',
  less: 'css',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  csproj: 'xml',
  sql: 'sql',
  c: 'cpp',
  h: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  java: 'java',
  rs: 'rust',
  go: 'go',
  php: 'php',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ksh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  ini: 'properties',
  conf: 'properties',
  cfg: 'properties',
  properties: 'properties',
  gitconfig: 'properties',
  ps1: 'powershell',
  psm1: 'powershell',
  lua: 'lua',
  rb: 'ruby',
  diff: 'diff',
  patch: 'diff'
}

const LANG_SPECS = {
  jsx: { label: 'JavaScript', make: () => javascript({ jsx: true }) },
  ts: { label: 'TypeScript', make: () => javascript({ typescript: true }) },
  tsx: { label: 'TypeScript JSX', make: () => javascript({ typescript: true, jsx: true }) },
  python: { label: 'Python', make: () => python() },
  html: { label: 'HTML', make: () => html() },
  css: { label: 'CSS', make: () => css() },
  json: { label: 'JSON', make: () => json() },
  markdown: { label: 'Markdown', make: () => markdown() },
  xml: { label: 'XML', make: () => xml() },
  sql: { label: 'SQL', make: () => sql() },
  cpp: { label: 'C/C++', make: () => cpp() },
  java: { label: 'Java', make: () => java() },
  rust: { label: 'Rust', make: () => rust() },
  go: { label: 'Go', make: () => go() },
  php: { label: 'PHP', make: () => php() },
  shell: { label: 'Shell', make: () => StreamLanguage.define(shell) },
  yaml: { label: 'YAML', make: () => StreamLanguage.define(yaml) },
  toml: { label: 'TOML', make: () => StreamLanguage.define(toml) },
  dockerfile: { label: 'Dockerfile', make: () => StreamLanguage.define(dockerFile) },
  powershell: { label: 'PowerShell', make: () => StreamLanguage.define(powerShell) },
  properties: { label: 'Properties', make: () => StreamLanguage.define(properties) },
  diff: { label: 'Diff', make: () => StreamLanguage.define(diff) },
  lua: { label: 'Lua', make: () => StreamLanguage.define(lua) },
  ruby: { label: 'Ruby', make: () => StreamLanguage.define(ruby) },
  nginx: { label: 'Nginx', make: () => StreamLanguage.define(nginx) }
}

/** 语言扩展只构建一次：重复 new 解析器会拖慢打开速度，也白白占内存。 */
const langCache = new Map()

function cachedLanguage(key) {
  if (langCache.has(key)) return langCache.get(key)
  let extension = null
  try {
    const spec = LANG_SPECS[key]
    extension = spec ? spec.make() : null
  } catch (error) {
    report('editor', 'language build failed', { key, message: errorText(error) })
    extension = null
  }
  langCache.set(key, extension)
  return extension
}

/** 特殊文件名（没有扩展名或扩展名会误导的情况）。 */
function languageKeyForName(lower) {
  if (lower === 'dockerfile' || lower.indexOf('dockerfile.') === 0 || lower.indexOf('dockerfile-') === 0) return 'dockerfile'
  if (lower === 'makefile' || lower === 'cmakelists.txt' || lower === 'gemfile' || lower === 'rakefile') return null
  if (/^nginx.*\.conf$/.test(lower)) return 'nginx'
  if (lower === '.bashrc' || lower === '.zshrc' || lower === '.profile' || lower === '.bash_profile' || lower === '.bash_aliases' || lower === '.zprofile' || lower === '.zsh_profile') {
    return 'shell'
  }
  if (lower === '.env' || lower.indexOf('.env.') === 0) return 'shell'
  if (lower === '.gitconfig') return 'properties'
  return undefined
}

function languageKeyForPath(path) {
  try {
    const raw = String(path || '')
    if (!raw) return null
    const base = baseNameRemote(raw) || raw
    const lower = base.toLowerCase()
    const special = languageKeyForName(lower)
    if (special !== undefined) return special
    const dot = lower.lastIndexOf('.')
    if (dot < 0 || dot === lower.length - 1) return null
    const ext = lower.slice(dot + 1)
    const key = LANG_BY_EXT[ext]
    return key && LANG_SPECS[key] ? key : null
  } catch (error) {
    report('editor', 'language detect failed', { path: String(path || ''), message: errorText(error) })
    return null
  }
}

/** 语言扩展；识别不了返回 null（调用方退回纯文本，不报错）。 */
export function languageForPath(path) {
  const key = languageKeyForPath(path)
  return key ? cachedLanguage(key) : null
}

// Compartment 只接受扩展，不收 null：null 会被 CodeMirror 当作扩展对象去读 .extension，
// 直接抛 “Cannot read properties of null (reading 'extension')” 并让整个面板渲染失败。
// 识别不出语法（如无扩展名的 Caddyfile）时用空扩展，编辑器按纯文本打开。

/** 语言名（底栏展示用）；识别不了返回 null。 */
export function languageLabelForPath(path) {
  const key = languageKeyForPath(path)
  return key && LANG_SPECS[key] ? LANG_SPECS[key].label : null
}

// ── 主题探测（宿主暗色/亮色）─────────────────────────────────────────────
function parseColor(raw) {
  const value = String(raw || '').trim()
  if (!value) return null
  let match = /^#([0-9a-f]{3,8})$/i.exec(value)
  if (match) {
    const hex = match[1]
    if (hex.length === 3) {
      return [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16)]
    }
    if (hex.length >= 6) {
      return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]
    }
    return null
  }
  match = /^rgba?\(([^)]+)\)$/i.exec(value)
  if (match) {
    const parts = match[1].split(/[\s,/]+/).filter(Boolean).map((piece) => parseFloat(piece))
    if (parts.length >= 3) return [parts[0], parts[1], parts[2]]
  }
  return null
}

function luminance(rgb) {
  if (!rgb) return 1
  const channel = (value) => {
    const norm = Math.max(0, Math.min(255, value)) / 255
    return norm <= 0.03928 ? norm / 12.92 : Math.pow((norm + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
}

function detectDark() {
  try {
    const root = document.documentElement
    const computed = getComputedStyle(root)
    const tokens = [
      '--dsw-alias-bg-base',
      '--dsw-alias-bg-layer-1',
      '--lssh-bg',
      '--lssh-layer1',
      'background-color'
    ]
    for (const token of tokens) {
      const color = parseColor(computed.getPropertyValue(token))
      if (color) return luminance(color) < 0.35
    }
    if (root.classList.contains('dark') || (document.body && document.body.classList.contains('dark'))) return true
  } catch (error) {
    /* 探测失败按亮色处理 */
  }
  return false
}

// ── CodeMirror 主题（沿用宿主 token）──────────────────────────────────────
const cmTheme = EditorView.theme({
  '&': { height: '100%', fontSize: '13px', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--lssh-mono)', lineHeight: '1.55' },
  '.cm-content': { padding: '6px 0', caretColor: 'var(--lssh-text)' },
  '.cm-gutters': {
    backgroundColor: 'var(--lssh-layer1)',
    color: 'var(--lssh-text-2)',
    border: 'none',
    borderRight: '1px solid var(--lssh-line)'
  },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--lssh-brand) 8%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--lssh-layer2)', color: 'var(--lssh-text)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--lssh-brand) 28%, transparent) !important'
  },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--lssh-text)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--lssh-layer2)', border: 'none', color: 'var(--lssh-text-2)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--lssh-brand) 22%, transparent)',
    outline: '1px solid var(--lssh-brand)'
  }
})

const fallbackHighlight = syntaxHighlighting(defaultHighlightStyle, { fallback: true })

// oneDark 自带底色 #282c34；浅色走默认高亮 + 白底。
// 深色时同时把宿主 --lssh-* 变量在编辑器子树内改写，否则「宿主是浅色主题 + 编辑器选深色」
// 会出现浅色 gutter / 浅色状态条压在深色底上的低对比问题（styles.css / styles-editor.css 都读这些变量）。
const EDITOR_SURFACE = {
  dark: {
    background: '#282c34',
    color: '#c8cedb',
    vars: {
      '--lssh-bg': '#282c34',
      '--lssh-layer1': '#21252b',
      '--lssh-layer2': '#2c313a',
      '--lssh-line': '#3b4048',
      '--lssh-line-strong': '#4b525c',
      '--lssh-text': '#c8cedb',
      '--lssh-text-2': '#8b93a3'
    }
  },
  light: { background: '#ffffff', color: undefined, vars: {} }
}

function themeExtension(dark) {
  // 未知语言时 defaultHighlightStyle 作为 fallback 仍然着色（注释/字符串/数字…）
  return dark ? [oneDark, fallbackHighlight, cmTheme] : [fallbackHighlight, cmTheme]
}

// Ctrl+S 由面板根节点的 onKeyDown 统一处理（避免 CM keymap 与 React 各触发一次）
function editorExtensions() {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    foldGutter(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, indentWithTab])
  ]
}

function initialDocState(extra) {
  return {
    phase: 'loading',
    error: null,
    code: null,
    content: '',
    revision: null,
    size: 0,
    mtime: null,
    truncated: false,
    tooLarge: false,
    ...extra
  }
}

export function EditorPane(props) {
  const settings = props || {}
  const serverId = settings.serverId || ''
  const path = settings.path || ''
  const onClose = settings.onClose

  const toastRef = useRef(settings.onToast)
  toastRef.current = settings.onToast
  const notify = useCallback((level, message) => emitToast(toastRef.current, level, message), [])

  const name = useMemo(() => baseNameRemote(path) || path || '未命名', [path])
  const kind = useMemo(() => {
    const base = fileKind({ name, path, type: 'file' })
    if (base !== 'binary' && base !== 'archive') return base
    // api.fileKind 没覆盖到的纯文本（.ps1/.psm1/.mts/.cts/.json5/.mdx/.plist/.csproj/.pyw/.ksh 等）
    // 也进编辑器：只要语言映射认得出，就按文本打开
    return languageForPath(path) ? 'text' : base
  }, [name, path])
  const ext = useMemo(() => fileExt(name), [name])

  const [doc, setDoc] = useState(() => initialDocState())
  const [mediaMeta, setMediaMeta] = useState({ loading: false, error: null, size: 0, mtime: null })
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState(null)
  const [lastSaved, setLastSaved] = useState(null)
  // 配色与终端共用同一份设置（默认深色，跟随模式看宿主）
  const [mode, cycleModeAppearance] = useAppearance()
  const [hostDark, setHostDark] = useState(detectDark)
  const dark = mode === 'follow' ? hostDark : editorThemeName(mode) === 'dark'
  const [stats, setStats] = useState({ lines: 0, chars: 0, cursor: '1:1' })
  const [loadToken, setLoadToken] = useState(0)
  const [previewToken, setPreviewToken] = useState(0)
  const [confirm, confirmNode] = useConfirm()

  // >1MB 关闭语法解析（>5MB 已被 files/too-large 拦在加载阶段）
  const highlightOff = doc.size > MAX_HIGHLIGHT_BYTES || doc.content.length > MAX_HIGHLIGHT_BYTES
  const languageLabel = useMemo(() => languageLabelForPath(path), [path])

  const viewRef = useRef(null)
  const hostRef = useRef(null)
  const themeRef = useRef(null)
  const langRef = useRef(null)
  const savedContentRef = useRef('')
  const revisionRef = useRef(null)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const saveRef = useRef(null)

  // 换文件 → 重置
  useEffect(() => {
    setDoc(initialDocState())
    setDirty(false)
    setLastSaved(null)
    setConflict(null)
    setStats({ lines: 0, chars: 0, cursor: '1:1' })
    savedContentRef.current = ''
    revisionRef.current = null
    report('editor', 'pane reset', { serverId: serverId || null, path: path || null, kind })
  }, [serverId, path, kind])

  // 文本加载
  useEffect(() => {
    if (kind !== 'text') return undefined
    if (!serverId || !path) {
      setDoc(initialDocState({ phase: 'error', error: '缺少 serverId 或 path' }))
      return undefined
    }
    let alive = true
    const controller = new AbortController()
    setDoc(initialDocState())
    const load = async () => {
      try {
        const res = await rpc('files.readText', { serverId, path, maxBytes: MAX_EDIT_BYTES }, { signal: controller.signal })
        if (!alive) return
        const content = typeof res.content === 'string' ? res.content : ''
        savedContentRef.current = content
        revisionRef.current = res.revision || null
        setDoc(
          initialDocState({
            phase: 'ready',
            content,
            revision: res.revision || null,
            size: Number(res.size) || 0,
            mtime: res.mtime || null,
            truncated: !!res.truncated
          })
        )
        setDirty(false)
        report('editor', 'readText ok', {
          serverId,
          path,
          size: res.size,
          revision: res.revision,
          truncated: !!res.truncated,
          encoding: res.encoding
        })
        if (res.truncated) notify('warn', '文件较大，已截断显示；保存会覆盖整个远程文件，请谨慎')
      } catch (error) {
        if (!alive) return
        if (error && error.code === 'ABORTED') return
        const code = error && error.code
        const tooLarge = code === 'fs/too-large'
        report('editor', 'readText failed', { serverId, path, code, message: errorText(error) })
        setDoc(initialDocState({ phase: 'error', error: errorText(error), code, tooLarge }))
      }
    }
    load()
    return () => {
      alive = false
      controller.abort()
    }
  }, [serverId, path, kind, loadToken, notify])

  // 媒体 / 二进制：stat 拿体积与时间
  useEffect(() => {
    if (kind === 'text') return undefined
    if (!serverId || !path) {
      setMediaMeta({ loading: false, error: '缺少 serverId 或 path', size: 0, mtime: null })
      return undefined
    }
    let alive = true
    setMediaMeta({ loading: true, error: null, size: 0, mtime: null })
    rpc('files.stat', { serverId, path })
      .then((res) => {
        if (!alive) return
        const entry = (res && res.entry) || res || {}
        setMediaMeta({ loading: false, error: null, size: Number(entry.size) || 0, mtime: entry.mtime || null })
      })
      .catch((error) => {
        if (!alive) return
        report('editor', 'stat failed', { serverId, path, code: error && error.code, message: errorText(error) })
        setMediaMeta({ loading: false, error: errorText(error), size: 0, mtime: null })
      })
    return () => {
      alive = false
    }
  }, [serverId, path, kind, loadToken])

  // 宿主主题跟随（只有「跟随应用」模式用得到）
  useEffect(() => {
    const update = () => setHostDark(detectDark())
    update()
    let observer = null
    try {
      observer = new MutationObserver(update)
      const options = { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-dsw-theme'] }
      observer.observe(document.documentElement, options)
      if (document.body) observer.observe(document.body, options)
    } catch (error) {
      report('editor', 'theme observer failed', { message: errorText(error) })
    }
    return () => {
      if (observer) observer.disconnect()
    }
  }, [])

  // 挂载 CodeMirror
  useEffect(() => {
    if (kind !== 'text' || doc.phase !== 'ready') return undefined
    const host = hostRef.current
    if (!host) return undefined
    const themeCompartment = new Compartment()
    themeRef.current = themeCompartment
    const languageCompartment = new Compartment()
    langRef.current = languageCompartment
    const languageExtension = highlightOff ? null : languageForPath(path)
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: doc.content,
        extensions: [
          ...editorExtensions(),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged && !update.selectionSet) return
            const state = update.state
            const head = state.selection.main.head
            const line = state.doc.lineAt(head)
            setStats({
              lines: state.doc.lines,
              chars: state.doc.length,
              cursor: line.number + ':' + (head - line.from + 1)
            })
            if (update.docChanged) setDirty(state.doc.toString() !== savedContentRef.current)
          }),
          languageCompartment.of(languageExtensionOrEmpty(languageExtension)),
          themeCompartment.of(themeExtension(dark))
        ]
      })
    })
    viewRef.current = view
    try {
      view.focus()
      view.dispatch({ selection: { anchor: 0 } })
    } catch (error) {
      /* ignore */
    }
    report('editor', 'codemirror ready', {
      path,
      bytes: doc.content.length,
      language: highlightOff ? 'off(too-large)' : languageLabel || 'plain',
      theme: dark ? 'dark' : 'light'
    })
    return () => {
      themeRef.current = null
      langRef.current = null
      viewRef.current = null
      try {
        view.destroy()
      } catch (error) {
        /* ignore */
      }
    }
    // dark 通过 Compartment 单独重配，避免重建丢失撤销历史
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, doc.phase, doc.content])

  // 主题变化 → reconfigure（不重建 view，撤销历史与滚动位置都保留）
  useEffect(() => {
    const view = viewRef.current
    const compartment = themeRef.current
    if (!view || !compartment) return
    try {
      view.dispatch({ effects: compartment.reconfigure(themeExtension(dark)) })
    } catch (error) {
      report('editor', 'theme reconfigure failed', { message: errorText(error) })
    }
  }, [dark])

  // 语言变化（同一 view 内换了 path / 大文件开关）→ reconfigure
  useEffect(() => {
    const view = viewRef.current
    const compartment = langRef.current
    if (!view || !compartment) return
    try {
      view.dispatch({ effects: compartment.reconfigure(languageExtensionOrEmpty(highlightOff ? null : languageForPath(path))) })
      report('editor', 'language reconfigured', { path, language: highlightOff ? 'off(too-large)' : languageLabel || 'plain' })
    } catch (error) {
      report('editor', 'language reconfigure failed', { path, message: errorText(error) })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, highlightOff, languageLabel])

  const reload = useCallback(
    async (options) => {
      const opts = options || {}
      if (!opts.skipConfirm && dirtyRef.current) {
        const ok = await confirm({
          title: '重新载入会丢失本地修改',
          message: '当前文件有未保存的修改，重新载入后这些修改会丢失。确定继续吗？',
          danger: true,
          confirmText: '丢弃并重新载入',
          cancelText: '取消'
        })
        if (!ok) return
      }
      setDirty(false)
      setLoadToken((token) => token + 1)
      setPreviewToken((token) => token + 1)
      report('editor', 'reload requested', { path })
    },
    [confirm, path]
  )

  const save = useCallback(
    async (options) => {
      const opts = options || {}
      const view = viewRef.current
      if (kind !== 'text') return
      if (!view) {
        notify('warn', '编辑器尚未就绪')
        return
      }
      if (!serverId || !path) {
        notify('error', '缺少 serverId 或 path，无法保存')
        return
      }
      const content = view.state.doc.toString()
      if (!opts.force && content === savedContentRef.current) {
        notify('info', '没有需要保存的修改')
        return
      }
      setSaving(true)
      try {
        const res = await rpc('files.writeText', {
          serverId,
          path,
          content,
          revision: revisionRef.current,
          force: !!opts.force
        })
        revisionRef.current = res && res.revision ? res.revision : revisionRef.current
        savedContentRef.current = content
        setDirty(view.state.doc.toString() !== content)
        setLastSaved({ at: Date.now(), size: res && res.size })
        setDoc((prev) => ({
          ...prev,
          phase: 'ready',
          error: null,
          revision: revisionRef.current,
          size: Number(res && res.size) || prev.size,
          mtime: (res && res.mtime) || prev.mtime,
          truncated: false
        }))
        setConflict(null)
        notify('success', '已保存 ' + name)
        report('editor', 'writeText ok', {
          serverId,
          path,
          size: res && res.size,
          revision: res && res.revision,
          forced: !!opts.force
        })
      } catch (error) {
        const code = error && error.code
        report('editor', 'writeText failed', { serverId, path, code, message: errorText(error) })
        if (code === 'fs/conflict') {
          setConflict({
            current: (error.details && error.details.current) || null,
            message: errorText(error)
          })
          notify('warn', '文件已被远程修改，请选择处理方式')
        } else if (code === 'fs/too-large') {
          notify('error', '文件超出宿主限制，无法保存：' + errorText(error))
        } else {
          notify('error', '保存失败：' + errorText(error))
        }
      } finally {
        setSaving(false)
      }
    },
    [kind, serverId, path, name, notify]
  )
  saveRef.current = save

  const requestClose = useCallback(async () => {
    if (dirtyRef.current) {
      const ok = await confirm({
        title: '关闭前先保存？',
        message: '“' + name + '” 有未保存的修改，关闭后修改会丢失。',
        danger: true,
        confirmText: '放弃修改并关闭',
        cancelText: '继续编辑'
      })
      if (!ok) return
    }
    if (onClose) {
      try {
        onClose()
      } catch (error) {
        report('editor', 'onClose threw', { message: errorText(error) })
      }
    } else {
      notify('info', '当前外壳没有提供关闭回调')
    }
  }, [confirm, name, onClose, notify])

  // 顶栏配色控件：深色 → 浅色 → 跟随应用（与终端底部控件共用同一份设置）
  const cycleTheme = () => {
    try {
      const index = MODES.indexOf(mode)
      const next = MODES[(index + 1 + MODES.length) % MODES.length]
      cycleModeAppearance(next)
      report('editor', 'appearance cycled', { from: mode, to: next })
    } catch (error) {
      report('editor', 'appearance cycle failed', { message: errorText(error) })
    }
  }
  const surface = dark ? EDITOR_SURFACE.dark : EDITOR_SURFACE.light
  const surfaceStyle = { background: surface.background, color: surface.color, ...surface.vars }
  const surfaceBodyStyle = { background: surface.background }

  const onKeyDown = (event) => {
    if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
      event.preventDefault()
      if (kind === 'text' && doc.phase === 'ready') save()
    }
  }

  const download = useCallback(() => {
    downloadEntries({ serverId, entries: [{ path, name, type: 'file' }], onToast: toastRef.current, confirm }).catch((error) => {
      notify('error', '下载失败：' + errorText(error))
      report('editor', 'download fallback failed', { path, message: errorText(error) })
    })
  }, [serverId, path, name, confirm, notify])

  // ── 渲染 ─────────────────────────────────────────────────────────────────
  const mediaBody = (() => {
    if (mediaMeta.loading) {
      return e('div', { className: 'lssh-media-empty' }, e(Spinner, { size: 18 }), e('span', null, '加载中…'))
    }
    if (kind === 'image') {
      return e(
        'div',
        { className: 'lssh-media' },
        e('img', {
          key: previewToken,
          className: 'lssh-media-image',
          src: mediaUrl({ serverId, path, revision: previewToken || undefined }),
          alt: name,
          draggable: false,
          onError: () => notify('error', '图片加载失败（宿主可能无法读取该文件）'),
          onClick: () => setPreviewToken((token) => token + 1)
        })
      )
    }
    if (kind === 'video') {
      return e(
        'div',
        { className: 'lssh-media' },
        e('video', {
          key: previewToken,
          className: 'lssh-media-video',
          src: mediaUrl({ serverId, path, revision: previewToken || undefined }),
          controls: true,
          preload: 'metadata',
          onError: () => notify('error', '视频加载失败')
        })
      )
    }
    if (kind === 'audio') {
      return e(
        'div',
        { className: 'lssh-media is-audio' },
        e(Icon, { name: 'audio', size: 42 }),
        e('div', { className: 'lssh-media-name' }, name),
        e('audio', {
          key: previewToken,
          className: 'lssh-media-audio',
          src: mediaUrl({ serverId, path, revision: previewToken || undefined }),
          controls: true,
          preload: 'metadata',
          onError: () => notify('error', '音频加载失败')
        })
      )
    }
    return null
  })()

  const body = (() => {
    if (kind === 'text') {
      if (doc.phase === 'loading') {
        return e('div', { className: 'lssh-media-empty' }, e(Spinner, { size: 18 }), e('span', null, '读取 ' + name + '…'))
      }
      if (doc.phase === 'error') {
        return e(
          'div',
          { className: 'lssh-media-empty' },
          e(Empty, {
            icon: 'alert',
            title: doc.tooLarge ? '文件过大，无法在线编辑' : '无法读取文件',
            hint: doc.error || '',
            children: e(
              'div',
              { className: 'lssh-editor-empty-actions' },
              e(Btn, { size: 'sm', variant: 'primary', icon: 'download', onClick: download }, '下载到本地'),
              e(Btn, { size: 'sm', variant: 'ghost', icon: 'refresh', onClick: reload }, '重试')
            )
          })
        )
      }
      return e('div', { className: 'lssh-editor-host', ref: hostRef })
    }
    if (kind === 'image' || kind === 'video' || kind === 'audio') {
      if (mediaMeta.error) {
        return e(
          'div',
          { className: 'lssh-media-empty' },
          e(Empty, {
            icon: 'alert',
            title: '无法预览',
            hint: mediaMeta.error,
            children: e('div', { className: 'lssh-editor-empty-actions' }, e(Btn, { size: 'sm', variant: 'primary', icon: 'download', onClick: download }, '下载到本地'))
          })
        )
      }
      return mediaBody
    }
    return e(
      'div',
      { className: 'lssh-media-empty' },
      e(Empty, {
        icon: 'file',
        title: '该类型不支持在线预览',
        hint:
          (ext ? '.' + ext + ' 文件' : '二进制文件') +
          (mediaMeta.size ? ' · ' + fmtBytes(mediaMeta.size) : '') +
          '，可以下载到本地打开。',
        children: e(
          'div',
          { className: 'lssh-editor-empty-actions' },
          e(Btn, { size: 'sm', variant: 'primary', icon: 'download', onClick: download }, '下载到本地')
        )
      })
    )
  })()

  const statusBadge = (() => {
    if (kind !== 'text') return null
    if (saving) return e(Badge, { tone: 'neutral', icon: 'clock' }, '保存中…')
    if (dirty) return e(Badge, { tone: 'warn', icon: 'edit' }, '未保存')
    if (lastSaved) return e(Badge, { tone: 'success', icon: 'check' }, '已保存')
    return e(Badge, { tone: 'neutral', icon: 'check' }, '已同步')
  })()

  return e(
    'div',
    { className: 'lssh-editor', onKeyDown, style: surfaceStyle },
    e(
      'div',
      { className: 'lssh-editor-bar' },
      e(Icon, { name: kind === 'text' ? 'file' : kind === 'image' ? 'image' : kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'file', size: 15 }),
      e('span', { className: 'lssh-editor-name', title: name }, name),
      kind === 'text' && dirty ? e('span', { className: 'lssh-editor-dot', title: '有未保存修改' }) : null,
      e('span', { className: 'lssh-editor-path', title: path }, path),
      e('span', { className: 'lssh-editor-spacer' }),
      e(
        Btn,
        {
          size: 'sm',
          variant: 'ghost',
          icon: 'eye',
          title: '切换配色：深色 → 浅色 → 跟随应用（与终端同步）',
          onClick: cycleTheme
        },
        '主题：' + (MODE_LABELS[mode] || MODE_LABELS.dark)
      ),
      statusBadge,
      kind === 'text' && doc.phase === 'ready'
        ? e(Btn, {
            size: 'sm',
            variant: 'primary',
            icon: 'save',
            disabled: !dirty || saving,
            title: '保存 (Ctrl+S)',
            onClick: () => save()
          }, '保存')
        : null,
      kind === 'text'
        ? e(IconBtn, { icon: 'refresh', title: '重新载入', onClick: reload })
        : e(IconBtn, { icon: 'download', title: '下载到本地', onClick: download }),
      onClose ? e(IconBtn, { icon: 'close', title: '关闭', onClick: requestClose }) : null
    ),
    e('div', { className: 'lssh-editor-body', style: surfaceBodyStyle }, body),
    kind === 'text'
      ? e(
          'div',
          { className: 'lssh-editor-foot' },
          e('span', null, stats.lines + ' 行'),
          e('span', null, stats.chars + ' 字符'),
          e('span', null, '光标 ' + stats.cursor),
          doc.phase === 'ready'
            ? e('span', { title: '语法高亮' }, highlightOff ? '纯文本' : languageLabel || '纯文本')
            : null,
          doc.phase === 'ready' && highlightOff
            ? e('span', { className: 'lssh-editor-warn' }, '文件较大，已关闭语法高亮以保持流畅')
            : null,
          doc.truncated ? e('span', { className: 'lssh-editor-warn' }, '已截断显示') : null,
          e('span', { className: 'lssh-editor-spacer' }),
          doc.size ? e('span', null, fmtBytes(doc.size)) : null,
          doc.mtime ? e('span', { title: fmtAbsTime(doc.mtime) }, '修改 ' + fmtAbsTime(doc.mtime)) : null,
          doc.revision ? e('span', { className: 'lssh-editor-rev', title: 'revision' }, 'rev ' + String(doc.revision)) : null,
          e('span', null, 'UTF-8')
        )
      : e(
          'div',
          { className: 'lssh-editor-foot' },
          e('span', null, kind === 'image' ? '图片预览' : kind === 'video' ? '视频预览' : kind === 'audio' ? '音频预览' : '二进制文件'),
          mediaMeta.size ? e('span', null, fmtBytes(mediaMeta.size)) : null,
          mediaMeta.mtime ? e('span', null, '修改 ' + fmtAbsTime(mediaMeta.mtime)) : null,
          e('span', { className: 'lssh-editor-spacer' }),
          e('span', { className: 'lssh-editor-path', title: path }, path)
        ),
    conflict
      ? e(
          Modal,
          {
            title: '文件已冲突',
            subtitle: '远程文件在你编辑期间被修改过',
            width: 520,
            onClose: () => setConflict(null),
            footer: e(
              Fragment,
              null,
              e(Btn, { variant: 'ghost', onClick: () => setConflict(null) }, '取消'),
              e(
                Btn,
                {
                  variant: 'soft',
                  icon: 'refresh',
                  onClick: () => {
                    setConflict(null)
                    reload({ skipConfirm: true })
                  }
                },
                '重新载入'
              ),
              e(
                Btn,
                {
                  variant: 'danger',
                  icon: 'alert',
                  onClick: () => {
                    setConflict(null)
                    save({ force: true })
                  }
                },
                '强制覆盖'
              )
            )
          },
          e(
            'div',
            { className: 'lssh-editor-conflict' },
            e('p', null, conflict.message || '写入时 revision 与宿主持有的版本不一致。'),
            conflict.current && conflict.current.revision
              ? e('p', { className: 'lssh-editor-conflict-meta' }, '宿主当前 revision：' + String(conflict.current.revision))
              : null,
            e('p', { className: 'lssh-editor-conflict-hint' }, '重新载入 = 放弃本地修改；强制覆盖 = 用当前编辑器内容覆盖远程文件。')
          )
        )
      : null,
    confirmNode
  )
}

export default EditorPane
