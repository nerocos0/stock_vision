from datetime import datetime

from dateutil.relativedelta import relativedelta
from django.core.management.base import BaseCommand

from data.models import Candle, Instrument
from data.services.factory import DataServiceFactory
from data.services.utils.candle_saver import build_candles_for_db


DEPTHS = {
    '5min': relativedelta(months=1),
    '1h': relativedelta(years=1),
    '4h': relativedelta(years=2),
    '1day': relativedelta(years=5),
    '1week': relativedelta(years=5),
    '1month': relativedelta(years=5),
}


class Command(BaseCommand):
    help = 'Загрузка истории свечей одного инструмента'

    def add_arguments(self, parser):
        parser.add_argument('--code', type=str, required=True, help='Код инструмента (например, GBPUSD)')

    def get_candles_for_db(self, code, interval, lower_bound, upper_bound):
        try:
            instrument = Instrument.objects.get(code=code)
        except Instrument.DoesNotExist:
            self.stdout.write(self.style.ERROR(f'❌ Инструмент с кодом {code} не найден в базе данных.'))
            return

        service = DataServiceFactory.get_history_service(instrument)
        candles = service.get_history(instrument, interval, lower_bound, upper_bound)

        return build_candles_for_db(
            candles=candles,
            code=code,
            interval=interval,
        )

    def handle(self, *args, **options):
        code = options['code']

        now = datetime.now()
        now_str = datetime.strftime(now, '%Y-%m-%d %H:%M:%S')
        all_candles = []
        for interval, depth in DEPTHS.items():
            lower_bound_dt = now - depth
            lower_bound_str = datetime.strftime(lower_bound_dt, '%Y-%m-%d %H:%M:%S')
            all_candles.extend(self.get_candles_for_db(
                code=code,
                interval=interval,
                lower_bound=lower_bound_str,
                upper_bound=now_str,
            ))
        Candle.objects.bulk_create(all_candles, ignore_conflicts=True)

        self.stdout.write(self.style.SUCCESS(f'✅ {code}: загружено {len(all_candles)} свечей'))
