from abc import ABC, abstractmethod


class SummaryService(ABC):
    @abstractmethod
    def get_summary(self, instrument):
        """Возвращает сводку за 24 часа."""
        pass