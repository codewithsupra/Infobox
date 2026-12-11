import { waitUntil } from '@vercel/functions';
import { ApiError, toApiError } from './envelope';
import type { Handler, HttpRequest, HttpResponse } from './types';

/** The parts of the Vercel (Node.js) request and response that the adapter touches. */
export interface NodeRequestLike {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, string | string[] | undefined>;
  /** On Vercel this is a lazy getter that throws on malformed JSON. */
  body?: unknown;
}

export interface NodeResponseLike {
  status(code: number): NodeResponseLike;
  setHeader(name: string, value: string): unknown;
  json(body: unknown): unknown;
  end(): unknown;
}

export interface AdapterOptions {
  /** Methods the route accepts; anything else gets 405 with an Allow header. */
  methods: string[];
  /** Origin allowed to call the API from a browser (FRONTEND_URL). Omit to send no CORS headers. */
  corsOrigin?: () => string | undefined;
  waitUntil?: (promise: Promise<unknown>) => void;
  log?: (message: string, detail?: unknown) => void;
}

function writeError(res: NodeResponseLike, error: ApiError, headers: Record<string, string> = {}): void {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.status(error.status).json(error.toEnvelope());
}

/**
 * Turns a Handler into a Vercel function. Enforces the method list, answers CORS preflight, turns every thrown
 * error into the contract's error envelope, and hands background work to waitUntil BEFORE sending the response.
 */
export function adapt(handler: Handler, options: AdapterOptions): (req: NodeRequestLike, res: NodeResponseLike) => Promise<void> {
  const log = options.log ?? ((message, detail) => console.error(message, detail ?? ''));
  const keepAlive = options.waitUntil ?? waitUntil;

  return async (req, res) => {
    const cors: Record<string, string> = {};
    const origin = options.corsOrigin?.();
    if (origin) {
      cors['Access-Control-Allow-Origin'] = origin;
      cors['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
      cors['Access-Control-Allow-Methods'] = [...options.methods, 'OPTIONS'].join(', ');
      cors.Vary = 'Origin';
    }
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method === 'OPTIONS') {
        for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
        res.status(204).end();
        return;
      }
      if (!options.methods.includes(method)) {
        writeError(res, new ApiError('METHOD_NOT_ALLOWED', `Use ${options.methods.join(' or ')} for this route.`), {
          ...cors,
          Allow: options.methods.join(', '),
        });
        return;
      }

      let body: unknown;
      try {
        body = req.body;
      } catch {
        throw new ApiError('VALIDATION_FAILED', 'The request body is not valid JSON.');
      }
      const request: HttpRequest = { method, headers: req.headers, query: req.query, body };
      const response: HttpResponse = await handler(request);

      if (response.background) keepAlive(response.background);
      for (const [name, value] of Object.entries({ ...cors, ...response.headers })) res.setHeader(name, value);
      if (response.body === undefined) res.status(response.status).end();
      else res.status(response.status).json(response.body);
    } catch (err) {
      writeError(res, toApiError(err, log), cors);
    }
  };
}
