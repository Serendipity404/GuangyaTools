import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pageAdapter = vi.hoisted(() => {
  const currentDirectory = { id: '456', name: 'B-C', path: [{ id: '123', name: 'A' }, { id: '456', name: 'B-C' }] }
  type SelectedItem = { fileId: string; fileName: string; resType: 1 | 2 }
  const state = {
    selectionMode: 'none' as 'none' | 'partial' | 'all',
    selectedNames: [] as string[],
    selectedItems: [] as SelectedItem[],
    selectionResults: [] as Array<Promise<SelectedItem[]>>,
    listener: undefined as undefined | (() => void),
  }
  return {
    state,
    getCurrentDirectory: () => currentDirectory,
    getSelectedNames: () => state.selectedNames,
    getPageSelectionSnapshot: () => ({ mode: state.selectionMode, names: state.selectedNames }),
    observePageState: (listener: () => void) => { state.listener = listener; return () => { state.listener = undefined } },
    requestNativeRefresh: () => true,
    resolveSelectedItems: vi.fn(async () => state.selectionResults.length ? await state.selectionResults.shift()! : state.selectedItems),
    currentDirectoryAsItem: (directory: { id: string; name: string; path: Array<{ id: string; name: string }> }) => {
      const parents = directory.path.slice(0, -1)
      const parent = parents.at(-1)
      return {
        fileId: directory.id,
        fileName: directory.name,
        fileSize: 0,
        parentId: parent?.id || '',
        parentName: parent?.name || '',
        depth: parents.length,
        dirType: 0,
        resType: 2 as const,
        fileType: 0,
        ext: '',
        fullParentIds: parents.map((entry) => entry.id).join('/'),
        ctime: 0,
        utime: 0,
      }
    },
  }
})

const authCapture = vi.hoisted(() => {
  const context = { authorization: 'Bearer fixture', did: 'fixture', dt: '4', capturedAt: 1 }
  const state = { listener: undefined as undefined | ((next: typeof context) => void) }
  return { context, state }
})

vi.mock('@/services/authCapture', () => ({
  getAuthContext: () => authCapture.context,
  onAuthContext: (listener: typeof authCapture.state.listener) => {
    authCapture.state.listener = listener
    listener?.(authCapture.context)
    return () => { authCapture.state.listener = undefined }
  },
  waitForAuthContext: async () => authCapture.context,
  clearAuthContext: () => undefined,
}))

const guangyaApi = vi.hoisted(() => {
  const state = {
    children: [] as Array<{ fileId: string; fileName: string; resType: 1 | 2 }>,
    listError: null as Error | null,
  }
  const listAllChildren = vi.fn(async () => {
    if (state.listError) throw state.listError
    return state.children
  })
  return { state, listAllChildren }
})

vi.mock('@/services/guangyaApi', () => ({
  GuangyaApi: class {
    listAllChildren = guangyaApi.listAllChildren
    listAllChildrenDetailed = async () => ({ items: [], complete: true, observedTotal: 0 })
    walkDescendants = async () => ({ items: [], directories: [], files: [], complete: true })
    renameItem = async () => undefined
    moveItems = async () => 'task'
    trashItems = async () => 'task'
    waitTask = async () => undefined
  },
}))

vi.mock('@/services/pageAdapter', () => ({
  getCurrentDirectory: pageAdapter.getCurrentDirectory,
  getSelectedNames: pageAdapter.getSelectedNames,
  getPageSelectionSnapshot: pageAdapter.getPageSelectionSnapshot,
  observePageState: pageAdapter.observePageState,
  requestNativeRefresh: pageAdapter.requestNativeRefresh,
  resolveSelectedItems: pageAdapter.resolveSelectedItems,
  currentDirectoryAsItem: pageAdapter.currentDirectoryAsItem,
}))

import App from '@/App.vue'

