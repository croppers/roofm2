import { describe, expect, it } from 'vitest';
import { calculateAreaSqMeters, getPolygonCentroid } from './area';

const smallSquare = [
  { lat: 33.6405, lng: -117.8442 },
  { lat: 33.6405, lng: -117.8441 },
  { lat: 33.6406, lng: -117.8441 },
  { lat: 33.6406, lng: -117.8442 },
];

describe('roof polygon utilities', () => {
  it('calculates a plausible geodesic area without requiring a closed ring', () => {
    const area = calculateAreaSqMeters(smallSquare);
    expect(area).toBeGreaterThan(90);
    expect(area).toBeLessThan(120);
  });

  it('returns a centroid inside the example square', () => {
    const center = getPolygonCentroid(smallSquare);
    expect(center.lat).toBeCloseTo(33.64055, 5);
    expect(center.lng).toBeCloseTo(-117.84415, 5);
  });

  it('rejects incomplete, duplicate, and non-finite outlines', () => {
    expect(() => calculateAreaSqMeters(smallSquare.slice(0, 2))).toThrow('at least three');
    expect(() =>
      calculateAreaSqMeters([
        smallSquare[0],
        smallSquare[0],
        smallSquare[1],
      ])
    ).toThrow('unique');
    expect(() =>
      calculateAreaSqMeters([
        smallSquare[0],
        smallSquare[1],
        { lat: Number.NaN, lng: -117.8441 },
      ])
    ).toThrow('invalid coordinate');
  });
});
