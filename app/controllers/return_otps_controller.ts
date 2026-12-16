import { HttpContext } from '@adonisjs/core/http'
import Account from '#models/account'
import { MeeshoApiClient } from '#services/external_api/client'
import { ApiError, SessionError } from '#services/external_api/errors'

export default class ReturnOtpsController {
  async fetch({ request, response, auth }: HttpContext) {
    const { accountIds } = request.only(['accountIds'])

    if (!Array.isArray(accountIds) || accountIds.length === 0) {
      return response.badRequest({ message: 'accountIds array is required and cannot be empty' })
    }

    const user = await auth.authenticate()
    const requestedIds = [...new Set(accountIds.map(String))]
    const accounts = await Account.query()
      .where('user_id', user.id)
      .whereIn('id', requestedIds)
      .orderBy('id', 'asc')

    const results = await Promise.all(
      accounts.map(async (account) => {
        const accountId = account.id.toString()
        try {
          const client = await MeeshoApiClient.forAccount(accountId)
          const supplier = client.supplier

          const payload = {
            supplier_id: supplier.supplierId,
            identifier: supplier.identifier,
          }

          const meeshoResponse = await client.post<any>(
            'https://supplier.meesho.com/api/fulfillment/returnRto/fetchDeliveryOTPs',
            payload
          )

          return {
            accountId,
            accountName: supplier.name,
            mobileNumber: supplier.phone,
            data: meeshoResponse.data,
            error: null,
          }
        } catch (error) {
          let errorMessage = 'Failed to fetch OTPs'
          if (error instanceof ApiError || error instanceof SessionError) {
            errorMessage = error.message
          } else if (error instanceof Error) {
            errorMessage = error.message
          }

          return {
            accountId,
            accountName: 'Unknown',
            mobileNumber: 'Unknown',
            data: null,
            error: errorMessage,
          }
        }
      })
    )

    return response.ok(results)
  }
}