const FlattenPanelStub = {
  name: 'FlattenPanel',
  props: ['directories', 'currentDirectoryMode'],
  template: '<div data-test="flatten-panel">{{ directories[0]?.fileName }}|{{ currentDirectoryMode }}</div>',
}
const BatchRenamePanelStub = {
  name: 'BatchRenamePanel',
  props: ['items', 'currentDirectoryMode'],
  template: '<div data-test="batch-rename-panel">{{ items.length }}|{{ currentDirectoryMode }}</div>',
}
const global = { stubs: { CleanerPanel: true, BatchRenamePanel: BatchRenamePanelStub, FlattenPanel: FlattenPanelStub } }

beforeEach(() => {
  pageAdapter.state.selectionMode = 'none'
  pageAdapter.state.selectedNames = []
  pageAdapter.state.selectedItems = []
  pageAdapter.state.selectionResults = []
  pageAdapter.state.listener = undefined
  pageAdapter.resolveSelectedItems.mockClear()
  authCapture.state.listener = undefined
  guangyaApi.state.children = []
  guangyaApi.state.listError = null
  guangyaApi.listAllChildren.mockClear()
})

function flattenButton(wrapper: ReturnType<typeof mount>) {
  const button = wrapper.findAll('button').find((entry) => entry.text().includes('解散子目录'))
  expect(button, 'missing flatten button').toBeTruthy()
  return button!
}

async function openFlatten(wrapper: ReturnType<typeof mount>) {
  await flushPromises()
  await flattenButton(wrapper).trigger('click')
  await flushPromises()
}

function batchRenameButton(wrapper: ReturnType<typeof mount>) {
  const button = wrapper.findAll('button').find((entry) => entry.text().includes('批量重命名'))
  expect(button, 'missing batch rename button').toBeTruthy()
  return button!
}

async function openBatchRename(wrapper: ReturnType<typeof mount>) {
  await flushPromises()
  await batchRenameButton(wrapper).trigger('click')
  await flushPromises()
}

