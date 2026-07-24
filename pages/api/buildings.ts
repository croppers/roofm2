import type { NextApiRequest, NextApiResponse } from 'next';
import {
  HttpError,
  TtlCache,
  UpstreamError,
  appUserAgent,
  fetchJson,
  parseCoordinates,
  requireGet,
  sendApiError,
  type Coordinates,
} from '../../utils/server/api';

const DEFAULT_OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const SEARCH_RADIUS_METERS = 100;
const buildingCache = new TtlCache<BuildingFootprintResponse>(10 * 60_000, 200);
const inFlightLookups = new Map<string, Promise<BuildingFootprintResponse>>();

export interface BuildingFootprintResponse {
  coordinates: Coordinates[];
  distanceMeters: number | null;
  source: string;
}

interface OverpassPayload {
  elements?: unknown;
}

interface OverpassElement {
  type?: unknown;
  geometry?: unknown;
  members?: unknown;
}

interface OverpassMember {
  type?: unknown;
  role?: unknown;
  geometry?: unknown;
}

const EARTH_RADIUS_METERS = 6_371_008.8;
const MATCH_TOLERANCE_DEGREES = 1e-7;

function overpassEndpoints(): URL[] {
  const configured = process.env.OVERPASS_API_URL?.trim();
  const candidates = configured ? [configured] : DEFAULT_OVERPASS_ENDPOINTS;
  return candidates.map((candidate) => {
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      throw new HttpError(500, 'The building-footprint service URL is not configured correctly.');
    }
    if (url.protocol !== 'https:') {
      throw new HttpError(500, 'The building-footprint service URL must use HTTPS.');
    }
    return url;
  });
}

function geometryCoordinates(value: unknown): Coordinates[] {
  if (!Array.isArray(value)) return [];

  const coordinates: Coordinates[] = [];
  for (const rawPoint of value) {
    if (!rawPoint || typeof rawPoint !== 'object') continue;
    const point = rawPoint as { lat?: unknown; lon?: unknown };
    if (
      typeof point.lat !== 'number'
      || typeof point.lon !== 'number'
      || !Number.isFinite(point.lat)
      || !Number.isFinite(point.lon)
      || point.lat < -90
      || point.lat > 90
      || point.lon < -180
      || point.lon > 180
    ) {
      continue;
    }
    const coordinate = { lat: point.lat, lng: point.lon };
    const previous = coordinates.at(-1);
    if (!previous || !sameCoordinate(previous, coordinate)) {
      coordinates.push(coordinate);
    }
  }
  return coordinates;
}

function sameCoordinate(a: Coordinates, b: Coordinates): boolean {
  return (
    Math.abs(a.lat - b.lat) <= MATCH_TOLERANCE_DEGREES
    && Math.abs(a.lng - b.lng) <= MATCH_TOLERANCE_DEGREES
  );
}

function normalizeClosedRing(coordinates: Coordinates[]): Coordinates[] | null {
  if (coordinates.length < 4) return null;
  if (!sameCoordinate(coordinates[0], coordinates[coordinates.length - 1])) return null;

  const ring = coordinates.slice();
  ring[ring.length - 1] = { ...ring[0] };
  const uniqueVertices = new Set(
    ring.slice(0, -1).map(({ lat, lng }) => `${lat.toFixed(7)},${lng.toFixed(7)}`),
  );
  return uniqueVertices.size >= 3 ? ring : null;
}

function stitchOuterRings(members: OverpassMember[]): Coordinates[][] {
  const completed: Coordinates[][] = [];
  const segments: Coordinates[][] = [];

  for (const member of members) {
    if (!member || typeof member !== 'object') continue;
    if (member.type !== 'way' || member.role !== 'outer') continue;
    const coordinates = geometryCoordinates(member.geometry);
    const closed = normalizeClosedRing(coordinates);
    if (closed) completed.push(closed);
    else if (coordinates.length >= 2) segments.push(coordinates);
  }

  while (segments.length > 0) {
    let ring = segments.shift()!;
    let changed = true;

    while (changed && !sameCoordinate(ring[0], ring[ring.length - 1])) {
      changed = false;
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        const ringStart = ring[0];
        const ringEnd = ring[ring.length - 1];
        const segmentStart = segment[0];
        const segmentEnd = segment[segment.length - 1];

        if (sameCoordinate(ringEnd, segmentStart)) {
          ring = [...ring, ...segment.slice(1)];
        } else if (sameCoordinate(ringEnd, segmentEnd)) {
          ring = [...ring, ...segment.slice(0, -1).reverse()];
        } else if (sameCoordinate(ringStart, segmentEnd)) {
          ring = [...segment.slice(0, -1), ...ring];
        } else if (sameCoordinate(ringStart, segmentStart)) {
          ring = [...segment.slice(1).reverse(), ...ring];
        } else {
          continue;
        }

        segments.splice(index, 1);
        changed = true;
        break;
      }
    }

    const closed = normalizeClosedRing(ring);
    if (closed) completed.push(closed);
  }

  return completed;
}

