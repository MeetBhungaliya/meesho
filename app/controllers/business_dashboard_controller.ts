import type { HttpContext } from '@adonisjs/core/http'
import Account from '#models/account'
import BusinessDashboardProduct, {
  BUSINESS_DASHBOARD_SYNC_STATUS,
} from '#models/business_dashboard_product'
import BusinessDashboardSyncRun, {
  BUSINESS_DASHBOARD_SYNC_RUN_STATUS,
} from '#models/business_dashboard_sync_run'
import SyncBusinessDashboardAccountJob from '#jobs/sync_business_dashboard_account'
import logger from '@adonisjs/core/services/logger'

const MEESHO_IMAGE_PREFIX = 'https://images.meesho.com/images/products/'

function expandImageUrl(stored: string | null): string {
  if (!stored) return ''
  return stored.startsWith('http') ? stored : `${MEESHO_IMAGE_PREFIX}${stored}`
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const num = Number(value)
  return Number.isFinite(num) ? num : undefined
}

const SORT_FIELD_MAP: Record<string, string> = {
  product_details: 'product_name',
  views: 'views_value',
  clicks: 'clicks_value',
  orders: 'orders_value',
  conversion_rate: 'conversion_rate_value',
  sales: 'sales_value',
  returns: 'returns_value',
}

function getRecordSortValue(record: BusinessDashboardProduct, sortColumn: string): unknown {
  switch (sortColumn) {
    case 'product_name':
      return record.productName
    case 'views_value':
      return Number(record.viewsValue)
    case 'clicks_value':
      return Number(record.clicksValue)
    case 'orders_value':
      return Number(record.ordersValue)
    case 'conversion_rate_value':
      return Number(record.conversionRateValue)
    case 'sales_value':
      return Number(record.salesValue)
    case 'returns_value':
      return Number(record.returnsValue)
    default:
      return Number(record.salesValue)
  }
}

