import { timingSafeEqual } from 'node:crypto';

export function createBaileysHandler(connection, token) {
  const expected = Buffer.from(token);
  return (req, res) => {
    res.setHeader('cache-control', 'no-store');
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const [pathname, query] = req.url.split('?', 2);
    if (pathname === '/pairing' && req.method === 'POST') {
      const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
      const supplied = Buffer.from(bearer?.[1] || '');
      if (!expected.length || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return json(403, { error: 'Forbidden' });
      }
      const result = connection.requestPairing(new URLSearchParams(query).get('refresh') === '1');
      if (result.status === 'connecting' || result.status === 'waiting_for_whatsapp') {
        res.setHeader('retry-after', '2');
        return json(202, result);
      }
      return json(200, result);
    }
    if (pathname === '/health' && req.method === 'HEAD') {
      // Uptime monitors (UptimeRobot free plan) probe with HEAD.
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end();
    }
    if (pathname === '/health' && req.method === 'GET') return json(200, { status: 'ok' });
    if (pathname === '/ready' && (req.method === 'GET' || req.method === 'HEAD')) {
      // 503 while WhatsApp is not linked or connected, so an uptime monitor can alert on it.
      const ready = Boolean(connection.connected);
      if (req.method === 'HEAD') {
        res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
        return res.end();
      }
      return json(ready ? 200 : 503, { status: ready ? 'ok' : 'disconnected' });
    }
    return json(404, { error: 'Not found' });
  };
}
