import requests
import logging

from django.conf import settings
from data.services.summary.base import SummaryService


logger = logging.getLogger(__name__)


class TwelveDataError(Exception):
    """Базовая ошибка Twelve Data."""


class TwelveDataRateLimitError(TwelveDataError):
    """Превышен лимит запросов."""


class TwelveDataSummaryService(SummaryService):

    BASE_URL = "https://api.twelvedata.com"

    def __init__(self):
        self.api_key = settings.TWELVE_DATA_API_KEY

    def get_summary(self, instrument):
        """
        Возвращает сводку за 24 часа для инструмента.
        Использует эндпоинт /quote.
        """
        symbol = instrument.twelvedata_symbol
        if not symbol:
            raise TwelveDataError(f"У инструмента {instrument.code} нет twelvedata_symbol")

        url = f"{self.BASE_URL}/quote"
        params = {
            'apikey': self.api_key,
            'symbol': symbol,
        }

        try:
            response = requests.get(url, params, timeout=10)
            response.raise_for_status()
            data = response.json()
        except requests.exceptions.SSLError as e:
            logger.error(f"SSL ошибка при запросе к Twelve Data ({symbol}): {e}")
            return None
        except requests.exceptions.Timeout:
            logger.error(f"Таймаут при запросе к Twelve Data ({symbol})")
            return None
        except requests.exceptions.RequestException as e:
            logger.error(f"Сетевая ошибка при запросе к Twelve Data ({symbol}): {e}")
            return None

        if data.get('status') != 'error':
            return {
                'code': data['symbol'].replace('/', ''),
                'name': data['name'],
                'close': data['close'],
                'change': data['change'],
                'percent_change': data['percent_change'],
            }
        else:
            message = data.get('message', 'Неизвестная ошибка получения данных с TwelveData')
            if 'run out of API credits' in message or 'limit' in message.lower():
                raise TwelveDataRateLimitError(message)
            raise TwelveDataError(message)