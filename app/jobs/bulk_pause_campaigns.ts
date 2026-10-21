import { Job } from '@adonisjs/queue'
import type { JobOptions } from '@adonisjs/queue/types'
import Ws from '#services/ws'
import { MeeshoApiClient } from '#services/external_api/client'
import { ApiError } from '#services/external_api/errors'
import { JobStateManager } from '#services/job_state_manager'
import MeeshoCampaign from '#models/meesho_campaign'

export interface BulkPauseCampaignItem {
  campaign_id: number
  accountId: string | number
  supplier_id?: number
}

export interface BulkPauseCampaignsPayload {
  jobId: string
  userId: number
  items: BulkPauseCampaignItem[]
}

interface FailedItem {
  [key: string]: any
  campaign_id: number
  accountId: string | number
  reason: string
}

// ==============================================================================
// RATE LIMITING & CONCURRENCY CONFIGURATION
// ==============================================================================
const CONCURRENCY = Number(process.env.PAUSE_CAMPAIGN_CONCURRENCY) || 2
const BASE_DELAY_MS = Number(process.env.PAUSE_CAMPAIGN_BASE_DELAY_MS) || 600
const JITTER_MS = Number(process.env.PAUSE_CAMPAIGN_JITTER_MS) || 300
const MAX_RETRIES = 3
const RATE_LIMIT_COOLDOWN_MS = 30000 // 30 seconds global pause on HTTP 429
const PROGRESS_THROTTLE_ITEMS = 10 // Throttle Redis/WS progress updates to avoid memory bloat

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Coordinated rate limiter shared across all concurrent worker threads.
 * When HTTP 429 is received, all workers pause execution for the cooldown window.
 */
class JobRateLimiter {
  private pauseUntil = 0
  private rateLimitHitCount = 0

  async waitIfPaused() {
    const now = Date.now()
    if (this.pauseUntil > now) {
      const waitTime = this.pauseUntil - now
      console.warn(
        `[BulkPauseCampaignsJob] [RATE-LIMIT COOLDOWN] All workers waiting ${(waitTime / 1000).toFixed(1)}s until ${new Date(this.pauseUntil).toLocaleTimeString()}...`
      )
      await sleep(waitTime)
    }
  }

  triggerPause(customCooldownMs: number | null = null) {
    this.rateLimitHitCount++
    const cooldown =
      customCooldownMs ||
      Math.min(300000, RATE_LIMIT_COOLDOWN_MS * Math.pow(2, this.rateLimitHitCount - 1))
    this.pauseUntil = Math.max(this.pauseUntil, Date.now() + cooldown)
    console.warn(
      `⚠️ [BulkPauseCampaignsJob] Rate limit encountered! Pausing all workers for ${(cooldown / 1000).toFixed(0)} seconds...`
    )
  }

  recordSuccess() {
    if (this.rateLimitHitCount > 0) {
      this.rateLimitHitCount = Math.max(0, this.rateLimitHitCount - 0.2)
    }
  }
}

export default class BulkPauseCampaignsJob extends Job<BulkPauseCampaignsPayload> {
  static options: JobOptions = {
    queue: 'default',
    maxRetries: 0, // Never automatically re-run the entire 5000-item job from scratch
    timeout: '2h', // Allow up to 2 hours for large batches
  }

