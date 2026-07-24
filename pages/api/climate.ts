import type { NextApiRequest, NextApiResponse } from 'next';
import {
  HttpError,
  fetchJson,
  parseCoordinates,
  requireGet,
  sendApiError,
} from '../../utils/server/api';

const DEFAULT_POWER_API_URL = 'https://power.larc.nasa.gov/api/temporal/climatology/point';
const MONTH_KEYS = [
  'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
  'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC',
] as const;

export interface ClimateResponse {
  solarKwhM2Day: number[];
  precipitationMmDay: number[];
  source: {
    name: string;
    period: string;
    solarUnit: string;
    precipitationUnit: string;
  };
}

interface PowerPayload {
  properties?: {
    parameter?: {
      ALLSKY_SFC_SW_DWN?: Record<string, unknown>;
      PRECTOTCORR?: Record<string, unknown>;
    };
  };
  header?: {
    fill_value?: unknown;
    range?: unknown;
  };
  parameters?: {
    ALLSKY_SFC_SW_DWN?: { units?: unknown };
    PRECTOTCORR?: { units?: unknown };
  };
}

function monthlyValues(
  values: Record<string, unknown> | undefined,
  fillValue: number,
  parameterName: string,
): number[] {
  if (!values) {
    throw new HttpError(502, `NASA POWER did not return ${parameterName} data.`);
  }

  return MONTH_KEYS.map((month) => {
    const value = values[month];
    if (
      typeof value !== 'number'
      || !Number.isFinite(value)
      || value === fillValue
      || value < 0
    ) {
      throw new HttpError(502, `NASA POWER returned incomplete ${parameterName} data.`);
    }
    return value;
  });
}

function powerApiUrl(): URL {
  const configured = process.env.CLIMATE_API_URL?.trim() || DEFAULT_POWER_API_URL;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new HttpError(500, 'The climate service URL is not configured correctly.');
  }
  if (url.protocol !== 'https:') {
    throw new HttpError(500, 'The climate service URL must use HTTPS.');
  }
  return url;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<ClimateResponse | { error: string }>,
): Promise<void> {
  if (!requireGet(req, res)) return;

  try {
    const { lat, lng } = parseCoordinates(req.query);
    const url = powerApiUrl();
    url.searchParams.set('latitude', String(lat));
    url.searchParams.set('longitude', String(lng));
    url.searchParams.set('parameters', 'ALLSKY_SFC_SW_DWN,PRECTOTCORR');
    url.searchParams.set('community', 'RE');
    url.searchParams.set('format', 'JSON');

    const data = await fetchJson<PowerPayload>(url);
    const fillValue = typeof data.header?.fill_value === 'number'
      ? data.header.fill_value
      : -999;
    const solarKwhM2Day = monthlyValues(
      data.properties?.parameter?.ALLSKY_SFC_SW_DWN,
      fillValue,
      'solar irradiance',
    );
    const precipitationMmDay = monthlyValues(
      data.properties?.parameter?.PRECTOTCORR,
      fillValue,
      'precipitation',
    );

    const period = typeof data.header?.range === 'string'
      ? data.header.range
      : 'January 2001–December 2020 climatology';
    const solarUnit = typeof data.parameters?.ALLSKY_SFC_SW_DWN?.units === 'string'
      ? data.parameters.ALLSKY_SFC_SW_DWN.units
      : 'kWh/m²/day';
    const precipitationUnit = typeof data.parameters?.PRECTOTCORR?.units === 'string'
      ? data.parameters.PRECTOTCORR.units
      : 'mm/day';

    res.setHeader(
      'Cache-Control',
      'public, max-age=3600, s-maxage=604800, stale-while-revalidate=2592000',
    );
    res.status(200).json({
      solarKwhM2Day,
      precipitationMmDay,
      source: {
        name: 'NASA POWER',
        period,
        solarUnit,
        precipitationUnit,
      },
    });
  } catch (error) {
    sendApiError(res, error, 'NASA POWER');
  }
}
