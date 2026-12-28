import { Test, TestGroup } from '../framework.ts'
import { unlimitedFetch } from '../../src/core/extension.ts'

const group = new TestGroup('请求重试', '仅在最终失败时通知调用方')

for (const statuses of [[200], [522, 522, 200], [522, 522, 522], [403]]) {
    group.add(new Test(statuses.join(' → '), 'async', async function () {
        const original = Object.getOwnPropertyDescriptor(globalThis, 'GM_xmlhttpRequest')
        let calls = 0
        const failures: number[] = []
        Object.defineProperty(globalThis, 'GM_xmlhttpRequest', {
            configurable: true,
            value: ({ onload }: Tampermonkey.Request) => {
                const status = statuses[calls++]
                const response = { status, responseText: '{}' } as Tampermonkey.Response<object>
                onload?.call(response, response)
            }
        })
        try {
            const response = await unlimitedFetch('https://api.example.com/test', {}, {
                retry: true,
                maxRetries: statuses[0] === 200 ? 1 : 3,
                retryDelay: 0,
                onFail: (res) => { failures.push(res.status) }
            })
            const expected = statuses[statuses.length - 1]
            this.assertEqual(response.status, expected)
            this.assertEqual(calls, statuses.length)
            this.assertEqual(failures.length, expected === 200 ? 0 : 1)
            if (expected !== 200) this.assertEqual(failures[0], expected)
        } finally {
            if (original) Object.defineProperty(globalThis, 'GM_xmlhttpRequest', original)
            else Reflect.deleteProperty(globalThis, 'GM_xmlhttpRequest')
        }
    }))
}
