from decimal import Decimal
from datetime import datetime, timezone

from data.models import Candle, Instrument


INTERVAL_DATE_FORMAT = {
    '5min': '%Y-%m-%d %H:%M:%S',
    '1h': '%Y-%m-%d %H:%M:%S',
    '4h': '%Y-%m-%d %H:%M:%S',
    '1day': '%Y-%m-%d',
    '1week': '%Y-%m-%d',
    '1month': '%Y-%m-%d',
}


def build_candles_for_db(candles, code, interval):
    """Преобразует словари свечей в модели Candle, пропуская выходные."""
    instrument = Instrument.objects.get(code=code)
    candles_for_db = []

    for candle in candles:
        dt = candle['datetime']

        if isinstance(dt, str):
            fmt = INTERVAL_DATE_FORMAT[interval]
            dt = datetime.strptime(dt, fmt).replace(tzinfo=timezone.utc)

        is_friday_after_21 = (dt.weekday() == 4 and dt.hour >= 21)
        is_saturday = (dt.weekday() == 5)
        is_sunday_before_open = (dt.weekday() == 6 and dt.hour < 22)

        if is_friday_after_21 or is_saturday or is_sunday_before_open:
            continue

        candle_model = Candle(
            instrument=instrument,
            timeframe=interval,
            datetime=dt,
            open_price=Decimal(candle['open']),
            high_price=Decimal(candle['high']),
            low_price=Decimal(candle['low']),
            close_price=Decimal(candle['close']),
        )
        candles_for_db.append(candle_model)

    return candles_for_db
