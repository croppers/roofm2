"""Orchestration and aggregation for the Roofm² solar estimate."""

from __future__ import annotations

import math
from dataclasses import dataclass
from statistics import fmean

from .errors import WeatherDataError
from .pvwatts import AnnualPvResult, PvSystem, pysam_version, run_pvwatts_year
from .weather import WEATHER_YEARS, PowerWeatherClient


@dataclass(frozen=True, slots=True)
class SolarEstimate:
    monthly_ac_kwh: tuple[float, ...]
    annual_ac_kwh: float
    capacity_kw: float
    capacity_factor_percent: float
    pysam_version: str


_WEATHER_CLIENT = PowerWeatherClient()


def estimate_solar(
    *,
    latitude: float,
    longitude: float,
    capacity_kw: float,
    tilt_deg: float,
    azimuth_deg: float,
    losses_percent: float,
    weather_client: PowerWeatherClient | None = None,
) -> SolarEstimate:
    """Run each fixed weather year independently, then average model outputs."""

    client = weather_client or _WEATHER_CLIENT
    weather_years = client.get_weather(latitude, longitude)
    returned_years = tuple(weather.year for weather in weather_years)
    if returned_years != WEATHER_YEARS:
        raise WeatherDataError("The weather service returned unexpected years.")

    system = PvSystem(
        capacity_kw=capacity_kw,
        tilt_deg=tilt_deg,
        azimuth_deg=azimuth_deg,
        losses_percent=losses_percent,
    )
    annual_results: tuple[AnnualPvResult, ...] = tuple(
        run_pvwatts_year(weather, system) for weather in weather_years
    )
    monthly = tuple(
        fmean(result.monthly_ac_kwh[month] for result in annual_results)
        for month in range(12)
    )
    annual = fmean(result.annual_ac_kwh for result in annual_results)
    capacity_factor = fmean(result.capacity_factor_percent for result in annual_results)
    if not math.isclose(math.fsum(monthly), annual, rel_tol=1e-6, abs_tol=0.01):
        raise WeatherDataError("Averaged annual energy is internally inconsistent.")

    return SolarEstimate(
        monthly_ac_kwh=monthly,
        annual_ac_kwh=annual,
        capacity_kw=capacity_kw,
        capacity_factor_percent=capacity_factor,
        pysam_version=pysam_version(),
    )