describe('App batch rename entry without a selection', () => {
  it('loads all direct children and opens current-directory mode', async () => {
    guangyaApi.state.children = [
      { fileId: 'folder', fileName: 'Folder', resType: 2 },
      { fileId: 'file', fileName: 'note.txt', resType: 1 },
    ]
    const wrapper = mount(App, { global })

    expect(batchRenameButton(wrapper).text()).toContain('当前目录')
    expect(batchRenameButton(wrapper).attributes('disabled')).toBeUndefined()

    await openBatchRename(wrapper)

    expect(guangyaApi.listAllChildren).toHaveBeenCalledWith('456')
    expect(wrapper.get('[data-test="batch-rename-panel"]').text()).toBe('2|true')
    wrapper.unmount()
  })

  it('shows a notice and opens no panel for an empty current directory', async () => {
    const wrapper = mount(App, { global })

    await openBatchRename(wrapper)

    expect(wrapper.find('[data-test="batch-rename-panel"]').exists()).toBe(false)
    expect(wrapper.get('.gya-notice').text()).toContain('当前目录没有可重命名的文件或文件夹')
    wrapper.unmount()
  })

  it('reports a current-directory listing failure without opening the panel', async () => {
    guangyaApi.state.listError = new Error('目录列表读取失败')
    const wrapper = mount(App, { global })

    await openBatchRename(wrapper)

    expect(wrapper.find('[data-test="batch-rename-panel"]').exists()).toBe(false)
    expect(wrapper.get('.gya-notice').text()).toContain('批量重命名读取失败：目录列表读取失败')
    wrapper.unmount()
  })

  it('keeps selected items as the batch and does not enter current-directory mode', async () => {
    pageAdapter.state.selectionMode = 'partial'
    pageAdapter.state.selectedNames = ['note.txt']
    pageAdapter.state.selectedItems = [{ fileId: 'file', fileName: 'note.txt', resType: 1 }]
    guangyaApi.state.children = [{ fileId: 'other', fileName: 'other.txt', resType: 1 }]
    const wrapper = mount(App, { global })

    await openBatchRename(wrapper)

    expect(wrapper.get('[data-test="batch-rename-panel"]').text()).toBe('1|false')
    expect(guangyaApi.listAllChildren).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})

describe('App flatten entry without a selection', () => {
  it('dissolves the current directory when nothing is selected and it has subdirectories', async () => {
    pageAdapter.state.selectedNames = []
    pageAdapter.state.selectedItems = []
    guangyaApi.state.children = [
      { fileId: 'sub', fileName: 'Sub', resType: 2 },
      { fileId: 'file', fileName: 'note.txt', resType: 1 },
    ]
    const wrapper = mount(App, { global })

    expect(flattenButton(wrapper).text()).toContain('当前目录')
    expect(flattenButton(wrapper).attributes('disabled')).toBeUndefined()

    await openFlatten(wrapper)

    expect(guangyaApi.listAllChildren).toHaveBeenCalledWith('456')
    const panel = wrapper.get('[data-test="flatten-panel"]')
    expect(panel.text()).toBe('B-C|true')
    wrapper.unmount()
  })

  it('shows a notice and opens no panel when the current directory has no subdirectories', async () => {
    pageAdapter.state.selectedNames = []
    pageAdapter.state.selectedItems = []
    guangyaApi.state.children = [{ fileId: 'file', fileName: 'note.txt', resType: 1 }]
    const wrapper = mount(App, { global })

    await openFlatten(wrapper)

    expect(wrapper.find('[data-test="flatten-panel"]').exists()).toBe(false)
    expect(wrapper.get('.gya-notice').text()).toContain('当前目录没有子目录，无需解散')
    wrapper.unmount()
  })

  it('keeps the files-only warning instead of silently flattening the current directory', async () => {
    pageAdapter.state.selectionMode = 'partial'
    pageAdapter.state.selectedNames = ['note.txt']
    pageAdapter.state.selectedItems = [{ fileId: 'file', fileName: 'note.txt', resType: 1 }]
    guangyaApi.state.children = [{ fileId: 'sub', fileName: 'Sub', resType: 2 }]
    const wrapper = mount(App, { global })

    await openFlatten(wrapper)

    expect(wrapper.find('[data-test="flatten-panel"]').exists()).toBe(false)
    expect(wrapper.get('.gya-notice').text()).toContain('文件项不会参与解散')
    expect(guangyaApi.listAllChildren).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('still dissolves selected folders with the current-directory mode off', async () => {
    pageAdapter.state.selectionMode = 'partial'
    pageAdapter.state.selectedNames = ['A']
    pageAdapter.state.selectedItems = [{ fileId: 'folder', fileName: 'A', resType: 2 }]
    guangyaApi.state.children = []
    const wrapper = mount(App, { global })

    await openFlatten(wrapper)

    const panel = wrapper.get('[data-test="flatten-panel"]')
    expect(panel.text()).toBe('A|false')
    expect(guangyaApi.listAllChildren).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows full select-all totals while counting only folders for flatten', async () => {
    pageAdapter.state.selectionMode = 'all'
    pageAdapter.state.selectedNames = ['only-visible-row']
    pageAdapter.state.selectedItems = [
      { fileId: 'folder-a', fileName: 'A', resType: 2 },
      { fileId: 'file-a', fileName: 'a.txt', resType: 1 },
      { fileId: 'folder-b', fileName: 'B', resType: 2 },
      { fileId: 'file-b', fileName: 'b.txt', resType: 1 },
    ]
    const wrapper = mount(App, { global })
    await flushPromises()

    expect(flattenButton(wrapper).text()).toContain('(2)')
    const renameButton = wrapper.findAll('button').find((entry) => entry.text().includes('批量重命名'))!
    expect(renameButton.text()).toContain('(4)')
    await renameButton.trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="batch-rename-panel"]').text()).toBe('4|false')
    wrapper.unmount()
  })

  it('uses separate mixed-selection totals for rename and flatten', async () => {
    pageAdapter.state.selectionMode = 'partial'
    pageAdapter.state.selectedNames = ['A', 'a.txt', 'b.txt']
    pageAdapter.state.selectedItems = [
      { fileId: 'folder-a', fileName: 'A', resType: 2 },
      { fileId: 'file-a', fileName: 'a.txt', resType: 1 },
      { fileId: 'file-b', fileName: 'b.txt', resType: 1 },
    ]
    const wrapper = mount(App, { global })
    await flushPromises()

    expect(flattenButton(wrapper).text()).toContain('(1)')
    const renameButton = wrapper.findAll('button').find((entry) => entry.text().includes('批量重命名'))!
    expect(renameButton.text()).toContain('(3)')
    wrapper.unmount()
  })

  it('does not restart an active selection summary for repeated same-account auth notifications', async () => {
    let resolveSelection!: (items: Array<{ fileId: string; fileName: string; resType: 1 | 2 }>) => void
    pageAdapter.state.selectionMode = 'all'
    pageAdapter.state.selectedNames = ['visible']
    pageAdapter.state.selectionResults = [new Promise((resolve) => { resolveSelection = resolve })]
    const wrapper = mount(App, { global })
    await Promise.resolve()

    expect(pageAdapter.resolveSelectedItems).toHaveBeenCalledTimes(1)
    authCapture.state.listener?.({ ...authCapture.context, capturedAt: 2 })
    authCapture.state.listener?.({ ...authCapture.context, capturedAt: 3 })
    await Promise.resolve()
    expect(pageAdapter.resolveSelectedItems).toHaveBeenCalledTimes(1)

    resolveSelection([
      { fileId: 'folder', fileName: 'Folder', resType: 2 },
      { fileId: 'file', fileName: 'file.txt', resType: 1 },
    ])
    await flushPromises()
    expect(flattenButton(wrapper).text()).toContain('(1)')
    expect(wrapper.findAll('button').find((entry) => entry.text().includes('批量重命名'))!.text()).toContain('(2)')
    wrapper.unmount()
  })

  it('leaves loading after a selection summary failure and retries from the action button', async () => {
    pageAdapter.state.selectionMode = 'all'
    pageAdapter.state.selectedNames = ['visible']
    pageAdapter.state.selectionResults = [
      Promise.reject(new Error('列表读取失败')),
      Promise.resolve([
        { fileId: 'folder', fileName: 'Folder', resType: 2 },
        { fileId: 'file', fileName: 'file.txt', resType: 1 },
      ]),
    ]
    const wrapper = mount(App, { global })
    await flushPromises()

    const failedRename = wrapper.findAll('button').find((entry) => entry.text().includes('批量重命名'))!
    expect(failedRename.text()).toContain('重新读取选择')
    expect(failedRename.attributes('disabled')).toBeUndefined()
    expect(wrapper.get('.gya-notice').text()).toContain('列表读取失败')

    await failedRename.trigger('click')
    await flushPromises()
    expect(pageAdapter.resolveSelectedItems).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('button').find((entry) => entry.text().includes('批量重命名'))!.text()).toContain('(2)')
    expect(flattenButton(wrapper).text()).toContain('(1)')
    wrapper.unmount()
  })

  it('ignores an older selection summary that resolves after a newer one', async () => {
    let resolveOld!: (items: Array<{ fileId: string; fileName: string; resType: 1 | 2 }>) => void
    let resolveNew!: (items: Array<{ fileId: string; fileName: string; resType: 1 | 2 }>) => void
    pageAdapter.state.selectionMode = 'partial'
    pageAdapter.state.selectedNames = ['old']
    pageAdapter.state.selectionResults = [
      new Promise((resolve) => { resolveOld = resolve }),
      new Promise((resolve) => { resolveNew = resolve }),
    ]
    const wrapper = mount(App, { global })
    await Promise.resolve()

    pageAdapter.state.selectionMode = 'all'
    pageAdapter.state.selectedNames = ['visible']
    pageAdapter.state.listener?.()
    await Promise.resolve()
    resolveNew([
      { fileId: 'folder-a', fileName: 'A', resType: 2 },
      { fileId: 'folder-b', fileName: 'B', resType: 2 },
      { fileId: 'file-a', fileName: 'a.txt', resType: 1 },
      { fileId: 'file-b', fileName: 'b.txt', resType: 1 },
    ])
    await flushPromises()
    resolveOld([{ fileId: 'old', fileName: 'old', resType: 1 }])
    await flushPromises()

    expect(flattenButton(wrapper).text()).toContain('(2)')
    expect(wrapper.findAll('button').find((entry) => entry.text().includes('批量重命名'))!.text()).toContain('(4)')
    wrapper.unmount()
  })
})
