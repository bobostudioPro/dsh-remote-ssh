// dsh-remote-ssh — React 入口
//
// 打包产物是 CJS，整段代码位于 ModuleLoader factory 函数体内，
// 因此这里的 `require` 就是 loader 注入的 require；esbuild 把 'react' 标记为
// external，只保留 require('react') 原样调用（见 scripts/build.mjs）。
const React = require('react')

export default React
export const createElement = React.createElement
export const Fragment = React.Fragment
export const useState = React.useState
export const useEffect = React.useEffect
export const useLayoutEffect = React.useLayoutEffect
export const useRef = React.useRef
export const useMemo = React.useMemo
export const useCallback = React.useCallback
export const useContext = React.useContext
export const createContext = React.createContext
export const memo = React.memo
