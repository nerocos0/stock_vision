import logging
import requests
from data.services.summary.base import SummaryService

logger = logging.getLogger(__name__)


class BiquoteError(Exception):
    """Базовая ошибка Biquote."""


class BiquoteSummaryService(SummaryService):

    BIQUOTE_BASE_URL = 'https://biquote.io/api'

    def get_summary(self, instrument):
        """
        Возвращает сводку за 24 часа для инструмента.
        Использует эндпоинт /api/{symbol}.
        """
        
        symbol = instrument.biquote_symbol
        if not symbol:
            raise BiquoteError(f"У инструмента {instrument.code} нет biquote_symbol")

        url = f"{self.BIQUOTE_BASE_URL}/{symbol}"

        try:
            response = requests.get(url, timeout=10)
            response.raise_for_status()
            data = response.json()
        except requests.RequestException as e:
            raise BiquoteError(f"Ошибка запроса к Biquote: {e}")

        return {
            'code': instrument.code,
            'name': data.get('description', instrument.name),
            'close': data.get('bid'),
            'change': data.get('dayDiff', 0),
            'percent_change': data.get('dayDiffPercent', 0),
        }