async function handler(nodelink, _req, res) {
    const register = nodelink.statsManager.getRegistry();
    if (!register) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Metrics are disabled');
        return;
    }
    res.writeHead(200, { 'Content-Type': register.contentType });
    res.end(await register.metrics());
}
/**
 * Route module definition for the Prometheus metrics endpoint.
 */
const metricsRoute = {
    handler
};
export default metricsRoute;
