export type RequestTicket = {
  signal: AbortSignal
  isCurrent: () => boolean
  commit: (apply: () => void) => void
}

type RequestOptions = {
  start?: () => void
  error?: (error: unknown) => void
  finish?: () => void
}

export function createRequestScope(isViewCurrent = () => true, session?: AbortSignal) {
  const requests = new Map<string, AbortController>()
  let active = true

  function cancel(key: string) {
    const controller = requests.get(key)
    requests.delete(key)
    controller?.abort()
  }

  function cancelAll() {
    for (const key of requests.keys()) cancel(key)
  }

  async function run(key: string, work: (request: RequestTicket) => Promise<void>, options: RequestOptions = {}) {
    if (!active || !isViewCurrent() || session?.aborted || requests.has(key)) return
    const controller = new AbortController()
    requests.set(key, controller)
    const signal = session ? AbortSignal.any([controller.signal, session]) : controller.signal
    const isCurrent = () => active && !signal.aborted && isViewCurrent() && requests.get(key) === controller
    const commit = (apply: () => void) => { if (isCurrent()) apply() }

    try {
      commit(() => options.start?.())
      if (isCurrent()) await work({ signal, isCurrent, commit })
    } catch (error) {
      commit(() => options.error?.(error))
    } finally {
      const current = isCurrent()
      if (requests.get(key) === controller) requests.delete(key)
      controller.abort()
      if (current) options.finish?.()
    }
  }

  return {
    run, cancel, cancelAll,
    activate: () => { active = true },
    deactivate: () => { active = false; cancelAll() },
  }
}

export type SessionIdentity = { generation: number; signal: AbortSignal }

export function createSessionState() {
  let generation = 0
  let controller: AbortController | undefined

  function end() {
    const previous = controller
    controller = undefined
    generation++
    previous?.abort()
  }

  return {
    start(): SessionIdentity {
      end()
      controller = new AbortController()
      return { generation, signal: controller.signal }
    },
    end,
    expire(identity: SessionIdentity) {
      if (identity.generation !== generation || identity.signal !== controller?.signal) return false
      end()
      return true
    },
  }
}
