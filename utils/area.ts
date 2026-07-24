import { polygon } from '@turf/helpers';
import area from '@turf/area';
import centroid from '@turf/centroid';

export interface Coordinate {
  lat: number;
  lng: number;
}

function validateCoordinates(coords: Coordinate[]): void {
  if (coords.length < 3) {
    throw new Error('A roof outline needs at least three points.');
  }

  const invalid = coords.some(
    ({ lat, lng }) =>
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
  );
  if (invalid) {
    throw new Error('The roof outline contains an invalid coordinate.');
  }

  const unique = new Set(coords.map(({ lat, lng }) => `${lat.toFixed(8)},${lng.toFixed(8)}`));
  if (unique.size < 3) {
    throw new Error('A roof outline needs at least three unique points.');
  }
}

function asClosedRing(coords: Coordinate[]): number[][] {
  validateCoordinates(coords);
  const ring = coords.map(({ lat, lng }) => [lng, lat]);
  const first = ring[0];
  const last = ring[ring.length - 1];
  return first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
}

/**
 * Calculate the area of a polygon (in square meters) from an array of lat/lng coordinates.
 */
export function calculateAreaSqMeters(coords: Coordinate[]): number {
  const squareMeters = area(polygon([asClosedRing(coords)]));
  if (!Number.isFinite(squareMeters) || squareMeters <= 0) {
    throw new Error('The roof outline does not enclose a measurable area.');
  }
  return squareMeters;
}

/**
 * Calculate the centroid of a polygon.
 */
export function getPolygonCentroid(coords: Coordinate[]): Coordinate {
  const poly = polygon([asClosedRing(coords)]);
  const center = centroid(poly);
  return { lat: center.geometry.coordinates[1], lng: center.geometry.coordinates[0] };
}