export default class BusinessDashboardController {
  /**
   * GET /accounts/business-dashboard/products
   *
   * Reads Business Dashboard product data directly from PostgreSQL — never calls Meesho API.
   * Background sync (BullMQ) keeps PostgreSQL up-to-date.
   * Mirrors AdsCampaignsController.index identically.
   */
  async index({ auth, request, response }: HttpContext) {
    const user = await auth.authenticate()

    // 1. Parse accountIds
    const accountIdsStr = String(request.input('accountIds', ''))
    const accountIds = [
      ...new Set(
        accountIdsStr
          .split(',')
          .map((id) => Number(id.trim()))
          .filter((id) => !Number.isNaN(id) && id > 0)
      ),
    ]

    if (accountIds.length === 0) {
      return response.badRequest({ message: 'accountIds is required' })
    }

    // Verify user owns these accounts
    const accounts = await Account.query().whereIn('id', accountIds).where('user_id', user.id)
    if (accounts.length !== accountIds.length) {
      return response.forbidden({ message: 'Unauthorized access to one or more accounts' })
    }

    const search = String(request.input('search', '')).trim()
    const sortBy = String(request.input('sortBy', 'sales'))
    const sortOrder = String(request.input('sortOrder', 'desc')).toLowerCase() === 'asc' ? 'asc' : 'desc'
    const paginateInput = request.input('paginate', request.input('pagination', 'true'))
    const shouldPaginate =
      paginateInput !== 'false' && paginateInput !== false && paginateInput !== '0'
    const limit = Math.min(Math.max(Number(request.input('limit', 100)) || 100, 1), 500)
    const cursor = shouldPaginate ? request.input('cursor') : null

    // Range filters
    const viewsMin = parseOptionalNumber(request.input('viewsMin'))
    const viewsMax = parseOptionalNumber(request.input('viewsMax'))
    const clicksMin = parseOptionalNumber(request.input('clicksMin'))
    const clicksMax = parseOptionalNumber(request.input('clicksMax'))
    const ordersMin = parseOptionalNumber(request.input('ordersMin'))
    const ordersMax = parseOptionalNumber(request.input('ordersMax'))
    const conversionRateMin = parseOptionalNumber(request.input('conversionRateMin'))
    const conversionRateMax = parseOptionalNumber(request.input('conversionRateMax'))
    const salesMin = parseOptionalNumber(request.input('salesMin'))
    const salesMax = parseOptionalNumber(request.input('salesMax'))
    const returnsMin = parseOptionalNumber(request.input('returnsMin'))
    const returnsMax = parseOptionalNumber(request.input('returnsMax'))

    const sortColumn = SORT_FIELD_MAP[sortBy] || 'sales_value'

    try {
      const query = BusinessDashboardProduct.query()
        .whereIn('account_id', accountIds)
        .where('sync_status', BUSINESS_DASHBOARD_SYNC_STATUS.PRESENT)

      if (search) {
        query.where((q) => {
          q.where('product_name', 'ilike', `%${search}%`).orWhereRaw('product_id::text ILIKE ?', [
            `%${search}%`,
          ])
        })
      }

      // Apply range filters
      if (viewsMin !== undefined) query.where('views_value', '>=', viewsMin)
      if (viewsMax !== undefined) query.where('views_value', '<=', viewsMax)
      if (clicksMin !== undefined) query.where('clicks_value', '>=', clicksMin)
      if (clicksMax !== undefined) query.where('clicks_value', '<=', clicksMax)
      if (ordersMin !== undefined) query.where('orders_value', '>=', ordersMin)
      if (ordersMax !== undefined) query.where('orders_value', '<=', ordersMax)
      if (conversionRateMin !== undefined)
        query.where('conversion_rate_value', '>=', conversionRateMin)
      if (conversionRateMax !== undefined)
        query.where('conversion_rate_value', '<=', conversionRateMax)
      if (salesMin !== undefined) query.where('sales_value', '>=', salesMin)
      if (salesMax !== undefined) query.where('sales_value', '<=', salesMax)
      if (returnsMin !== undefined) query.where('returns_value', '>=', returnsMin)
      if (returnsMax !== undefined) query.where('returns_value', '<=', returnsMax)

      // Apply cursor
      if (shouldPaginate && cursor) {
        try {
          const decoded = JSON.parse(Buffer.from(String(cursor), 'base64').toString('utf-8'))
          const val = decoded.v
          const id = decoded.id

          if (val !== undefined && id !== undefined) {
            query.where((q) => {
              if (sortOrder === 'desc') {
                q.where(sortColumn, '<', val).orWhere((qq) => {
                  qq.where(sortColumn, val).where('id', '<', id)
                })
              } else {
                q.where(sortColumn, '>', val).orWhere((qq) => {
                  qq.where(sortColumn, val).where('id', '>', id)
                })
              }
            })
          }
        } catch {
          logger.warn({ cursor }, '[BusinessDashboardController] Invalid cursor format')
        }
      }

      // Sorting with id tie-breaker
      query.orderByRaw(
        `${sortColumn} ${sortOrder === 'desc' ? 'DESC NULLS LAST' : 'ASC NULLS LAST'}`
      )
      query.orderBy('id', sortOrder)

      if (shouldPaginate) {
        query.limit(limit + 1)
      }

      const records = await query
      const hasMore = shouldPaginate ? records.length > limit : false
      const recordsToReturn = shouldPaginate && hasMore ? records.slice(0, limit) : records

      let nextCursor: string | null = null
      if (shouldPaginate && hasMore) {
        const lastRecord = recordsToReturn[recordsToReturn.length - 1]
        const cursorVal = getRecordSortValue(lastRecord, sortColumn)
        nextCursor = Buffer.from(JSON.stringify({ v: cursorVal, id: lastRecord.id })).toString(
          'base64'
        )
      }

      // Count + global aggregates on first page (or when pagination disabled)
      let totalCount = 0
      let aggregates = {}
      let lastUpdatedAt: string | undefined
      let lastSyncedAt: string | undefined

      if (!cursor) {
        if (!shouldPaginate) {
          totalCount = records.length
        } else {
          const countRes = await query
            .clone()
            .clearOrder()
            .clearLimit()
            .clearSelect()
            .count('* as total')
            .first()
          totalCount = Number(countRes?.$extras.total || 0)
        }

        const aggRes = await BusinessDashboardProduct.query()
          .whereIn('account_id', accountIds)
          .where('sync_status', BUSINESS_DASHBOARD_SYNC_STATUS.PRESENT)
          .clearSelect()
          .min('views_value as min_views')
          .max('views_value as max_views')
          .min('clicks_value as min_clicks')
          .max('clicks_value as max_clicks')
          .min('orders_value as min_orders')
          .max('orders_value as max_orders')
          .min('conversion_rate_value as min_conversion_rate')
          .max('conversion_rate_value as max_conversion_rate')
          .min('sales_value as min_sales')
          .max('sales_value as max_sales')
          .min('returns_value as min_returns')
          .max('returns_value as max_returns')
          .first()

        if (aggRes) {
          aggregates = {
            views: {
              min: Number(aggRes.$extras.min_views || 0),
              max: Number(aggRes.$extras.max_views || 0),
            },
            clicks: {
              min: Number(aggRes.$extras.min_clicks || 0),
              max: Number(aggRes.$extras.max_clicks || 0),
            },
            orders: {
              min: Number(aggRes.$extras.min_orders || 0),
              max: Number(aggRes.$extras.max_orders || 0),
            },
            conversion_rate: {
              min: Number(aggRes.$extras.min_conversion_rate || 0),
              max: Number(aggRes.$extras.max_conversion_rate || 0),
            },
            sales: {
              min: Number(aggRes.$extras.min_sales || 0),
              max: Number(aggRes.$extras.max_sales || 0),
            },
            returns: {
              min: Number(aggRes.$extras.min_returns || 0),
              max: Number(aggRes.$extras.max_returns || 0),
            },
          }
        }

        const latestRun = await BusinessDashboardSyncRun.query()
          .whereIn('account_id', accountIds)
          .where('status', BUSINESS_DASHBOARD_SYNC_RUN_STATUS.SUCCESS)
          .orderBy('completed_at', 'desc')
          .select('completed_at', 'data_updated_at')
          .first()

        if (latestRun?.completedAt) {
          lastSyncedAt = latestRun.completedAt.toISO() ?? undefined
        }
        if (latestRun?.dataUpdatedAt) {
          lastUpdatedAt = latestRun.dataUpdatedAt.toISO() ?? undefined
        }
      }

      const data = recordsToReturn.map((p) => ({
        account_id: p.accountId,
        product_details: {
          id: Number(p.productId),
          name: p.productName,
          image: expandImageUrl(p.productImage),
        },
        views: {
          value: Number(p.viewsValue),
          perc: Number(p.viewsPerc),
        },
        clicks: {
          value: Number(p.clicksValue),
          perc: Number(p.clicksPerc),
        },
        orders: {
          value: Number(p.ordersValue),
          perc: Number(p.ordersPerc),
        },
        conversion_rate: {
          value: Number(p.conversionRateValue),
          perc: Number(p.conversionRatePerc),
        },
        sales: {
          value: Number(p.salesValue),
          perc: Number(p.salesPerc),
        },
        returns: {
          value: Number(p.returnsValue),
          perc: Number(p.returnsPerc),
        },
        ratings: p.ratingsValue != null ? { value: Number(p.ratingsValue) } : undefined,
      }))

      return response.ok({
        data,
        pagination: {
          nextCursor,
          hasMore,
        },
        meta: {
          total: totalCount,
          last_updated_at: lastUpdatedAt,
          last_synced_at: lastSyncedAt,
          aggregates,
        },
      })
    } catch (error: any) {
      logger.error(
        { error: error.message },
        '[BusinessDashboardController] Failed to fetch products from DB'
      )
      return response.status(500).send({
        error: error.message || 'Failed to fetch business dashboard products',
        status: 500,
      })
    }
  }

