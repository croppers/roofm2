"""Public error types for the solar-estimation pipeline."""


class SolarModelError(RuntimeError):
    """Base class for errors safe for the HTTP layer to classify."""


class WeatherServiceError(SolarModelError):
    """NASA POWER could not be reached or returned an HTTP error."""


class WeatherTimeoutError(WeatherServiceError):
    """NASA POWER did not respond before the configured timeout."""


class WeatherDataError(SolarModelError):
    """NASA POWER returned data that cannot safely drive the model."""


class ModelExecutionError(SolarModelError):
    """PySAM could not execute or returned invalid model outputs."""
