import { Test, TestGroup } from '../framework.ts'
import { setFetchMock } from '../setup.ts'
import { setNativeRequestMatcher } from '../../src/core/extension.ts'
import { config } from '../../src/core/config.ts'
import { LS_KEY_ACCESS_TOKEN, LS_KEY_TOKEN } from '../../src/core/constants.ts'

const group = new TestGroup('Iwara 522 回归', '522 HTML、凭据保留、401 刷新与视频重试')
const html522 = '<!DOCTYPE html><title>522 - Webservice currently unavailable</title><p>Error reference number: 522</p>'
const refreshCredential = `header.${btoa(JSON.stringify({ type: 'refresh_token', exp: 4102444800 }))}.signature`
const storage = new Map<string, string>()
const requests: { pathname: string; authorization: string | null }[] = []
const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
let savedPageStorage: PropertyDescriptor | undefined
let hadAuthorization: boolean
let savedAuthorization: string | undefined
let isSiteRequest: typeof import('../../src/context/site.ts').isSiteRequest
let verifyLogin: typeof import('../../src/network/auth.ts').verifyLogin
let parseVideoInfo: typeof import('../../src/network/video.ts').parseVideoInfo
let db: typeof import('../../src/core/db.ts').db
let savedDeleteFollow: typeof db.deleteFollow
let savedDeleteFriend: typeof db.deleteFriend
let respond: (pathname: string, init?: RequestInit) => Response | Promise<Response>

group.beforeAll(async () => {
    const hostname = unsafeWindow.location.hostname
    const manager = GM_info.scriptHandler
    const savedIDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    const savedRequest = Object.getOwnPropertyDescriptor(globalThis, 'IDBRequest')
    // 网络测试不访问 IndexedDB，仅提供数据库模块加载时需要的 open 请求。
    class OpenRequest extends EventTarget {}
    Object.defineProperty(globalThis, 'IDBRequest', { configurable: true, value: OpenRequest })
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open: () => new OpenRequest() } })
    unsafeWindow.location.hostname = 'www.iwara.ai'
    ;(GM_info as { scriptHandler: string }).scriptHandler = 'Tampermonkey'
    try {
        ;({ isSiteRequest } = await import('../../src/context/site.ts'))
        ;({ verifyLogin } = await import('../../src/network/auth.ts'))
        ;({ parseVideoInfo } = await import('../../src/network/video.ts'))
        ;({ db } = await import('../../src/core/db.ts'))
    } finally {
        unsafeWindow.location.hostname = hostname
        ;(GM_info as { scriptHandler: string }).scriptHandler = manager
        if (savedIDB) Object.defineProperty(globalThis, 'indexedDB', savedIDB)
        else Reflect.deleteProperty(globalThis, 'indexedDB')
        if (savedRequest) Object.defineProperty(globalThis, 'IDBRequest', savedRequest)
        else Reflect.deleteProperty(globalThis, 'IDBRequest')
    }
})

group.beforeEach(() => {
    storage.clear()
    storage.set(LS_KEY_TOKEN, refreshCredential)
    storage.set(LS_KEY_ACCESS_TOKEN, 'access-before-refresh')
    requests.length = 0
    const localStorage = {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, String(value)) },
        removeItem: (key: string) => { storage.delete(key) }
    }
    for (const [key, value] of Object.entries({ localStorage, window: { atob } })) {
        savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
        Object.defineProperty(globalThis, key, { configurable: true, value })
    }
    savedPageStorage = Object.getOwnPropertyDescriptor(unsafeWindow, 'localStorage')
    Object.defineProperty(unsafeWindow, 'localStorage', { configurable: true, value: localStorage })
    hadAuthorization = GM_listValues().includes('authorization')
    savedAuthorization = GM_getValue<string | undefined>('authorization')
    config.authorization = 'saved-authorization'
    savedDeleteFollow = db.deleteFollow
    savedDeleteFriend = db.deleteFriend
    db.deleteFollow = async () => undefined
    db.deleteFriend = async () => undefined
    setNativeRequestMatcher(isSiteRequest)
    respond = (pathname) => {
        if (pathname === '/user/token') return Response.json({ accessToken: 'access-after-refresh' })
        throw new Error(`未预设的请求: ${pathname}`)
    }
    setFetchMock(async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        requests.push({ pathname: url.pathname, authorization: new Headers(init?.headers).get('Authorization') })
        return respond(url.pathname, init)
    })
})

group.afterEach(() => {
    setFetchMock()
    setNativeRequestMatcher((url) => url.hostname === unsafeWindow.location.hostname)
    db.deleteFollow = savedDeleteFollow
    db.deleteFriend = savedDeleteFriend
    if (hadAuthorization) GM_setValue('authorization', savedAuthorization)
    else GM_deleteValue('authorization')
    if (savedPageStorage) Object.defineProperty(unsafeWindow, 'localStorage', savedPageStorage)
    else Reflect.deleteProperty(unsafeWindow, 'localStorage')
    for (const [key, descriptor] of savedGlobals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
    }
    savedGlobals.clear()
    storage.clear()
})

