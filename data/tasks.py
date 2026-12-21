import logging
from celery import shared_task
from datetime import datetime, timedelta, UTC
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from django.core.exceptions import ObjectDoesNotExist

from .models import EconomicEvent
from .models import Candle, Instrument

from .services.factory import DataServiceFactory
from .services.utils.candle_saver import validate_candles_for_db
from .services.aggregators.candle_aggregator import aggregate_candles
from .services.calendar import get_economic_calendar, BiquoteError


class UpdateRealtimeError(Exception):
    """Базовая ошибка realtime обновления свечей"""

class UpdateRealtime5mCandlesError(UpdateRealtimeError):
    """Не удалось обновить 5m свечи"""

class UpdateRealtimeOtherCandlesError(UpdateRealtimeError):
    """Не удалось обновить остальные свечи свечи"""


logger = logging.getLogger(__name__)



#сохранение уже закрытых свечей в бд полученных реалтайм по тикам с biquote с помощью websocets(основной источник реалтайм свечей)
@shared_task(ignore_result=True)
def save_realtime_candle(symbol, timeframe, candle_data):
    """
    Celery задача.
    Сохраняет закрытую свечу в бд.
    Принимает код инструмента, таймфрейм и словарь с полями: open, high, low, close, time.
    """
    try:
        instrument = Instrument.objects.filter(code=symbol).first()
        if not instrument:
            logger.error(f"Инструмент {symbol} не найден в БД")
            return

        candle_time = candle_data['time']

        if isinstance(candle_time, str):
            candle_time = datetime.fromisoformat(candle_time)

        if timezone.is_naive(candle_time):
            candle_time = timezone.make_aware(candle_time, UTC)        
        
        Candle.objects.update_or_create(
            instrument=instrument,
            timeframe=timeframe,
            datetime=candle_time,
            defaults={
                'open_price': candle_data['open'],
                'high_price': candle_data['high'],
                'low_price': candle_data['low'],
                'close_price': candle_data['close'],
            }
        )
        logger.info(f"Свеча сохранена: {symbol} {timeframe} {candle_data['time']}")
    except Exception as e:
        logger.error(f"Ошибка сохранения свечи: {e}")
        raise



# Получение и сохранение в бд семи-реалтайм свечей с TwelveData api запросами раз в 5 минут(запасной источник реалтайм свечей)
@shared_task(ignore_result=True, expires=240)
def update_realtime_all_candles():
    """
    Celery задача.
    Обновляет свечи всех таймфреймов(до 1d) всех инструментов и записывает их в бд.
    """

    logger.info('Запуск обновления свечей')
    active_instruments = Instrument.objects.filter(is_active=True)

    for instrument in active_instruments:
        if instrument.twelvedata_symbol:
            try:
                logger.info(f'TwelveData: Обновляю 5m свечи для {instrument}')
                update_realtime_5m_candles(instrument.code)
            except Exception as e:
                logger.error(f'Ошибка обновления 5m свечей для {instrument}: {e}')
                continue

        try:
            logger.info(f'Обновляю остальные свечи для {instrument}')
            update_realtime_other_candles(instrument)
        except Exception as e:
            logger.error(f'Ошибка обновления остальных свечей для {instrument}: {e}')

        logger.info(f'Успешно обновились все свечи {instrument}')

