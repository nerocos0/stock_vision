import logging
import pandas as pd
from datetime import timezone

from data.services.history.base import HistoryService

logger = logging.getLogger(__name__)

#Объединяем свечи с двух сервисов(yahoo+biquote), потому что у yahoo глубокая история,
#но он отдает не CFD, а чистый индекс, к примеру DAX(GER40), который торгуется в определенные часы,
#в остальное время он закрыт из-за чего дыры и скачки на графике,
#ведь другие виды DAX(тот же CFD) все равно торгуются даже в закрытое для оригинала время
#А biquote отдает CFD, то есть полный график всего дня, но супер ограниченно(плавающее окно)
#Поэтому мы совмещаем глубокую но неполноценную историю Yahoo с полноценной но недалекой историей Biquote
#Получится что последние свечи будут красивыми, без обрывов, а глубокая история чуть кривая, со скачками
class CompositeHistoryService(HistoryService):
    def __init__(self, primary, secondary):
        """
        :param primary: основной сервис (Yahoo — глубокая история)
        :param secondary: дополнительный сервис (Biquote — свежие данные)
        """
        self.primary = primary
        self.secondary = secondary

    def get_history(self, instrument, timeframe, from_date, to_date):
        primary_candles = []
        try:
            primary_candles = self.primary.get_history(
                instrument, timeframe, from_date, to_date
            )
        except Exception as e:
            logger.error(f"Ошибка primary-сервиса ({type(self.primary).__name__}): {e}")

        secondary_candles = []
        try:
            secondary_candles = self.secondary.get_history(
                instrument, timeframe, from_date, to_date
            )
        except Exception as e:
            logger.warning(f"Ошибка secondary-сервиса ({type(self.secondary).__name__}): {e}")

        if not primary_candles and not secondary_candles:
            return []

        if not secondary_candles:
            return primary_candles

        if not primary_candles:
            return secondary_candles

        for c in primary_candles:
            if c['datetime'].tzinfo is None:
                c['datetime'] = c['datetime'].replace(tzinfo=timezone.utc)
        for c in secondary_candles:
            if c['datetime'].tzinfo is None:
                c['datetime'] = c['datetime'].replace(tzinfo=timezone.utc)        

        df_primary = pd.DataFrame(primary_candles).set_index('datetime')
        df_secondary = pd.DataFrame(secondary_candles).set_index('datetime')

        df_merged = pd.concat([df_primary, df_secondary])

        df_merged = df_merged[~df_merged.index.duplicated(keep='last')]

        df_merged = df_merged.sort_index()

        result = df_merged.reset_index().to_dict('records')

        logger.info(
            f"Composite: Yahoo={len(primary_candles)}, "
            f"Biquote={len(secondary_candles)}, "
            f"итого={len(result)}"
        )

        return result