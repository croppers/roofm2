import { describe, expect, it } from 'vitest';

import {
  DAYS_IN_MONTH,
  DEFAULT_ASSUMPTIONS,
  MONTHS,
  RESIDENTIAL_SOLAR_REFERENCE_KW,
  calculateFallbackSolarMonthly,
  calculateMonthlyRainwaterLiters,
  calculateSystemCapacityKw,
  isAboveResidentialSolarReference,
  validateMonthlySeries,
  type EstimateAssumptions,
} from './estimates';

const twelve = (value: number): number[] => Array(12).fill(value);

describe('estimation constants', () => {
  it('defines one day count and label for every calendar month', () => {
    expect(MONTHS).toHaveLength(12);
    expect(DAYS_IN_MONTH).toEqual([
      31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
    ]);
  });

  it('keeps the documented defaults stable', () => {
    expect(DEFAULT_ASSUMPTIONS).toEqual({
      tiltDeg: 20,
      azimuthDeg: 180,
      panelCoverage: 0.2,
      moduleEfficiency: 0.2,
      lossesPercent: 14,
      runoffEfficiency: 0.8,
    });
  });
});

describe('validateMonthlySeries', () => {
  it('accepts exactly 12 finite, non-negative values', () => {
    expect(() => validateMonthlySeries(twelve(0), 'series')).not.toThrow();
  });

  it('rejects arrays that do not contain 12 months', () => {
    expect(() => validateMonthlySeries(Array(11).fill(1), 'series')).toThrow(
      'exactly 12',
    );
    expect(() => validateMonthlySeries(Array(13).fill(1), 'series')).toThrow(
      'exactly 12',
    );
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -999])(
    'rejects invalid monthly value %s',
    (invalidValue) => {
      const values = twelve(1);
      values[4] = invalidValue;
      expect(() => validateMonthlySeries(values, 'series')).toThrow(
        'finite, non-negative',
      );
    },
  );
});

