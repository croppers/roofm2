'use client';

import dynamic from 'next/dynamic';
import Image from 'next/image';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AddressAutocomplete from './AddressAutocomplete';
import ReportDownload, { type PotentialResults } from './ReportDownload';
import ThemeToggle from './ThemeToggle';
import {
  DEFAULT_ASSUMPTIONS,
  RESIDENTIAL_SOLAR_REFERENCE_KW,
  calculateFallbackSolarMonthly,
  calculateMonthlyRainwaterLiters,
  calculateSystemCapacityKw,
  isAboveResidentialSolarReference,
  type EstimateAssumptions,
  validateMonthlySeries,
} from '../utils/estimates';
import { calculateAreaSqMeters, getPolygonCentroid } from '../utils/area';

const Map = dynamic(() => import('./Map'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center rounded-xl border border-gray-200 bg-gray-100 text-sm text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
      Loading satellite map…
    </div>
  ),
});

interface ClimateResponse {
  solarKwhM2Day: number[];
  precipitationMmDay: number[];
  source: {
    name: string;
    period: string;
    solarUnit?: string;
    precipitationUnit?: string;
  };
  error?: string;
}

interface SolarResponse {
  monthlyAcKwh: number[];
  annualAcKwh: number;
  capacityKw: number;
  capacityFactorPercent: number;
  method: 'pysam-pvwatts-v8';
  source: NonNullable<PotentialResults['solarSource']>;
  error?: string;
}

interface EstimateSnapshot {
  address: string;
  areaSqm: number;
  location: { lat: number; lng: number };
  assumptions: EstimateAssumptions;
}

class SolarContractError extends Error {}

const format = (value: number, maximumFractionDigits = 0) =>
  value.toLocaleString(undefined, { maximumFractionDigits });

function validateSolarResponse(
  solar: SolarResponse,
  expectedCapacityKw: number,
): void {
  validateMonthlySeries(solar.monthlyAcKwh, 'PySAM output');
  const monthlySum = solar.monthlyAcKwh.reduce((sum, value) => sum + value, 0);
  const source = solar.source;
  const capacityTolerance = Math.max(0.01, expectedCapacityKw * 0.001);

  if (solar.method !== 'pysam-pvwatts-v8') {
    throw new SolarContractError('The solar service returned an unexpected model.');
  }
  if (
    !Number.isFinite(solar.annualAcKwh)
    || solar.annualAcKwh < 0
    || !Number.isFinite(solar.capacityKw)
    || solar.capacityKw <= 0
    || Math.abs(solar.capacityKw - expectedCapacityKw) > capacityTolerance
    || !Number.isFinite(solar.capacityFactorPercent)
    || solar.capacityFactorPercent < 0
    || solar.capacityFactorPercent > 100
    || Math.abs(solar.annualAcKwh - monthlySum) > Math.max(1, monthlySum * 0.001)
  ) {
    throw new SolarContractError('The hourly solar model returned inconsistent production data.');
  }
  if (
    !source
    || typeof source.model !== 'string'
    || source.model.trim() === ''
    || typeof source.version !== 'string'
    || source.version.trim() === ''
    || typeof source.weather !== 'string'
    || source.weather.trim() === ''
    || typeof source.period !== 'string'
    || source.period.trim() === ''
    || typeof source.timeStandard !== 'string'
    || source.timeStandard.trim() === ''
    || !Array.isArray(source.years)
    || source.years.length === 0
    || source.years.some(year => !Number.isInteger(year))
  ) {
    throw new SolarContractError('The solar service omitted its model provenance.');
  }
}