def update_realtime_5m_candles(code):
    """
    Обновляет и записывает в бд реалтайм 5м свечу.
    Принимает код инструмента.
    """

    timeframe = '5min'
    now = timezone.now()
    end_date_str = now.strftime('%Y-%m-%d %H:%M:%S')

    try:
        instrument = Instrument.objects.get(code=code, is_active=True)
    except ObjectDoesNotExist:
        raise UpdateRealtime5mCandlesError(f'Инструмент {code} не найден или неактивен')

    last_5m_candle = Candle.objects.filter(instrument=instrument, timeframe=timeframe).order_by('-datetime').first()
    if last_5m_candle and last_5m_candle.datetime < now:
        start_date = last_5m_candle.datetime.strftime('%Y-%m-%d %H:%M:%S')
    else:
        start_date = (now - timedelta(hours=1)).strftime('%Y-%m-%d %H:%M:%S')

    service = DataServiceFactory.get_history_service(instrument)
    try:
        new_5m_candles = service.get_history(
            instrument=instrument,
            timeframe=timeframe,
            from_date=start_date,
            to_date=end_date_str,
        )
    except Exception as e:
        raise UpdateRealtime5mCandlesError(f"Ошибка API при получении 5m для {code}: {e}") from e

    validated_candles = validate_candles_for_db(
        candles=new_5m_candles,
        code=code,
        interval=timeframe
    )

    current_bucket = now.replace(minute=(now.minute // 5) * 5, second=0, microsecond=0)
    closed_candles = [c for c in validated_candles if c.datetime < current_bucket]

    if closed_candles:
        Candle.objects.bulk_create(closed_candles, ignore_conflicts=True)

def update_realtime_other_candles(instrument):
    """
    Записывает в бд обновленные свечи(свыше 5min), агрегированные из 5m свечей.
    Принимает инструмент.
    """
    now = timezone.now()

    aggregate_and_save_in_db_candles(
        instrument=instrument,
        timeframe='1h',
        delta=timedelta(hours=1),
        now=now,
    )

    aggregate_and_save_in_db_candles(
        instrument=instrument,
        timeframe='4h',
        delta=timedelta(hours=4),
        now=now,
    )


# пока сделаем для 4h базовый интервал(00:00-04:00-08:00.....)
# потом будем фильтровать для разных инструментов, ибо например для XAUUSD нужно 01:00-05:00-09:00.....
def _bucket_start(now, timeframe):
    """Начало текущего бакета для таймфрейма 1h или 4h."""
    if timeframe == '1h':
        return now.replace(minute=0, second=0, microsecond=0)

    hour_block = (now.hour // 4) * 4
    return now.replace(hour=hour_block, minute=0, second=0, microsecond=0)


def aggregate_and_save_in_db_candles(instrument, timeframe, delta, now):
    """
    Агрегирует и записывает реалтайм свечи в бд.
    Пересчитывает предыдущий и текущий бакет, а если последняя свеча старше
    предыдущего бакета — все пропущенные бакеты начиная с неё.
    """
    start = _bucket_start(now, timeframe) - delta

    last_candle = Candle.objects.filter(
        instrument=instrument,
        timeframe=timeframe,
    ).order_by('-datetime').first()
    if last_candle and last_candle.datetime < start:
        start = last_candle.datetime

    candles_for_aggregate = Candle.objects.filter(
        instrument=instrument,
        timeframe='5min',
        datetime__gte=start,
        datetime__lte=now,
    )
    if not candles_for_aggregate.exists():
        return

    aggregated_data = aggregate_candles(candles_for_aggregate, timeframe)
    validated_candles = validate_candles_for_db(
        candles=aggregated_data,
        code=instrument.code,
        interval=timeframe,
    )

    if validated_candles:
        Candle.objects.bulk_create(
            validated_candles,
            update_conflicts=True,
            unique_fields=['instrument', 'timeframe', 'datetime'],
            update_fields=['open_price', 'high_price', 'low_price', 'close_price'],
        )
#конец блока запасного источника реалтайм свечей


#Создание или обновление экономического словаря в бд, полученного с внешнего api biquote(скрипт получения в services)
@shared_task
def sync_economic_calendar():
    """Celery задача. Создает или обновляет записи в таблице экономического календаря в бд"""

    logger.info("Начинаю синхронизацию экономического календаря...")

    try:
        events = get_economic_calendar()
    except BiquoteError as e:
        logger.error(f"Ошибка получения календаря: {e}")
        return

    created_count = 0
    updated_count = 0

    for event in events:
        event_time = parse_datetime(event['time'])

        obj, created = EconomicEvent.objects.update_or_create(
            event_id = event['eventId'],
            defaults={
                'time': event_time,
                'country': event['countryCode'],
                'currency': event['currency'],
                'name': event['name'],
                'importance': event['importance'],
                'actual': event.get('actual'),
                'forecast': event.get('forecast'),
                'previous': event.get('previous'),
                'unit': event.get('unit', ''),                
            }
        )

        if created:
            created_count += 1
        else:
            updated_count += 1

    logger.info(f"Синхронизация завершена. Создано: {created_count}, Обновлено: {updated_count}")        