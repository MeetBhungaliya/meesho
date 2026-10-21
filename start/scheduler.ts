/**
 * Background Scheduler
 *
 * Automatic periodic Meesho Ads background sync has been disabled.
 * Ads campaign data remains cached in PostgreSQL and is only synced
 * on-demand when triggered by the user via the frontend header refresh button.
 */

// If periodic sync is ever needed in the future, it can be re-enabled here:
// import ScheduleMeeshoAdsSyncJob from '#jobs/schedule_meesho_ads_sync'
// await ScheduleMeeshoAdsSyncJob.schedule({}).every('30m').run()
