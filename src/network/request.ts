import { unlimitedFetch, type FetchRetryOptions } from '../core/extension'
import { getAuth, requestAccessToken } from './auth'

export async function authenticatedFetch(url: string | URL, init: RequestInit = {}, options: FetchRetryOptions = {}): Promise<Response> {
    const headers = new Headers(await getAuth())
    new Headers(init.headers).forEach((value, key) => headers.set(key, value))
    const request = { ...init, headers: Object.fromEntries(headers) }
    let refreshed = false
    return unlimitedFetch(url, request, {
        ...options,
        onRetry: async (response) => {
            if (response.status === 401 && !refreshed && headers.has('Authorization')) {
                refreshed = true
                headers.set('Authorization', `Bearer ${await requestAccessToken()}`)
                request.headers = Object.fromEntries(headers)
            }
            await options.onRetry?.(response)
        }
    })
}

export async function readApiJson<T>(response: Response): Promise<T> {
    if (response.ok) return response.json()
    const body = await response.json().catch(() => undefined)
    const message = typeof body?.message === 'string' ? body.message : response.statusText
    throw new Error(`HTTP ${response.status}${message ? ' - ' + message : ''}`)
}