for (const statuses of [[403], [429], [500], [522], [401, 522], [401, 401], [401, 200]]) {
    group.add(new Test(`登录检查 ${statuses.join(' → ')}：仅最终 401 清理凭据`, 'async', async function () {
        let userCalls = 0
        respond = (pathname) => {
            if (pathname === '/user/token') return Response.json({ accessToken: 'access-after-refresh' })
            if (pathname !== '/user') throw new Error(`未预设的请求: ${pathname}`)
            const status = statuses[Math.min(userCalls++, statuses.length - 1)]
            return status === 522 ? new Response(html522, { status }) : Response.json({}, { status })
        }
        const verified = await verifyLogin(true)
        const finalStatus = statuses[statuses.length - 1]
        const rejected = finalStatus === 401
        this.assertEqual(verified, finalStatus === 200)
        this.assertEqual(storage.get(LS_KEY_TOKEN) ?? null, rejected ? null : refreshCredential)
        this.assertEqual(storage.get(LS_KEY_ACCESS_TOKEN) ?? null, rejected ? null : statuses[0] === 401 ? 'access-after-refresh' : 'access-before-refresh')
        this.assertEqual(config.authorization, rejected ? '' : 'saved-authorization')
        this.assertEqual(requests.filter((request) => request.pathname === '/user/token').length, statuses[0] === 401 ? 1 : 0, '仅 401 应触发刷新')
        this.assertEqual(userCalls, statuses.length)
        if (finalStatus === 200) this.assertEqual(requests[requests.length - 1].authorization, 'Bearer access-after-refresh')
    }))
}

for (const failure of ['522', '网络异常']) {
    group.add(new Test(`登录检查 401 后刷新遇到${failure}：保留凭据且不使用旧令牌重试`, 'async', async function () {
        respond = (pathname) => {
            if (pathname === '/user') return Response.json({}, { status: 401 })
            if (pathname !== '/user/token') throw new Error(`未预设的请求: ${pathname}`)
            if (failure === '522') return new Response(html522, { status: 522 })
            throw new TypeError('Network error')
        }
        this.assertFalse(await verifyLogin(true))
        this.assertEqual(requests.map(({ pathname }) => pathname).join(','), '/user,/user/token')
        this.assertEqual(storage.get(LS_KEY_TOKEN), refreshCredential)
        this.assertEqual(storage.get(LS_KEY_ACCESS_TOKEN), 'access-before-refresh')
        this.assertEqual(config.authorization, 'saved-authorization')
    }))
}

function videoResponse(id: string): Response {
    return Response.json({
        id,
        title: 'Test video',
        createdAt: '2026-01-01T00:00:00.000Z',
        body: null,
        embedUrl: null,
        tags: [],
        liked: false,
        private: false,
        unlisted: false,
        user: { id: 'test-author', name: 'Test author', username: 'test-author', following: false, friend: false },
        file: { name: 'test.mp4', size: 1024 },
        fileUrl: 'https://files.iwara.tv/test-source'
    })
}

for (const status of [522, 500]) {
    group.add(new Test(`视频详情连续三次 ${status} HTML 后错误应保留状态码`, 'async', async function () {
        const id = `test-video-${status}`
        respond = () => new Response('<!DOCTYPE html><title>Service unavailable</title>', { status })
        const result = await parseVideoInfo({ Type: 'init', ID: id })
        this.assertEqual(requests.length, 3)
        this.assertTrue(requests.every((request) => request.pathname === `/video/${id}`))
        this.assertEqual(result.Type, 'fail')
        if (result.Type !== 'fail') return
        this.assertTrue((result.Msg ?? '').includes(String(status)), `应报告 HTTP ${status}，实际: ${result.Msg}`)
        this.assertFalse(/SyntaxError|Unexpected token/.test(result.Msg ?? ''), '不应将错误页作为 JSON 解析')
    }))
}

for (const status of [403, 404]) {
    group.add(new Test(`视频详情 ${status} 不重试并保留业务信息`, 'async', async function () {
        respond = () => Response.json({ message: 'Video unavailable' }, { status })
        const result = await parseVideoInfo({ Type: 'init', ID: 'test-video' })
        this.assertEqual(requests.length, 1)
        this.assertEqual(result.Type, 'fail')
        if (result.Type === 'fail') this.assertTrue((result.Msg ?? '').includes('Video unavailable'))
    }))
}

group.add(new Test('视频详情连续 401 仅刷新一次', 'async', async function () {
    const tokenResponse = respond
    respond = (pathname, init) => pathname === '/video/test-video' ? Response.json({}, { status: 401 }) : tokenResponse(pathname, init)
    const result = await parseVideoInfo({ Type: 'init', ID: 'test-video' })
    this.assertEqual(result.Type, 'fail')
    this.assertEqual(requests.filter(({ pathname }) => pathname === '/user/token').length, 1)
    this.assertEqual(requests[2].authorization, 'Bearer access-after-refresh')
}))

