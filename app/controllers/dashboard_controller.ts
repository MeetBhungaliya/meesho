import Account from '#models/account'
import DashboardActivity from '#models/dashboard_activity'
import { MEESHO_ENDPOINTS } from '#services/external_api/constants'
import type { HttpContext } from '@adonisjs/core/http'
import { DateTime } from 'luxon'
import { MeeshoApiClient } from '#services/external_api/client'

export default class DashboardController {
  async getStats({ auth, request, response }: HttpContext) {
    const user = await auth.authenticate()
    const { accountIds } = request.qs()

    let accountsQuery = Account.query().where('user_id', user.id)

    if (accountIds !== undefined) {
      const ids = Array.isArray(accountIds)
        ? accountIds
        : typeof accountIds === 'string'
          ? accountIds.split(',').filter(Boolean)
          : [accountIds]
      if (ids.length === 0) {
        return response.ok({
          message: 'Dashboard stats fetched successfully',
          data: {
            acceptedOrdersToday: 0,
            onHoldOrders: 0,
            upcomingPayment: {
              netAmount: 0,
              adsCost: 0,
            },
            pastPayment: {
              netAmount: 0,
              adsCost: 0,
            },
          },
        })
      }
      accountsQuery = accountsQuery.whereIn('id', ids)
    }

    const accounts = await accountsQuery

    // Query order counts, upcoming payments, and past paid payments concurrently without caching
    const accountStats = await Promise.all(
      accounts.map(async (account) => {
        try {
          const client = await MeeshoApiClient.forAccount(account.id.toString())
          const supplierDetails = {
            id: client.supplier.supplierId,
            identifier: client.supplier.identifier,
            name: client.supplier.name,
          }

          // Fetch accepted orders, on-hold orders, pending payments, and paid payments concurrently
          const [acceptedRes, holdRes, pendingPaymentsRes, paidPaymentsRes] =
            await Promise.allSettled([
              client.post<{ total_count: number }>(MEESHO_ENDPOINTS.orders, {
                enable_hold: true,
                supplier_details: supplierDetails,
                limit: 1,
                status: 3,
                filter: {
                  label_downloaded: {
                    status: false,
                  },
                },
                type: 'ready-to-ship',
                identifier: client.supplier.identifier,
              }),
              client.post<{ total_count: number }>(MEESHO_ENDPOINTS.orders, {
                enable_hold: true,
                supplier_details: supplierDetails,
                limit: 1,
                status: 0,
                type: 'hold',
                identifier: client.supplier.identifier,
              }),
              client.post<{
                header?: {
                  netAmount?: number
                  netOrderAmount?: number
                  netPlatformRecovery?: {
                    adsCost?: number
                  }
                  platformRecovery?: number
                }
                daywisePayments?: Array<{
                  date?: string
                  date_iso?: string
                  netAmount?: number
                  netPlatformRecovery?: {
                    adsCost?: number
                  }
                  platformRecovery?: number
                }>
              }>(MEESHO_ENDPOINTS.allPayments, {
                supplier_id: client.supplier.supplierId,
                identifier: client.supplier.identifier,
                status: 'pending',
              }),
              client.post<{
                header?: {
                  netAmount?: number
                  netPlatformRecovery?: {
                    adsCost?: number
                  }
                  platformRecovery?: number
                }
                daywisePayments?: Array<{
                  date?: string
                  date_iso?: string
                  netAmount?: number
                  netPlatformRecovery?: {
                    adsCost?: number
                  }
                  platformRecovery?: number
                }>
              }>(MEESHO_ENDPOINTS.allPayments, {
                supplier_id: client.supplier.supplierId,
                identifier: client.supplier.identifier,
                status: 'paid',
              }),
            ])

          const acceptedCount =
            acceptedRes.status === 'fulfilled' ? acceptedRes.value.data.total_count || 0 : 0
          const holdCount = holdRes.status === 'fulfilled' ? holdRes.value.data.total_count || 0 : 0

          let upcomingNetAmount = 0
          let upcomingAdsCost = 0

          if (pendingPaymentsRes.status === 'fulfilled' && pendingPaymentsRes.value.data) {
            const pendingData = pendingPaymentsRes.value.data
            if (pendingData.header) {
              upcomingNetAmount = Number(pendingData.header.netAmount) || 0
              upcomingAdsCost = Math.abs(
                Number(pendingData.header.platformRecovery) ||
                  Number(pendingData.header.netPlatformRecovery?.adsCost) ||
                  0
              )
            } else if (pendingData.daywisePayments) {
              for (const item of pendingData.daywisePayments) {
                upcomingNetAmount += Number(item.netAmount) || 0
                upcomingAdsCost += Math.abs(
                  Number(item.platformRecovery) || Number(item.netPlatformRecovery?.adsCost) || 0
                )
              }
            }
          }

          let pastNetAmount = 0
          let pastAdsCost = 0

          if (paidPaymentsRes.status === 'fulfilled' && paidPaymentsRes.value.data) {
            const paidData = paidPaymentsRes.value.data
            if (paidData.header) {
              pastNetAmount = Number(paidData.header.netAmount) || 0
              pastAdsCost = Math.abs(
                Number(paidData.header.netPlatformRecovery?.adsCost) ||
                  Number(paidData.header.platformRecovery) ||
                  0
              )
            } else if (paidData.daywisePayments && Array.isArray(paidData.daywisePayments)) {
              for (const item of paidData.daywisePayments) {
                pastNetAmount += Number(item.netAmount) || 0
                pastAdsCost += Math.abs(
                  Number(item.netPlatformRecovery?.adsCost) || Number(item.platformRecovery) || 0
                )
              }
            }
          }

          return {
            accepted: acceptedCount,
            hold: holdCount,
            upcomingNetAmount,
            upcomingAdsCost,
            pastNetAmount,
            pastAdsCost,
          }
        } catch (error) {
          return {
            accepted: 0,
            hold: 0,
            upcomingNetAmount: 0,
            upcomingAdsCost: 0,
            pastNetAmount: 0,
            pastAdsCost: 0,
          }
        }
      })
    )

    const totalAcceptedOrdersToday = accountStats.reduce((sum, val) => sum + val.accepted, 0)
    const totalOnHoldOrders = accountStats.reduce((sum, val) => sum + val.hold, 0)
    const totalUpcomingNetAmount = accountStats.reduce((sum, val) => sum + val.upcomingNetAmount, 0)
    const totalUpcomingAdsCost = accountStats.reduce((sum, val) => sum + val.upcomingAdsCost, 0)
    const totalPastNetAmount = accountStats.reduce((sum, val) => sum + val.pastNetAmount, 0)
    const totalPastAdsCost = accountStats.reduce((sum, val) => sum + val.pastAdsCost, 0)

    return response.ok({
      message: 'Dashboard stats fetched successfully',
      data: {
        acceptedOrdersToday: totalAcceptedOrdersToday,
        onHoldOrders: totalOnHoldOrders,
        upcomingPayment: {
          netAmount: Math.round(totalUpcomingNetAmount * 100) / 100,
          adsCost: Math.round(totalUpcomingAdsCost * 100) / 100,
        },
        pastPayment: {
          netAmount: Math.round(totalPastNetAmount * 100) / 100,
          adsCost: Math.round(totalPastAdsCost * 100) / 100,
        },
      },
    })
  }

