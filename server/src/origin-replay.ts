import type { Prisma, PrismaClient } from '@prisma/client'

function transaction<T>(db: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<T>) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL synchronous_commit = on`
    await tx.$executeRaw`SET LOCAL statement_timeout = '750ms'`
    await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`
    return work(tx)
  }, { maxWait: 500, timeout: 1500, isolationLevel: 'ReadCommitted' })
}

// Only the outer commit acknowledgment can authorize routing. An unknown outcome
// consumes this attempt permanently, even if the underlying operation finishes later.
export async function reserveNonce(db: PrismaClient, nonce: string, time: string) {
  const end = performance.now() + 2000
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Reservation timeout')), 2000)
  })
  try {
    const result = await Promise.race([transaction(db, async tx => {
      const rows = await tx.$queryRaw<{ admitted: boolean }[]>`
        SELECT public.reserve_origin_nonce(${Buffer.from(nonce, 'hex')}::bytea, ${BigInt(time)}::bigint) AS admitted`
      if (rows.length !== 1 || typeof rows[0].admitted !== 'boolean') throw new Error('Invalid reservation')
      return rows[0].admitted
    }), deadline])
    if (performance.now() >= end || typeof result !== 'boolean') throw new Error('Uncertain reservation')
    return result
  } finally {
    clearTimeout(timer)
  }
}

export function pruneNonces(db: PrismaClient) {
  return transaction(db, async tx => {
    const [row] = await tx.$queryRaw<{ removed: number }[]>`SELECT public.prune_origin_nonces() AS removed`
    return row.removed
  })
}

export function startReplayMaintenance(db: PrismaClient) {
  let running: Promise<void> | undefined
  let stopped = false
  // Only the threshold matters: 3 means three or more consecutive outcomes.
  const streakCap = 3
  let saturated = 0
  let skipped = 0
  let pressure = 0
  let nextWarning = 0

  async function cleanup() {
    const start = performance.now()
    let deleted = 0
    let batches = 0
    let status = 'failed'
    try {
      while (!stopped && batches < 3) {
        const n = await pruneNonces(db)
        if (!Number.isInteger(n) || n < -1 || n > 500) throw new Error('Invalid cleanup result')
        batches++
        saturated = n === 500 ? Math.min(streakCap, saturated + 1) : 0
        skipped = n === -1 ? Math.min(streakCap, skipped + 1) : 0
        if (n === -1) {
          status = 'skipped'
          break
        }
        deleted += n
        status = n === 500 ? 'saturated' : deleted ? 'deleted' : 'empty'
        if (n !== 500) break
      }
    } catch {
      saturated = skipped = 0
      status = 'failed'
    }
    // A partial or empty batch is the only evidence of headroom. Count
    // pressured intervals, even when a skip interrupts a full-batch streak.
    if (status === 'empty' || status === 'deleted') pressure = 0
    else pressure = Math.min(3, pressure + 1)
    const now = performance.now()
    const metrics = { status, deleted, batches, durationMs: Math.round(now - start), saturated, skipped, pressure }
    if ((pressure >= 3 || saturated >= 3 || skipped >= 3 || status === 'failed') && now >= nextWarning) {
      nextWarning = now + 300000
      console.warn('Check replay backlog, lock waits and storage headroom.', metrics)
    } else {
      console.info('Origin replay cleanup', metrics)
    }
  }

  const timer = setInterval(() => {
    if (stopped || running) return
    running = cleanup().finally(() => { running = undefined })
  }, 30000)
  timer.unref()
  return async () => {
    stopped = true
    clearInterval(timer)
    await running
  }
}
