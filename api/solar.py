"""HTTP endpoint for hourly NASA POWER / PySAM PVWatts solar estimates."""

from __future__ import annotations

import json
import math
import sys
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

# Running this file directly places only api/ on sys.path. Add the repository
# root for the documented local-server entry point; Vercel already supplies it.
if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from solar_model import (
    WEATHER_YEARS,
    ModelExecutionError,
    WeatherDataError,
    WeatherServiceError,
    WeatherTimeoutError,
    estimate_solar,
)

_SUCCESS_CACHE_CONTROL = (
    "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800"
)
_ALLOWED_PATHS = {"/", "/api/solar"}
_EXPECTED_PARAMETERS = {
    "lat",
    "lng",
    "areaSqm",
    "tiltDeg",
    "azimuthDeg",
    "panelCoverage",
    "moduleEfficiency",
    "lossesPercent",
}


@dataclass(frozen=True, slots=True)
class SolarRequest:
    latitude: float
    longitude: float
    area_sqm: float
    tilt_deg: float
    azimuth_deg: float
    panel_coverage: float
    module_efficiency: float
    losses_percent: float
    capacity_kw: float


class RequestValidationError(ValueError):
    """The request query cannot be safely evaluated."""


def _number_parameter(
    query: dict[str, list[str]],
    name: str,
    *,
    minimum: float,
    maximum: float,
    minimum_exclusive: bool = False,
    maximum_exclusive: bool = False,
) -> float:
    values = query.get(name)
    if values is None or len(values) != 1 or values[0].strip() == "":
        raise RequestValidationError(f"{name} must be provided exactly once.")
    try:
        value = float(values[0])
    except ValueError as error:
        raise RequestValidationError(f"{name} must be a number.") from error
    if not math.isfinite(value):
        raise RequestValidationError(f"{name} must be finite.")
    below = value <= minimum if minimum_exclusive else value < minimum
    above = value >= maximum if maximum_exclusive else value > maximum
    if below or above:
        lower_phrase = "greater than" if minimum_exclusive else "at least"
        upper_phrase = "less than" if maximum_exclusive else "at most"
        raise RequestValidationError(
            f"{name} must be {lower_phrase} {minimum:g} and {upper_phrase} {maximum:g}."
        )
    return value


def parse_solar_query(query_string: str) -> SolarRequest:
    """Parse the existing Roofm² GET query contract with strict bounds."""

    query = parse_qs(query_string, keep_blank_values=True, strict_parsing=False)
    unknown_parameters = sorted(set(query) - _EXPECTED_PARAMETERS)
    if unknown_parameters:
        raise RequestValidationError(
            f"Unexpected query parameter: {unknown_parameters[0]}."
        )
    latitude = _number_parameter(
        query,
        "lat",
        minimum=-90,
        maximum=90,
    )
    longitude = _number_parameter(
        query,
        "lng",
        minimum=-180,
        maximum=180,
    )
    area_sqm = _number_parameter(
        query,
        "areaSqm",
        minimum=0,
        maximum=1_000_000,
        minimum_exclusive=True,
    )
    tilt_deg = _number_parameter(
        query,
        "tiltDeg",
        minimum=0,
        maximum=90,
        maximum_exclusive=True,
    )
    azimuth_deg = _number_parameter(
        query,
        "azimuthDeg",
        minimum=0,
        maximum=360,
        maximum_exclusive=True,
    )
    panel_coverage = _number_parameter(
        query,
        "panelCoverage",
        minimum=0,
        maximum=1,
        minimum_exclusive=True,
    )
    module_efficiency = _number_parameter(
        query,
        "moduleEfficiency",
        minimum=0,
        maximum=1,
        minimum_exclusive=True,
    )
    losses_percent = _number_parameter(
        query,
        "lossesPercent",
        minimum=0,
        maximum=100,
        maximum_exclusive=True,
    )

    # Keep the existing capacity formula: the mapped horizontal plan area is
    # deprojected by tilt, then reduced by panel coverage and module efficiency.
    roof_surface_area_sqm = area_sqm / math.cos(math.radians(tilt_deg))
    capacity_kw = roof_surface_area_sqm * panel_coverage * module_efficiency
    if not math.isfinite(capacity_kw) or capacity_kw < 0.05 or capacity_kw > 500_000:
        raise RequestValidationError(
            "The selected area and panel assumptions must produce between "
            "0.05 and 500,000 kW."
        )

    return SolarRequest(
        latitude=latitude,
        longitude=longitude,
        area_sqm=area_sqm,
        tilt_deg=tilt_deg,
        azimuth_deg=azimuth_deg,
        panel_coverage=panel_coverage,
        module_efficiency=module_efficiency,
        losses_percent=losses_percent,
        capacity_kw=capacity_kw,
    )


