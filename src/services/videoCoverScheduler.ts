export type VideoCoverTaskPriority = number | (() => number)

interface QueueItem<T> {
  sequence: number
  priority: VideoCoverTaskPriority
  signal: AbortSignal | undefined
  task: () => Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
  onAbort: (() => void) | undefined
}

function abortError(): DOMException {
  return new DOMException('操作已取消', 'AbortError')
}

function taskPriority(item: QueueItem<unknown>): number {
  const value = typeof item.priority === 'function' ? item.priority() : item.priority
  return Number.isFinite(value) ? value : 0
}

export class VideoCoverScheduler {
  private active = 0
  private sequence = 0
  private drainScheduled = false
  private readonly queue: Array<QueueItem<unknown>> = []

  constructor(readonly maxConcurrent = 3) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1)
      throw new TypeError('maxConcurrent must be a positive integer')
  }

  get activeCount(): number {
    return this.active
  }

  get queuedCount(): number {
    return this.queue.length
  }

  run<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
    priority: VideoCoverTaskPriority = 0,
  ): Promise<T> {
    if (signal?.aborted)
      return Promise.reject(abortError())

    let item!: QueueItem<T>
    const promise = new Promise<T>((resolve, reject) => {
      item = { sequence: this.sequence++, priority, signal, task, resolve, reject, onAbort: undefined }
      if (signal) {
        item.onAbort = () => {
          const index = this.queue.indexOf(item as QueueItem<unknown>)
          if (index >= 0) {
            this.queue.splice(index, 1)
            reject(abortError())
          }
        }
        signal.addEventListener('abort', item.onAbort, { once: true })
      }
      this.queue.push(item as QueueItem<unknown>)
    })

    this.scheduleDrain()
    return promise
  }

  private scheduleDrain(): void {
    if (this.drainScheduled)
      return
    this.drainScheduled = true
    queueMicrotask(() => {
      this.drainScheduled = false
      this.drain()
    })
  }

  private takeNext(): QueueItem<unknown> | undefined {
    let bestIndex = 0
    for (let index = 1; index < this.queue.length; index += 1) {
      const candidate = this.queue[index]!
      const best = this.queue[bestIndex]!
      const priorityDifference = taskPriority(candidate) - taskPriority(best)
      if (priorityDifference > 0 || (priorityDifference === 0 && candidate.sequence < best.sequence))
        bestIndex = index
    }
    return this.queue.splice(bestIndex, 1)[0]
  }

  private drain(): void {
    while (this.active < this.maxConcurrent && this.queue.length) {
      const item = this.takeNext()
      if (!item)
        return
      if (item.onAbort)
        item.signal?.removeEventListener('abort', item.onAbort)
      if (item.signal?.aborted) {
        item.reject(abortError())
        continue
      }
      this.active += 1
      void item.task()
        .then(item.resolve, item.reject)
        .finally(() => {
          this.active -= 1
          this.drain()
        })
    }
  }
}

export const videoCoverScheduler = new VideoCoverScheduler(6)
