import { VIDEO_EXTENSIONS } from './videoFormats'
import { unsafeWindow } from '$'
import { GUANGYA_API_ORIGIN, type JsonResponse, type RequestBody, type VideoFileRecord } from '@/types/guangya'

const RENAME_PATH = '/userres/v1/file/rename'

const CONTEXT_PATHS = [
  '/userres/v1/file/get_file_list',
  '/userres/v1/file/get_file_page_data',
  '/userres/v1/file/get_file_detail',
  RENAME_PATH,
] as const

const LIST_PATHS = [
  '/userres/v1/file/get_file_list',
  '/userres/v1/file/get_file_page_data',
] as const

const PRIVATE_HEADER_ALLOWLIST = new Set(['authorization', 'dt', 'did', 'smid'])
const FILE_LIST_HISTORY_LIMIT = 8

export class BridgeUnavailableError extends Error {
  constructor() {
    super('等待光鸭网盘会话初始化')
    this.name = 'BridgeUnavailableError'
  }
}

export interface AuthContext {
  authorization: string
  did: string
  dt: string
  smid?: string
  capturedAt: number
}

export interface FileListScope {
  route?: string
  directory?: string
}

export interface FileListSnapshot {
  route: string
  directory: string
  files: VideoFileRecord[]
}

export interface NetworkBridge {
  requestJson<T>(path: string, body: RequestBody, signal?: AbortSignal): Promise<JsonResponse<T>>
  subscribe(listener: (files: VideoFileRecord[]) => void, scope?: FileListScope): () => void
  getCurrentFiles?(scope?: FileListScope): VideoFileRecord[]
  getCurrentSnapshot?(): FileListSnapshot | null
  getAuthContext?(): AuthContext | null
  clearAuthContext?(): void
  onAuthContext?(listener: (context: AuthContext) => void): () => void
  waitUntilReady(signal?: AbortSignal): Promise<void>
  dispose(): void
}

interface ListRequestContext {
  key: string
  generation: number
  captureGeneration: number
  page: number
  route: string
  directory: string
}

interface RenameRequestContext {
  route: string
  captureGeneration: number
  fileId: string
  newName: string
}

interface XhrState {
  method: string
  url: string
  headers: Record<string, string>
  listContext?: ListRequestContext
  renameContext?: RenameRequestContext
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function firstValue(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null)
      return record[key]
  }
}

function toStringValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim())
    return value
  if (typeof value === 'number' && Number.isFinite(value))
    return String(value)
}

