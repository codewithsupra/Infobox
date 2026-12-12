import http from 'node:http';
import type { NodeRequestLike, NodeResponseLike } from '../../src/http/adapter';
import callback from '../../api/v1/auth/google/callback';
import start from '../../api/v1/auth/google/start';
import googleIndex from '../../api/v1/auth/google/index';
import list from '../../api/v1/messages/index';
import read from '../../api/v1/messages/[id]/read';
import send from '../../api/v1/messages/send';
import batchRead from '../../api/v1/messages/read';
import unread from '../../api/v1/messages/[id]/unread';
import batchUnread from '../../api/v1/messages/unread';
import webhook from '../../api/webhook/gmail';
import renewWatch from '../../api/cron/renew-watch';

type Fn = (req: NodeRequestLike, res: NodeResponseLike) => Promise<void>;

interface Route {
  pattern: RegExp;
  params: string[];
  fn: Fn;
}

// Mirrors Vercel's file-system routing for api/ plus the vercel.json rewrite for /webhook/gmail.
const ROUTES: Route[] = [
  { pattern: /^\/api\/v1\/auth\/google\/start$/, params: [], fn: start },
  { pattern: /^\/api\/v1\/auth\/google$/, params: [], fn: googleIndex },
  { pattern: /^\/api\/v1\/auth\/google\/callback$/, params: [], fn: callback },
  { pattern: /^\/api\/v1\/messages$/, params: [], fn: list },
  { pattern: /^\/api\/v1\/messages\/send$/, params: [], fn: send },
  { pattern: /^\/api\/v1\/messages\/read$/, params: [], fn: batchRead },
  { pattern: /^\/api\/v1\/messages\/unread$/, params: [], fn: batchUnread },
  { pattern: /^\/api\/v1\/messages\/([^/]+)\/unread$/, params: ['id'], fn: unread },
  { pattern: /^\/api\/v1\/messages\/([^/]+)\/read$/, params: ['id'], fn: read },
  { pattern: /^\/webhook\/gmail$/, params: [], fn: webhook },
  { pattern: /^\/api\/cron\/renew-watch$/, params: [], fn: renewWatch },
];

/** An http.Server that serves the real api/ functions the way Vercel would (query, lazy JSON body, res helpers). */
export function createTestServer(): http.Server {
  return http.createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? '/', 'http://localhost');
    const route = ROUTES.find((r) => r.pattern.test(url.pathname));
    if (!route) {
      outgoing.statusCode = 404;
      outgoing.end();
      return;
    }
    const chunks: Buffer[] = [];
    incoming.on('data', (c: Buffer) => chunks.push(c));
    incoming.on('end', () => {
      const query: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of url.searchParams) query[k] = v;
      const match = route.pattern.exec(url.pathname);
      route.params.forEach((name, i) => {
        query[name] = decodeURIComponent(match?.[i + 1] ?? '');
      });

      const raw = Buffer.concat(chunks).toString('utf8');
      const req = incoming as unknown as NodeRequestLike & { query: typeof query };
      req.query = query;
      Object.defineProperty(req, 'body', {
        get() {
          if (raw === '') return undefined;
          if (!(incoming.headers['content-type'] ?? '').includes('application/json')) return raw;
          return JSON.parse(raw) as unknown; // throws on malformed JSON, like Vercel's lazy getter
        },
      });

      const res = outgoing as unknown as NodeResponseLike & http.ServerResponse;
      res.status = (code: number) => {
        outgoing.statusCode = code;
        return res;
      };
      res.json = (body: unknown) => {
        outgoing.setHeader('Content-Type', 'application/json');
        outgoing.end(JSON.stringify(body));
      };
      void route.fn(req, res);
    });
  });
}
