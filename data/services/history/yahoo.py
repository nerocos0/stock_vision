import logging
import yfinance as yf
from curl_cffi import requests as curl_requests
from datetime import datetime

from data.services.history.base import HistoryService
from data.services.aggregators.candle_aggregator import aggregate_candles

logger = logging.getLogger(__name__)


INTERVAL_MAP = {
    '5min': '5m',
    '1h': '1h',
    '4h': '1h', #yahoo не даёт 4h, агрегируем из 1h
    '1day': '1d',
    '1week': '1wk',
    '1month': '1mo',
}


class YahooError(Exception):
    """Базовая ошибка Yahoo Finance."""


class YahooService(HistoryService):
    def __init__(self):
        self.session = curl_requests.Session(impersonate="chrome")

    def get_history(self, instrument, timeframe, from_date, to_date):
        """
        Возвращает исторические свечи одного таймфрейма для инструмента из Yahoo Finance.
        """

        symbol = instrument.yahoo_symbol
        if not symbol:
            raise YahooError(f"У инструмента {instrument.code} нет yahoo_symbol")

        yahoo_interval = INTERVAL_MAP.get(timeframe)
        if not yahoo_interval:
            raise YahooError(f"Таймфрейм {timeframe} не поддерживается Yahoo")
        
        if isinstance(from_date, str):
            from_date = datetime.fromisoformat(from_date.replace('Z', '+00:00'))
        if isinstance(to_date, str):
            to_date = datetime.fromisoformat(to_date.replace('Z', '+00:00'))
        start = from_date.strftime('%Y-%m-%d')
        end = to_date.strftime('%Y-%m-%d')

        try:
            ticker = yf.Ticker(symbol, session=self.session)
            df = ticker.history(start=start, end=end, interval=yahoo_interval)
        except Exception as e:
            raise YahooError(f"Ошибка запроса к Yahoo: {e}")

        if df.empty:
            return []

        result = []
        for index, row in df.iterrows():
            result.append({
                'datetime': index.to_pydatetime(),
                'open': float(row['Open']),
                'high': float(row['High']),
                'low': float(row['Low']),
                'close': float(row['Close']),
            })

        if timeframe == '4h':
            result = aggregate_candles(result, '4h')

        return result