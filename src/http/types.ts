/** What a route handler sees; independent of the Vercel runtime so routes are testable without it. */
export interface HttpRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  /** Query string plus dynamic path segments (e.g. `id`). */
  query: Record<string, string | string[] | undefined>;
  /** Parsed JSON body, or undefined. */
  body: unknown;
}

export interface HttpResponse {
  status: number;
  headers?: Record<string, string>;
  /** Serialized as JSON; omitted for an empty body. */
  body?: unknown;
  /** Work to finish after the response is sent (Vercel waitUntil). Must never reject. */
  background?: Promise<void>;
}

export type Handler = (req: HttpRequest) => Promise<HttpResponse>;

/** First value of a query parameter, or undefined. */
export function queryValue(req: HttpRequest, name: string): string | undefined {
  const value = req.query[name];
  return Array.isArray(value) ? value[0] : value;
}
