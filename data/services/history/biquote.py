import logging
import requests
from datetime import datetime, timezone
from data.services.history.base import HistoryService

logger = logging.getLogger(__name__)

#Лимит зависит от таймфрейма (из документации biquote)
#1m: 300, 5m: 288, 15m: 192, 30m: 168, 1h: 168, 4h: 180, 1d: 500
LIMIT_MAP = {
    '5min': 288,
    '1h': 168,
    '4h': 180,
    '1day': 500,
}

BIQUOTE_INTERVAL_MAP = {
    '5min': '5m',
    '1h': '1h',
    '4h': '4h',
    '1day': '1d',
}

class BiquoteError(Exception):
    """Базовая ошибка Biquote."""


class BiquoteHistoryService(HistoryService):
    BIQUOTE_BASE_URL = 'https://biquote.io/api'

    def get_history(self, instrument, timeframe, from_date, to_date):
        """
        Возвращает последние N свечей из Biquote.
        Biquote не поддерживает from_date/to_date, поэтому возвращает
        только последние бары (limit).
        """
        symbol = instrument.biquote_symbol
        if not symbol:
            raise BiquoteError(f"У инструмента {instrument.code} нет biquote_symbol")

        # biquote не поддерживает 1W и 1M
        if timeframe in ('1week', '1month'):
            raise BiquoteError(f"Таймфрейм {timeframe} не поддерживается Biquote")

        limit = LIMIT_MAP.get(timeframe, 288)
        biquote_interval = BIQUOTE_INTERVAL_MAP.get(timeframe)
        if not biquote_interval:
            raise BiquoteError(f"Таймфрейм {timeframe} не поддерживается Biquote")

        url = f"{self.BIQUOTE_BASE_URL}/{symbol}/ohlc"
        params = {
            'interval': biquote_interval,
            'limit': limit,
        }

        try:
            response = requests.get(url, params=params, timeout=10)
            response.raise_for_status()
            data = response.json()
        except requests.RequestException as e:
            raise BiquoteError(f"Ошибка запроса к Biquote: {e}")

        if 'bars' not in data:
            raise BiquoteError(f"Неожиданный формат ответа от Biquote: {data}")

        result = []
        for bar in data['bars']:
            dt = datetime.fromisoformat(bar['openTime'].replace('Z', '+00:00'))
            result.append({
                'datetime': dt,
                'open': float(bar['open']),
                'high': float(bar['high']),
                'low': float(bar['low']),
                'close': float(bar['close']),
            })

        return result