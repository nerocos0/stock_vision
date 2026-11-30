from data.services.history.twelvedata import TwelveDataService
from data.services.history.yahoo import YahooService
from data.services.summary.twelvedata import TwelveDataSummaryService
from data.services.summary.biquote import BiquoteSummaryService


class DataServiceFactory:
    @staticmethod
    def get_history_service(instrument):
        if instrument.twelvedata_symbol:
            return TwelveDataService()
        elif instrument.yahoo_symbol:
            return YahooService()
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