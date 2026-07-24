"""Fetch and validate hourly NASA POWER weather for PVWatts.

NASA POWER's hourly irradiance fields are reported as Wh/m² for each one-hour
interval. Their numeric values are therefore also the interval-average W/m²
values expected by PVWatts. No energy-unit conversion is applied.
"""

from __future__ import annotations

import json
import math
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from threading import RLock
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .errors import WeatherDataError, WeatherServiceError, WeatherTimeoutError

POWER_HOURLY_URL = "https://power.larc.nasa.gov/api/temporal/hourly/point"
WEATHER_YEARS = (2021, 2022, 2023)
TIME_STANDARD = "UTC"
POWER_PARAMETERS = (
    "ALLSKY_SFC_SW_DWN",
    "ALLSKY_SFC_SW_DNI",
    "ALLSKY_SFC_SW_DIFF",
    "T2M",
    "WS10M",
)
_START_DATE = f"{WEATHER_YEARS[0]}0101"
_END_DATE = f"{WEATHER_YEARS[-1]}1231"
_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
_EXPECTED_UNITS = {
    "ALLSKY_SFC_SW_DWN": {"wh/m^2", "wh/m2"},
    "ALLSKY_SFC_SW_DNI": {"wh/m^2", "wh/m2"},
    "ALLSKY_SFC_SW_DIFF": {"wh/m^2", "wh/m2"},
    "T2M": {"c", "°c"},
    "WS10M": {"m/s"},
}


@dataclass(frozen=True, slots=True)
class HourlyWeather:
    """One validated, non-leap weather year in chronological UTC order."""

    year: int
    latitude: float
    longitude: float
    elevation_m: float
    ghi_w_m2: tuple[float, ...]
    dni_w_m2: tuple[float, ...]
    dhi_w_m2: tuple[float, ...]
    dry_bulb_c: tuple[float, ...]
    wind_speed_m_s: tuple[float, ...]

    @property
    def record_count(self) -> int:
        return len(self.ghi_w_m2)


