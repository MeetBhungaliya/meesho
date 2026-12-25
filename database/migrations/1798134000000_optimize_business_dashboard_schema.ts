import { BaseSchema } from '@adonisjs/lucid/schema'

const MEESHO_IMAGE_PREFIX = 'https://images.meesho.com/images/products/'

export default class extends BaseSchema {
  protected productsTable = 'business_dashboard_products'
  protected syncRunsTable = 'business_dashboard_sync_runs'

  async up() {
    // 1. Add data_updated_at to sync_runs first (execute immediately so subsequent UPDATE sees it)
    await this.db.rawQuery(`
      ALTER TABLE ${this.syncRunsTable}
      ADD COLUMN IF NOT EXISTS data_updated_at timestamptz NULL
    `)

    // 2. Copy most recent last_updated_at per account into sync_runs if present
    await this.db.rawQuery(`
      UPDATE ${this.syncRunsTable} sr
      SET data_updated_at = sub.max_updated
      FROM (
        SELECT account_id, MAX(last_updated_at) AS max_updated
        FROM ${this.productsTable}
        WHERE last_updated_at IS NOT NULL
        GROUP BY account_id
      ) sub
      WHERE sr.account_id = sub.account_id
    `)

    // 3. Strip repeated Meesho CDN prefix from existing product_image URLs to save storage
    await this.db.rawQuery(`
      UPDATE ${this.productsTable}
      SET product_image = REPLACE(product_image, '${MEESHO_IMAGE_PREFIX}', '')
      WHERE product_image LIKE '${MEESHO_IMAGE_PREFIX}%'
    `)

    // 4. Drop unused columns (recommendations jsonb & duplicated last_updated_at)
    await this.db.rawQuery(`
      ALTER TABLE ${this.productsTable}
        DROP COLUMN IF EXISTS recommendations,
        DROP COLUMN IF EXISTS last_updated_at
    `)

    // 5. Compact numeric column types (int/real instead of bigint/double precision)
    await this.db.rawQuery(`
      ALTER TABLE ${this.productsTable}
        ALTER COLUMN views_value TYPE integer USING LEAST(views_value, 2147483647)::integer,
        ALTER COLUMN views_perc TYPE real USING ROUND(views_perc::numeric, 2)::real,
        ALTER COLUMN clicks_value TYPE integer USING LEAST(clicks_value, 2147483647)::integer,
        ALTER COLUMN clicks_perc TYPE real USING ROUND(clicks_perc::numeric, 2)::real,
        ALTER COLUMN orders_perc TYPE real USING ROUND(orders_perc::numeric, 2)::real,
        ALTER COLUMN conversion_rate_value TYPE real USING ROUND(conversion_rate_value::numeric, 2)::real,
        ALTER COLUMN conversion_rate_perc TYPE real USING ROUND(conversion_rate_perc::numeric, 2)::real,
        ALTER COLUMN sales_value TYPE numeric(12, 2) USING ROUND(sales_value::numeric, 2),
        ALTER COLUMN sales_perc TYPE real USING ROUND(sales_perc::numeric, 2)::real,
        ALTER COLUMN returns_value TYPE real USING ROUND(returns_value::numeric, 2)::real,
        ALTER COLUMN returns_perc TYPE real USING ROUND(returns_perc::numeric, 2)::real,
        ALTER COLUMN ratings_value TYPE real USING CASE WHEN ratings_value IS NULL THEN NULL ELSE ROUND(ratings_value::numeric, 2)::real END
    `)
  }

  async down() {
    await this.db.rawQuery(`
      ALTER TABLE ${this.productsTable}
        ADD COLUMN IF NOT EXISTS recommendations jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS last_updated_at timestamptz NULL
    `)

    await this.db.rawQuery(`
      UPDATE ${this.productsTable}
      SET product_image = '${MEESHO_IMAGE_PREFIX}' || product_image
      WHERE product_image IS NOT NULL
        AND product_image <> ''
        AND product_image NOT LIKE 'http%'
    `)

    await this.db.rawQuery(`
      ALTER TABLE ${this.productsTable}
        ALTER COLUMN views_value TYPE bigint,
        ALTER COLUMN views_perc TYPE double precision,
        ALTER COLUMN clicks_value TYPE bigint,
        ALTER COLUMN clicks_perc TYPE double precision,
        ALTER COLUMN orders_perc TYPE double precision,
        ALTER COLUMN conversion_rate_value TYPE double precision,
        ALTER COLUMN conversion_rate_perc TYPE double precision,
        ALTER COLUMN sales_value TYPE double precision,
        ALTER COLUMN sales_perc TYPE double precision,
        ALTER COLUMN returns_value TYPE double precision,
        ALTER COLUMN returns_perc TYPE double precision,
        ALTER COLUMN ratings_value TYPE double precision
    `)

    await this.db.rawQuery(`
      ALTER TABLE ${this.syncRunsTable}
      DROP COLUMN IF EXISTS data_updated_at
    `)
  }
}