  async getActivities({ auth, response }: HttpContext) {
    const user = await auth.authenticate()

    // Clean up any legacy 0-orders activity records for this user
    await DashboardActivity.query()
      .where('user_id', user.id)
      .where((query) => {
        query
          .where('detail', 'like', '0 orders%')
          .orWhere('detail', 'like', '0 order%')
          .orWhere('action', 'like', '0 orders%')
      })
      .delete()

    const activities = await DashboardActivity.query()
      .where('user_id', user.id)
      .where('created_at', '>=', DateTime.now().minus({ days: 1 }).toSQL())
      .whereNot('detail', 'like', '0 orders%')
      .whereNot('detail', 'like', '0 order%')
      .orderBy('created_at', 'desc')

    return response.ok({
      message: 'Dashboard activities fetched successfully',
      data: activities,
    })
  }

  async markActivityRead({ auth, params, response }: HttpContext) {
    const user = await auth.authenticate()

    const activity = await DashboardActivity.query()
      .where('id', params.id)
      .where('user_id', user.id)
      .firstOrFail()

    activity.read = true
    await activity.save()

    return response.ok({
      message: 'Activity marked as read successfully',
      data: activity,
    })
  }

  async deleteActivity({ auth, params, response }: HttpContext) {
    const user = await auth.authenticate()

    const activity = await DashboardActivity.query()
      .where('id', params.id)
      .where('user_id', user.id)
      .firstOrFail()

    await activity.delete()

    return response.ok({
      message: 'Activity deleted successfully',
    })
  }

  async clearActivities({ auth, response }: HttpContext) {
    const user = await auth.authenticate()

    await DashboardActivity.query().where('user_id', user.id).delete()

    return response.ok({
      message: 'All activities cleared successfully',
    })
  }
}