def _normalise_unit(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip().lower().replace("²", "2").replace("^", "").replace(" ", "")


def _finite_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise WeatherDataError(f"NASA POWER returned a non-numeric {label} value.")
    result = float(value)
    if not math.isfinite(result):
        raise WeatherDataError(f"NASA POWER returned a non-finite {label} value.")
    return result


def _validate_coordinate(value: Any, label: str, lower: float, upper: float) -> float:
    result = _finite_number(value, label)
    if result < lower or result > upper:
        raise WeatherDataError(f"NASA POWER returned an invalid {label}.")
    return result


def _expected_hour_keys(year: int) -> tuple[str, ...]:
    start = datetime(year, 1, 1, tzinfo=timezone.utc)
    end = datetime(year + 1, 1, 1, tzinfo=timezone.utc)
    hours = int((end - start).total_seconds() // 3600)
    if hours != 8760:
        raise WeatherDataError(
            f"Weather year {year} is not a supported 8,760-hour year."
        )
    return tuple(
        (start + timedelta(hours=offset)).strftime("%Y%m%d%H")
        for offset in range(hours)
    )


def _parameter_units(payload: Mapping[str, Any], parameter: str) -> str:
    metadata = payload.get("parameters")
    if not isinstance(metadata, Mapping):
        raise WeatherDataError("NASA POWER omitted parameter metadata.")
    details = metadata.get(parameter)
    if not isinstance(details, Mapping):
        raise WeatherDataError(f"NASA POWER omitted metadata for {parameter}.")
    unit = _normalise_unit(details.get("units"))
    if unit not in _EXPECTED_UNITS[parameter]:
        raise WeatherDataError(
            f"NASA POWER returned an unsupported unit for {parameter}."
        )
    return unit


def _validated_series(
    records: Mapping[str, Any],
    hour_keys: tuple[str, ...],
    fill_value: float,
    parameter: str,
) -> tuple[float, ...]:
    if len(records) != sum(8760 for _ in WEATHER_YEARS):
        raise WeatherDataError(
            f"NASA POWER returned an unexpected number of {parameter} records."
        )

    values: list[float] = []
    for key in hour_keys:
        if key not in records:
            raise WeatherDataError(f"NASA POWER omitted {parameter} for hour {key}.")
        value = _finite_number(records[key], f"{parameter} at {key}")
        if value == fill_value:
            raise WeatherDataError(
                f"NASA POWER returned a fill value for {parameter} at {key}."
            )

        if parameter in {
            "ALLSKY_SFC_SW_DWN",
            "ALLSKY_SFC_SW_DNI",
            "ALLSKY_SFC_SW_DIFF",
        }:
            if value < 0 or value > 2_500:
                raise WeatherDataError(
                    f"NASA POWER returned implausible irradiance for {parameter}."
                )
        elif parameter == "T2M":
            if value < -100 or value > 80:
                raise WeatherDataError(
                    "NASA POWER returned an implausible dry-bulb temperature."
                )
        elif parameter == "WS10M" and (value < 0 or value > 150):
            raise WeatherDataError(
                "NASA POWER returned an implausible 10 m wind speed."
            )
        values.append(value)
    return tuple(values)


def parse_power_payload(
    payload: Any,
    requested_latitude: float,
    requested_longitude: float,
) -> tuple[HourlyWeather, ...]:
    """Convert a NASA POWER JSON payload into three strict weather years."""

    if not isinstance(payload, Mapping):
        raise WeatherDataError("NASA POWER returned an invalid JSON document.")

    header = payload.get("header")
    if not isinstance(header, Mapping):
        raise WeatherDataError("NASA POWER omitted its response header.")
    if header.get("time_standard") != TIME_STANDARD:
        raise WeatherDataError("NASA POWER did not return UTC weather data.")
    if str(header.get("start", "")) != _START_DATE:
        raise WeatherDataError("NASA POWER returned an unexpected start date.")
    if str(header.get("end", "")) != _END_DATE:
        raise WeatherDataError("NASA POWER returned an unexpected end date.")
    fill_value = _finite_number(header.get("fill_value"), "fill")

    geometry = payload.get("geometry")
    if not isinstance(geometry, Mapping):
        raise WeatherDataError("NASA POWER omitted location geometry.")
    coordinates = geometry.get("coordinates")
    if not isinstance(coordinates, (list, tuple)) or len(coordinates) < 3:
        raise WeatherDataError("NASA POWER omitted location elevation.")
    longitude = _validate_coordinate(coordinates[0], "longitude", -180, 180)
    latitude = _validate_coordinate(coordinates[1], "latitude", -90, 90)
    elevation_m = _validate_coordinate(coordinates[2], "elevation", -1_000, 10_000)
    if abs(latitude - requested_latitude) > 0.05:
        raise WeatherDataError("NASA POWER returned weather for a different latitude.")
    longitude_delta = abs((longitude - requested_longitude + 180) % 360 - 180)
    if longitude_delta > 0.05:
        raise WeatherDataError("NASA POWER returned weather for a different longitude.")

    properties = payload.get("properties")
    if not isinstance(properties, Mapping):
        raise WeatherDataError("NASA POWER omitted weather properties.")
    parameter_data = properties.get("parameter")
    if not isinstance(parameter_data, Mapping):
        raise WeatherDataError("NASA POWER omitted hourly weather parameters.")

    all_records: dict[str, Mapping[str, Any]] = {}
    expected_total = 8760 * len(WEATHER_YEARS)
    for parameter in POWER_PARAMETERS:
        _parameter_units(payload, parameter)
        records = parameter_data.get(parameter)
        if not isinstance(records, Mapping):
            raise WeatherDataError(f"NASA POWER omitted {parameter}.")
        if len(records) != expected_total:
            raise WeatherDataError(
                f"NASA POWER returned an unexpected number of {parameter} records."
            )
        all_records[parameter] = records

    weather_years: list[HourlyWeather] = []
    for year in WEATHER_YEARS:
        hour_keys = _expected_hour_keys(year)
        weather_years.append(
            HourlyWeather(
                year=year,
                latitude=latitude,
                longitude=longitude,
                elevation_m=elevation_m,
                ghi_w_m2=_validated_series(
                    all_records["ALLSKY_SFC_SW_DWN"],
                    hour_keys,
                    fill_value,
                    "ALLSKY_SFC_SW_DWN",
                ),
                dni_w_m2=_validated_series(
                    all_records["ALLSKY_SFC_SW_DNI"],
                    hour_keys,
                    fill_value,
                    "ALLSKY_SFC_SW_DNI",
                ),
                dhi_w_m2=_validated_series(
                    all_records["ALLSKY_SFC_SW_DIFF"],
                    hour_keys,
                    fill_value,
                    "ALLSKY_SFC_SW_DIFF",
                ),
                dry_bulb_c=_validated_series(
                    all_records["T2M"],
                    hour_keys,
                    fill_value,
                    "T2M",
                ),
                wind_speed_m_s=_validated_series(
                    all_records["WS10M"],
                    hour_keys,
                    fill_value,
                    "WS10M",
                ),
            )
        )
    return tuple(weather_years)


UrlOpen = Callable[..., Any]


class PowerWeatherClient:
    """NASA POWER client with a small process-local least-recently-used cache."""

    def __init__(
        self,
        *,
        timeout_seconds: float = 30.0,
        cache_size: int = 8,
        opener: UrlOpen = urlopen,
    ) -> None:
        if timeout_seconds <= 0 or not math.isfinite(timeout_seconds):
            raise ValueError("timeout_seconds must be a positive finite number")
        if cache_size < 1:
            raise ValueError("cache_size must be at least one")
        self._timeout_seconds = timeout_seconds
        self._cache_size = cache_size
        self._opener = opener
        self._cache: OrderedDict[tuple[float, float], tuple[HourlyWeather, ...]] = (
            OrderedDict()
        )
        self._cache_lock = RLock()

    @staticmethod
    def _url(latitude: float, longitude: float) -> str:
        query = urlencode(
            {
                "parameters": ",".join(POWER_PARAMETERS),
                "community": "RE",
                "longitude": str(longitude),
                "latitude": str(latitude),
                "start": _START_DATE,
                "end": _END_DATE,
                "format": "JSON",
                "time-standard": TIME_STANDARD,
            }
        )
        return f"{POWER_HOURLY_URL}?{query}"

    def get_weather(
        self, latitude: float, longitude: float
    ) -> tuple[HourlyWeather, ...]:
        # POWER's native grids are much coarser than 0.001 degrees. Snapping
        # requests to that precision prevents tiny polygon-centroid changes
        # from defeating the bounded process cache without affecting the
        # underlying weather cell selected by POWER.
        latitude = round(latitude, 3)
        longitude = round(longitude, 3)
        cache_key = (latitude, longitude)
        with self._cache_lock:
            cached = self._cache.get(cache_key)
            if cached is not None:
                self._cache.move_to_end(cache_key)
                return cached

        request = Request(
            self._url(latitude, longitude),
            headers={
                "Accept": "application/json",
                "User-Agent": "Roofm2/1.0 solar-estimator",
            },
            method="GET",
        )
        try:
            with self._opener(request, timeout=self._timeout_seconds) as response:
                raw = response.read(_MAX_RESPONSE_BYTES + 1)
        except TimeoutError as error:
            raise WeatherTimeoutError(
                "NASA POWER timed out while loading hourly weather."
            ) from error
        except HTTPError as error:
            raise WeatherServiceError(
                "NASA POWER could not provide hourly weather."
            ) from error
        except URLError as error:
            if isinstance(error.reason, TimeoutError):
                raise WeatherTimeoutError(
                    "NASA POWER timed out while loading hourly weather."
                ) from error
            raise WeatherServiceError("NASA POWER could not be reached.") from error
        except OSError as error:
            raise WeatherServiceError("NASA POWER could not be reached.") from error

        if len(raw) > _MAX_RESPONSE_BYTES:
            raise WeatherDataError("NASA POWER returned an oversized response.")
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise WeatherDataError("NASA POWER returned invalid JSON.") from error

        parsed = parse_power_payload(payload, latitude, longitude)
        with self._cache_lock:
            self._cache[cache_key] = parsed
            self._cache.move_to_end(cache_key)
            while len(self._cache) > self._cache_size:
                self._cache.popitem(last=False)
        return parsed

    def clear_cache(self) -> None:
        """Clear cached weather. Intended for tests and process maintenance."""

        with self._cache_lock:
            self._cache.clear()

    @property
    def cached_location_count(self) -> int:
        with self._cache_lock:
            return len(self._cache)
