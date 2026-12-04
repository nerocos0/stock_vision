import time
import logging
import pandas as pd
import yfinance as yf
from curl_cffi import requests as curl_requests
from datetime import datetime, timedelta

from data.services.history.base import HistoryService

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
    def get_history(self, instrument, timeframe, from_date, to_date):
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

        if timeframe in ('5min', '1h', '4h'):
            max_from = to_date - timedelta(days=700)
            if from_date < max_from:
                from_date = max_from

        time.sleep(3)

        session = curl_requests.Session(impersonate="chrome")
        
        try:
            ticker = yf.Ticker(symbol, session=session)

            if timeframe == '1day':
                start = (to_date - timedelta(days=365 * 5)).strftime('%Y-%m-%d')
                end = to_date.strftime('%Y-%m-%d')
                df = ticker.history(start=start, end=end, interval='1d')
            else:
                start = from_date.strftime('%Y-%m-%d')
                end = to_date.strftime('%Y-%m-%d')
                df = ticker.history(start=start, end=end, interval=yahoo_interval)
        except Exception as e:
            raise YahooError(f"Ошибка запроса к Yahoo: {e}")
        finally:
            session.close()

        if df.empty:
            return []

        # схлопываем 1d свечи одного дня в одну свечу, чтобы не было дубликатов
        if timeframe == '1day':
            if df.index.tz is not None:
                df.index = df.index.tz_localize(None)
            
            df = df.groupby(df.index.date).agg({
                'Open': 'first',
                'High': 'max',
                'Low': 'min',
                'Close': 'last',
                'Volume': 'sum'
            })
            
            df.index = pd.to_datetime(df.index)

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
            df = pd.DataFrame(result).set_index('datetime')
            agg_rules = {'open': 'first', 'high': 'max', 'low': 'min', 'close': 'last'}
            df_4h = df.resample('4h').agg(agg_rules).dropna()
            result = df_4h.reset_index().to_dict('records')

        return result