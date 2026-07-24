import type { NextApiRequest, NextApiResponse } from 'next';

export const UPSTREAM_TIMEOUT_MS = 10_000;

export interface Coordinates {
  lat: number;
  lng: number;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export type UpstreamErrorKind = 'http' | 'invalid-json' | 'network' | 'timeout';

export class UpstreamError extends Error {
  constructor(
    public readonly kind: UpstreamErrorKind,
    public readonly upstreamStatus?: number,
  ) {
    super(`Upstream request failed: ${kind}`);
    this.name = 'UpstreamError';
  }
}

export function requireGet(req: NextApiRequest, res: NextApiResponse): boolean {
  if (req.method === 'GET') return true;

  res.setHeader('Allow', 'GET');
  res.setHeader('Cache-Control', 'no-store');
  res.status(405).json({ error: 'Method not allowed. Use GET.' });
  return false;
}

export function parseTextParam(
  value: string | string[] | undefined,
  name: string,
  options: { minLength?: number; maxLength?: number } = {},
): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, `Query parameter "${name}" is required.`);
  }

  const normalized = value.trim().replace(/\s+/g, ' ');
  const minLength = options.minLength ?? 1;
  const maxLength = options.maxLength ?? 200;

  if (normalized.length < minLength || normalized.length > maxLength) {
    throw new HttpError(
      400,
      `Query parameter "${name}" must be between ${minLength} and ${maxLength} characters.`,
    );
  }
  return normalized;
}

export function parseNumberParam(
  value: string | string[] | undefined,
  name: string,
  options: {
    min?: number;
    max?: number;
    minExclusive?: boolean;
    maxExclusive?: boolean;
  } = {},
): number {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, `Query parameter "${name}" is required.`);
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new HttpError(400, `Query parameter "${name}" must be a finite number.`);
  }

  if (
    options.min !== undefined
    && (options.minExclusive ? parsed <= options.min : parsed < options.min)
  ) {
    const comparison = options.minExclusive ? 'greater than' : 'at least';
    throw new HttpError(400, `Query parameter "${name}" must be ${comparison} ${options.min}.`);
  }
  if (
    options.max !== undefined
    && (options.maxExclusive ? parsed >= options.max : parsed > options.max)
  ) {
    const comparison = options.maxExclusive ? 'less than' : 'at most';
    throw new HttpError(400, `Query parameter "${name}" must be ${comparison} ${options.max}.`);
  }

  return parsed;
}

export function parseCoordinates(query: NextApiRequest['query']): Coordinates {
  return {
    lat: parseNumberParam(query.lat, 'lat', { min: -90, max: 90 }),
    lng: parseNumberParam(query.lng, 'lng', { min: -180, max: 180 }),
  };
}

export async function fetchJson<T>(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: controller.signal });
    } catch {
      if (controller.signal.aborted) {
        throw new UpstreamError('timeout');
      }
      throw new UpstreamError('network');
    }

    if (!response.ok) {
      throw new UpstreamError('http', response.status);
    }

    try {
      return await response.json() as T;
    } catch {
      if (controller.signal.aborted) {
        throw new UpstreamError('timeout');
      }
      throw new UpstreamError('invalid-json');
    }
  } finally {
    clearTimeout(timeout);
  }
}

export function sendApiError(
  res: NextApiResponse,
  error: unknown,
  serviceName: string,
): void {
  res.setHeader('Cache-Control', 'no-store');

  if (error instanceof HttpError) {
    if (error.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
    }
    res.status(error.statusCode).json({ error: error.message });
    return;
  }

  if (error instanceof UpstreamError) {
    if (error.kind === 'timeout') {
      res.status(504).json({ error: `${serviceName} timed out. Please try again.` });
      return;
    }
    if (error.upstreamStatus === 429) {
      res.setHeader('Retry-After', '30');
      res.status(503).json({ error: `${serviceName} is temporarily rate-limiting requests.` });
      return;
    }
    res.status(502).json({ error: `${serviceName} returned an unusable response.` });
    return;
  }

  res.status(500).json({ error: 'Unexpected server error.' });
}

export function appUserAgent(): string {
  const configured = process.env.ROOFM2_USER_AGENT;
  const contact = process.env.ROOFM2_CONTACT_EMAIL?.trim();
  const safeContact = (
    contact
    && contact.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)
  )
    ? contact
    : undefined;
  const fallback = safeContact
    ? `Roofm2/1.0 (+https://github.com/croppers/roofm2; contact=${safeContact})`
    : 'Roofm2/1.0 (+https://github.com/croppers/roofm2)';
  return (configured || fallback).replace(/[\r\n]/g, ' ').slice(0, 300);
}

export class TtlCache<T> {
  private readonly entries = new Map<string, { expiresAt: number; value: T }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }

    // Refresh insertion order so the size cap acts like a small LRU cache.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    this.pruneExpired();
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, { expiresAt: Date.now() + this.ttlMs, value });
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

export class StartIntervalQueue {
  private tail: Promise<void> = Promise.resolve();
  private nextStartAt = 0;
  private pending = 0;

  constructor(
    private readonly intervalMs: number,
    private readonly maxPending: number,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending >= this.maxPending) {
      throw new HttpError(429, 'Too many address searches are queued. Please try again shortly.', 5);
    }

    this.pending += 1;
    const previous = this.tail;
    let release = (): void => {};
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      const waitMs = Math.max(0, this.nextStartAt - Date.now());
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      this.nextStartAt = Date.now() + this.intervalMs;
      return await task();
    } finally {
      this.pending -= 1;
      release();
    }
  }
}
