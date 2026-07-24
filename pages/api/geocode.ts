import type { NextApiRequest, NextApiResponse } from 'next';
import {
  HttpError,
  StartIntervalQueue,
  TtlCache,
  appUserAgent,
  fetchJson,
  parseTextParam,
  requireGet,
  sendApiError,
} from '../../utils/server/api';

const DEFAULT_NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const geocodeCache = new TtlCache<GeocodeResult[]>(15 * 60_000, 100);
const geocodeQueue = new StartIntervalQueue(1_100, 12);
const inFlightSearches = new Map<string, Promise<GeocodeResult[]>>();

export interface GeocodeResult {
  label: string;
  lat: number;
  lng: number;
}

export interface GeocodeResponse {
  results: GeocodeResult[];
}

interface NominatimResult {
  display_name?: unknown;
  lat?: unknown;
  lon?: unknown;
}

function nominatimUrl(query: string): URL {
  const configured = process.env.NOMINATIM_API_URL?.trim() || DEFAULT_NOMINATIM_URL;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new HttpError(500, 'The address-search service URL is not configured correctly.');
  }
  if (url.protocol !== 'https:') {
    throw new HttpError(500, 'The address-search service URL must use HTTPS.');
  }

  url.searchParams.set('q', query);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('limit', '5');
  url.searchParams.set('countrycodes', 'us');
  return url;
}

function parseResults(payload: unknown): GeocodeResult[] {
  if (!Array.isArray(payload)) {
    throw new HttpError(502, 'The address-search service returned invalid data.');
  }

  const results: GeocodeResult[] = [];
  const seen = new Set<string>();
  for (const item of payload.slice(0, 5) as NominatimResult[]) {
    const label = typeof item.display_name === 'string' ? item.display_name.trim() : '';
    const lat = typeof item.lat === 'string' || typeof item.lat === 'number'
      ? Number(item.lat)
      : Number.NaN;
    const lng = typeof item.lon === 'string' || typeof item.lon === 'number'
      ? Number(item.lon)
      : Number.NaN;
    if (
      !label
      || !Number.isFinite(lat)
      || !Number.isFinite(lng)
      || lat < -90
      || lat > 90
      || lng < -180
      || lng > 180
    ) {
      continue;
    }

    const key = `${lat.toFixed(7)},${lng.toFixed(7)},${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ label, lat, lng });
  }
  return results;
}

async function searchNominatim(query: string): Promise<GeocodeResult[]> {
  const key = query.toLowerCase();
  const cached = geocodeCache.get(key);
  if (cached) return cached;

  const current = inFlightSearches.get(key);
  if (current) return current;

  const search = geocodeQueue.run(async () => {
    const payload = await fetchJson<unknown>(nominatimUrl(query), {
      headers: {
        Accept: 'application/json',
        'Accept-Language': 'en',
        'User-Agent': appUserAgent(),
      },
    });
    const results = parseResults(payload);
    geocodeCache.set(key, results);
    return results;
  });
  inFlightSearches.set(key, search);

  try {
    return await search;
  } finally {
    inFlightSearches.delete(key);
  }
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<GeocodeResponse | { error: string }>,
): Promise<void> {
  if (!requireGet(req, res)) return;

  try {
    // This endpoint is for an explicit submit/Enter search, not type-ahead autocomplete.
    const query = parseTextParam(req.query.q, 'q', { minLength: 3, maxLength: 160 });
    const results = await searchNominatim(query);

    // Address queries may be sensitive. Browser caching plus the bounded process cache
    // reduces repeats without putting queries into a shared CDN cache.
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.status(200).json({ results });
  } catch (error) {
    sendApiError(res, error, 'The address-search service');
  }
}
