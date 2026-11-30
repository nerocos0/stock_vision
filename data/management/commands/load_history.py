from django.core.management.base import BaseCommand
from datetime import datetime
from dateutil.relativedelta import relativedelta

from data.services.factory import DataServiceFactory
from data.services.utils.candle_saver import validate_candles_for_db
from data.models import Candle, Instrument


DEPTHS = {
    '5min': relativedelta(months=1),
    '1h': relativedelta(years=1),
    '4h': relativedelta(years=2),
    '1day': relativedelta(years=5),
    '1week': relativedelta(years=5),
    '1month': relativedelta(years=5),
}

#получаем и записываем свечи в бд одного интервала(таймфрейма)
class Command(BaseCommand):
    help = 'Загрузка определенной истории графика одного инструмента'

    def add_arguments(self, parser):
        parser.add_argument('--code', type=str, required=True, help='Код инструмента (например, GBPUSD)')

    def get_valid_candles(self, code, interval, lower_bound, upper_bound):
        try:
            instrument = Instrument.objects.get(code=code)
        except Instrument.DoesNotExist:
            self.stdout.write(self.style.ERROR(f'❌ Инструмент с кодом {code} не найден в базе данных.'))
            return   
             
        service = DataServiceFactory.get_history_service(instrument)
        candles = service.get_history(instrument, interval, lower_bound, upper_bound)
        
        validated_candles = validate_candles_for_db(
            candles=candles,
            code=code,
            interval=interval
        )
        return validated_candles

    def handle(self, *args, **options):
        code = options['code']

        now = datetime.now()
        now_str = datetime.strftime(now, '%Y-%m-%d %H:%M:%S')
        all_candles_model_list = []
        for interval, depth in DEPTHS.items():
            lower_bound_dt = now - depth
            lower_bound_str = datetime.strftime(lower_bound_dt, '%Y-%m-%d %H:%M:%S')
            all_candles_model_list.extend(self.get_valid_candles(
                code=code,
                interval=interval,
                lower_bound=lower_bound_str,
                upper_bound=now_str
            ))
        Candle.objects.bulk_create(all_candles_model_list, ignore_conflicts=True)

        self.stdout.write(self.style.SUCCESS(f'✅ {code}: загружено {len(all_candles_model_list)} свечей'))