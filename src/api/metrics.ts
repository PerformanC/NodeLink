import type {
  ApiNodelinkServer,
  ApiRequest,
  ApiResponse,
  ApiRouteModule
} from '../typings/api/api.types.ts'

async function handler(
  nodelink: ApiNodelinkServer,
  _req: ApiRequest,
  res: ApiResponse
): Promise<void> {
  const register = nodelink.statsManager.getRegistry()

  if (!register) {
    res.writeHead(503, { 'Content-Type': 'text/plain' })
    res.end('Metrics are disabled')
    return
  }

  res.writeHead(200, { 'Content-Type': register.contentType })
  res.end(await register.metrics())
}

/**
 * Route module definition for the Prometheus metrics endpoint.
 */
const metricsRoute: ApiRouteModule = {
  handler
}

export default metricsRoute
