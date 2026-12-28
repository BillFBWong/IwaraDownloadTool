import { Test, TestGroup } from '../framework.ts'
import { setFetchMock } from '../setup.ts'
import { setNativeRequestMatcher, unlimitedFetch } from '../../src/core/extension.ts'

const group = new TestGroup('请求通道', '站点域名匹配与 GM 通道')
const pageCalls: { context: unknown; input: RequestInfo | URL; init?: RequestInit }[] = []
const gmCalls: Tampermonkey.Request[] = []
let originalGM: typeof GM_xmlhttpRequest | undefined
let isSiteRequest: (url: URL) => boolean

group.beforeAll(async () => {
    const hostname = unsafeWindow.location.hostname
    const manager = GM_info.scriptHandler
    unsafeWindow.location.hostname = 'www.iwara.ai'
    ;(GM_info as { scriptHandler: string }).scriptHandler = 'Tampermonkey'
    try {
        ;({ isSiteRequest } = await import('../../src/context/site.ts'))
    } finally {
        unsafeWindow.location.hostname = hostname
        ;(GM_info as { scriptHandler: string }).scriptHandler = manager
    }
})

group.beforeEach(() => {
    setNativeRequestMatcher(isSiteRequest)
    pageCalls.length = 0
    gmCalls.length = 0
    originalGM = (globalThis as any).GM_xmlhttpRequest
    setFetchMock(async function (this: unknown, input, init) {
        pageCalls.push({ context: this, input, init })
        return new Response('{}')
    })
    ;(globalThis as any).GM_xmlhttpRequest = (request: Tampermonkey.Request) => {
        gmCalls.push(request)
        const response = { status: 200, statusText: 'OK', responseText: '{}' } as Tampermonkey.Response<object>
        queueMicrotask(() => request.onload?.call(response, response))
        return { abort() {} }
    }
})

group.afterEach(() => {
    setNativeRequestMatcher((url) => url.hostname === unsafeWindow.location.hostname)
    setFetchMock()
    if (originalGM === undefined) delete (globalThis as any).GM_xmlhttpRequest
    else (globalThis as any).GM_xmlhttpRequest = originalGM
})

group.add(new Test('配置的站点域名及子域使用原生 fetch，并覆盖跨站点域的 API', 'async', async function () {
    const init: RequestInit = { headers: { Authorization: 'Bearer access', 'X-Version': 'signature' }, credentials: 'include', method: 'POST', body: 'payload' }
    for (const hostname of ['iwara.tv', 'www.iwara.tv', 'api.iwara.tv', 'filesq.iwara.tv', 'iwara.ai', 'api.iwara.ai']) {
        const input = new URL(`https://${hostname}/test`)
        await unlimitedFetch(input, init)
        const call = pageCalls[pageCalls.length - 1]
        this.assertEqual(call.context, unsafeWindow)
        this.assertEqual(call.input, input)
        this.assertEqual(call.init, init)
    }
    this.assertEqual(pageCalls.length, 6)
    this.assertEqual(gmCalls.length, 0)
}))

group.add(new Test('相似域名和外部服务使用 GM，并原样传递请求', 'async', async function () {
    const body = JSON.stringify({ method: 'aria2.addUri', params: ['token:test', ['https://cdn.example/video.mp4']] })
    const headers = { 'Content-Type': 'application/json' }
    for (const url of ['https://notiwara.tv/test', 'https://iwara.tv.example.org/test', 'https://iwara.ai.example.org/test', 'http://127.0.0.1:6800/jsonrpc']) {
        await unlimitedFetch(url, { method: 'POST', headers, body })
    }
    this.assertEqual(pageCalls.length, 0)
    this.assertEqual(gmCalls.length, 4)
    for (const call of gmCalls) {
        this.assertEqual(call.method, 'POST')
        this.assertEqual(call.headers, headers)
        this.assertEqual(call.data, body)
    }
}))

