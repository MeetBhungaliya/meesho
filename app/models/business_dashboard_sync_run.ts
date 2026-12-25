import { DateTime } from 'luxon'
import { BaseModel, column, belongsTo } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import Account from '#models/account'

export const BUSINESS_DASHBOARD_SYNC_RUN_STATUS = {
  RUNNING: 'RUNNING',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
} as const

export type BusinessDashboardSyncRunStatus =
  (typeof BUSINESS_DASHBOARD_SYNC_RUN_STATUS)[keyof typeof BUSINESS_DASHBOARD_SYNC_RUN_STATUS]

export default class BusinessDashboardSyncRun extends BaseModel {
  static table = 'business_dashboard_sync_runs'

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare syncRunId: string

  @column()
  declare accountId: number

  @column()
  declare status: BusinessDashboardSyncRunStatus

  @column()
  declare totalPages: number

  @column()
  declare pagesProcessed: number

  @column()
  declare totalRecords: number

  @column()
  declare processedRecords: number

  @column()
  declare failedRecords: number

  @column()
  declare errorMessage: string | null

  @column.dateTime()
  declare dataUpdatedAt: DateTime | null

  @column.dateTime()
  declare startedAt: DateTime

  @column.dateTime()
  declare completedAt: DateTime | null

  @column.dateTime({ autoCreate: true })
  declare createdAt: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updatedAt: DateTime

  @belongsTo(() => Account)
  declare account: BelongsTo<typeof Account>
}
