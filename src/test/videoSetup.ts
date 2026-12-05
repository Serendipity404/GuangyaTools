import { Blob as NodeBlob } from 'node:buffer'
import 'fake-indexeddb/auto'

// fake-indexeddb uses Node's structured clone; align the test realm's Blob with it.
Object.defineProperty(globalThis, 'Blob', {
  configurable: true,
  writable: true,
  value: NodeBlob,
})