function toNumberValue(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function isVideoItem(item: Record<string, unknown>, fileName: string): boolean {
  const fileType = toNumberValue(firstValue(item, ['fileType', 'file_type', 'type']))
  if (fileType === 2)
    return true
  const ext = (toStringValue(firstValue(item, ['ext', 'extension'])) ?? fileName.split('.').pop() ?? '').toLowerCase()
  return VIDEO_EXTENSIONS.has(ext.replace(/^\./, '')) || VIDEO_EXTENSIONS.has(fileName.split('.').pop()?.toLowerCase() ?? '')
}

export function normalizeVideoFile(item: unknown): VideoFileRecord | undefined {
  const record = asRecord(item)
  if (!record)
    return
  const fileId = toStringValue(firstValue(record, ['fileId', 'file_id', 'id']))
  const fileName = toStringValue(firstValue(record, ['fileName', 'file_name', 'name']))
  if (!fileId || !fileName || !isVideoItem(record, fileName))
    return

  const normalized: VideoFileRecord = { fileId, fileName }
  const duration = toNumberValue(firstValue(record, ['duration', 'videoDuration', 'video_duration']))
  const modifiedAt = toStringValue(firstValue(record, ['utime', 'modifiedAt', 'updatedAt', 'mtime', 'modifyTime']))
  const gcid = toStringValue(firstValue(record, ['gcid', 'contentId', 'content_id']))
  const ext = toStringValue(firstValue(record, ['ext', 'extension']))
  if (duration !== undefined)
    normalized.duration = duration
  if (modifiedAt !== undefined)
    normalized.modifiedAt = modifiedAt
  if (gcid !== undefined)
    normalized.gcid = gcid
  if (ext !== undefined)
    normalized.ext = ext
  return normalized
}

function findList(value: unknown, depth = 0): unknown[] {
  if (depth > 4)
    return []
  if (Array.isArray(value))
    return value
  const record = asRecord(value)
  if (!record)
    return []
  for (const key of ['list', 'items', 'files']) {
    if (Array.isArray(record[key]))
      return record[key]
  }
  for (const key of ['data', 'result', 'pageData']) {
    const found = findList(record[key], depth + 1)
    if (found.length)
      return found
  }
  return []
}

interface NormalizedFileListPage {
  files: VideoFileRecord[]
  itemCount: number
}

interface FileListAccumulatorSeed {
  key: string
  route: string
  directory: string
  pages: Array<[number, NormalizedFileListPage]>
}

function normalizeFileListPage(payload: unknown): NormalizedFileListPage {
  const items = findList(payload)
  const files: VideoFileRecord[] = []
  items.forEach((item, listIndex) => {
    const file = normalizeVideoFile(item)
    if (file)
      files.push({ ...file, listIndex })
  })
  return { files, itemCount: items.length }
}

export function normalizeFileListResponse(payload: unknown): VideoFileRecord[] {
  return normalizeFileListPage(payload).files
}

function pathnameOf(url: string): string {
  try {
    return new URL(url, location.href).pathname
  }
  catch {
    return ''
  }
}

function isApiUrl(url: string): boolean {
  try {
    return new URL(url, location.href).origin === GUANGYA_API_ORIGIN
  }
  catch {
    return false
  }
}

function matchesPath(url: string, paths: readonly string[]): boolean {
  return paths.includes(pathnameOf(url) as never)
}

interface HeaderCollectionLike {
  forEach(callback: (value: string, key: string) => void): void
}

function hasHeaderIterator(input: unknown): input is HeaderCollectionLike {
  return typeof input === 'object' && input !== null
    && typeof (input as { forEach?: unknown }).forEach === 'function'
}

/** Copies only the short-lived request context required by Guangya's API.
 * Duck typing is intentional: Tampermonkey and the page own different realms.
 */
export function copyPrivateHeaders(input: HeaderCollectionLike | Record<string, string>): Record<string, string> {
  const output: Record<string, string> = {}
  const visit = (key: string, value: string) => {
    const lower = key.toLowerCase()
    if (PRIVATE_HEADER_ALLOWLIST.has(lower))
      output[lower] = value
  }
  if (hasHeaderIterator(input))
    input.forEach((value, key) => visit(key, value))
  else
    Object.entries(input).forEach(([key, value]) => visit(key, value))
  return output
}

function parseRequestBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'string')
    return {}
  try {
    return asRecord(JSON.parse(body)) ?? {}
  }
  catch {
    return {}
  }
}

function listPage(body: Record<string, unknown>): number {
  return toNumberValue(firstValue(body, ['page', 'currentPage', 'pageNo', 'pageNum', 'pageIndex', 'offset'])) ?? 0
}

function listDirectory(body: Record<string, unknown>): string {
  return toStringValue(firstValue(body, ['fileId', 'parentId', 'dirId'])) ?? 'root'
}

function renameRequestContext(
  body: Record<string, unknown>,
  route: string,
  captureGeneration: number,
): RenameRequestContext | undefined {
  const fileId = toStringValue(firstValue(body, ['fileId', 'file_id']))
  const newName = toStringValue(firstValue(body, ['newName', 'new_name']))?.trim()
  if (!fileId || !newName)
    return
  return { route, captureGeneration, fileId, newName }
}

function renameResponseSucceeded(payload: unknown): boolean {
  const response = asRecord(payload)
  if (!response)
    return false
  const code = response.code === undefined ? 0 : Number(response.code)
  return Number.isFinite(code) && code === 0
}

