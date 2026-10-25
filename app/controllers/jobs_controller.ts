import type { HttpContext } from '@adonisjs/core/http'
import { JobStateManager } from '#services/job_state_manager'

export default class JobsController {
  /**
   * GET /jobs/active?type=flexi-growth-offer|ad-launch
   * Returns all currently active (in-progress) jobs.
   */
  async active({ request, response }: HttpContext) {
    const typePrefix = request.qs().type as string | undefined
    const jobs = await JobStateManager.getActiveJobs(typePrefix)
    return response.ok({ data: jobs })
  }
}