function candidateRings(payload: OverpassPayload): Coordinates[][] {
  if (!Array.isArray(payload.elements)) {
    throw new UpstreamError('invalid-json');
  }
  if (payload.elements.length > 2_000) {
    throw new UpstreamError('invalid-json');
  }

  const candidates: Coordinates[][] = [];
  for (const rawElement of payload.elements as OverpassElement[]) {
    if (!rawElement || typeof rawElement !== 'object') continue;
    if (rawElement.type === 'way') {
      const ring = normalizeClosedRing(geometryCoordinates(rawElement.geometry));
      if (ring) candidates.push(ring);
    } else if (rawElement.type === 'relation' && Array.isArray(rawElement.members)) {
      candidates.push(...stitchOuterRings(rawElement.members as OverpassMember[]));
    }
  }
  return candidates;
}

function pointIsInsideRing(point: Coordinates, ring: Coordinates[]): boolean {
  let inside = false;
  for (let current = 0, previous = ring.length - 1; current < ring.length; previous = current++) {
    const a = ring[current];
    const b = ring[previous];
    const crossesLatitude = (a.lat > point.lat) !== (b.lat > point.lat);
    if (!crossesLatitude) continue;
    const longitudeAtLatitude = (
      ((b.lng - a.lng) * (point.lat - a.lat)) / (b.lat - a.lat)
    ) + a.lng;
    if (point.lng < longitudeAtLatitude) inside = !inside;
  }
  return inside;
}

function localMeters(coordinate: Coordinates, origin: Coordinates): { x: number; y: number } {
  const latitudeRadians = origin.lat * Math.PI / 180;
  const x = (
    (coordinate.lng - origin.lng)
    * Math.PI / 180
    * EARTH_RADIUS_METERS
    * Math.cos(latitudeRadians)
  );
  const y = (coordinate.lat - origin.lat) * Math.PI / 180 * EARTH_RADIUS_METERS;
  return { x, y };
}

function distanceToSegmentMeters(
  point: Coordinates,
  start: Coordinates,
  end: Coordinates,
): number {
  const a = localMeters(start, point);
  const b = localMeters(end, point);
  const lengthSquared = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  if (lengthSquared === 0) return Math.hypot(a.x, a.y);

  const projection = Math.max(
    0,
    Math.min(1, -((a.x * (b.x - a.x)) + (a.y * (b.y - a.y))) / lengthSquared),
  );
  return Math.hypot(
    a.x + projection * (b.x - a.x),
    a.y + projection * (b.y - a.y),
  );
}

function distanceToRingMeters(point: Coordinates, ring: Coordinates[]): number {
  if (pointIsInsideRing(point, ring)) return 0;

  let minimum = Number.POSITIVE_INFINITY;
  for (let index = 1; index < ring.length; index += 1) {
    minimum = Math.min(
      minimum,
      distanceToSegmentMeters(point, ring[index - 1], ring[index]),
    );
  }
  return minimum;
}

async function fetchOverpass(lat: number, lng: number): Promise<OverpassPayload> {
  const query = [
    '[out:json][timeout:8];',
    '(',
    `way["building"](around:${SEARCH_RADIUS_METERS},${lat},${lng});`,
    `relation["building"](around:${SEARCH_RADIUS_METERS},${lat},${lng});`,
    ');',
    'out geom;',
  ].join('');
  let lastError: unknown = new UpstreamError('network');

  for (const endpoint of overpassEndpoints()) {
    try {
      const payload = await fetchJson<OverpassPayload>(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': appUserAgent(),
        },
        body: new URLSearchParams({ data: query }),
      });
      if (!Array.isArray(payload.elements)) {
        throw new UpstreamError('invalid-json');
      }
      return payload;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function findBuilding(lat: number, lng: number): Promise<BuildingFootprintResponse> {
  const cacheKey = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  const cached = buildingCache.get(cacheKey);
  if (cached) return cached;

  const current = inFlightLookups.get(cacheKey);
  if (current) return current;

  const lookup = (async () => {
    const point = { lat, lng };
    const rings = candidateRings(await fetchOverpass(lat, lng));
    let nearest: Coordinates[] | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;

    for (const ring of rings) {
      const distance = distanceToRingMeters(point, ring);
      if (Number.isFinite(distance) && distance < nearestDistance) {
        nearest = ring;
        nearestDistance = distance;
      }
    }

    if (!nearest) {
      throw new HttpError(404, 'No mapped building footprint was found near this location.');
    }

    const response: BuildingFootprintResponse = {
      coordinates: nearest,
      distanceMeters: Number.isFinite(nearestDistance)
        ? Math.round(nearestDistance * 10) / 10
        : null,
      source: 'OpenStreetMap via Overpass API',
    };
    buildingCache.set(cacheKey, response);
    return response;
  })();
  inFlightLookups.set(cacheKey, lookup);

  try {
    return await lookup;
  } finally {
    inFlightLookups.delete(cacheKey);
  }
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<BuildingFootprintResponse | { error: string }>,
): Promise<void> {
  if (!requireGet(req, res)) return;

  try {
    const { lat, lng } = parseCoordinates(req.query);
    const result = await findBuilding(lat, lng);
    res.setHeader(
      'Cache-Control',
      'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800',
    );
    res.status(200).json(result);
  } catch (error) {
    sendApiError(res, error, 'The building-footprint service');
  }
}
