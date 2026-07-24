"""Standard-library tests for the NASA POWER / PySAM solar pipeline."""

from __future__ import annotations

import math
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from api.solar import RequestValidationError, _response_document, parse_solar_query
from solar_model.errors import WeatherDataError
from solar_model.pvwatts import (
    AnnualPvResult,
    PvSystem,
    build_solar_resource_data,
    run_pvwatts_year,
)
from solar_model.service import SolarEstimate, estimate_solar
from solar_model.weather import (
    POWER_PARAMETERS,
    WEATHER_YEARS,
    HourlyWeather,
    PowerWeatherClient,
    parse_power_payload,
)


def _hour_keys() -> tuple[str, ...]:
    keys: list[str] = []
    for year in WEATHER_YEARS:
        start = datetime(year, 1, 1, tzinfo=timezone.utc)
        for hour in range(8760):
            keys.append((start + timedelta(hours=hour)).strftime("%Y%m%d%H"))
    return tuple(keys)


def _power_payload(
    *,
    latitude: float = 33.65,
    longitude: float = -117.84,
) -> dict:
    keys = _hour_keys()
    values = {
        "ALLSKY_SFC_SW_DWN": 500.0,
        "ALLSKY_SFC_SW_DNI": 600.0,
        "ALLSKY_SFC_SW_DIFF": 100.0,
        "T2M": 20.0,
        "WS10M": 2.0,
    }
    units = {
        "ALLSKY_SFC_SW_DWN": "Wh/m^2",
        "ALLSKY_SFC_SW_DNI": "Wh/m^2",
        "ALLSKY_SFC_SW_DIFF": "Wh/m^2",
        "T2M": "C",
        "WS10M": "m/s",
    }
    return {
        "header": {
            "fill_value": -999.0,
            "time_standard": "UTC",
            "start": "20210101",
            "end": "20231231",
        },
        "geometry": {
            "type": "Point",
            "coordinates": [longitude, latitude, 47.0],
        },
        "parameters": {
            parameter: {"units": units[parameter]} for parameter in POWER_PARAMETERS
        },
        "properties": {
            "parameter": {
                parameter: dict.fromkeys(keys, values[parameter])
                for parameter in POWER_PARAMETERS
            }
        },
    }


def _synthetic_weather(year: int = 2021) -> HourlyWeather:
    start = datetime(year, 1, 1, tzinfo=timezone.utc)
    ghi: list[float] = []
    dni: list[float] = []
    dhi: list[float] = []
    temperature: list[float] = []
    wind: list[float] = []
    for index in range(8760):
        timestamp = start + timedelta(hours=index)
        midpoint_hour = timestamp.hour + 0.5
        if 6 <= midpoint_hour <= 18:
            daylight = math.sin(math.pi * (midpoint_hour - 6) / 12)
            ghi.append(800 * daylight)
            dni.append(700 * daylight)
            dhi.append(160 * daylight)
        else:
            ghi.append(0.0)
            dni.append(0.0)
            dhi.append(0.0)
        temperature.append(20.0)
        wind.append(2.0)
    return HourlyWeather(
        year=year,
        latitude=33.65,
        # Longitude zero keeps the synthetic daylight curve aligned with UTC.
        longitude=0.0,
        elevation_m=47.0,
        ghi_w_m2=tuple(ghi),
        dni_w_m2=tuple(dni),
        dhi_w_m2=tuple(dhi),
        dry_bulb_c=tuple(temperature),
        wind_speed_m_s=tuple(wind),
    )


class SolarRequestTests(unittest.TestCase):
    def test_existing_query_contract_and_capacity_formula(self) -> None:
        request = parse_solar_query(
            "lat=33.65&lng=-117.84&areaSqm=100&tiltDeg=20"
            "&azimuthDeg=180&panelCoverage=0.6&moduleEfficiency=0.2"
            "&lossesPercent=14"
        )
        expected = 100 / math.cos(math.radians(20)) * 0.6 * 0.2
        self.assertAlmostEqual(request.capacity_kw, expected, places=12)
        self.assertEqual(request.azimuth_deg, 180)

    def test_rejects_duplicate_non_finite_and_out_of_range_values(self) -> None:
        valid = (
            "lat=33.65&lng=-117.84&areaSqm=100&tiltDeg=20"
            "&azimuthDeg=180&panelCoverage=0.6&moduleEfficiency=0.2"
            "&lossesPercent=14"
        )
        for query in (
            f"{valid}&lat=34",
            valid.replace("areaSqm=100", "areaSqm=nan"),
            valid.replace("tiltDeg=20", "tiltDeg=90"),
            valid.replace("azimuthDeg=180", "azimuthDeg=360"),
            valid.replace("lossesPercent=14", "lossesPercent=100"),
            f"{valid}&unexpected=1",
        ):
            with (
                self.subTest(query=query),
                self.assertRaises(RequestValidationError),
            ):
                parse_solar_query(query)

    def test_response_contract_has_structured_provenance(self) -> None:
        request = parse_solar_query(
            "lat=33.65&lng=-117.84&areaSqm=100&tiltDeg=20"
            "&azimuthDeg=180&panelCoverage=0.6&moduleEfficiency=0.2"
            "&lossesPercent=14"
        )
        estimate = SolarEstimate(
            monthly_ac_kwh=tuple(float(month) for month in range(1, 13)),
            annual_ac_kwh=78.0,
            capacity_kw=request.capacity_kw,
            capacity_factor_percent=18.25,
            pysam_version="7.1.1.post1",
        )
        with patch("api.solar.estimate_solar", return_value=estimate):
            response = _response_document(request)

        self.assertEqual(response["method"], "pysam-pvwatts-v8")
        self.assertEqual(response["monthlyAcKwh"], list(estimate.monthly_ac_kwh))
        self.assertEqual(response["capacityFactorPercent"], 18.25)
        self.assertEqual(
            response["source"],
            {
                "model": "NREL PySAM PVWatts V8",
                "version": "7.1.1.post1",
                "weather": "NASA POWER Hourly",
                "period": "2021-2023",
                "timeStandard": "UTC",
                "years": [2021, 2022, 2023],
            },
        )


class PowerWeatherTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.payload = _power_payload()

    def test_parses_three_complete_utc_weather_years(self) -> None:
        years = parse_power_payload(self.payload, 33.65, -117.84)
        self.assertEqual(tuple(year.year for year in years), WEATHER_YEARS)
        self.assertTrue(all(year.record_count == 8760 for year in years))
        self.assertEqual(years[0].elevation_m, 47.0)
        self.assertEqual(years[0].ghi_w_m2[0], 500.0)
        self.assertEqual(years[-1].wind_speed_m_s[-1], 2.0)

    def test_rejects_missing_hour(self) -> None:
        records = self.payload["properties"]["parameter"]["T2M"]
        removed = records.pop("2022010100")
        try:
            with self.assertRaises(WeatherDataError):
                parse_power_payload(self.payload, 33.65, -117.84)
        finally:
            records["2022010100"] = removed

    def test_fixed_https_url_and_bounded_lru_cache(self) -> None:
        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self, _limit):
                return b"{}"

        requests = []

        def opener(request, *, timeout):
            requests.append((request, timeout))
            return FakeResponse()

        client = PowerWeatherClient(cache_size=2, opener=opener)
        with patch("solar_model.weather.parse_power_payload", return_value=()):
            client.get_weather(10.0, 20.0)
            client.get_weather(11.0, 21.0)
            client.get_weather(12.0, 22.0)
            client.get_weather(11.0, 21.0)
            client.get_weather(11.0004, 21.0004)
            client.get_weather(10.0, 20.0)

        self.assertEqual(client.cached_location_count, 2)
        self.assertEqual(len(requests), 4)
        url = urlsplit(requests[0][0].full_url)
        self.assertEqual(url.scheme, "https")
        self.assertEqual(url.netloc, "power.larc.nasa.gov")
        query = parse_qs(url.query)
        self.assertEqual(query["time-standard"], ["UTC"])
        self.assertEqual(query["start"], ["20210101"])
        self.assertEqual(query["end"], ["20231231"])
        self.assertEqual(
            query["parameters"][0].split(","),
            list(POWER_PARAMETERS),
        )


class PvWattsTests(unittest.TestCase):
    def test_resource_uses_utc_interval_midpoints_and_geometry_elevation(self) -> None:
        resource = build_solar_resource_data(_synthetic_weather())
        self.assertEqual(resource["tz"], 0)
        self.assertEqual(resource["elev"], 47.0)
        self.assertEqual(len(resource["minute"]), 8760)
        self.assertEqual(set(resource["minute"]), {30})
        self.assertEqual(resource["hour"][:3], (0, 1, 2))

    def test_synthetic_annual_pysam_run(self) -> None:
        result = run_pvwatts_year(
            _synthetic_weather(),
            PvSystem(
                capacity_kw=5.0,
                tilt_deg=20.0,
                azimuth_deg=180.0,
                losses_percent=14.0,
            ),
        )
        self.assertEqual(result.year, 2021)
        self.assertEqual(len(result.monthly_ac_kwh), 12)
        self.assertAlmostEqual(result.annual_ac_kwh, 7_485.53, places=2)
        self.assertAlmostEqual(
            math.fsum(result.monthly_ac_kwh),
            result.annual_ac_kwh,
            places=6,
        )
        self.assertGreater(result.capacity_factor_percent, 0)
        self.assertLess(result.capacity_factor_percent, 100)

    def test_three_weather_years_are_averaged_after_independent_runs(self) -> None:
        fake_weather = tuple(SimpleNamespace(year=year) for year in WEATHER_YEARS)
        fake_client = SimpleNamespace(get_weather=lambda _lat, _lon: fake_weather)
        results = [
            AnnualPvResult(
                year=year,
                monthly_ac_kwh=(float(index),) * 12,
                annual_ac_kwh=float(index * 12),
                capacity_factor_percent=float(index),
            )
            for index, year in enumerate(WEATHER_YEARS, start=1)
        ]
        with patch("solar_model.service.run_pvwatts_year", side_effect=results) as run:
            estimate = estimate_solar(
                latitude=33.65,
                longitude=-117.84,
                capacity_kw=5.0,
                tilt_deg=20.0,
                azimuth_deg=180.0,
                losses_percent=14.0,
                weather_client=fake_client,
            )

        self.assertEqual(run.call_count, 3)
        self.assertEqual(estimate.monthly_ac_kwh, (2.0,) * 12)
        self.assertEqual(estimate.annual_ac_kwh, 24.0)
        self.assertEqual(estimate.capacity_factor_percent, 2.0)


if __name__ == "__main__":
    unittest.main()