for (const firstStatus of [200, 522, 401]) {
    group.add(new Test(`视频详情 ${firstStatus === 200 ? '200' : `${firstStatus} → 200`}：正确解析且重试使用有效凭据`, 'async', async function () {
        const id = 'test-video'
        let videoCalls = 0
        respond = (pathname) => {
            if (pathname === '/user/token') return Response.json({ accessToken: 'access-after-refresh' })
            if (pathname === `/video/${id}`) {
                const status = videoCalls++ === 0 ? firstStatus : 200
                if (status === 522) return new Response(html522, { status })
                if (status === 401) return Response.json({ message: 'Unauthorized' }, { status })
                return videoResponse(id)
            }
            if (pathname === '/test-source') return Response.json([{ name: 'Source', src: { download: '//cdn.example/test.mp4' } }])
            if (pathname === `/video/${id}/comments`) return Response.json({ results: [], count: 0, limit: 20 })
            throw new Error(`未预设的请求: ${pathname}`)
        }
        const result = await parseVideoInfo({ Type: 'init', ID: id })
        this.assertEqual(result.Type, 'full', `解析结果: ${JSON.stringify(result)}`)
        if (result.Type !== 'full') return
        this.assertEqual(result.DownloadUrl, 'https://cdn.example/test.mp4')
        this.assertEqual(result.Comments, '[]')
        const detailCalls = requests.filter((request) => request.pathname === `/video/${id}`)
        this.assertEqual(detailCalls.length, firstStatus === 200 ? 1 : 2)
        const expectedAuthorization = firstStatus === 401 ? 'Bearer access-after-refresh' : 'Bearer access-before-refresh'
        this.assertEqual(detailCalls[detailCalls.length - 1].authorization, expectedAuthorization, '401 重试应使用新凭据，522 应保留原凭据')
        this.assertEqual(requests.filter((request) => request.pathname === '/user/token').length, firstStatus === 401 ? 1 : 0, '522 不应触发凭据刷新')
    }))
}

for (const status of [522, 401]) {
    group.add(new Test(status === 522 ? '全站列表 522 保留原凭据重试' : '订阅列表 401 刷新后重试', 'async', async function () {
        const { fetchVideoPage, fetchSubscribedVideos } = await import('../../src/network/videos.ts')
        const tokenResponse = respond
        let calls = 0
        respond = (pathname, init) => {
            if (pathname !== '/videos') return tokenResponse(pathname, init)
            if (++calls === 1) return status === 522 ? new Response(html522, { status }) : Response.json({}, { status })
            return Response.json({ results: [], count: 0, limit: 20 })
        }
        const page = status === 522 ? await fetchVideoPage(0) : await fetchSubscribedVideos(0, 0)
        this.assertEqual(page.count, 0)
        this.assertEqual(calls, 2)
        this.assertEqual(requests.length, status === 522 ? 2 : 3)
        this.assertEqual(requests[requests.length - 1].authorization, status === 522 ? 'Bearer access-before-refresh' : 'Bearer access-after-refresh')
    }))
}

group.add(new Test('全站列表 429 立即终止', 'async', async function () {
    const { fetchVideoPage } = await import('../../src/network/videos.ts')
    respond = () => Response.json({ message: 'Rate limited' }, { status: 429 })
    const message = await fetchVideoPage(0).then(() => '', (error) => String(error))
    this.assertTrue(message.includes('429'))
    this.assertEqual(requests.length, 1)
}))

group.add(new Test('并发请求中仅刷新收到 401 的请求头，不修改调用方配置', 'async', async function () {
    const { authenticatedFetch } = await import('../../src/network/request.ts')
    const tokenResponse = respond
    const seen = new Map<string, string[]>()
    respond = (pathname, init) => {
        if (pathname === '/user/token') return tokenResponse(pathname, init)
        const headers = new Headers(init?.headers)
        const history = seen.get(pathname) ?? []
        history.push(`${headers.get('X-Request-ID')} ${headers.get('Authorization')}`)
        seen.set(pathname, history)
        return Response.json({}, { status: history.length > 1 ? 200 : pathname === '/a' ? 401 : 522 })
    }
    const options = { retry: true, retryDelay: 0 }
    const a = { headers: new Headers({ 'X-Request-ID': 'a' }) }
    const b = { headers: new Headers({ 'X-Request-ID': 'b' }) }
    await Promise.all([
        authenticatedFetch('https://api.iwara.tv/a', a, options),
        authenticatedFetch('https://api.iwara.tv/b', b, options)
    ])
    this.assertEqual(seen.get('/a')?.join(','), 'a Bearer access-before-refresh,a Bearer access-after-refresh')
    this.assertEqual(seen.get('/b')?.join(','), 'b Bearer access-before-refresh,b Bearer access-before-refresh')
    this.assertFalse(a.headers.has('Authorization'))
    this.assertFalse(b.headers.has('Authorization'))
}))
