// Strips Supabase's /rest/v1 prefix so supabase-js can talk to a bare PostgREST (local test stack only).
const http = require('node:http');
const target = { host: '127.0.0.1', port: Number(process.env.POSTGREST_PORT || 54330) };
http
  .createServer((req, res) => {
    const upstream = http.request(
      { ...target, method: req.method, path: req.url.replace(/^\/rest\/v1/, '') || '/', headers: { ...req.headers, host: `127.0.0.1:${target.port}` } },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.statusCode = 502;
      res.end();
    });
    req.pipe(upstream);
  })
  .listen(Number(process.env.PROXY_PORT || 54321), '127.0.0.1');
