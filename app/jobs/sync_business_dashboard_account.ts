import { Job } from '@adonisjs/queue'
import type { JobOptions } from '@adonisjs/queue/types'
import { syncBusinessDashboardAccount } from '#services/business_dashboard_sync_service'
import logger from '@adonisjs/core/services/logger'
import Ws from '#services/ws'
import redis from '@adonisjs/redis/services/main'

export interface SyncBusinessDashboardAccountPayload {
  accountId: number
  userId: number
  type?: string
  gstType?: string
}

/**
 * Background BullMQ job for full Business Dashboard account synchronization.
 * Mirrors SyncMeeshoAdsAccountJob architecture identically.
 */
export default class SyncBusinessDashboardAccountJob extends Job<SyncBusinessDashboardAccountPayload> {
  static options: JobOptions = {
    queue: 'default',
    maxRetries: 0,
  }

  static async dispatchIfNotRunning(
    payload: SyncBusinessDashboardAccountPayload
  ): Promise<{ queued: boolean; reason?: string }> {
    const lockKey = `meesho:business_dashboard:sync:${payload.accountId}`
    const existingLock = await redis.get(lockKey)

    if (existingLock) {
      logger.info(
        { accountId: payload.accountId, lockKey, existingLock },
        '[SyncBusinessDashboardAccountJob] Sync already running — skipping dispatch'
      )
      return { queued: false, reason: 'already_running' }
    }

    await SyncBusinessDashboardAccountJob.dispatch(payload)
    logger.info(
      { accountId: payload.accountId, userId: payload.userId },
      '[SyncBusinessDashboardAccountJob] Dispatched sync job'
    )
    return { queued: true }
  }

  async execute(): Promise<void> {
    const { accountId, userId, type, gstType } = this.payload || {}

    if (!accountId) {
      logger.error(
        { payload: this.payload },
        '[SyncBusinessDashboardAccountJob] Aborted: Missing or invalid accountId in job payload'
      )
      return
    }

    logger.info({ accountId, userId }, '[SyncBusinessDashboardAccountJob] Job started')

    try {
      const result = await syncBusinessDashboardAccount({
        accountId,
        userId,
        type,
        gstType,
        signal: this.signal,
      })

      if (result.success) {
        logger.info(
          {
            event: 'business_dashboard_sync_completed',
            accountId,
            syncRunId: result.syncRunId,
            records: result.processedRecords,
            totalRecords: result.totalRecords,
            pages: result.pagesProcessed,
            totalPages: result.totalPages,
            missingMarked: result.missingMarked,
            durationMs: result.durationMs,
          },
          '[SyncBusinessDashboardAccountJob] Sync completed successfully'
        )
      } else {
        logger.warn(
          {
            event: 'business_dashboard_sync_failed',
            accountId,
            syncRunId: result.syncRunId,
            pages: result.pagesProcessed,
            durationMs: result.durationMs,
            error: result.errorMessage,
          },
          '[SyncBusinessDashboardAccountJob] Sync failed — DB state preserved'
        )
      }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown job error'

      if (errorMsg.includes('already running')) {
        logger.info(
          { accountId, error: errorMsg },
          '[SyncBusinessDashboardAccountJob] Duplicate job skipped by lock'
        )
        return
      }

      logger.error(
        { accountId, userId, error: errorMsg },
        '[SyncBusinessDashboardAccountJob] Unexpected job error'
      )

      Ws.broadcast(`accounts/${userId}`, {
        type: 'business_dashboard.sync.failed',
        accountId,
        syncRunId: null,
        error: errorMsg,
      })

      throw err
    }
  }

  async failed(error: Error): Promise<void> {
    const { accountId, userId } = this.payload || {}
    if (!accountId) {
      logger.error(
        { payload: this.payload, error: error.message },
        '[SyncBusinessDashboardAccountJob] Job failed with missing accountId in payload'
      )
      return
    }

    logger.error(
      { accountId, userId, error: error.message },
      '[SyncBusinessDashboardAccountJob] Job permanently failed after exhausted retries'
    )

    Ws.broadcast(`accounts/${userId}`, {
      type: 'business_dashboard.sync.failed',
      accountId,
      syncRunId: null,
      error: error.message || 'Background sync permanently failed',
    })
  }
}