group.add(new Test('force 可以覆盖站点规则，强制使用 GM', 'async', async function () {
    await unlimitedFetch('https://api.iwara.tv/test', {}, { force: true })
    this.assertEqual(pageCalls.length, 0)
    this.assertEqual(gmCalls.length, 1)
}))

group.add(new Test('原生请求失败直接返回错误，不切换通道或重发', 'async', async function () {
    const failure = new TypeError('Network error')
    let calls = 0
    setFetchMock(async () => { calls++; throw failure })
    for (const method of ['GET', 'POST']) {
        let caught: unknown
        try {
            await unlimitedFetch('https://api.iwara.tv/test', { method })
        } catch (error) {
            caught = error
        }
        this.assertEqual(caught, failure)
    }
    this.assertEqual(calls, 2)
    this.assertEqual(gmCalls.length, 0)
}))

group.add(new Test('原生请求收到 522 HTML 时保留状态与正文，不切换 GM', 'async', async function () {
    const html = '<!DOCTYPE html><title>522 - Webservice currently unavailable</title>'
    setFetchMock(async () => new Response(html, { status: 522, headers: { 'Content-Type': 'text/html' } }))
    const response = await unlimitedFetch('https://api.iwara.tv/video/test')
    this.assertEqual(response.status, 522)
    this.assertEqual(await response.text(), html)
    this.assertEqual(gmCalls.length, 0)
}))

group.add(new Test('模拟 GM 返回 522、原生返回成功：站点请求默认选择原生通道', 'async', async function () {
    const input = 'https://api.iwara.tv/video/test'
    const init = { method: 'GET', headers: { Authorization: 'Bearer access' } }
    ;(globalThis as any).GM_xmlhttpRequest = (request: Tampermonkey.Request) => {
        gmCalls.push(request)
        const response = {
            status: 522,
            statusText: 'Webservice currently unavailable',
            responseText: '<!DOCTYPE html><title>522</title>'
        } as Tampermonkey.Response<object>
        queueMicrotask(() => request.onload?.call(response, response))
        return { abort() {} }
    }
    const forcedGM = await unlimitedFetch(input, init, { force: true })
    this.assertEqual(forcedGM.status, 522)
    this.assertTrue((await forcedGM.text()).startsWith('<!DOCTYPE html>'))
    this.assertEqual(pageCalls.length, 0)

    const response = await unlimitedFetch(input, init)
    this.assertEqual(response.status, 200)
    this.assertEqual(await response.text(), '{}')
    this.assertEqual(pageCalls.length, 1)
    this.assertEqual(pageCalls[0].context, unsafeWindow)
    this.assertEqual(new Headers(pageCalls[0].init?.headers).get('Authorization'), 'Bearer access')
    this.assertEqual(gmCalls.length, 1)
}))

for (const statuses of [[200], [403], [404], [522, 200], [522, 522, 200], [522, 522, 522]]) {
    group.add(new Test(`重试 ${statuses.join(' → ')}：仅全部失败调用一次 onFail`, 'async', async function () {
        let calls = 0
        let retries = 0
        const failures: number[] = []
        setFetchMock(async () => {
            const status = statuses[calls++]
            if (status === undefined) throw new Error('请求次数超过预设响应数量')
            return new Response(status === 522 ? '<!DOCTYPE html><title>522</title>' : '{}', { status })
        })
        const response = await unlimitedFetch('https://api.iwara.tv/video/test', {}, {
            retry: true,
            maxRetries: statuses[0] === 200 ? 1 : 3,
            retryDelay: 0,
            onRetry: () => { retries++ },
            onFail: (result) => { failures.push(result.status) }
        })
        this.assertEqual(response.status, statuses[statuses.length - 1])
        this.assertEqual(calls, statuses.length)
        this.assertEqual(retries, statuses.length - 1)
        this.assertEqual(JSON.stringify(failures), statuses.includes(200) ? '[]' : JSON.stringify(statuses.slice(-1)), '成功响应不应触发 onFail；全部失败应只回调一次')
        this.assertEqual(gmCalls.length, 0)
    }))
}
