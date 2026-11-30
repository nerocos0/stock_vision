from abc import ABC, abstractmethod


class HistoryService(ABC):
    @abstractmethod
    def get_history(self, instrument, timeframe, from_date, to_date):
        """Возвращает исторические свечи для инструмента."""
        pass