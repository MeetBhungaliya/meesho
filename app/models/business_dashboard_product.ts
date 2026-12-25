import { DateTime } from 'luxon'
import { BaseModel, column, belongsTo } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import Account from '#models/account'

export const BUSINESS_DASHBOARD_SYNC_STATUS = {
  PRESENT: 'PRESENT',
  MISSING: 'MISSING',
} as const

export type BusinessDashboardSyncStatus =
  (typeof BUSINESS_DASHBOARD_SYNC_STATUS)[keyof typeof BUSINESS_DASHBOARD_SYNC_STATUS]

export default class BusinessDashboardProduct extends BaseModel {
  static table = 'business_dashboard_products'

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare accountId: number

  @column()
  declare productId: number

  @column()
  declare productName: string

  @column()
  declare productImage: string | null

  // Denormalized metrics
  @column()
  declare viewsValue: number

  @column()
  declare viewsPerc: number

  @column()
  declare clicksValue: number

  @column()
  declare clicksPerc: number

  @column()
  declare ordersValue: number

  @column()
  declare ordersPerc: number

  @column()
  declare conversionRateValue: number

  @column()
  declare conversionRatePerc: number

  @column()
  declare salesValue: number

  @column()
  declare salesPerc: number

  @column()
  declare returnsValue: number

  @column()
  declare returnsPerc: number

  @column()
  declare ratingsValue: number | null

  @column()
  declare syncStatus: BusinessDashboardSyncStatus

  @column()
  declare lastSeenSyncId: string | null

  @column.dateTime()
  declare lastSeenAt: DateTime | null

  @column.dateTime({ autoCreate: true })
  declare createdAt: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updatedAt: DateTime

  @belongsTo(() => Account)
  declare account: BelongsTo<typeof Account>
}
