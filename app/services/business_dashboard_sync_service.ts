import db from '@adonisjs/lucid/services/db'
import redis from '@adonisjs/redis/services/main'
import { randomUUID } from 'node:crypto'
import { DateTime } from 'luxon'
import logger from '@adonisjs/core/services/logger'
import { MeeshoApiClient } from '#services/external_api/client'
import { SessionError, ApiError } from '#services/external_api/errors'
import BusinessDashboardSyncRun, {
  BUSINESS_DASHBOARD_SYNC_RUN_STATUS,
} from '#models/business_dashboard_sync_run'
import { BUSINESS_DASHBOARD_SYNC_STATUS } from '#models/business_dashboard_product'
import Ws from '#services/ws'

// -------------------------------------------------------------------
// Constants
// -------------------------------------------------------------------

const MEESHO_BUSINESS_DASHBOARD_URL =
  'https://supplier.meesho.com/api/insights/business-dashboard/fetchProductsWithRecommendations'

const MEESHO_IMAGE_PREFIX = 'https://images.meesho.com/images/products/'
const PAGE_SIZE = 50 // Max allowed by Meesho API per request
const PAGE_DELAY_MS = 200
const LOCK_TTL_SECONDS = 3600 // 1 hour ceiling for large catalogs

function round2(val: number): number {
  if (!Number.isFinite(val)) return 0
  return Math.round((val + Number.EPSILON) * 100) / 100
}

function compactImageUrl(url: unknown): string | null {
  if (!url) return null
  const str = String(url).trim()
  if (!str) return null
  return str.startsWith(MEESHO_IMAGE_PREFIX) ? str.slice(MEESHO_IMAGE_PREFIX.length) : str
}

function lockKey(accountId: number): string {
  return `meesho:business_dashboard:sync:${accountId}`
}

// -------------------------------------------------------------------
// Row mapper: Meesho product → flat DB row
// -------------------------------------------------------------------

function mapProductToRow(
  raw: Record<string, any>,
  accountId: number,
  syncRunId: string
): Record<string, unknown> {
  const details = raw.product_details || {}
  const now = new Date().toISOString()

  return {
    account_id: accountId,
    product_id: Number(details.id ?? 0),
    product_name: String(details.name ?? '').trim(),
    product_image: compactImageUrl(details.image),

    views_value: Math.round(Number(raw.views?.value ?? 0)),
    views_perc: round2(Number(raw.views?.perc ?? 0)),

    clicks_value: Math.round(Number(raw.clicks?.value ?? 0)),
    clicks_perc: round2(Number(raw.clicks?.perc ?? 0)),

    orders_value: Math.round(Number(raw.orders?.value ?? 0)),
    orders_perc: round2(Number(raw.orders?.perc ?? 0)),

    conversion_rate_value: round2(Number(raw.conversion_rate?.value ?? 0)),
    conversion_rate_perc: round2(Number(raw.conversion_rate?.perc ?? 0)),

    sales_value: round2(Number(raw.sales?.value ?? 0)),
    sales_perc: round2(Number(raw.sales?.perc ?? 0)),

    returns_value: round2(Number(raw.returns?.value ?? 0)),
    returns_perc: round2(Number(raw.returns?.perc ?? 0)),

    ratings_value: raw.ratings?.value != null ? round2(Number(raw.ratings.value)) : null,

    sync_status: BUSINESS_DASHBOARD_SYNC_STATUS.PRESENT,
    last_seen_sync_id: syncRunId,
    last_seen_at: now,
    updated_at: now,
  }
}