export default function HomeContent() {
  const [center, setCenter] = useState({ lat: 37.7749, lng: -122.4194 });
  const [address, setAddress] = useState<string | null>(null);
  const [areaSqm, setAreaSqm] = useState<number | null>(null);
  const [polygonCoords, setPolygonCoords] = useState<{ lat: number; lng: number }[]>([]);
  const [outlineCoords, setOutlineCoords] = useState<{ lat: number; lng: number }[] | null>(null);
  const [autoLoading, setAutoLoading] = useState(false);
  const [outlineMessage, setOutlineMessage] = useState<string | null>(null);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const [assumptions, setAssumptions] = useState<EstimateAssumptions>(DEFAULT_ASSUMPTIONS);
  const [results, setResults] = useState<PotentialResults | null>(null);
  const [estimateSnapshot, setEstimateSnapshot] = useState<EstimateSnapshot | null>(null);
  const [calculationError, setCalculationError] = useState<string | null>(null);
  const [isCalculating, setIsCalculating] = useState(false);
  const [manualArea, setManualArea] = useState('');
  const [manualUnit, setManualUnit] = useState<'ft2' | 'm2'>('ft2');
  const calculationAbortRef = useRef<AbortController | null>(null);
  const calculationRequestIdRef = useRef(0);

  useEffect(
    () => () => {
      calculationAbortRef.current?.abort();
    },
    [],
  );

  const sqft = (areaSqm ?? 0) * 10.7639104167;
  const acres = (areaSqm ?? 0) / 4046.8564224;
  const estimatedCapacity = useMemo(
    () => (areaSqm ? calculateSystemCapacityKw(areaSqm, assumptions) : 0),
    [areaSqm, assumptions]
  );
  const isAboveResidentialReference =
    isAboveResidentialSolarReference(estimatedCapacity);

  const clearEstimate = () => {
    calculationAbortRef.current?.abort();
    calculationAbortRef.current = null;
    calculationRequestIdRef.current += 1;
    setIsCalculating(false);
    setResults(null);
    setEstimateSnapshot(null);
    setCalculationError(null);
  };

  const handlePlaceSelected = (coords: { lat: number; lng: number }, selectedAddress: string) => {
    setCenter(coords);
    setAddress(selectedAddress);
    setOutlineCoords(null);
    setPolygonCoords([]);
    setAreaSqm(null);
    setManualArea('');
    setOutlineError(null);
    setOutlineMessage('Location selected. Find a suggested outline or draw the roof manually.');
    clearEstimate();
  };

  const handlePolygonComplete = useCallback((coords: { lat: number; lng: number }[]) => {
    setPolygonCoords(coords);
    setResults(null);
    setCalculationError(null);

    if (coords.length === 0) {
      setAreaSqm(null);
      setOutlineMessage('Roof outline removed.');
      return;
    }

    try {
      const measuredArea = calculateAreaSqMeters(coords);
      setAreaSqm(measuredArea);
      setManualArea('');
      setOutlineMessage('Outline updated. Check that it follows the roof edge.');
      setOutlineError(null);
    } catch (error) {
      setAreaSqm(null);
      setOutlineError(error instanceof Error ? error.message : 'The outline could not be measured.');
    }
  }, []);

  const handleAutoOutline = async () => {
    if (!address) return;
    setAutoLoading(true);
    setOutlineError(null);
    setOutlineMessage(null);
    clearEstimate();

    try {
      const response = await fetch(`/api/buildings?lat=${center.lat}&lng=${center.lng}`);
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'A suggested building outline was not available.');
      }
      if (!Array.isArray(data.coordinates) || data.coordinates.length < 3) {
        throw new Error('No usable building outline was found near this address.');
      }

      setOutlineCoords(data.coordinates);
      setPolygonCoords(data.coordinates);
      setAreaSqm(calculateAreaSqMeters(data.coordinates));
      const distanceText =
        typeof data.distanceMeters === 'number'
          ? ` about ${Math.round(data.distanceMeters)} m from the searched point`
          : '';
      setOutlineMessage(`Suggested outline found${distanceText}. Verify it against the imagery and edit if needed.`);
    } catch (error) {
      setOutlineError(
        error instanceof Error
          ? error.message
          : 'A suggested outline was not available. You can still draw it manually.'
      );
    } finally {
      setAutoLoading(false);
    }
  };

  const applyManualArea = () => {
    const parsed = Number(manualArea);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setOutlineError('Enter a roof area greater than zero.');
      return;
    }

    const squareMeters = manualUnit === 'ft2' ? parsed / 10.7639104167 : parsed;
    if (squareMeters > 100_000) {
      setOutlineError('Enter an area below 100,000 m².');
      return;
    }

    setAreaSqm(squareMeters);
    setPolygonCoords([]);
    setOutlineCoords(null);
    setOutlineError(null);
    setOutlineMessage('Using the manually entered horizontal roof area.');
    clearEstimate();
  };

  const updateAssumption = <K extends keyof EstimateAssumptions>(
    key: K,
    value: EstimateAssumptions[K]
  ) => {
    setAssumptions(current => ({ ...current, [key]: value }));
    clearEstimate();
  };

  const calculatePotential = async () => {
    if (!address || !areaSqm) {
      setCalculationError('Select an address and provide a roof outline or area first.');
      return;
    }

    setIsCalculating(true);
    setCalculationError(null);
    setResults(null);
    setEstimateSnapshot(null);

    calculationAbortRef.current?.abort();
    const controller = new AbortController();
    calculationAbortRef.current = controller;
    const requestId = calculationRequestIdRef.current + 1;
    calculationRequestIdRef.current = requestId;
    const addressSnapshot = address;
    const areaSnapshot = areaSqm;
    const assumptionsSnapshot = { ...assumptions };

    const location =
      polygonCoords.length >= 3 ? getPolygonCentroid(polygonCoords) : center;
    const expectedCapacityKw = calculateSystemCapacityKw(areaSnapshot, assumptionsSnapshot);

    const solarParams = new URLSearchParams({
      lat: String(location.lat),
      lng: String(location.lng),
      areaSqm: String(areaSnapshot),
      tiltDeg: String(assumptionsSnapshot.tiltDeg),
      azimuthDeg: String(assumptionsSnapshot.azimuthDeg),
      panelCoverage: String(assumptionsSnapshot.panelCoverage),
      moduleEfficiency: String(assumptionsSnapshot.moduleEfficiency),
      lossesPercent: String(assumptionsSnapshot.lossesPercent),
    });

    try {
      const [climateOutcome, solarOutcome] = await Promise.allSettled([
        fetch(`/api/climate?lat=${location.lat}&lng=${location.lng}`, {
          signal: controller.signal,
        }),
        fetch(`/api/solar?${solarParams.toString()}`, {
          signal: controller.signal,
        }),
      ]);

      if (controller.signal.aborted || requestId !== calculationRequestIdRef.current) return;

      if (climateOutcome.status === 'rejected') {
        throw new Error('Climate data could not be reached. Check your connection and try again.');
      }

      const climate = (await climateOutcome.value.json()) as ClimateResponse;
      if (!climateOutcome.value.ok) {
        throw new Error(climate.error || 'Climate data is temporarily unavailable.');
      }

      validateMonthlySeries(climate.solarKwhM2Day, 'solar resource');
      validateMonthlySeries(climate.precipitationMmDay, 'precipitation');

      let monthlySolarKwh: number[];
      let annualSolarKwh: number;
      let capacityKw = expectedCapacityKw;
      let capacityFactorPercent: number | undefined;
      let solarMethod: PotentialResults['solarMethod'] = 'screening';
      let solarSource: PotentialResults['solarSource'];
      let solarWarning: string | undefined;

      if (solarOutcome.status === 'fulfilled') {
        try {
          const solar = (await solarOutcome.value.json()) as SolarResponse;
          if (!solarOutcome.value.ok) {
            const message = solar.error || 'The hourly solar model was unavailable.';
            if (solarOutcome.value.status >= 400 && solarOutcome.value.status < 500) {
              throw new SolarContractError(message);
            }
            throw new Error(message);
          }
          validateSolarResponse(solar, expectedCapacityKw);
          monthlySolarKwh = solar.monthlyAcKwh;
          annualSolarKwh = solar.annualAcKwh;
          capacityKw = solar.capacityKw;
          capacityFactorPercent = solar.capacityFactorPercent;
          solarMethod = 'pysam-pvwatts-v8';
          solarSource = solar.source;
        } catch (error) {
          if (error instanceof SolarContractError) throw error;
          monthlySolarKwh = calculateFallbackSolarMonthly(
            climate.solarKwhM2Day,
            areaSnapshot,
            assumptionsSnapshot
          );
          annualSolarKwh = monthlySolarKwh.reduce((sum, value) => sum + value, 0);
          const reason = error instanceof Error
            ? error.message
            : 'The hourly solar model was unavailable.';
          solarWarning = `${reason} Showing a lower-detail monthly climatology estimate instead.`;
        }
      } else {
        monthlySolarKwh = calculateFallbackSolarMonthly(
          climate.solarKwhM2Day,
          areaSnapshot,
          assumptionsSnapshot
        );
        annualSolarKwh = monthlySolarKwh.reduce((sum, value) => sum + value, 0);
        solarWarning =
          'The hourly solar model could not be reached. Showing a lower-detail monthly climatology estimate instead.';
      }

      const monthlyRainwaterLiters = calculateMonthlyRainwaterLiters(
        climate.precipitationMmDay,
        areaSnapshot,
        assumptionsSnapshot.runoffEfficiency
      );

      if (controller.signal.aborted || requestId !== calculationRequestIdRef.current) return;

      setEstimateSnapshot({
        address: addressSnapshot,
        areaSqm: areaSnapshot,
        location,
        assumptions: assumptionsSnapshot,
      });
      setResults({
        monthlySolarKwh,
        annualSolarKwh,
        capacityKw,
        capacityFactorPercent,
        solarMethod,
        solarSource,
        solarWarning,
        monthlyRainwaterLiters,
        annualRainwaterLiters: monthlyRainwaterLiters.reduce((sum, value) => sum + value, 0),
        climateSource: {
          name: climate.source?.name || 'NASA POWER',
          period: climate.source?.period || 'climatology',
        },
      });

      window.setTimeout(() => {
        document.getElementById('results-heading')?.focus();
      }, 0);
    } catch (error) {
      if (controller.signal.aborted || requestId !== calculationRequestIdRef.current) return;
      setCalculationError(
        error instanceof Error ? error.message : 'The estimate could not be calculated.'
      );
    } finally {
      if (requestId === calculationRequestIdRef.current) {
        calculationAbortRef.current = null;
        setIsCalculating(false);
      }
    }
  };

  return (
    <div className="min-h-dvh bg-gray-50 font-[family-name:var(--font-geist-sans)] text-gray-900 dark:bg-gray-900 dark:text-gray-100">
      <header className="border-b border-primary-700 bg-primary-600 text-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3 sm:px-6">
          <Image
            src="/roofm2_logo.svg"
            alt="Roofm²"
            width={200}
            height={60}
            priority
            className="h-10 w-auto brightness-0 invert sm:h-11"
          />
          <ThemeToggle />
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-8 px-4 py-8 sm:px-6 sm:py-10">
        <section aria-labelledby="page-heading">
          <p className="text-sm font-medium text-primary-700 dark:text-primary-300">
            Roof area · solar · rainwater
          </p>
          <h1
            id="page-heading"
            className="mt-1 max-w-3xl text-3xl font-semibold tracking-tight text-gray-950 sm:text-4xl dark:text-white"
          >
            Measure a roof and estimate its potential
          </h1>
          <p className="mt-3 max-w-3xl leading-7 text-gray-600 dark:text-gray-300">
            Search for a property, verify its roof outline, then calculate a planning estimate
            using public building, climate, and solar datasets. Solar results are screening
            technical potential, not a recommended system size.
          </p>
        </section>

        <section aria-labelledby="location-heading" className="space-y-3">
          <div>
            <h2 id="location-heading" className="text-lg font-semibold">
              1. Find the property
            </h2>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              Search happens only when you press Search; there is no background address tracking.
            </p>
          </div>
          <AddressAutocomplete
            onPlaceSelected={handlePlaceSelected}
            extraButton={
              <button
                type="button"
                onClick={handleAutoOutline}
                disabled={!address || autoLoading}
                className="btn-secondary min-h-11 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50"
              >
                {autoLoading ? 'Finding roof…' : 'Find roof outline'}
              </button>
            }
          />
          {address && (
            <p className="text-sm text-gray-700 dark:text-gray-200">
              <span className="font-medium">Selected:</span> {address}
            </p>
          )}
        </section>

        <section aria-labelledby="outline-heading" className="space-y-3">
          <div>
            <h2 id="outline-heading" className="text-lg font-semibold">
              2. Verify the roof outline
            </h2>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              Use the polygon control at the upper right to draw, edit, or delete an outline.
              Suggested OpenStreetMap geometry can be incomplete or select a nearby building.
            </p>
          </div>

          <div className="h-[420px] sm:h-[520px]">
            <Map
              center={center}
              showLocationMarker={Boolean(address)}
              onPolygonComplete={handlePolygonComplete}
              outlineCoords={outlineCoords}
            />
          </div>

          <div className="min-h-6 text-sm" aria-live="polite">
            {outlineError ? (
              <p role="alert" className="text-red-700 dark:text-red-300">
                {outlineError}
              </p>
            ) : (
              <p className="text-gray-600 dark:text-gray-300">
                {outlineMessage || 'Search for an address, then find or draw its roof outline.'}
              </p>
            )}
          </div>

          <details className="text-sm">
            <summary className="cursor-pointer font-medium text-gray-700 dark:text-gray-200">
              Can’t draw the roof? Enter a horizontal area
            </summary>
            <div className="mt-3 flex max-w-md gap-2">
              <label className="sr-only" htmlFor="manual-area">
                Manual roof area
              </label>
              <input
                id="manual-area"
                type="number"
                inputMode="decimal"
                min="1"
                value={manualArea}
                onChange={event => setManualArea(event.target.value)}
                className="input-field min-w-0 flex-1"
                placeholder="Roof area"
              />
              <label className="sr-only" htmlFor="manual-area-unit">
                Area unit
              </label>
              <select
                id="manual-area-unit"
                value={manualUnit}
                onChange={event => setManualUnit(event.target.value as 'ft2' | 'm2')}
                className="rounded-lg border border-gray-300 bg-white px-3 dark:border-gray-600 dark:bg-gray-800"
              >
                <option value="ft2">ft²</option>
                <option value="m2">m²</option>
              </select>
              <button type="button" onClick={applyManualArea} className="btn-secondary">
                Use area
              </button>
            </div>
          </details>
        </section>

        {areaSqm !== null && (
          <section aria-labelledby="estimate-heading" className="space-y-5">
            <div>
              <h2 id="estimate-heading" className="text-lg font-semibold">
                3. Calculate the potential
              </h2>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                The measured polygon is horizontal plan-view area, not a survey of individual
                roof faces. Layout assumptions determine how much of it becomes modeled panel area.
              </p>
            </div>

            <div className="card overflow-hidden">
              <div className="grid grid-cols-3 divide-x divide-gray-100 dark:divide-gray-700">
                {[
                  { value: format(sqft), unit: 'ft²' },
                  { value: format(areaSqm), unit: 'm²' },
                  { value: format(acres, 3), unit: 'acres' },
                ].map(({ value, unit }) => (
                  <div key={unit} className="px-2 py-4 text-center sm:py-5">
                    <p className="text-xl font-semibold text-gray-900 sm:text-2xl dark:text-white">
                      {value}
                    </p>
                    <p className="mt-1 text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                      {unit}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <details className="card">
              <summary className="cursor-pointer px-5 py-4 font-medium">
                Review layout assumptions
                <span className="ml-2 text-sm font-normal text-gray-500 dark:text-gray-400">
                  ({format(assumptions.panelCoverage * 100)}% of whole roof ·{' '}
                  {format(estimatedCapacity, 1)} kW modeled array)
                </span>
              </summary>
              <div className="grid gap-4 border-t border-gray-100 p-5 sm:grid-cols-2 lg:grid-cols-3 dark:border-gray-700">
                <AssumptionInput
                  label="Roof tilt"
                  value={assumptions.tiltDeg}
                  min={0}
                  max={60}
                  suffix="°"
                  onChange={value => updateAssumption('tiltDeg', value)}
                />
                <AssumptionInput
                  label="Roof azimuth"
                  value={assumptions.azimuthDeg}
                  min={0}
                  max={359}
                  suffix="°"
                  onChange={value => updateAssumption('azimuthDeg', value)}
                />
                <AssumptionInput
                  label="Effective panel coverage of whole roof"
                  value={assumptions.panelCoverage * 100}
                  min={5}
                  max={90}
                  suffix="%"
                  onChange={value => updateAssumption('panelCoverage', value / 100)}
                  helpText="The 20% default is a residential screening proxy for unsuitable roof faces, shade, obstructions, access paths, setbacks, and panel layout."
                />
                <AssumptionInput
                  label="Module efficiency used for system size"
                  value={assumptions.moduleEfficiency * 100}
                  min={10}
                  max={25}
                  suffix="%"
                  onChange={value => updateAssumption('moduleEfficiency', value / 100)}
                />
                <AssumptionInput
                  label="PV system losses"
                  value={assumptions.lossesPercent}
                  min={0}
                  max={30}
                  suffix="%"
                  onChange={value => updateAssumption('lossesPercent', value)}
                />
                <AssumptionInput
                  label="Roof runoff collection efficiency"
                  value={assumptions.runoffEfficiency * 100}
                  min={50}
                  max={95}
                  suffix="%"
                  onChange={value => updateAssumption('runoffEfficiency', value / 100)}
                />
                <p className="text-xs leading-5 text-gray-500 sm:col-span-2 lg:col-span-3 dark:text-gray-400">
                  Defaults are screening assumptions, not detected roof properties. The solar
                  model applies one tilt and azimuth to all panels; south is 180° azimuth in the
                  northern hemisphere. It does not size the array to electricity use.
                </p>
                {assumptions.panelCoverage > 0.3 && (
                  <p
                    role="note"
                    className="rounded-lg bg-amber-50 p-3 text-xs leading-5 text-amber-900 sm:col-span-2 lg:col-span-3 dark:bg-amber-950/40 dark:text-amber-200"
                  >
                    <strong>High whole-roof coverage:</strong>{' '}
                    {format(assumptions.panelCoverage * 100)}% may suit a verified large,
                    simple roof, but is often optimistic for a pitched residential roof.
                  </p>
                )}
              </div>
            </details>

            {isAboveResidentialReference && !results && (
              <div
                role="note"
                className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
              >
                <strong>Residential size check:</strong> the modeled{' '}
                {format(estimatedCapacity, 1)} kW roof potential is above a common{' '}
                {RESIDENTIAL_SOLAR_REFERENCE_KW.min}–{RESIDENTIAL_SOLAR_REFERENCE_KW.max} kW
                residential reference range. That can be valid for a large home or commercial
                roof, but it is not a recommended system size or a match to electricity use.
              </div>
            )}

            <button
              type="button"
              onClick={calculatePotential}
              disabled={isCalculating || !address}
              aria-busy={isCalculating}
              className="btn-primary min-h-12 w-full text-base disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
            >
              {isCalculating
                ? 'Running hourly solar model…'
                : results
                  ? 'Recalculate potential'
                  : 'Calculate potential'}
            </button>

            {isCalculating && (
              <p role="status" aria-live="polite" className="text-sm text-gray-600 dark:text-gray-300">
                Loading hourly NASA POWER weather and running PySAM. A first request can take a
                little longer.
              </p>
            )}
            {!address && (
              <p className="text-sm text-amber-700 dark:text-amber-300">
                Search for an address so the estimate has a climate location.
              </p>
            )}
            {calculationError && (
              <p role="alert" className="text-sm text-red-700 dark:text-red-300">
                {calculationError}
              </p>
            )}
          </section>
        )}

        {results && estimateSnapshot && (
          <ReportDownload
            address={estimateSnapshot.address}
            areaSqm={estimateSnapshot.areaSqm}
            location={estimateSnapshot.location}
            assumptions={estimateSnapshot.assumptions}
            results={results}
          />
        )}
      </main>

      <footer className="border-t border-gray-200 bg-white py-6 dark:border-gray-700 dark:bg-gray-800">
        <div className="mx-auto flex max-w-5xl flex-col gap-2 px-4 text-xs text-gray-600 sm:flex-row sm:items-center sm:justify-between sm:px-6 dark:text-gray-300">
          <span>© {new Date().getFullYear()} Stephen Cropper · Planning estimates only</span>
          <span>
            Imagery by Esri · Address and building data ©{' '}
            <a
              href="https://www.openstreetmap.org/copyright"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-gray-900 dark:hover:text-white"
            >
              OpenStreetMap contributors
            </a>
            {' · '}
            <a
              href="https://github.com/croppers/roofm2"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Roofm2 source code on GitHub"
              className="underline hover:text-gray-900 dark:hover:text-white"
            >
              Source
            </a>
          </span>
        </div>
      </footer>
    </div>
  );
}

interface AssumptionInputProps {
  label: string;
  value: number;
  min: number;
  max: number;
  suffix: string;
  helpText?: string;
  onChange: (value: number) => void;
}

function AssumptionInput({
  label,
  value,
  min,
  max,
  suffix,
  helpText,
  onChange,
}: AssumptionInputProps) {
  return (
    <label className="block text-sm text-gray-700 dark:text-gray-200">
      <span className="font-medium">{label}</span>
      <span className="relative mt-1 block">
        <input
          type="number"
          value={Number.isInteger(value) ? value : Number(value.toFixed(2))}
          min={min}
          max={max}
          step={1}
          onChange={event => {
            const next = Number(event.target.value);
            if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, next)));
          }}
          className="input-field pr-10"
        />
        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-gray-500 dark:text-gray-400">
          {suffix}
        </span>
      </span>
      {helpText && (
        <span className="mt-1 block text-xs leading-5 text-gray-500 dark:text-gray-400">
          {helpText}
        </span>
      )}
    </label>
  );
}
