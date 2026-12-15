import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
// eslint-disable-next-line test/no-import-node-test
import test from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')

const source = readFileSync(new URL('../src/api/index.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})

/**
 * 只加载 api/index.ts 里的纯函数 getApiErrorMessage。
 * 该文件顶层会创建 axios 实例与 Pinia store，所以这里用桩模块替换依赖，
 * 避免把整个前端运行时拖进单元测试。
 */
function loadGetApiErrorMessage() {
  const axiosStub = {
    create: () => ({ interceptors: { request: { use() {} }, response: { use() {} } }, get() {}, post() {}, delete() {} }),
    isCancel: () => false,
    CanceledError: class extends Error {},
  }
  const stub = {
    // typescript 默认按 commonjs 转译 default import 成 .default，这里两侧都提供。
    'axios': { __esModule: true, default: axiosStub, ...axiosStub },
    '@/stores/toast': { useToastStore: () => ({ error() {}, warning() {} }) },
    '@/stores/app-update': { useAppUpdateStore: () => ({ notifyBackendUnavailable() {}, notifyBackendReachable() {} }) },
    '@/utils/panel-update': { isTransientNetworkError: () => false },
    '@vueuse/core': {
      StorageSerializers: { object: {} },
      useStorage: (_key, initial) => ({ value: initial }),
    },
    'vue': { ref: value => ({ value }) },
  }
  const exports = {}
  const module = { exports }
  // eslint-disable-next-line no-new-func
  new Function('require', 'module', 'exports', 'window', outputText)(name => {
    if (name in stub)
      return stub[name]
    throw new Error(`unexpected import in api/index.ts: ${name}`)
  }, module, exports, { location: { pathname: '/settings' } })
  return exports.getApiErrorMessage
}

const getApiErrorMessage = loadGetApiErrorMessage()

function httpError(status, data, message = `Request failed with status code ${status}`) {
  return { response: { status, data }, message }
}

test('409 diagnostics from the backend reach the user instead of a generic banner', () => {
  // 这条就是用户实际遇到的场景：删除卡住的账号时报 409，界面上只看到「请求失败，请联系管理员」。
  const message = getApiErrorMessage(
    httpError(409, { ok: false, error: '账号正在删除，禁止修改' }),
  )
  assert.equal(message, '账号正在删除，禁止修改')
  assert.notEqual(message, '请求失败，请联系管理员')
})

test('4xx diagnostics keep their own wording for common account operations', () => {
  assert.equal(
    getApiErrorMessage(httpError(409, { error: '账号状态已变化或正在刷新 Code，已跳过清理' })),
    '账号状态已变化或正在刷新 Code，已跳过清理',
  )
  assert.equal(
    getApiErrorMessage(httpError(400, { error: '请填写 Code' })),
    '请填写 Code',
  )
  assert.equal(
    getApiErrorMessage(httpError(404, { error: '账号不存在' })),
    '账号不存在',
  )
})

test('errorMessage and message fields are used when error is absent', () => {
  assert.equal(getApiErrorMessage(httpError(409, { errorMessage: '账号正在停止，操作已拒绝' })), '账号正在停止，操作已拒绝')
  assert.equal(getApiErrorMessage(httpError(409, { message: '账号进程停止超时，删除已中止' })), '账号进程停止超时，删除已中止')
})

test('unknown or empty 4xx bodies still resolve to a readable message', () => {
  // 后端没有 error 字段时，raw 会退化成 axios 英文原文，必须转成带状态码的中文说明
  assert.equal(getApiErrorMessage(httpError(409, {}), '请求失败，请联系管理员'), '服务器处理失败（409），请稍后重试')
  // 后端给了空白 error 时 raw 被 trim 成空串，退回调用方文案，同样是可读中文
  assert.equal(getApiErrorMessage(httpError(409, { error: '   ' }), '请求失败，请联系管理员'), '请求失败，请联系管理员')
  assert.equal(getApiErrorMessage({ response: { status: 409, data: {} }, message: '' }, '请求失败，请联系管理员'), '请求失败，请联系管理员')
})

test('axios english boilerplate never leaks into the chinese UI', () => {
  // 后端没给 error 字段时，raw 会退化成 axios 的英文原文，必须转成稳定中文。
  assert.equal(
    getApiErrorMessage(httpError(409, null)),
    '服务器处理失败（409），请稍后重试',
  )
  const message = getApiErrorMessage(httpError(500, null))
  assert.match(message, /服务器处理失败（500）/)
  assert.doesNotMatch(message, /Request failed with status code/i)
})

test('network failures use the network wording, not a status code', () => {
  assert.equal(
    getApiErrorMessage({ request: {}, message: 'Network Error' }),
    '网络错误，无法连接到服务器，请检查服务状态后重试',
  )
})