async function upsertProductBatch(rows: Record<string, unknown>[]): Promise<void> {
  if (rows.length === 0) return

  // Deduplicate within the batch by product_id to avoid Postgres ON CONFLICT duplicate row error
  const dedupedMap = new Map<number, Record<string, unknown>>()
  for (const row of rows) {
    const productId = Number(row.product_id)
    if (productId > 0) {
      dedupedMap.set(productId, row)
    }
  }
  const dedupedRows = Array.from(dedupedMap.values())
  if (dedupedRows.length === 0) return

  await db
    .table('business_dashboard_products')
    .insert(dedupedRows)
    .onConflict(['account_id', 'product_id'])
    .merge([
      'product_name',
      'product_image',
      'views_value',
      'views_perc',
      'clicks_value',
      'clicks_perc',
      'orders_value',
      'orders_perc',
      'conversion_rate_value',
      'conversion_rate_perc',
      'sales_value',
      'sales_perc',
      'returns_value',
      'returns_perc',
      'ratings_value',
      'sync_status',
      'last_seen_sync_id',
      'last_seen_at',
      'updated_at',
    ])
}

// -------------------------------------------------------------------
// Broadcast helpers
// -------------------------------------------------------------------

function broadcastSyncStarted(
  userId: number,
  accountId: number,
  syncRunId: string,
  totalRecords: number,
  totalPages: number
): void {
  Ws.broadcast(`accounts/${userId}`, {
    type: 'business_dashboard.sync.started',
    accountId,
    syncRunId,
    totalRecords,
    totalPages,
  })
}

function broadcastSyncProgress(
  userId: number,
  accountId: number,
  syncRunId: string,
  processedRecords: number,
  totalRecords: number,
  processedPages: number,
  totalPages: number
): void {
  Ws.broadcast(`accounts/${userId}`, {
    type: 'business_dashboard.sync.progress',
    accountId,
    syncRunId,
    processedRecords,
    totalRecords,
    processedPages,
    totalPages,
  })
}

function broadcastSyncCompleted(
  userId: number,
  accountId: number,
  syncRunId: string,
  processedRecords: number
): void {
  Ws.broadcast(`accounts/${userId}`, {
    type: 'business_dashboard.sync.completed',
    accountId,
    syncRunId,
    processedRecords,
  })
}

function broadcastSyncFailed(
  userId: number,
  accountId: number,
  syncRunId: string,
  error: string
): void {
  Ws.broadcast(`accounts/${userId}`, {
    type: 'business_dashboard.sync.failed',
    accountId,
    syncRunId,
    error,
  })
}

// -------------------------------------------------------------------
// Main sync function
// -------------------------------------------------------------------

export interface SyncBusinessDashboardAccountOptions {
  accountId: number
  userId: number
  type?: string
  gstType?: string
  signal?: AbortSignal
}

export interface BusinessDashboardSyncResult {
  success: boolean
  syncRunId: string
  processedRecords: number
  totalRecords: number
  pagesProcessed: number
  totalPages: number
  missingMarked: number
  durationMs: number
  errorMessage?: string
}