function listContextKey(url: string, body: Record<string, unknown>, route: string): string {
  const directory = listDirectory(body)
  const filter = JSON.stringify({
    directory,
    fileTypes: body.fileTypes,
    orderBy: body.orderBy,
    sortType: body.sortType,
    search: body.keyword ?? body.searchKey,
  })
  return `${route}|file-list|${filter}`
}

/** Maintains all loaded pages for the active directory and rejects stale responses. */
export class FileListPublicationAccumulator {
  private activeKey = ''
  private activeRoute = ''
  private activeDirectory = 'root'
  private generation = 0
  private readonly pages = new Map<number, NormalizedFileListPage>()

  begin(url: string, body: Record<string, unknown>, route: string, captureGeneration = 0): ListRequestContext {
    const key = listContextKey(url, body, route)
    const page = listPage(body)
    const directory = listDirectory(body)
    if (key !== this.activeKey || page === 0) {
      this.activeKey = key
      this.activeRoute = route
      this.activeDirectory = directory
      this.generation += 1
      this.pages.clear()
    }
    return { key, page, route, directory, generation: this.generation, captureGeneration }
  }

  invalidate(): void {
    this.activeKey = ''
    this.activeRoute = ''
    this.activeDirectory = 'root'
    this.generation += 1
    this.pages.clear()
  }

  snapshot(context: ListRequestContext): FileListAccumulatorSeed | undefined {
    if (context.key !== this.activeKey || context.generation !== this.generation)
      return
    return this.currentSeed()
  }

  currentSeed(): FileListAccumulatorSeed | undefined {
    if (!this.activeKey || !this.activeRoute)
      return
    return {
      key: this.activeKey,
      route: this.activeRoute,
      directory: this.activeDirectory,
      pages: [...this.pages.entries()].map(([page, value]) => [page, {
        itemCount: value.itemCount,
        files: value.files.map(file => ({ ...file })),
      }]),
    }
  }

  restore(seed: FileListAccumulatorSeed): void {
    this.activeKey = seed.key
    this.activeRoute = seed.route
    this.activeDirectory = seed.directory
    this.generation += 1
    this.pages.clear()
    seed.pages.forEach(([page, value]) => this.pages.set(page, {
      itemCount: value.itemCount,
      files: value.files.map(file => ({ ...file })),
    }))
  }

  renameFile(fileId: string, newName: string): VideoFileRecord[] | undefined {
    let renamed = false
    this.pages.forEach((page) => {
      page.files = page.files.map((file) => {
        if (file.fileId !== fileId)
          return file
        renamed = true
        return { ...file, fileName: newName }
      })
    })
    return renamed ? this.mergedFiles() : undefined
  }

  publish(context: ListRequestContext, payload: unknown, currentRoute: string): VideoFileRecord[] | undefined {
    if (context.route !== currentRoute || context.key !== this.activeKey || context.generation !== this.generation)
      return
    this.pages.set(context.page, normalizeFileListPage(payload))
    return this.mergedFiles()
  }

  private mergedFiles(): VideoFileRecord[] {
    const merged = new Map<string, VideoFileRecord>()
    let globalOffset = 0
    ;[...this.pages.entries()]
      .sort(([left], [right]) => left - right)
      .forEach(([, page]) => {
        page.files.forEach((file) => {
          merged.set(file.fileId, {
            ...file,
            listIndex: globalOffset + (file.listIndex ?? 0),
          })
        })
        globalOffset += page.itemCount
      })
    return [...merged.values()]
  }
}

function abortError(): DOMException {
  return new DOMException('操作已取消', 'AbortError')
}

const BRIDGE_SYMBOL = Symbol.for('guangya-tools.network-bridge.v1')
type BridgeWindow = Window & typeof globalThis & { [BRIDGE_SYMBOL]?: NetworkBridge }
let activeBridge: NetworkBridge | undefined

