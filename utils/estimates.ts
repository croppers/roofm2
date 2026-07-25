/**
 * Transparent screening-level estimates for roof solar and rainwater potential.
 *
 * NASA POWER climatology inputs are expected to be:
 * - ALLSKY_SFC_SW_DWN: kWh/m²/day
 * - PRECTOTCORR: mm/day
 *
 * These functions deliberately keep all calculations in metric units. One
 * millimetre of rain falling on one square metre has a volume of one litre.
 */

export const MONTHS = Object.freeze([
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]);

export const DAYS_IN_MONTH = Object.freeze([
  31,
  28,
  31,
  30,
  31,
  30,
  31,
  31,
  30,
  31,
  30,
  31,
]);

export interface EstimateAssumptions {
  tiltDeg: number;
  azimuthDeg: number;
  panelCoverage: number;
  moduleEfficiency: number;
  lossesPercent: number;
  runoffEfficiency: number;
}

export const RESIDENTIAL_SOLAR_REFERENCE_KW = Object.freeze({
  min: 6,
  max: 10,
});

export const DEFAULT_ASSUMPTIONS: Readonly<EstimateAssumptions> = Object.freeze({
  tiltDeg: 20,
  azimuthDeg: 180,
  panelCoverage: 0.2,
  moduleEfficiency: 0.2,
  lossesPercent: 14,
  runoffEfficiency: 0.8,
});

function validateFiniteNonNegative(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite, non-negative number`);
  }
}

function validateFraction(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be a finite number between 0 and 1`);
  }
}

function validateAssumptions(assumptions: EstimateAssumptions): void {
  if (
    !Number.isFinite(assumptions.tiltDeg) ||
    assumptions.tiltDeg < 0 ||
    assumptions.tiltDeg >= 90
  ) {
    throw new RangeError('tiltDeg must be a finite number from 0 up to, but not including, 90');
  }
  if (
    !Number.isFinite(assumptions.azimuthDeg) ||
    assumptions.azimuthDeg < 0 ||
    assumptions.azimuthDeg >= 360
  ) {
    throw new RangeError('azimuthDeg must be a finite number from 0 up to, but not including, 360');
  }

  validateFraction(assumptions.panelCoverage, 'panelCoverage');
  validateFraction(assumptions.moduleEfficiency, 'moduleEfficiency');
  validateFraction(assumptions.runoffEfficiency, 'runoffEfficiency');

  if (
    !Number.isFinite(assumptions.lossesPercent) ||
    assumptions.lossesPercent < 0 ||
    assumptions.lossesPercent > 100
  ) {
    throw new RangeError('lossesPercent must be a finite number between 0 and 100');
  }
}

/**
 * Validate a January-through-December climatology series.
 */
export function validateMonthlySeries(values: number[], name: string): void {
  if (!Array.isArray(values) || values.length !== MONTHS.length) {
    throw new RangeError(`${name} must contain exactly 12 monthly values`);
  }

  values.forEach((value, index) => {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `${name}[${index}] (${MONTHS[index]}) must be a finite, non-negative number`,
      );
    }
  });
}

/**
 * Estimate DC nameplate capacity from a mapped horizontal roof area.
 *
 * The mapped plan-view area is converted to roof-surface area using the
 * assumed uniform roof tilt. At standard test irradiance (1 kW/m²), module
 * efficiency is numerically equivalent to module power density in kW/m².
 */
export function calculateSystemCapacityKw(
  areaSqm: number,
  assumptions: EstimateAssumptions = DEFAULT_ASSUMPTIONS,
): number {
  validateFiniteNonNegative(areaSqm, 'areaSqm');
  validateAssumptions(assumptions);

  const tiltRadians = (assumptions.tiltDeg * Math.PI) / 180;
  const roofSurfaceAreaSqm = areaSqm / Math.cos(tiltRadians);

  return (
    roofSurfaceAreaSqm *
    assumptions.panelCoverage *
    assumptions.moduleEfficiency
  );
}

/**
 * Provide context for a roof-potential estimate without treating a typical
 * residential installation as a physical cap. Larger homes and commercial
 * roofs may legitimately exceed this reference.
 */
export function isAboveResidentialSolarReference(capacityKw: number): boolean {
  validateFiniteNonNegative(capacityKw, 'capacityKw');
  return capacityKw > RESIDENTIAL_SOLAR_REFERENCE_KW.max;
}

/**
 * Estimate monthly solar generation from mean daily horizontal irradiance.
 *
 * Formula:
 *   E = GHI × days × plan area × panel coverage × module efficiency
 *       × (1 - losses / 100)
 *
 * GHI is already in kWh/m²/day, so no MJ-to-kWh conversion is applied.
 * This fallback intentionally uses plan area rather than deprojected roof
 * surface area: without a transposition model, horizontal irradiance must not
 * be presented as plane-of-array irradiance. Use PVWatts for a tilt- and
 * azimuth-aware production estimate.
 */
export function calculateFallbackSolarMonthly(
  ghiKwhM2Day: number[],
  areaSqm: number,
  assumptions: EstimateAssumptions = DEFAULT_ASSUMPTIONS,
): number[] {
  validateMonthlySeries(ghiKwhM2Day, 'ghiKwhM2Day');
  validateFiniteNonNegative(areaSqm, 'areaSqm');
  validateAssumptions(assumptions);

  const performanceRatio = 1 - assumptions.lossesPercent / 100;
  const panelAreaSqm = areaSqm * assumptions.panelCoverage;

  return ghiKwhM2Day.map(
    (dailyGhi, index) =>
      dailyGhi *
      DAYS_IN_MONTH[index] *
      panelAreaSqm *
      assumptions.moduleEfficiency *
      performanceRatio,
  );
}

/**
 * Estimate deterministic monthly rainwater collection.
 *
 * Formula:
 *   litres = precipitation (mm/day) × days × plan area (m²)
 *            × runoff efficiency
 *
 * The 1:1 mm·m²-to-litre identity means no additional unit factor is needed.
 */
export function calculateMonthlyRainwaterLiters(
  precipMmDay: number[],
  areaSqm: number,
  runoffEfficiency: number = DEFAULT_ASSUMPTIONS.runoffEfficiency,
): number[] {
  validateMonthlySeries(precipMmDay, 'precipMmDay');
  validateFiniteNonNegative(areaSqm, 'areaSqm');
  validateFraction(runoffEfficiency, 'runoffEfficiency');

  return precipMmDay.map(
    (dailyPrecip, index) =>
      dailyPrecip * DAYS_IN_MONTH[index] * areaSqm * runoffEfficiency,
  );
}
