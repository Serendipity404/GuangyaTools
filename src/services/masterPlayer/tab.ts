import type { VideoFileRecord } from '../../types/guangya'

export interface MasterRequest {
  file: VideoFileRecord
  directory: string
  account?: string
  tab?: boolean
}

// Only an opaque rendezvous ID is put in the URL. Each tab signs its own requests.
export function openMasterTab({ file, account, directory }: MasterRequest): boolean {
  if (!account || typeof BroadcastChannel === 'undefined' || !crypto.randomUUID) return false
  const key = crypto.randomUUID()
  const channel = new BroadcastChannel(`gya-${key}`)
  const timeout = setTimeout(() => channel.close(), 30000)
  channel.onmessage = ({ data }) => {
    if (data !== 'ready') return
    channel.postMessage({ file: { fileId: file.fileId, fileName: file.fileName }, account, directory, tab: true })
    clearTimeout(timeout)
    channel.close()
  }
  const url = new URL(location.pathname, location.origin)
  url.hash = location.hash.split('?')[0]
  url.searchParams.set('gya-player', key)
  const tab = window.open(url.href, '_blank')
  if (tab) {
    tab.opener = null
    return true
  }
  clearTimeout(timeout)
  channel.close()
  return false
}

export function receiveMasterTab(): Promise<MasterRequest | undefined> | undefined {
  const url = new URL(location.href)
  const key = url.searchParams.get('gya-player')
  if (!key || !/^[\da-f-]{36}$/i.test(key) || typeof BroadcastChannel === 'undefined') return
  url.searchParams.delete('gya-player')
  history.replaceState(history.state, '', url.href)
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(`gya-${key}`)
    const timer = setTimeout(() => {
      channel.close()
      resolve(undefined)
    }, 15000)
    channel.onmessage = ({ data }) => {
      if (!data?.tab || !data.account || !data.file?.fileId || typeof data.file.fileName !== 'string') return
      clearTimeout(timer)
      channel.close()
      resolve(data)
    }
    channel.postMessage('ready')
  })
}