export function createNetworkBridge(target: Window & typeof globalThis): NetworkBridge {
  const marked = target as BridgeWindow
  if (marked[BRIDGE_SYMBOL]) { activeBridge = marked[BRIDGE_SYMBOL]; return marked[BRIDGE_SYMBOL] }

  const originalFetch = target.fetch
  const xhrPrototype = target.XMLHttpRequest.prototype
  const originalOpen = xhrPrototype.open
  const originalSetRequestHeader = xhrPrototype.setRequestHeader
  const originalSend = xhrPrototype.send
  const xhrStates = new WeakMap<XMLHttpRequest, XhrState>()
  const listeners = new Map<(files: VideoFileRecord[]) => void, Required<Pick<FileListScope, 'route'>> & Pick<FileListScope, 'directory'>>()
  const authListeners = new Set<(context: AuthContext) => void>()
  let latestContext: AuthContext | null = null
  let currentSnapshot: (FileListSnapshot & { captureGeneration: number }) | null = null
  const snapshotHistory = new Map<string, FileListSnapshot & { accumulator?: FileListAccumulatorSeed }>()
  let listCaptureGeneration = 0
  const readyWaiters = new Set<() => void>()
  const listAccumulator = new FileListPublicationAccumulator()
  let requestHeaders: Record<string, string> | undefined
  let disposed = false
  const currentRoute = (): string => target.location?.href ?? location.href
  const snapshotKey = (route: string, directory: string): string => `${route}\n${directory}`
  const rememberSnapshot = (snapshot: FileListSnapshot, accumulator?: FileListAccumulatorSeed): void => {
    const key = snapshotKey(snapshot.route, snapshot.directory)
    snapshotHistory.delete(key)
    snapshotHistory.set(key, {
      route: snapshot.route,
      directory: snapshot.directory,
      files: snapshot.files.map(file => ({ ...file })),
      ...(accumulator ? { accumulator } : {}),
    })
    while (snapshotHistory.size > FILE_LIST_HISTORY_LIMIT)
      snapshotHistory.delete(snapshotHistory.keys().next().value!)
  }
  const matchingHistoricalSnapshot = (route: string, directory?: string): FileListSnapshot | undefined => {
    if (route !== currentRoute() || !directory)
      return
    const snapshot = snapshotHistory.get(snapshotKey(route, directory))
    if (!snapshot)
      return
    // Refresh recency without exposing mutable stored records.
    snapshotHistory.delete(snapshotKey(route, directory))
    snapshotHistory.set(snapshotKey(route, directory), snapshot)
    return snapshot
  }
  const restoreAccumulator = (snapshot: FileListSnapshot & { accumulator?: FileListAccumulatorSeed }): void => {
    if (snapshot.accumulator)
      listAccumulator.restore(snapshot.accumulator)
  }
  const hasMatchingListSubscriber = (route: string, directory: string): boolean => [...listeners.values()]
    .some(scope => scope.route === route && (!scope.directory || scope.directory === directory))
  const contextIsActive = (context: ListRequestContext): boolean => !disposed
    && listeners.size > 0
    && context.captureGeneration === listCaptureGeneration
    && context.route === currentRoute()
  const renameContextIsActive = (context: RenameRequestContext): boolean => !disposed
    && listeners.size > 0
    && context.captureGeneration === listCaptureGeneration
    && context.route === currentRoute()
  const publishRename = (context: RenameRequestContext, payload: unknown, transportSucceeded: boolean): void => {
    if (!transportSucceeded || !renameResponseSucceeded(payload) || !renameContextIsActive(context))
      return
    const snapshot = currentSnapshot
    if (!snapshot
      || snapshot.captureGeneration !== listCaptureGeneration
      || snapshot.route !== context.route
      || !snapshot.files.some(file => file.fileId === context.fileId))
      return

    const seed = listAccumulator.currentSeed()
    const accumulated = seed?.route === snapshot.route && seed.directory === snapshot.directory
      ? listAccumulator.renameFile(context.fileId, context.newName)
      : undefined
    const updatedSeed = accumulated ? listAccumulator.currentSeed() : undefined
    const files = accumulated ?? snapshot.files.map(file => file.fileId === context.fileId
      ? { ...file, fileName: context.newName }
      : { ...file })
    currentSnapshot = {
      ...snapshot,
      files: files.map(file => ({ ...file })),
    }
    rememberSnapshot(currentSnapshot, updatedSeed)
    listeners.forEach((scope, listener) => {
      if (scope.route === snapshot.route && (!scope.directory || scope.directory === snapshot.directory))
        listener(files.map(file => ({ ...file })))
    })
  }
  const invalidateListCaptures = (): void => {
    listCaptureGeneration += 1
    currentSnapshot = null
    listAccumulator.invalidate()
  }

  const clearListState = (notifyListeners: boolean): void => {
    invalidateListCaptures()
    snapshotHistory.clear()
    if (notifyListeners)
      listeners.forEach((_scope, listener) => listener([]))
  }

  const captureHeaders = (url: string, headers: Headers | Record<string, string>) => {
    if (!isApiUrl(url) || !matchesPath(url, CONTEXT_PATHS))
      return
    const copied = copyPrivateHeaders(headers)
    if (!copied.authorization)
      return
    if (requestHeaders?.authorization && requestHeaders.authorization !== copied.authorization)
      clearListState(true)
    requestHeaders = copied
    latestContext = { authorization: copied.authorization!, did: copied.did || '', dt: copied.dt || '4', smid: copied.smid, capturedAt: Date.now() }
    authListeners.forEach(listener => listener({ ...latestContext! }))
    readyWaiters.forEach(resolve => resolve())
    readyWaiters.clear()
  }

  const publishPayload = (context: ListRequestContext | undefined, payload: unknown) => {
    if (!context || !contextIsActive(context)) return
    const files = listAccumulator.publish(context, payload, currentRoute())
    if (!files) return
    currentSnapshot = {
      route: context.route,
      directory: context.directory,
      captureGeneration: context.captureGeneration,
      files: files.map(file => ({ ...file })),
    }
    rememberSnapshot(currentSnapshot, listAccumulator.snapshot(context))
    listeners.forEach((scope, listener) => {
      if (scope.route === context.route && (!scope.directory || scope.directory === context.directory))
        listener(files.map(file => ({ ...file })))
    })
  }

  const wrappedFetch: typeof target.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = typeof target.Request === 'function' && input instanceof target.Request ? input : undefined
    const url = request?.url ?? String(input)
    const mergedHeaders = new target.Headers(request?.headers)
    new target.Headers(init?.headers).forEach((value, key) => mergedHeaders.set(key, value))
    captureHeaders(url, mergedHeaders)
    let listContext: ListRequestContext | undefined
    let renameContext: RenameRequestContext | undefined
    const capturesList = listeners.size && isApiUrl(url) && matchesPath(url, LIST_PATHS)
    const capturesRename = listeners.size && isApiUrl(url) && pathnameOf(url) === RENAME_PATH
    if (capturesList || capturesRename) {
      // Snapshot ownership before any asynchronous Request-body read. An
      // off→on transition while clone().json() is pending must not transfer
      // the old request into the new capture generation.
      const requestCaptureGeneration = listCaptureGeneration
      const requestRoute = currentRoute()
      let body = parseRequestBody(init?.body)
      if (!Object.keys(body).length && request) {
        try {
          body = asRecord(await request.clone().json()) ?? {}
        }
        catch {
          // A non-JSON request body has no list or rename context.
        }
      }
      if (capturesList) {
        const requestDirectory = listDirectory(body)
        if (hasMatchingListSubscriber(requestRoute, requestDirectory))
          listContext = listAccumulator.begin(url, body, requestRoute, requestCaptureGeneration)
      }
      if (capturesRename)
        renameContext = renameRequestContext(body, requestRoute, requestCaptureGeneration)
    }
    const response = await originalFetch.call(target, input, init)
    if (listContext && contextIsActive(listContext)) {
      const context = listContext
      // Read the body without parsing first. Unsubscribe/route changes can then
      // invalidate the capture before JSON.parse or publication occurs.
      void response.clone().text().then((text) => {
        if (!contextIsActive(context)) return
        publishPayload(context, JSON.parse(text) as unknown)
      }).catch(() => undefined)
    }
    if (renameContext) {
      const context = renameContext
      void response.clone().text().then((text) => {
        publishRename(context, JSON.parse(text) as unknown, response.ok)
      }).catch(() => undefined)
    }
    return response
  }
  target.fetch = wrappedFetch

  const wrappedOpen: typeof originalOpen = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    xhrStates.set(this, { method, url: String(url), headers: {} })
    return Reflect.apply(originalOpen, this, [method, url, ...rest])
  } as typeof originalOpen
  xhrPrototype.open = wrappedOpen

  const wrappedSetRequestHeader: typeof originalSetRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    const state = xhrStates.get(this)
    if (state)
      state.headers[name.toLowerCase()] = value
    return originalSetRequestHeader.call(this, name, value)
  }
  xhrPrototype.setRequestHeader = wrappedSetRequestHeader

  const wrappedSend: typeof originalSend = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const state = xhrStates.get(this)
    if (state) {
      captureHeaders(state.url, state.headers)
      const capturesList = listeners.size && isApiUrl(state.url) && matchesPath(state.url, LIST_PATHS)
      const capturesRename = listeners.size && isApiUrl(state.url) && pathnameOf(state.url) === RENAME_PATH
      if (capturesList || capturesRename) {
        const requestBody = parseRequestBody(body)
        const requestRoute = currentRoute()
        if (capturesList) {
          const requestDirectory = listDirectory(requestBody)
          if (hasMatchingListSubscriber(requestRoute, requestDirectory))
            state.listContext = listAccumulator.begin(state.url, requestBody, requestRoute, listCaptureGeneration)
        }
        if (capturesRename)
          state.renameContext = renameRequestContext(requestBody, requestRoute, listCaptureGeneration)
        this.addEventListener('loadend', () => {
          try {
            const listContext = state.listContext
            const renameContext = state.renameContext
            if ((!listContext || !contextIsActive(listContext)) && !renameContext)
              return
            const payload: unknown = this.responseType === 'json' ? this.response : JSON.parse(this.responseText)
            if (listContext && contextIsActive(listContext))
              publishPayload(listContext, payload)
            if (renameContext)
              publishRename(renameContext, payload, this.status >= 200 && this.status < 300)
          }
          catch {
            // A non-JSON or inaccessible response is intentionally ignored.
          }
        }, { once: true })
      }
    }
    return originalSend.call(this, body)
  }
  xhrPrototype.send = wrappedSend

  const bridge: NetworkBridge = {
    async requestJson<T>(path: string, body: RequestBody, signal?: AbortSignal): Promise<JsonResponse<T>> {
      if (!requestHeaders)
        throw new BridgeUnavailableError()
      const requestInit: RequestInit = {
        method: 'POST',
        headers: {
          ...requestHeaders,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }
      if (signal)
        requestInit.signal = signal
      const response = await originalFetch.call(target, `${GUANGYA_API_ORIGIN}${path}`, requestInit)
      if (!response.ok)
        throw new Error(`HTTP_${response.status}`)
      return await response.json() as JsonResponse<T>
    },
    subscribe(listener, scope = {}) {
      const route = scope.route ?? currentRoute()
      if (!listeners.size) invalidateListCaptures()
      listeners.set(listener, { route, directory: scope.directory })
      const snapshot = route === currentRoute() && scope.directory
        && currentSnapshot && currentSnapshot.captureGeneration === listCaptureGeneration
        && currentSnapshot.route === route
        && scope.directory === currentSnapshot.directory
        ? currentSnapshot
        : matchingHistoricalSnapshot(route, scope.directory)
      if (snapshot) {
        restoreAccumulator(snapshot)
        listener(snapshot.files.map(file => ({ ...file })))
      }
      let subscribed = true
      return () => {
        if (!subscribed) return
        subscribed = false
        listeners.delete(listener)
        if (!listeners.size) invalidateListCaptures()
      }
    },
    getCurrentFiles(scope = {}) {
      const route = scope.route ?? currentRoute()
      const snapshot = route === currentRoute() && scope.directory
        && currentSnapshot && currentSnapshot.captureGeneration === listCaptureGeneration
        && currentSnapshot.route === route
        && scope.directory === currentSnapshot.directory
        ? currentSnapshot
        : matchingHistoricalSnapshot(route, scope.directory)
      if (snapshot)
        restoreAccumulator(snapshot)
      return snapshot?.files.map(file => ({ ...file })) ?? []
    },
    getCurrentSnapshot() {
      if (!currentSnapshot || currentSnapshot.captureGeneration !== listCaptureGeneration) return null
      return { route: currentSnapshot.route, directory: currentSnapshot.directory, files: currentSnapshot.files.map(file => ({ ...file })) }
    },
    getAuthContext() { return latestContext ? { ...latestContext } : null },
    clearAuthContext() {
      latestContext = null
      requestHeaders = undefined
      clearListState(true)
    },
    onAuthContext(listener) {
      authListeners.add(listener)
      if (latestContext) listener({ ...latestContext })
      return () => authListeners.delete(listener)
    },
    waitUntilReady(signal) {
      if (requestHeaders)
        return Promise.resolve()
      if (signal?.aborted)
        return Promise.reject(abortError())
      return new Promise<void>((resolve, reject) => {
        const done = () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = () => {
          readyWaiters.delete(done)
          reject(abortError())
        }
        readyWaiters.add(done)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    dispose() {
      if (disposed)
        return
      disposed = true
      if (target.fetch === wrappedFetch)
        target.fetch = originalFetch
      if (xhrPrototype.open === wrappedOpen) xhrPrototype.open = originalOpen
      if (xhrPrototype.setRequestHeader === wrappedSetRequestHeader) xhrPrototype.setRequestHeader = originalSetRequestHeader
      if (xhrPrototype.send === wrappedSend) xhrPrototype.send = originalSend
      listeners.clear()
      invalidateListCaptures()
      snapshotHistory.clear()
      authListeners.clear()
      readyWaiters.clear()
      requestHeaders = undefined
      latestContext = null
      if (marked[BRIDGE_SYMBOL] === bridge) delete marked[BRIDGE_SYMBOL]
      if (activeBridge === bridge) activeBridge = undefined
    },
   }
  marked[BRIDGE_SYMBOL] = bridge
  activeBridge = bridge
  return bridge
}

export function installAuthCapture(pageWindow: Window & typeof globalThis = unsafeWindow): NetworkBridge {
  return createNetworkBridge(pageWindow)
}

function bridgeOrInstall(): NetworkBridge {
  return activeBridge ?? installAuthCapture()
}

export function getAuthContext(): AuthContext | null { return activeBridge?.getAuthContext?.() ?? null }
export function clearAuthContext(): void { activeBridge?.clearAuthContext?.() }
export function onAuthContext(listener: (context: AuthContext) => void): () => void {
  return bridgeOrInstall().onAuthContext?.(listener) ?? (() => undefined)
}
export function subscribeFileList(listener: (files: VideoFileRecord[]) => void, scope?: FileListScope): () => void {
  return bridgeOrInstall().subscribe(listener, scope)
}
export function getCurrentVideoFiles(scope?: FileListScope): VideoFileRecord[] { return activeBridge?.getCurrentFiles?.(scope) ?? [] }
export function waitForAuthContext(options: { signal?: AbortSignal, timeoutMs?: number } = {}): Promise<AuthContext> {
  const current = getAuthContext()
  if (current) return Promise.resolve(current)
  const { signal, timeoutMs = 30_000 } = options
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let off: () => void = () => undefined
    const cleanup = () => { off(); signal?.removeEventListener('abort', onAbort); if (timer) clearTimeout(timer) }
    const onAbort = () => { cleanup(); reject(signal?.reason ?? abortError()) }
    off = onAuthContext((context) => { cleanup(); resolve(context) })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) return onAbort()
    timer = setTimeout(() => { cleanup(); reject(new Error('等待光鸭网盘登录鉴权超时，请刷新页面后重试')) }, timeoutMs)
  })
}