  /**
   * POST /accounts/business-dashboard/sync
   *
   * Triggers a background Business Dashboard sync for the specified account(s).
   * Returns immediately — sync happens in the background via BullMQ.
   * Mirrors AdsCampaignsController.triggerSync identically.
   */
  async triggerSync({ auth, request, response }: HttpContext) {
    const user = await auth.authenticate()

    let targetAccountIds: number[] = []
    const inputAccountIds = request.input('accountIds', request.input('accountId'))

    if (Array.isArray(inputAccountIds)) {
      targetAccountIds = inputAccountIds
        .map((id) => Number(id))
        .filter((id) => !Number.isNaN(id) && id > 0)
    } else if (typeof inputAccountIds === 'string' && inputAccountIds.trim().length > 0) {
      targetAccountIds = inputAccountIds
        .split(',')
        .map((id) => Number(id.trim()))
        .filter((id) => !Number.isNaN(id) && id > 0)
    } else if (typeof inputAccountIds === 'number' && inputAccountIds > 0) {
      targetAccountIds = [inputAccountIds]
    }

    if (targetAccountIds.length === 0) {
      return response.badRequest({ message: 'accountIds is required to trigger sync' })
    }

    const accounts = await Account.query().whereIn('id', targetAccountIds).where('user_id', user.id)
    if (accounts.length === 0) {
      return response.forbidden({ message: 'No authorized accounts found for sync' })
    }

    const results: Array<{ accountId: number; queued: boolean; reason?: string }> = []
    for (const account of accounts) {
      const res = await SyncBusinessDashboardAccountJob.dispatchIfNotRunning({
        accountId: account.id,
        userId: user.id,
      })
      results.push({
        accountId: account.id,
        queued: res.queued,
        reason: res.reason,
      })
    }

    const queuedCount = results.filter((r) => r.queued).length

    return response.ok({
      success: true,
      queued: queuedCount > 0,
      queuedCount,
      totalRequested: accounts.length,
      message:
        queuedCount > 0
          ? `Background sync queued for ${queuedCount} of ${accounts.length} account(s)`
          : 'Sync is already running for the requested account(s)',
      results,
    })
  }
}
