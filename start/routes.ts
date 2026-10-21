import { controllers } from '#generated/controllers'
const ReturnOtpsController = () => import('#controllers/return_otps_controller')
const ProductsController = () => import('#controllers/products_controller')
const AdAccountConfigsController = () => import('#controllers/ad_account_configs_controller')
const AdvertisementsController = () => import('#controllers/advertisements_controller')
const AdsCampaignsController = () => import('#controllers/ads_campaigns_controller')
const JobsController = () => import('#controllers/jobs_controller')
import { middleware } from '#start/kernel'
import router from '@adonisjs/core/services/router'

router.post('/signup', [controllers.Users, 'signup'])
router.post('/login', [controllers.Users, 'login'])
router.post('/refresh', [controllers.Users, 'refresh'])
router.post('/logout', [controllers.Users, 'logout'])
router.get('/me', [controllers.Users, 'me']).use(middleware.auth())

router
  .group(() => {
    router
      .group(() => {
        router.get('/', [controllers.Accounts, 'getAllAccounts'])
        router.get('/dashboard/stats', [controllers.Dashboard, 'getStats'])
        router.get('/dashboard/payments', [controllers.Dashboard, 'getPayments'])
        router.get('/dashboard/activities', [controllers.Dashboard, 'getActivities'])
        router.post('/dashboard/activities/:id/read', [controllers.Dashboard, 'markActivityRead'])
        router.delete('/dashboard/activities/clear', [controllers.Dashboard, 'clearActivities'])
        router.delete('/dashboard/activities/:id', [controllers.Dashboard, 'deleteActivity'])
        router.post('/add-account', [controllers.Accounts, 'createAccount'])
        router.get('/retry-login/:accountId?', [controllers.Accounts, 'retryLogin'])
        router.put('/update-password/:accountId', [controllers.Accounts, 'updatePassword'])
        router.put('/:accountId', [controllers.Accounts, 'updateAccount'])
        router.delete('/:accountId', [controllers.Accounts, 'deleteAccount'])
        router.post('/flexi-growth-offer', [controllers.FlexiGrowthOffers, 'submit'])
        router.post('/flexi-growth-offer/retry', [controllers.FlexiGrowthOffers, 'retry'])
        router.post('/advertisement', [AdvertisementsController, 'submit'])
        router.post('/advertisement/retry', [AdvertisementsController, 'retry'])
        router.post('/return-otps', [ReturnOtpsController, 'fetch'])
        router.post('/ads/campaigns/details', [AdsCampaignsController, 'campaignDetails'])
        router.post('/ads/campaigns/pause', [AdsCampaignsController, 'pause'])
        router.post('/ads/campaigns/edit-catalogs', [AdsCampaignsController, 'editCatalogs'])
        router.post('/ads/campaigns/bulk-pause', [AdsCampaignsController, 'bulkPause'])
        router.get('/ads/campaigns', [AdsCampaignsController, 'index'])
        // Trigger background Meesho Ads sync (PostgreSQL-backed, non-blocking)
        router.post('/ads/campaigns/sync', [AdsCampaignsController, 'triggerSync'])
        router
          .post('/ads/campaigns/:accountId/sync', [AdsCampaignsController, 'triggerSync'])
          .as('accountWiseSync')
      })
      .prefix('accounts')

    router
      .group(() => {
        router.get('/', [controllers.Images, 'index'])
        router.post('/uploads', [controllers.Images, 'upload'])
        router.post('/retry', [controllers.Images, 'retry'])
        router.delete('/', [controllers.Images, 'destroy'])
      })
      .prefix('images/:accountId')

    // Inventory / Products
    router
      .group(() => {
        router.get('/analytics', [ProductsController, 'analytics'])

        router.get('/categories', [ProductsController, 'categories'])
        router.get('/', [ProductsController, 'index'])
        router.post('/', [ProductsController, 'store'])
        router.get('/:id', [ProductsController, 'show'])
        router.put('/:id', [ProductsController, 'update'])
        router.delete('/:id', [ProductsController, 'destroy'])
        router.post('/:id/adjust-stock', [ProductsController, 'adjustStock'])
      })
      .prefix('inventory/products')

    // Ad Account Config
    router
      .group(() => {
        router.get('/:accountId', [AdAccountConfigsController, 'show'])
        router.post('/', [AdAccountConfigsController, 'upsert'])
        router.delete('/:accountId', [AdAccountConfigsController, 'destroy'])
      })
      .prefix('ad-config')

    // Job State (for progress persistence across reloads / cross-user visibility)
    router
      .group(() => {
        router.get('/active', [JobsController, 'active'])
        router.get('/:channelName/state', [JobsController, 'state'])
      })
      .prefix('jobs')
  })
  .use(middleware.auth())

router.post('/telegram/webhook', [controllers.TelegramWebhook, 'webhook'])

router.get('/health', [controllers.HealthChecks, 'health'])
