"""Run NREL PySAM's PVWatts V8 model against validated hourly weather."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Any

try:
    import PySAM
    from PySAM import Pvwattsv8
except ImportError:  # pragma: no cover - exercised only in a broken deployment
    PySAM = None  # type: ignore[assignment]
    Pvwattsv8 = None  # type: ignore[assignment]

from .errors import ModelExecutionError
from .weather import HourlyWeather


@dataclass(frozen=True, slots=True)
class PvSystem:
    """PVWatts inputs retained from Roofm²'s original API contract."""

    capacity_kw: float
    tilt_deg: float
    azimuth_deg: float
    losses_percent: float


@dataclass(frozen=True, slots=True)
class AnnualPvResult:
    """Validated output from one independent weather-year simulation."""

    year: int
    monthly_ac_kwh: tuple[float, ...]
    annual_ac_kwh: float
    capacity_factor_percent: float


@lru_cache(maxsize=8)
def _calendar_columns(
    year: int,
) -> tuple[
    tuple[int, ...],
    tuple[int, ...],
    tuple[int, ...],
    tuple[int, ...],
    tuple[int, ...],
]:
    start = datetime(year, 1, 1, tzinfo=timezone.utc)
    end = datetime(year + 1, 1, 1, tzinfo=timezone.utc)
    record_count = int((end - start).total_seconds() // 3600)
    if record_count != 8760:
        raise ModelExecutionError(
            f"PVWatts requires an 8,760-hour weather year; {year} is unsupported."
        )
    timestamps = tuple(start + timedelta(hours=index) for index in range(record_count))
    return (
        tuple(timestamp.year for timestamp in timestamps),
        tuple(timestamp.month for timestamp in timestamps),
        tuple(timestamp.day for timestamp in timestamps),
        tuple(timestamp.hour for timestamp in timestamps),
        (30,) * record_count,
    )


def build_solar_resource_data(weather: HourlyWeather) -> dict[str, Any]:
    """Build PySAM's in-memory weather table.

    NASA timestamps identify the start of each one-hour interval. PVWatts is
    given minute=30 so its solar-position calculation evaluates that interval
    at the midpoint while preserving UTC (`tz=0`).
    """

    series = (
        weather.ghi_w_m2,
        weather.dni_w_m2,
        weather.dhi_w_m2,
        weather.dry_bulb_c,
        weather.wind_speed_m_s,
    )
    if weather.record_count != 8760 or any(len(values) != 8760 for values in series):
        raise ModelExecutionError("PVWatts requires exactly 8,760 weather records.")
    year, month, day, hour, minute = _calendar_columns(weather.year)
    return {
        "lat": weather.latitude,
        "lon": weather.longitude,
        "tz": 0,
        "elev": weather.elevation_m,
        "year": year,
        "month": month,
        "day": day,
        "hour": hour,
        "minute": minute,
        "gh": weather.ghi_w_m2,
        "dn": weather.dni_w_m2,
        "df": weather.dhi_w_m2,
        "tdry": weather.dry_bulb_c,
        "wspd": weather.wind_speed_m_s,
    }


def pysam_version() -> str:
    """Return the installed PySAM version used for provenance."""

    if PySAM is None:
        return "unavailable"
    return str(getattr(PySAM, "__version__", "unknown"))


def _finite_nonnegative(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ModelExecutionError(f"PVWatts returned invalid {label}.")
    result = float(value)
    if not math.isfinite(result) or result < 0:
        raise ModelExecutionError(f"PVWatts returned invalid {label}.")
    return result


def run_pvwatts_year(weather: HourlyWeather, system: PvSystem) -> AnnualPvResult:
    """Execute a single PVWatts V8 simulation with explicit system defaults."""

    if Pvwattsv8 is None:
        raise ModelExecutionError("NREL PySAM is not installed.")
    if not math.isfinite(system.capacity_kw) or system.capacity_kw <= 0:
        raise ModelExecutionError("PV system capacity must be positive.")

    try:
        model = Pvwattsv8.default("PVWattsNone")
        model.SolarResource.solar_resource_data = build_solar_resource_data(weather)
        # POWER does not supply albedo in this request, so use a stable,
        # transparent broadband value rather than a weather-file default.
        model.SolarResource.use_wf_albedo = 0
        model.SolarResource.albedo = (0.2,)
        model.SystemDesign.assign(
            {
                "system_capacity": system.capacity_kw,
                "module_type": 0,
                "array_type": 1,
                "tilt": system.tilt_deg,
                "azimuth": system.azimuth_deg,
                "losses": system.losses_percent,
                "dc_ac_ratio": 1.2,
                "gcr": 0.4,
                "inv_eff": 96.0,
                "bifaciality": 0.0,
                "en_snowloss": 0,
            }
        )
        model.execute(0)
    except ModelExecutionError:
        raise
    except Exception as error:
        raise ModelExecutionError("NREL PySAM could not execute PVWatts V8.") from error

    raw_monthly = model.Outputs.ac_monthly
    if not isinstance(raw_monthly, tuple) or len(raw_monthly) != 12:
        raise ModelExecutionError("PVWatts returned incomplete monthly AC energy.")
    monthly = tuple(
        _finite_nonnegative(value, f"month {index + 1} AC energy")
        for index, value in enumerate(raw_monthly)
    )
    annual = _finite_nonnegative(model.Outputs.ac_annual, "annual AC energy")
    monthly_sum = math.fsum(monthly)
    if not math.isclose(monthly_sum, annual, rel_tol=1e-6, abs_tol=0.01):
        raise ModelExecutionError(
            "PVWatts annual AC energy does not match its monthly output."
        )

    capacity_factor = _finite_nonnegative(
        model.Outputs.capacity_factor,
        "capacity factor",
    )
    if capacity_factor > 100:
        raise ModelExecutionError("PVWatts returned an invalid capacity factor.")
    return AnnualPvResult(
        year=weather.year,
        monthly_ac_kwh=monthly,
        annual_ac_kwh=annual,
        capacity_factor_percent=capacity_factor,
    )