  async execute() {
    const { jobId, userId, items } = this.payload
    const channelName = `bulk-pause-ads:${jobId}`
    const total = items.length

    console.log(
      `[BulkPauseCampaignsJob] Starting job ${jobId} for user ${userId} with ${total} campaigns (concurrency: ${CONCURRENCY})`
    )

    // 1. Initialize persistent state in Redis
    await JobStateManager.initJob(channelName, total)

    Ws.broadcast(channelName, {
      type: 'started',
      total,
    })

    Ws.broadcast(`accounts/${userId}`, {
      type: 'bulk_pause_started',
      jobId,
      total,
    })

    let successCount = 0
    let alreadyStoppedCount = 0
    let failedCount = 0
    const failedItems: FailedItem[] = []
    const clientCache = new Map<string, MeeshoApiClient>()
    const rateLimiter = new JobRateLimiter()

    // 2. Pre-cache clients for all unique accounts involved in this job
    const uniqueAccountIds = Array.from(
      new Set(items.map((it) => (it.accountId ?? (it as any).account_id).toString()))
    )
    for (const accId of uniqueAccountIds) {
      try {
        const client = await MeeshoApiClient.forAccount(accId)
        clientCache.set(accId, client)
      } catch (err: any) {
        console.error(
          `[BulkPauseCampaignsJob] Failed to pre-fetch client for account ${accId}:`,
          err.message
        )
      }
    }

    // 3. Pre-check database: Identify campaigns that are ALREADY marked PAUSED in PostgreSQL
    const allCampaignIds = items.map((it) => Number(it.campaign_id)).filter((id) => id > 0)
    let alreadyPausedInDb = new Set<number>()
    try {
      const existingPaused = await MeeshoCampaign.query()
        .whereIn('campaign_id', allCampaignIds)
        .where('status', 'PAUSED')
        .select('campaign_id')
      alreadyPausedInDb = new Set(existingPaused.map((c) => Number(c.campaignId)))
      if (alreadyPausedInDb.size > 0) {
        console.log(
          `[BulkPauseCampaignsJob] Found ${alreadyPausedInDb.size} campaigns already marked PAUSED in database. Skipping redundant API calls.`
        )
      }
    } catch (dbErr: any) {
      console.warn(
        '[BulkPauseCampaignsJob] Failed to pre-check existing paused campaigns in database:',
        dbErr.message
      )
    }

    // 4. Helper function to call Meesho API with full browser headers, 429 backoff, and 400 resolution
    const pauseSingleCampaign = async (
      client: MeeshoApiClient,
      item: BulkPauseCampaignItem,
      accIdStr: string,
      attempt = 1
    ): Promise<{ ok: boolean; status: string; message?: string; error?: string }> => {
      await rateLimiter.waitIfPaused()

      const supplierId = Number(item.supplier_id || client.supplier.supplierId)
      const payload = {
        supplier_id: supplierId,
        campaign_id: Number(item.campaign_id),
        pause_nudge_status: 'DETAILS_PAGE',
      }

      const referer = `https://supplier.meesho.com/panel/v3/new/ads/${client.supplier.identifier}/advertisement/details/${item.campaign_id}?campaign-id=${item.campaign_id}&page=campaign_details&pause-catalog-flow=false&reco_type=&brands=false&scrollToTable=false`

      const extraHeaders: Record<string, string> = {
        'origin': 'https://supplier.meesho.com',
        'referer': referer,
        'supplier-id': String(supplierId),
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'priority': 'u=1, i',
      }

      try {
        const res = await client.post(
          'https://supplier.meesho.com/api/ads/campaigns/pause-campaign',
          payload,
          { headers: extraHeaders, retries: 0 }
        )

        rateLimiter.recordSuccess()
        const message =
          typeof (res.data as any)?.data === 'string'
            ? (res.data as any).data
            : 'Successfully stopped the campaign'

        return {
          ok: true,
          status: 'paused',
          message,
        }
      } catch (err: any) {
        if (err instanceof ApiError) {
          // Handle HTTP 429: Too Many Requests
          if (err.status === 429) {
            rateLimiter.triggerPause()
            if (attempt <= MAX_RETRIES) {
              const backoff = 2000 * Math.pow(2, attempt - 1)
              await sleep(backoff)
              return pauseSingleCampaign(client, item, accIdStr, attempt + 1)
            }
            return {
              ok: false,
              status: 'rate_limited',
              error: 'HTTP 429 Too Many Requests: max retries reached',
            }
          }

          // Handle HTTP 400: Known Meesho status for already completed/stopped campaigns
          if (err.status === 400) {
            const bodyText = err.body || err.message || ''
            const isAlreadyStopped = /already completed|already paused|already stopped/i.test(
              bodyText
            )

            if (isAlreadyStopped) {
              rateLimiter.recordSuccess()
              return {
                ok: true,
                status: 'already_stopped',
                message: bodyText || 'Campaign is already stopped',
              }
            }

            return {
              ok: false,
              status: 'invalid_campaign',
              error: bodyText || 'HTTP 400 Bad Request',
            }
          }

          // Handle 5xx server errors with backoff retry
          if (err.status >= 500 && attempt <= MAX_RETRIES) {
            const backoff = 1000 * Math.pow(2, attempt)
            await sleep(backoff)
            return pauseSingleCampaign(client, item, accIdStr, attempt + 1)
          }
        }

        // Network / timeout error with retry
        if (attempt <= MAX_RETRIES) {
          const backoff = 1000 * Math.pow(2, attempt)
          await sleep(backoff)
          return pauseSingleCampaign(client, item, accIdStr, attempt + 1)
        }

        return {
          ok: false,
          status: 'network_error',
          error: err.message || 'Unknown network error',
        }
      }
    }

    // 5. Throttled progress broadcaster
    let processedCount = 0
    const reportProgress = async (
      item: BulkPauseCampaignItem,
      status: 'success' | 'failed',
      subStatus?: string,
      detail?: string
    ) => {
      const isLast = processedCount >= total
      const isMilestone =
        processedCount % PROGRESS_THROTTLE_ITEMS === 0 || isLast || status === 'failed'

      if (isMilestone) {
        try {
          await JobStateManager.updateProgress(channelName, {
            processed: processedCount,
            itemId: item.campaign_id.toString(),
            status,
            error: status === 'failed' ? detail : undefined,
            itemType: 'productId',
          })
        } catch {
          // Redis progress errors shouldn't crash job execution
        }

        Ws.broadcast(channelName, {
          type: 'progress',
          processed: processedCount,
          total,
          campaign_id: item.campaign_id,
          accountId: item.accountId,
          status,
          subStatus,
          error: status === 'failed' ? detail : undefined,
          successCount,
          failedCount,
        })

        Ws.broadcast(`accounts/${userId}`, {
          type: 'bulk_pause_progress',
          jobId,
          processed: processedCount,
          total,
          campaign_id: item.campaign_id,
          accountId: item.accountId,
          status,
        })
      }
    }

    // 6. Concurrency Worker Pool
    let nextIndex = 0
    const startTime = Date.now()

    const worker = async (_workerId: number) => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex++
        const item = items[currentIndex]
        const accIdStr = (item.accountId ?? (item as any).account_id).toString()

        // Check if already paused in DB
        if (alreadyPausedInDb.has(Number(item.campaign_id))) {
          processedCount++
          successCount++
          alreadyStoppedCount++
          await reportProgress(item, 'success', 'already_stopped', 'Already paused in database')
          continue
        }

        let client = clientCache.get(accIdStr)
        if (!client) {
          try {
            client = await MeeshoApiClient.forAccount(accIdStr)
            clientCache.set(accIdStr, client)
          } catch (clientErr: any) {
            processedCount++
            failedCount++
            const reason = `Account authentication failed: ${clientErr.message}`
            failedItems.push({ campaign_id: item.campaign_id, accountId: item.accountId, reason })
            await reportProgress(item, 'failed', 'auth_error', reason)
            continue
          }
        }

        const outcome = await pauseSingleCampaign(client, item, accIdStr)
        processedCount++

        if (outcome.ok) {
          successCount++
          if (outcome.status === 'already_stopped') {
            alreadyStoppedCount++
          }

          // Update PostgreSQL
          try {
            await MeeshoCampaign.query()
              .where('account_id', accIdStr)
              .where('campaign_id', item.campaign_id)
              .update({ status: 'PAUSED' })
          } catch (dbErr) {
            console.warn(
              `[BulkPauseCampaignsJob] Failed to update PostgreSQL status for campaign ${item.campaign_id}:`,
              dbErr
            )
          }

          await reportProgress(item, 'success', outcome.status, outcome.message)
        } else {
          failedCount++
          const reason = outcome.error || 'Failed to pause campaign'
          console.error(
            `[BulkPauseCampaignsJob] Failed campaign ${item.campaign_id} (Account ${accIdStr}): ${reason}`
          )
          failedItems.push({ campaign_id: item.campaign_id, accountId: item.accountId, reason })
          await reportProgress(item, 'failed', outcome.status, reason)
        }

        // Pacing delay + jitter between requests per worker
        const jitter = Math.floor(Math.random() * JITTER_MS)
        await sleep(BASE_DELAY_MS + jitter)
      }
    }

    // Launch concurrent workers
    const workers = Array.from({ length: CONCURRENCY }, (_, i) => worker(i + 1))
    await Promise.all(workers)

    const totalTimeSec = ((Date.now() - startTime) / 1000).toFixed(1)

    // Complete job
    await JobStateManager.completeJob(channelName, { successCount, failedCount, failedItems })

    Ws.broadcast(channelName, {
      type: 'completed',
      successCount,
      failedCount,
      failedItems,
    })

    Ws.broadcast(`accounts/${userId}`, {
      type: 'bulk_pause_completed',
      jobId,
      successCount,
      failedCount,
      failedItems,
    })

    console.log(
      `[BulkPauseCampaignsJob] Completed job ${jobId} in ${totalTimeSec}s. Newly Paused/Stopped: ${successCount} (Already Stopped: ${alreadyStoppedCount}), Failed: ${failedCount}`
    )
  }

  async failed(error: Error) {
    const channelName = `bulk-pause-ads:${this.payload.jobId}`
    console.error(
      `[BulkPauseCampaignsJob] Unrecoverable error on job ${this.payload.jobId}:`,
      error.message
    )

    await JobStateManager.errorJob(channelName, error.message)

    Ws.broadcast(channelName, {
      type: 'error',
      message: error.message,
    })

    Ws.broadcast(`accounts/${this.payload.userId}`, {
      type: 'bulk_pause_error',
      jobId: this.payload.jobId,
      message: error.message,
    })
  }
}