export async function syncBusinessDashboardAccount(
  opts: SyncBusinessDashboardAccountOptions
): Promise<BusinessDashboardSyncResult> {
  const { accountId, userId, type = 'all', gstType = 'GSTIN', signal } = opts
  if (!accountId || typeof accountId !== 'number') {
    throw new Error(
      `Valid numeric accountId is required for Business Dashboard sync, got: ${accountId}`
    )
  }

  const startMs = Date.now()
  const syncRunId = randomUUID()

  // Step 1: Acquire distributed Redis lock
  const lockAcquired = await redis.set(lockKey(accountId), syncRunId, 'EX', LOCK_TTL_SECONDS, 'NX')
  if (!lockAcquired) {
    const currentLock = await redis.get(lockKey(accountId))
    logger.info(
      { accountId, currentSyncRunId: currentLock },
      '[BusinessDashboardSync] Sync already running, skipping duplicate'
    )
    throw new Error(`Sync already running for account ${accountId}`)
  }

  // Step 2: Create sync run record
  await BusinessDashboardSyncRun.create({
    syncRunId,
    accountId,
    status: BUSINESS_DASHBOARD_SYNC_RUN_STATUS.RUNNING,
    startedAt: DateTime.utc(),
  })

  let processedRecords = 0
  let totalRecords = 0
  let pagesProcessed = 0
  let totalPages = 1
  let missingMarked = 0
  let lastError: string | undefined

  try {
    // Step 3: Get API client
    const client = await MeeshoApiClient.forAccount(accountId.toString())
    const supplier = client.supplier
    const supplierId = Number(supplier.supplierId)

    logger.info(
      { accountId, syncRunId, supplierId },
      '[BusinessDashboardSync] Starting background sync'
    )

    broadcastSyncStarted(userId, accountId, syncRunId, 0, 0)

    // Step 4: Paginate through ALL products using limit=50 & offset
    let offset = 0
    let page = 1
    let totalsCalculated = false
    let lastUpdatedAtIso: string | null = null

    while (true) {
      if (signal?.aborted) {
        logger.warn(
          { accountId, syncRunId, page },
          '[BusinessDashboardSync] Sync gracefully aborted by worker shutdown'
        )
        lastError = 'Job aborted by worker shutdown'
        break
      }

      if (page > 1) {
        await new Promise((resolve) => setTimeout(resolve, PAGE_DELAY_MS))
      }

      try {
        const requestBody = {
          supplier_id: supplierId,
          type,
          offset,
          gst_type: gstType,
          sort_by: 'RECOMMENDATIONS',
          limit: PAGE_SIZE,
        }

        const pageRes = await client.post<any>(MEESHO_BUSINESS_DASHBOARD_URL, requestBody, {
          signal,
          headers: {
            'Accept': 'application/json, text/plain, */*',
            'client-package-version': '1.1.3',
            'origin': 'https://supplier.meesho.com',
            'referer': `https://supplier.meesho.com/panel/v3/new/insights/${supplier.identifier}/business-dashboard`,
            'supplier-id': String(supplier.supplierId),
          },
        })

        // Unwrap nested Meesho response: { status: "SUCCESS", data: { products, pagination, last_updated_at } }
        const body = pageRes?.data ?? {}
        const pageData = body?.data ?? body
        const pageProducts: Record<string, any>[] = Array.isArray(pageData?.products)
          ? pageData.products
          : []

        if (pageData?.last_updated_at && !lastUpdatedAtIso) {
          const parsed = new Date(pageData.last_updated_at)
          lastUpdatedAtIso = Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
        }

        if (!totalsCalculated) {
          totalRecords = Number(pageData?.pagination?.total ?? pageProducts.length)

          if (totalRecords === 0 && pageProducts.length === 0) {
            logger.warn(
              { accountId, syncRunId },
              '[BusinessDashboardSync] First page returned 0 products — aborting defensively'
            )
            lastError = 'Meesho returned 0 products on first page — sync aborted defensively'
            break
          }

          const effectivePageSize = pageProducts.length > 0 ? pageProducts.length : PAGE_SIZE
          totalPages = Math.ceil(totalRecords / effectivePageSize) || 1
          totalsCalculated = true

          broadcastSyncStarted(userId, accountId, syncRunId, totalRecords, totalPages)

          await BusinessDashboardSyncRun.query().where('sync_run_id', syncRunId).update({
            total_pages: totalPages,
            total_records: totalRecords,
            data_updated_at: lastUpdatedAtIso,
          })
        }

        if (pageProducts.length === 0) {
          logger.info(
            { accountId, syncRunId, page, offset },
            '[BusinessDashboardSync] Empty page received, pagination complete'
          )
          break
        }

        // Step 5: Upsert product batch
        const rows = pageProducts.map((p) => mapProductToRow(p, accountId, syncRunId))
        await upsertProductBatch(rows)

        processedRecords += pageProducts.length
        pagesProcessed++
        offset += pageProducts.length

        await BusinessDashboardSyncRun.query().where('sync_run_id', syncRunId).update({
          processed_records: processedRecords,
          pages_processed: pagesProcessed,
          updated_at: new Date().toISOString(),
        })

        broadcastSyncProgress(
          userId,
          accountId,
          syncRunId,
          processedRecords,
          totalRecords,
          pagesProcessed,
          totalPages
        )

        logger.info(
          {
            accountId,
            syncRunId,
            page,
            pagesProcessed,
            totalPages,
            processedRecords,
            totalRecords,
            batchSize: pageProducts.length,
          },
          '[BusinessDashboardSync] Page processed'
        )

        // Only stop when we have fetched all reported records (NOT on pageProducts.length < PAGE_SIZE,
        // because Meesho may return fewer items than requested per call).
        if (totalRecords > 0 && offset >= totalRecords) {
          break
        }

        page++
      } catch (pageErr: unknown) {
        const isAuthError =
          pageErr instanceof SessionError ||
          (pageErr instanceof ApiError && (pageErr.status === 401 || pageErr.status === 403))

        const errorMsg =
          pageErr instanceof ApiError && pageErr.body
            ? `${pageErr.message} — ${pageErr.body}`
            : pageErr instanceof Error
              ? pageErr.message
              : 'Unknown page fetch error'

        logger.error(
          { accountId, syncRunId, page, offset, error: errorMsg, isAuthError },
          '[BusinessDashboardSync] Page fetch failed'
        )

        lastError = errorMsg
        break
      }
    }

    // Step 6: Finalization — ONLY if all pages succeeded
    if (!lastError && pagesProcessed > 0) {
      await db.transaction(async (trx) => {
        const missingCount = await trx
          .from('business_dashboard_products')
          .where('account_id', accountId)
          .where('sync_status', BUSINESS_DASHBOARD_SYNC_STATUS.PRESENT)
          .whereNot('last_seen_sync_id', syncRunId)
          .whereNotNull('last_seen_sync_id')
          .update({
            sync_status: BUSINESS_DASHBOARD_SYNC_STATUS.MISSING,
            updated_at: new Date().toISOString(),
          })

        missingMarked = Array.isArray(missingCount) ? Number(missingCount[0]) : Number(missingCount)

        await trx.from('business_dashboard_sync_runs').where('sync_run_id', syncRunId).update({
          status: BUSINESS_DASHBOARD_SYNC_RUN_STATUS.SUCCESS,
          total_records: totalRecords,
          processed_records: processedRecords,
          pages_processed: pagesProcessed,
          total_pages: totalPages,
          completed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
      })

      const durationMs = Date.now() - startMs
      logger.info(
        {
          event: 'business_dashboard_sync_completed',
          accountId,
          syncRunId,
          records: processedRecords,
          totalRecords,
          pages: pagesProcessed,
          totalPages,
          missingMarked,
          durationMs,
        },
        '[BusinessDashboardSync] Sync completed successfully'
      )

      broadcastSyncCompleted(userId, accountId, syncRunId, processedRecords)

      return {
        success: true,
        syncRunId,
        processedRecords,
        totalRecords,
        pagesProcessed,
        totalPages,
        missingMarked,
        durationMs,
      }
    }

    const errorMsg = lastError || 'Sync failed: 0 pages processed'
    await BusinessDashboardSyncRun.query().where('sync_run_id', syncRunId).update({
      status: BUSINESS_DASHBOARD_SYNC_RUN_STATUS.FAILED,
      error_message: errorMsg,
      pages_processed: pagesProcessed,
      processed_records: processedRecords,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })

    const durationMs = Date.now() - startMs
    logger.error(
      {
        event: 'business_dashboard_sync_failed',
        accountId,
        syncRunId,
        pages: pagesProcessed,
        totalPages,
        processedRecords,
        totalRecords,
        durationMs,
        error: errorMsg,
      },
      '[BusinessDashboardSync] Sync FAILED — existing DB state preserved'
    )

    broadcastSyncFailed(userId, accountId, syncRunId, errorMsg)

    return {
      success: false,
      syncRunId,
      processedRecords,
      totalRecords,
      pagesProcessed,
      totalPages,
      missingMarked: 0,
      durationMs,
      errorMessage: errorMsg,
    }
  } finally {
    try {
      const currentLock = await redis.get(lockKey(accountId))
      if (currentLock === syncRunId) {
        await redis.del(lockKey(accountId))
      }
    } catch (lockErr) {
      logger.warn(
        { accountId, syncRunId, err: lockErr },
        '[BusinessDashboardSync] Failed to release lock'
      )
    }
  }
}

export async function isBusinessDashboardSyncRunning(accountId: number): Promise<boolean> {
  const lock = await redis.get(lockKey(accountId))
  return lock !== null
}
