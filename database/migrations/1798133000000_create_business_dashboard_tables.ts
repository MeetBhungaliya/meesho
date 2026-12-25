import { BaseSchema } from '@adonisjs/lucid/schema'

export default class extends BaseSchema {
  protected productsTable = 'business_dashboard_products'
  protected syncRunsTable = 'business_dashboard_sync_runs'

  async up() {
    this.schema.createTable(this.productsTable, (table) => {
      table.increments('id')
      table
        .integer('account_id')
        .unsigned()
        .notNullable()
        .references('id')
        .inTable('accounts')
        .onDelete('CASCADE')

      table.bigInteger('product_id').notNullable()
      table.text('product_name').notNullable().defaultTo('')
      table.text('product_image').nullable()

      // Denormalized metrics for fast querying, filtering, and sorting
      table.bigInteger('views_value').notNullable().defaultTo(0)
      table.double('views_perc').notNullable().defaultTo(0)

      table.bigInteger('clicks_value').notNullable().defaultTo(0)
      table.double('clicks_perc').notNullable().defaultTo(0)

      table.integer('orders_value').notNullable().defaultTo(0)
      table.double('orders_perc').notNullable().defaultTo(0)

      table.double('conversion_rate_value').notNullable().defaultTo(0)
      table.double('conversion_rate_perc').notNullable().defaultTo(0)

      table.double('sales_value').notNullable().defaultTo(0)
      table.double('sales_perc').notNullable().defaultTo(0)

      table.double('returns_value').notNullable().defaultTo(0)
      table.double('returns_perc').notNullable().defaultTo(0)

      table.double('ratings_value').nullable()
      table.jsonb('recommendations').notNullable().defaultTo('[]')

      table.timestamp('last_updated_at', { useTz: true }).nullable()

      // Sync tracking (same pattern as meesho_campaigns)
      table.string('sync_status', 20).notNullable().defaultTo('PRESENT')
      table.string('last_seen_sync_id', 64).nullable()
      table.timestamp('last_seen_at', { useTz: true }).nullable()

      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(this.now())
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(this.now())

      table.unique(['account_id', 'product_id'])
      table.index(['account_id', 'sync_status'])
      table.index(['account_id', 'sales_value'])
      table.index(['account_id', 'views_value'])
      table.index(['account_id', 'orders_value'])
    })

    this.schema.createTable(this.syncRunsTable, (table) => {
      table.increments('id')
      table.string('sync_run_id', 64).notNullable().unique()
      table
        .integer('account_id')
        .unsigned()
        .notNullable()
        .references('id')
        .inTable('accounts')
        .onDelete('CASCADE')

      table.string('status', 20).notNullable().defaultTo('RUNNING')
      table.integer('total_pages').notNullable().defaultTo(0)
      table.integer('pages_processed').notNullable().defaultTo(0)
      table.integer('total_records').notNullable().defaultTo(0)
      table.integer('processed_records').notNullable().defaultTo(0)
      table.integer('failed_records').notNullable().defaultTo(0)
      table.text('error_message').nullable()

      table.timestamp('started_at', { useTz: true }).notNullable()
      table.timestamp('completed_at', { useTz: true }).nullable()
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(this.now())
      table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(this.now())

      table.index(['account_id', 'started_at'])
    })
  }

  async down() {
    this.schema.dropTableIfExists(this.syncRunsTable)
    this.schema.dropTableIfExists(this.productsTable)
  }
}