describe('calculateSystemCapacityKw', () => {
  it('deprojects plan area and applies coverage and module efficiency', () => {
    const expected =
      (100 / Math.cos((DEFAULT_ASSUMPTIONS.tiltDeg * Math.PI) / 180)) *
      DEFAULT_ASSUMPTIONS.panelCoverage *
      DEFAULT_ASSUMPTIONS.moduleEfficiency;

    expect(calculateSystemCapacityKw(100)).toBeCloseTo(expected, 10);
    expect(calculateSystemCapacityKw(100)).toBeCloseTo(4.25671, 5);
  });

  it('is exactly area × coverage × efficiency for a flat roof', () => {
    const assumptions: EstimateAssumptions = {
      ...DEFAULT_ASSUMPTIONS,
      tiltDeg: 0,
    };

    expect(calculateSystemCapacityKw(100, assumptions)).toBeCloseTo(4, 10);
  });

  it('still supports verified high-coverage roofs as an explicit override', () => {
    expect(
      calculateSystemCapacityKw(100, {
        ...DEFAULT_ASSUMPTIONS,
        panelCoverage: 0.6,
      }),
    ).toBeCloseTo(12.77013, 5);
  });

  it('returns zero for zero roof area', () => {
    expect(calculateSystemCapacityKw(0)).toBe(0);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'rejects invalid area %s',
    (areaSqm) => {
      expect(() => calculateSystemCapacityKw(areaSqm)).toThrow(
        'finite, non-negative',
      );
    },
  );

  it('rejects invalid physical assumptions', () => {
    expect(() =>
      calculateSystemCapacityKw(100, {
        ...DEFAULT_ASSUMPTIONS,
        tiltDeg: 90,
      }),
    ).toThrow('tiltDeg');
    expect(() =>
      calculateSystemCapacityKw(100, {
        ...DEFAULT_ASSUMPTIONS,
        panelCoverage: 1.1,
      }),
    ).toThrow('panelCoverage');
    expect(() =>
      calculateSystemCapacityKw(100, {
        ...DEFAULT_ASSUMPTIONS,
        lossesPercent: Number.NaN,
      }),
    ).toThrow('lossesPercent');
  });
});

describe('isAboveResidentialSolarReference', () => {
  it('uses the reference range as context rather than a capacity cap', () => {
    expect(RESIDENTIAL_SOLAR_REFERENCE_KW).toEqual({ min: 6, max: 10 });
    expect(isAboveResidentialSolarReference(10)).toBe(false);
    expect(isAboveResidentialSolarReference(10.1)).toBe(true);
    expect(isAboveResidentialSolarReference(100)).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'rejects invalid capacity %s',
    (capacityKw) => {
      expect(() => isAboveResidentialSolarReference(capacityKw)).toThrow(
        'capacityKw',
      );
    },
  );
});

describe('calculateFallbackSolarMonthly', () => {
  it('uses NASA POWER GHI directly as kWh/m²/day', () => {
    const monthly = calculateFallbackSolarMonthly(twelve(5), 100);

    // April: 5 kWh/m²/day × 30 days × 100 m² × 0.20 × 0.20 × 0.86.
    expect(monthly[3]).toBeCloseTo(516, 10);
    expect(monthly.reduce((sum, value) => sum + value, 0)).toBeCloseTo(
      6278,
      10,
    );
  });

  it('does not deproject horizontal irradiance using roof tilt', () => {
    const flat = calculateFallbackSolarMonthly(twelve(5), 100, {
      ...DEFAULT_ASSUMPTIONS,
      tiltDeg: 0,
    });
    const tilted = calculateFallbackSolarMonthly(twelve(5), 100, {
      ...DEFAULT_ASSUMPTIONS,
      tiltDeg: 45,
    });

    expect(tilted).toEqual(flat);
  });

  it('is deterministic and returns one value per month', () => {
    const input = twelve(4.5);
    const first = calculateFallbackSolarMonthly(input, 80);
    const second = calculateFallbackSolarMonthly(input, 80);

    expect(first).toHaveLength(12);
    expect(second).toEqual(first);
  });

  it('returns zeros for zero resource or zero area', () => {
    expect(calculateFallbackSolarMonthly(twelve(0), 100)).toEqual(twelve(0));
    expect(calculateFallbackSolarMonthly(twelve(5), 0)).toEqual(twelve(0));
  });

  it('validates the resource series and losses', () => {
    expect(() => calculateFallbackSolarMonthly(Array(11).fill(5), 100)).toThrow(
      'exactly 12',
    );
    expect(() =>
      calculateFallbackSolarMonthly(twelve(5), 100, {
        ...DEFAULT_ASSUMPTIONS,
        lossesPercent: 101,
      }),
    ).toThrow('lossesPercent');
  });
});

describe('calculateMonthlyRainwaterLiters', () => {
  it('uses the mm × m² = litre identity without an extra 0.62 factor', () => {
    const monthly = calculateMonthlyRainwaterLiters(twelve(2), 100, 0.8);

    // April: 2 mm/day × 30 days × 100 m² × 0.80.
    expect(monthly[3]).toBeCloseTo(4800, 10);
    expect(monthly.reduce((sum, value) => sum + value, 0)).toBeCloseTo(
      58400,
      10,
    );
  });

  it('uses the documented collection-efficiency default', () => {
    const implicit = calculateMonthlyRainwaterLiters(twelve(1), 100);
    const explicit = calculateMonthlyRainwaterLiters(
      twelve(1),
      100,
      DEFAULT_ASSUMPTIONS.runoffEfficiency,
    );

    expect(implicit).toEqual(explicit);
  });

  it('is deterministic and returns zeros for dry months', () => {
    const input = [2, 0, 1, 0, 0.5, 0, 0, 0, 1, 2, 3, 4];
    const first = calculateMonthlyRainwaterLiters(input, 75, 0.8);
    const second = calculateMonthlyRainwaterLiters(input, 75, 0.8);

    expect(first).toHaveLength(12);
    expect(first[1]).toBe(0);
    expect(second).toEqual(first);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.1])(
    'rejects invalid runoff efficiency %s',
    (runoffEfficiency) => {
      expect(() =>
        calculateMonthlyRainwaterLiters(twelve(1), 100, runoffEfficiency),
      ).toThrow('runoffEfficiency');
    },
  );

  it('validates precipitation and area inputs', () => {
    expect(() =>
      calculateMonthlyRainwaterLiters(Array(13).fill(1), 100, 0.8),
    ).toThrow('exactly 12');
    expect(() =>
      calculateMonthlyRainwaterLiters(twelve(1), Number.NaN, 0.8),
    ).toThrow('areaSqm');
  });
});
