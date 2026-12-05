import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNetworkBridge } from './authCapture'

const originalFetch = window.fetch
const originalUrl = window.location.href

afterEach(() => {
  window.fetch = originalFetch
  history.replaceState(null, '', originalUrl)
})

describe('stable auth/list bridge', () => {
  it('installs one wrapper and protects a later fetch wrapper during disposal', () => {
    const native = vi.fn(async () => new Response(JSON.stringify({ data: { list: [] } }))) as unknown as typeof fetch
    window.fetch = native
    const first = createNetworkBridge(window)
    const wrapper = window.fetch
    const second = createNetworkBridge(window)
    expect(second).toBe(first)
    expect(window.fetch).toBe(wrapper)

    const later = vi.fn(wrapper) as unknown as typeof fetch
    window.fetch = later
    first.dispose()
    expect(window.fetch).toBe(later)
  })

  it('does not clone or parse list responses without a subscriber', async () => {
    const clone = vi.fn(() => new Response('{}'))
    const response = new Response('{}')
    Object.defineProperty(response, 'clone', { value: clone })
    window.fetch = vi.fn(async () => response) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: 'root', page: 0 }),
    })
    expect(clone).not.toHaveBeenCalled()
    bridge.dispose()
  })

  it('publishes subscribed XHR list responses and captures request headers', () => {
    class FakeXhr extends EventTarget {
      responseType: XMLHttpRequestResponseType = ''
      responseText = ''
      open(_method: string, _url: string | URL): void {}
      setRequestHeader(_name: string, _value: string): void {}
      send(_body?: Document | XMLHttpRequestBodyInit | null): void { this.dispatchEvent(new Event('loadend')) }
    }
    const target = {
      fetch: vi.fn(), Headers, Request,
      XMLHttpRequest: FakeXhr,
    } as unknown as Window & typeof globalThis
    const bridge = createNetworkBridge(target)
    const listener = vi.fn()
    bridge.subscribe(listener)
    const xhr = new target.XMLHttpRequest()
    xhr.open('POST', 'https://api.guangyapan.com/userres/v1/file/get_file_page_data')
    xhr.setRequestHeader('Authorization', 'Bearer xhr-fixture')
    xhr.setRequestHeader('did', 'xhr-device')
    Object.defineProperty(xhr, 'responseText', { value: JSON.stringify({ data: { list: [
      { fileId: 'xhr-video', fileName: 'xhr.mp4', fileType: 2 },
    ] } }) })
    xhr.send(JSON.stringify({ fileId: 'root', page: 0 }))
    expect(bridge.getAuthContext?.()).toEqual(expect.objectContaining({ authorization: 'Bearer xhr-fixture' }))
    expect(listener).toHaveBeenCalledWith([expect.objectContaining({ fileId: 'xhr-video' })])
    bridge.dispose()
  })

  it('scopes snapshots to route and directory and never replays A after off-navigation to B', async () => {
    history.replaceState(null, '', '/#/home/all/1-A')
    const routeA = location.href
    window.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { list: [
      { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const listenerA = vi.fn()
    const unsubscribeA = bridge.subscribe(listenerA, { route: routeA, directory: 'dir-a' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', headers: { authorization: 'Bearer route-fixture', did: 'device' },
      body: JSON.stringify({ parentId: 'dir-a', page: 0 }),
    })
    await vi.waitFor(() => expect(listenerA).toHaveBeenCalled())
    expect(bridge.getCurrentFiles?.({ route: routeA, directory: 'dir-a' })).toHaveLength(1)
    expect(bridge.getCurrentFiles?.({ route: routeA, directory: 'dir-other' })).toEqual([])

    unsubscribeA()
    history.replaceState(null, '', '/#/home/all/2-B')
    const routeB = location.href
    const listenerB = vi.fn()
    bridge.subscribe(listenerB, { route: routeB, directory: 'dir-b' })
    expect(listenerB).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.({ route: routeB })).toEqual([])
    expect(bridge.getCurrentFiles?.({ route: routeA })).toEqual([])
    expect(bridge.getAuthContext?.()).toEqual(expect.objectContaining({ authorization: 'Bearer route-fixture' }))
    bridge.dispose()
  })

  it('does not publish a child-directory response captured under the parent route', async () => {
    history.replaceState(null, '', '/#/home/all/parent-Parent')
    window.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { list: [
      { fileId: 'child-video', fileName: 'child.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const parentListener = vi.fn()
    bridge.subscribe(parentListener, { route: location.href, directory: 'parent' })

    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST',
      body: JSON.stringify({ parentId: 'child', page: 0 }),
    })
    await Promise.resolve()

    expect(parentListener).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.({ route: location.href, directory: 'parent' })).toEqual([])
    expect(bridge.getCurrentFiles?.({ route: location.href, directory: 'child' })).toEqual([])
    bridge.dispose()
  })

  it('does not let a mismatched child request supersede an in-flight parent request', async () => {
    history.replaceState(null, '', '/#/home/all/123-Parent')
    let resolveParent!: (response: Response) => void
    let resolveChild!: (response: Response) => void
    window.fetch = vi.fn((_input, init) => {
      const directory = JSON.parse(String(init?.body)).parentId
      return new Promise<Response>((resolve) => {
        if (directory === '123') resolveParent = resolve
        else resolveChild = resolve
      })
    }) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const parentListener = vi.fn()
    bridge.subscribe(parentListener, { route: location.href, directory: '123' })

    const parentRequest = window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: '123', page: 0 }),
    })
    const childRequest = window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: 'child', page: 0 }),
    })
    resolveParent(new Response(JSON.stringify({ data: { list: [
      { fileId: 'parent-video', fileName: 'parent.mp4', fileType: 2 },
    ] } })))
    await parentRequest
    await vi.waitFor(() => expect(parentListener).toHaveBeenCalledWith([
      expect.objectContaining({ fileId: 'parent-video' }),
    ]))

    resolveChild(new Response(JSON.stringify({ data: { list: [
      { fileId: 'child-video', fileName: 'child.mp4', fileType: 2 },
    ] } })))
    await childRequest
    await Promise.resolve()
    expect(parentListener).toHaveBeenCalledTimes(1)
    expect(bridge.getCurrentFiles?.({ route: location.href, directory: '123' })).toEqual([
      expect.objectContaining({ fileId: 'parent-video' }),
    ])
    bridge.dispose()
  })

  it('replays an exact route-and-directory snapshot after browser-style navigation away and back', async () => {
    history.replaceState(null, '', '/#/home/all/100-Videos')
    const routeA = location.href
    const nativeFetch = vi.fn(async () => new Response(JSON.stringify({ data: { list: [
      { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    window.fetch = nativeFetch
    const bridge = createNetworkBridge(window)
    const firstA = vi.fn()
    const leaveA = bridge.subscribe(firstA, { route: routeA, directory: '100' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: '100', page: 0 }),
    })
    await vi.waitFor(() => expect(firstA).toHaveBeenCalledWith([
      expect.objectContaining({ fileId: 'video-a' }),
    ]))
    leaveA()

    history.pushState(null, '', '/#/home/all/200-Other')
    const routeB = location.href
    const listenerB = vi.fn()
    const leaveB = bridge.subscribe(listenerB, { route: routeB, directory: '200' })
    expect(listenerB).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.({ route: routeA, directory: '100' })).toEqual([])
    leaveB()

    history.replaceState(null, '', routeA)
    expect(bridge.getCurrentFiles?.({ route: routeA, directory: '100' })).toEqual([
      expect.objectContaining({ fileId: 'video-a' }),
    ])
    const returnedA = vi.fn()
    bridge.subscribe(returnedA, { route: routeA, directory: '100' })
    expect(returnedA).toHaveBeenCalledWith([
      expect.objectContaining({ fileId: 'video-a' }),
    ])
    expect(nativeFetch).toHaveBeenCalledTimes(1)
    bridge.dispose()
  })

  it('does not replay a historical snapshot into another directory on the same route', async () => {
    history.replaceState(null, '', '/#/home/all/100-Videos')
    const route = location.href
    window.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { list: [
      { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const first = vi.fn()
    const off = bridge.subscribe(first, { route, directory: '100' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: '100', page: 0 }),
    })
    await vi.waitFor(() => expect(first).toHaveBeenCalled())
    off()

    const wrongDirectory = vi.fn()
    bridge.subscribe(wrongDirectory, { route, directory: '101' })
    expect(wrongDirectory).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.({ route, directory: '101' })).toEqual([])
    bridge.dispose()
  })

  it('restores pagination accumulator state before publishing a later page after history return', async () => {
    history.replaceState(null, '', '/#/home/all/100-Videos')
    const routeA = location.href
    window.fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { page: number }
      const list = body.page === 0
        ? [
            { fileId: 'folder', fileName: 'folder', fileType: 1 },
            { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
          ]
        : [
            { fileId: 'image', fileName: 'image.jpg', fileType: 4 },
            { fileId: 'video-b', fileName: 'b.mp4', fileType: 2 },
          ]
      return new Response(JSON.stringify({ data: { list } }))
    }) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const firstA = vi.fn()
    const offA = bridge.subscribe(firstA, { route: routeA, directory: '100' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_page_data', {
      method: 'POST', body: JSON.stringify({ fileId: '100', page: 0 }),
    })
    await vi.waitFor(() => expect(firstA).toHaveBeenCalledWith([
      expect.objectContaining({ fileId: 'video-a', listIndex: 1 }),
    ]))
    offA()

    history.pushState(null, '', '/#/home/all/200-Other')
    const offB = bridge.subscribe(vi.fn(), { route: location.href, directory: '200' })
    offB()
    history.replaceState(null, '', routeA)
    const returnedA = vi.fn()
    bridge.subscribe(returnedA, { route: routeA, directory: '100' })
    expect(returnedA).toHaveBeenCalledWith([
      expect.objectContaining({ fileId: 'video-a', listIndex: 1 }),
    ])

    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_page_data', {
      method: 'POST', body: JSON.stringify({ fileId: '100', page: 1 }),
    })
    await vi.waitFor(() => expect(returnedA).toHaveBeenLastCalledWith([
      expect.objectContaining({ fileId: 'video-a', listIndex: 1 }),
      expect.objectContaining({ fileId: 'video-b', listIndex: 3 }),
    ]))
    bridge.dispose()
  })

  it('evicts the least-recent historical snapshot after the bounded history limit', async () => {
    window.fetch = vi.fn(async (_input, init) => {
      const directory = String(JSON.parse(String(init?.body)).parentId)
      return new Response(JSON.stringify({ data: { list: [
        { fileId: `video-${directory}`, fileName: `${directory}.mp4`, fileType: 2 },
      ] } }))
    }) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const routes: string[] = []
    for (let index = 0; index < 9; index += 1) {
      history.replaceState(null, '', `/#/home/all/${index}-D${index}`)
      routes.push(location.href)
      const off = bridge.subscribe(vi.fn(), { route: location.href, directory: String(index) })
      await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
        method: 'POST', body: JSON.stringify({ parentId: String(index), page: 0 }),
      })
      await vi.waitFor(() => expect(
        bridge.getCurrentFiles?.({ route: location.href, directory: String(index) }),
      ).toHaveLength(1))
      off()
    }

    history.replaceState(null, '', routes[0]!)
    expect(bridge.getCurrentFiles?.({ route: routes[0], directory: '0' })).toEqual([])
    history.replaceState(null, '', routes[8]!)
    expect(bridge.getCurrentFiles?.({ route: routes[8], directory: '8' })).toHaveLength(1)
    bridge.dispose()
  })

  it('does not replay or keep mounted list records after auth context is cleared', async () => {
    history.replaceState(null, '', '/#/home/all/100-Videos')
    const route = location.href
    window.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { list: [
      { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const listener = vi.fn()
    bridge.subscribe(listener, { route, directory: '100' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: '100', page: 0 }),
    })
    await vi.waitFor(() => expect(bridge.getCurrentFiles?.({ route, directory: '100' })).toHaveLength(1))
    listener.mockClear()

    bridge.clearAuthContext?.()

    expect(listener).toHaveBeenCalledWith([])
    expect(bridge.getCurrentFiles?.({ route, directory: '100' })).toEqual([])
    bridge.dispose()
  })

  it('invalidates list snapshots when authorization changes accounts', async () => {
    history.replaceState(null, '', '/#/home/all/100-Videos')
    const route = location.href
    window.fetch = vi.fn(async (_input, init) => new Response(JSON.stringify({ data: { list: [
      { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const listener = vi.fn()
    bridge.subscribe(listener, { route, directory: '100' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', headers: { authorization: 'Bearer account-a', did: 'device' },
      body: JSON.stringify({ parentId: '100', page: 0 }),
    })
    await vi.waitFor(() => expect(bridge.getCurrentFiles?.({ route, directory: '100' })).toHaveLength(1))
    listener.mockClear()

    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_detail', {
      method: 'POST', headers: { authorization: 'Bearer account-b', did: 'device' },
      body: JSON.stringify({ fileId: 'fixture' }),
    })

    expect(listener).toHaveBeenCalledWith([])
    expect(bridge.getCurrentFiles?.({ route, directory: '100' })).toEqual([])
    bridge.dispose()
  })

  it('requires an exact current route and directory even for the current snapshot fast path', async () => {
    history.replaceState(null, '', '/#/home/all/100-Videos')
    const route = location.href
    window.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { list: [
      { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const off = bridge.subscribe(vi.fn(), { route, directory: '100' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: '100', page: 0 }),
    })
    await vi.waitFor(() => expect(bridge.getCurrentFiles?.({ route, directory: '100' })).toHaveLength(1))

    expect(bridge.getCurrentFiles?.({ route })).toEqual([])
    history.pushState(null, '', '/#/home/all/200-Other')
    expect(bridge.getCurrentFiles?.({ route, directory: '100' })).toEqual([])
    off()
    bridge.dispose()
  })

  it('invalidates a late fetch capture across off-on without losing auth', async () => {
    let resolveResponse!: (response: Response) => void
    window.fetch = vi.fn(() => new Promise<Response>(resolve => { resolveResponse = resolve })) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const oldListener = vi.fn()
    const off = bridge.subscribe(oldListener, { route: location.href })
    const request = window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', headers: { authorization: 'Bearer late-fetch', did: 'device' },
      body: JSON.stringify({ parentId: 'dir-a', page: 0 }),
    })
    off()
    const newListener = vi.fn()
    bridge.subscribe(newListener, { route: location.href })
    const clone = vi.fn(() => new Response('{}'))
    const response = new Response('{}')
    Object.defineProperty(response, 'clone', { value: clone })
    resolveResponse(response)
    await request
    await Promise.resolve()
    expect(clone).not.toHaveBeenCalled()
    expect(oldListener).not.toHaveBeenCalled()
    expect(newListener).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.()).toEqual([])
    expect(bridge.getAuthContext?.()).toEqual(expect.objectContaining({ authorization: 'Bearer late-fetch' }))
    bridge.dispose()
  })

  it('does not JSON-parse a response body that finishes after unsubscribe', async () => {
    let resolveText!: (text: string) => void
    const text = new Promise<string>(resolve => { resolveText = resolve })
    const clone = vi.fn(() => ({ text: () => text }))
    const response = new Response('{}')
    Object.defineProperty(response, 'clone', { value: clone })
    window.fetch = vi.fn(async () => response) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const off = bridge.subscribe(vi.fn(), { route: location.href })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: 'old', page: 0 }),
    })
    expect(clone).toHaveBeenCalledOnce()
    off()
    const nextListener = vi.fn()
    bridge.subscribe(nextListener, { route: location.href })
    const parse = vi.spyOn(JSON, 'parse')
    const sentinel = '{"lateCaptureSentinel":true}'
    resolveText(sentinel)
    await Promise.resolve(); await Promise.resolve()
    expect(parse).not.toHaveBeenCalledWith(sentinel)
    expect(nextListener).not.toHaveBeenCalled()
    parse.mockRestore()
    bridge.dispose()
  })

  it('does not transfer a request with a late cloned body into a new subscription generation', async () => {
    window.fetch = vi.fn(async () => new Response('{}')) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const off = bridge.subscribe(vi.fn(), { route: location.href })
    let resolveBody!: (body: Record<string, unknown>) => void
    const body = new Promise<Record<string, unknown>>(resolve => { resolveBody = resolve })
    const request = new Request('https://api.guangyapan.com/userres/v1/file/get_file_list', { method: 'POST' })
    Object.defineProperty(request, 'clone', { value: () => ({ json: () => body }) })
    const pending = window.fetch(request)
    off()
    const nextListener = vi.fn()
    bridge.subscribe(nextListener, { route: location.href })
    resolveBody({ parentId: 'dir-old', page: 0 })
    await pending
    await Promise.resolve()
    expect(nextListener).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.()).toEqual([])
    bridge.dispose()
  })

  it('invalidates a late XHR capture before response parsing across off-on', () => {
    class DeferredXhr extends EventTarget {
      responseType: XMLHttpRequestResponseType = ''
      open(_method: string, _url: string | URL): void {}
      setRequestHeader(_name: string, _value: string): void {}
      send(_body?: Document | XMLHttpRequestBodyInit | null): void {}
      finish(): void { this.dispatchEvent(new Event('loadend')) }
    }
    const target = { fetch: vi.fn(), Headers, Request, XMLHttpRequest: DeferredXhr, location } as unknown as Window & typeof globalThis
    const bridge = createNetworkBridge(target)
    const oldListener = vi.fn()
    const off = bridge.subscribe(oldListener, { route: location.href })
    const xhr = new target.XMLHttpRequest() as XMLHttpRequest & { finish(): void }
    xhr.open('POST', 'https://api.guangyapan.com/userres/v1/file/get_file_page_data')
    xhr.setRequestHeader('Authorization', 'Bearer late-xhr')
    xhr.setRequestHeader('did', 'device')
    xhr.send(JSON.stringify({ fileId: 'dir-a', page: 0 }))
    off()
    const newListener = vi.fn()
    bridge.subscribe(newListener, { route: location.href })
    const responseText = vi.fn(() => JSON.stringify({ data: { list: [
      { fileId: 'late', fileName: 'late.mp4', fileType: 2 },
    ] } }))
    Object.defineProperty(xhr, 'responseText', { get: responseText })
    xhr.finish()
    expect(responseText).not.toHaveBeenCalled()
    expect(oldListener).not.toHaveBeenCalled()
    expect(newListener).not.toHaveBeenCalled()
    expect(bridge.getAuthContext?.()).toEqual(expect.objectContaining({ authorization: 'Bearer late-xhr' }))
    bridge.dispose()
  })

  it('publishes a successful native fetch rename into the active list snapshot', async () => {
    history.replaceState(null, '', '/#/home/all/root-Fixture')
    window.fetch = vi.fn(async (input) => String(input).endsWith('/rename')
      ? new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      : new Response(JSON.stringify({ code: 0, data: { list: [
          { fileId: 'video-a', fileName: 'old.mkv', fileType: 2, gcid: 'content-a', utime: '10' },
        ] } }), { status: 200 })) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const listener = vi.fn()
    bridge.subscribe(listener, { route: location.href, directory: 'root' })

    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: 'root', page: 0 }),
    })
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith([
      expect.objectContaining({ fileId: 'video-a', fileName: 'old.mkv' }),
    ]))
    await window.fetch('https://api.guangyapan.com/userres/v1/file/rename', {
      method: 'POST', body: JSON.stringify({ fileId: 'video-a', newName: 'new.mkv' }),
    })

    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith([
      expect.objectContaining({ fileId: 'video-a', fileName: 'new.mkv', gcid: 'content-a', modifiedAt: '10', listIndex: 0 }),
    ]))
    expect(bridge.getCurrentFiles?.({ route: location.href, directory: 'root' })).toEqual([
      expect.objectContaining({ fileId: 'video-a', fileName: 'new.mkv' }),
    ])
    bridge.dispose()
  })

  it('ignores failed and stale native fetch rename responses', async () => {
    history.replaceState(null, '', '/#/home/all/root-Fixture')
    let resolveRename!: (response: Response) => void
    const renameResponse = new Promise<Response>((resolve) => { resolveRename = resolve })
    window.fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/rename'))
        return renameResponse
      return new Response(JSON.stringify({ code: 0, data: { list: [
        { fileId: 'video-a', fileName: 'old.mkv', fileType: 2 },
      ] } }), { status: 200 })
    }) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const listener = vi.fn()
    const off = bridge.subscribe(listener, { route: location.href, directory: 'root' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: 'root', page: 0 }),
    })
    await vi.waitFor(() => expect(listener).toHaveBeenCalled())
    listener.mockClear()

    const pending = window.fetch('https://api.guangyapan.com/userres/v1/file/rename', {
      method: 'POST', body: JSON.stringify({ fileId: 'video-a', newName: 'stale.mkv' }),
    })
    off()
    resolveRename(new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }))
    await pending
    await Promise.resolve()

    expect(listener).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.({ route: location.href, directory: 'root' })).toEqual([
      expect.objectContaining({ fileId: 'video-a', fileName: 'old.mkv' }),
    ])
    bridge.dispose()
  })

  it('does not publish a native fetch rename rejected by the business response', async () => {
    window.fetch = vi.fn(async (input) => String(input).endsWith('/rename')
      ? new Response(JSON.stringify({ code: 9, msg: '名称已存在' }), { status: 200 })
      : new Response(JSON.stringify({ code: 0, data: { list: [
          { fileId: 'video-a', fileName: 'old.mkv', fileType: 2 },
        ] } }), { status: 200 })) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const listener = vi.fn()
    bridge.subscribe(listener, { route: location.href, directory: 'root' })
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST', body: JSON.stringify({ parentId: 'root', page: 0 }),
    })
    await vi.waitFor(() => expect(listener).toHaveBeenCalled())
    listener.mockClear()

    await window.fetch('https://api.guangyapan.com/userres/v1/file/rename', {
      method: 'POST', body: JSON.stringify({ fileId: 'video-a', newName: 'rejected.mkv' }),
    })
    await Promise.resolve()

    expect(listener).not.toHaveBeenCalled()
    expect(bridge.getCurrentFiles?.({ route: location.href, directory: 'root' })?.[0]?.fileName).toBe('old.mkv')
    bridge.dispose()
  })

  it('publishes a successful native XHR rename into the active list snapshot', () => {
    class FakeXhr extends EventTarget {
      responseType: XMLHttpRequestResponseType = ''
      responseText = ''
      status = 200
      open(_method: string, _url: string | URL): void {}
      setRequestHeader(_name: string, _value: string): void {}
      send(body?: Document | XMLHttpRequestBodyInit | null): void {
        const request = JSON.parse(String(body)) as { newName?: string }
        this.responseText = request.newName
          ? JSON.stringify({ code: 0, data: {} })
          : JSON.stringify({ code: 0, data: { list: [
              { fileId: 'video-xhr', fileName: 'before.mkv', fileType: 2 },
            ] } })
        this.dispatchEvent(new Event('loadend'))
      }
    }
    const target = {
      fetch: vi.fn(), Headers, Request,
      XMLHttpRequest: FakeXhr,
    } as unknown as Window & typeof globalThis
    const bridge = createNetworkBridge(target)
    const listener = vi.fn()
    bridge.subscribe(listener, { route: location.href, directory: 'root' })

    const list = new target.XMLHttpRequest()
    list.open('POST', 'https://api.guangyapan.com/userres/v1/file/get_file_list')
    list.send(JSON.stringify({ parentId: 'root', page: 0 }))
    expect(listener).toHaveBeenLastCalledWith([
      expect.objectContaining({ fileId: 'video-xhr', fileName: 'before.mkv' }),
    ])

    const rename = new target.XMLHttpRequest()
    rename.open('POST', 'https://api.guangyapan.com/userres/v1/file/rename')
    rename.send(JSON.stringify({ fileId: 'video-xhr', newName: 'after.mkv' }))
    expect(listener).toHaveBeenLastCalledWith([
      expect.objectContaining({ fileId: 'video-xhr', fileName: 'after.mkv' }),
    ])
    bridge.dispose()
  })

  it('publishes subscribed fetch list responses and captures auth once they arrive', async () => {
    window.fetch = vi.fn(async () => new Response(JSON.stringify({ data: { list: [
      { fileId: 'video-a', fileName: 'a.mp4', fileType: 2 },
    ] } }))) as unknown as typeof fetch
    const bridge = createNetworkBridge(window)
    const listener = vi.fn()
    bridge.subscribe(listener)
    await window.fetch('https://api.guangyapan.com/userres/v1/file/get_file_list', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', did: 'device', dt: '4' },
      body: JSON.stringify({ parentId: 'root', page: 0 }),
    })
    expect(bridge.getAuthContext?.()).toEqual(expect.objectContaining({ authorization: 'Bearer fixture', did: 'device' }))
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith([expect.objectContaining({ fileId: 'video-a' })]))
    bridge.dispose()
  })
})