def _response_document(request: SolarRequest) -> dict[str, Any]:
    estimate = estimate_solar(
        latitude=request.latitude,
        longitude=request.longitude,
        capacity_kw=request.capacity_kw,
        tilt_deg=request.tilt_deg,
        azimuth_deg=request.azimuth_deg,
        losses_percent=request.losses_percent,
    )
    return {
        "monthlyAcKwh": list(estimate.monthly_ac_kwh),
        "annualAcKwh": estimate.annual_ac_kwh,
        "capacityKw": estimate.capacity_kw,
        "capacityFactorPercent": estimate.capacity_factor_percent,
        "method": "pysam-pvwatts-v8",
        "source": {
            "model": "NREL PySAM PVWatts V8",
            "version": estimate.pysam_version,
            "weather": "NASA POWER Hourly",
            "period": f"{WEATHER_YEARS[0]}-{WEATHER_YEARS[-1]}",
            "timeStandard": "UTC",
            "years": list(WEATHER_YEARS),
        },
    }


class handler(BaseHTTPRequestHandler):
    """Vercel-compatible standard-library request handler."""

    server_version = "Roofm2Solar/1.0"

    def _send_json(
        self,
        status: int,
        document: dict[str, Any],
        *,
        cache_control: str = "no-store",
    ) -> None:
        payload = json.dumps(
            document,
            allow_nan=False,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(payload)

    def _method_not_allowed(self) -> None:
        self.send_response(405)
        self.send_header("Allow", "GET")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        parsed_url = urlsplit(self.path)
        if parsed_url.path not in _ALLOWED_PATHS:
            self._send_json(404, {"error": "Not found."})
            return
        try:
            request = parse_solar_query(parsed_url.query)
            document = _response_document(request)
        except RequestValidationError as error:
            self._send_json(400, {"error": str(error)})
            return
        except WeatherTimeoutError:
            self._send_json(
                504,
                {"error": "NASA POWER timed out while loading hourly weather."},
            )
            return
        except (WeatherServiceError, WeatherDataError):
            self._send_json(
                502,
                {"error": "NASA POWER could not provide valid hourly weather."},
            )
            return
        except ModelExecutionError:
            self._send_json(
                500,
                {"error": "The solar model could not complete this estimate."},
            )
            return
        except Exception:  # noqa: BLE001 - preserve a stable public API boundary
            self.log_error("Unhandled solar-estimation failure")
            self._send_json(
                500,
                {"error": "The solar estimate is temporarily unavailable."},
            )
            return

        self._send_json(
            200,
            document,
            cache_control=_SUCCESS_CACHE_CONTROL,
        )

    def do_POST(self) -> None:
        self._method_not_allowed()

    def do_PUT(self) -> None:
        self._method_not_allowed()

    def do_PATCH(self) -> None:
        self._method_not_allowed()

    def do_DELETE(self) -> None:
        self._method_not_allowed()


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 8787), handler)
    print("Roofm² solar endpoint listening on http://127.0.0.1:8787/api/solar")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
