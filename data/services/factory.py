from data.services.history.twelvedata import TwelveDataService
from data.services.history.yahoo import YahooService
from data.services.history.biquote import BiquoteHistoryService
from data.services.history.composite import CompositeHistoryService
from data.services.summary.twelvedata import TwelveDataSummaryService
from data.services.summary.biquote import BiquoteSummaryService


class DataServiceFactory:
    @staticmethod
    def get_history_service(instrument):
        if instrument.twelvedata_symbol:
            return TwelveDataService()
        elif instrument.yahoo_symbol and instrument.biquote_symbol:
            return CompositeHistoryService(
                primary=YahooService(),
                secondary=BiquoteHistoryService()
            )
        elif instrument.yahoo_symbol:
            return YahooService()
        elif instrument.biquote_symbol:
            return BiquoteHistoryService()
        else:
            raise ValueError(f"Нет источника истории для {instrument.code}")

    @staticmethod
    def get_summary_service(instrument):
        if instrument.twelvedata_symbol:
            return TwelveDataSummaryService()
        elif instrument.biquote_symbol:
            return BiquoteSummaryService()
        else:
            raise ValueError(f"Нет источника сводки для {instrument.code}")