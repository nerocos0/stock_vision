"""
Celery-задачи обновления данных.

Свечи:
1. biquote (основной) — агрегатор тиков отправляет закрытые свечи
   в save_biquote_candle. Пишет 5m/1h/4h/1day из тиков и всегда перезаписывает.
2. TwelveData (запасной) — sync_twelvedata_candles раз в 5 минут:
   - _sync_twelvedata_5m вставляет только отсутствующие закрытые 5m;
   - _aggregate_higher_timeframes пересчитывает 1h/4h из 5m от предыдущего
     бакета или последней свечи в БД, закрывая пропуски.

Экономический календарь:
- sync_economic_calendar обновляет события с внешнего API biquote.
"""

import logging
from datetime import datetime, timedelta, UTC

from celery import shared_task
from django.core.exceptions import ObjectDoesNotExist
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from .models import Candle, EconomicEvent, Instrument
from .services.aggregators.candle_aggregator import aggregate_candles
from .services.calendar import BiquoteError, get_economic_calendar
from .services.factory import DataServiceFactory
from .services.utils.candle_saver import build_candles_for_db


logger = logging.getLogger(__name__)


class TwelveDataCandlesError(Exception):
    """Не удалось получить или сохранить свечи TwelveData."""


# Biquote: закрытые свечи из тиков
@shared_task(ignore_result=True)
def save_biquote_candle(symbol, timeframe, candle_data):
    """
    Celery задача.
    Сохраняет одну закрытую свечу, собранную из тиков biquote.
    Агрегатор вызывает её на каждый закрытый таймфрейм.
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


# TwelveData: пропуски 5m и пересчёт 1h/4h
@shared_task(ignore_result=True, expires=240)
def sync_twelvedata_candles():
    """
    Celery задача.
    Раз в 5 минут: заполняет пропуски 5m (если есть тикер TwelveData) и пересчитывает 1h/4h
    у активных инструментов.
    """
    logger.info('Запуск обновления свечей')
    active_instruments = Instrument.objects.filter(is_active=True)

    for instrument in active_instruments:
        if instrument.twelvedata_symbol:
            try:
                logger.info(f'TwelveData: Обновляю 5m свечи для {instrument}')
                _sync_twelvedata_5m(instrument.code)
            except Exception as e:
                logger.error(f'Ошибка обновления 5m свечей для {instrument}: {e}')
                continue

        try:
            logger.info(f'Пересчитываю 1h и 4h для {instrument}')
            _aggregate_higher_timeframes(instrument)
        except Exception as e:
            logger.error(f'Ошибка пересчёта 1h/4h для {instrument}: {e}')

        logger.info(f'Успешно обновились все свечи {instrument}')


def _sync_twelvedata_5m(code):
    """
    Запрашивает 5m у TwelveData и вставляет только те закрытые свечи,
    которых ещё нет в БД.
    Принимает код инструмента.
    """
    timeframe = '5min'
    now = timezone.now()
    end_date_str = now.strftime('%Y-%m-%d %H:%M:%S')

    try:
        instrument = Instrument.objects.get(code=code, is_active=True)
    except ObjectDoesNotExist:
        raise TwelveDataCandlesError(f'Инструмент {code} не найден или неактивен')

    last_5m_candle = Candle.objects.filter(
        instrument=instrument,
        timeframe=timeframe,
    ).order_by('-datetime').first()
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
        raise TwelveDataCandlesError(f"Ошибка API при получении 5m для {code}: {e}") from e

    candles_for_db = build_candles_for_db(
        candles=new_5m_candles,
        code=code,
        interval=timeframe,
    )

    current_bucket = now.replace(minute=(now.minute // 5) * 5, second=0, microsecond=0)
    closed_candles = [c for c in candles_for_db if c.datetime < current_bucket]

    if closed_candles:
        Candle.objects.bulk_create(closed_candles, ignore_conflicts=True)


def _aggregate_higher_timeframes(instrument):
    """Пересчитывает 1h и 4h из 5m для инструмента."""
    now = timezone.now()

    _save_aggregated_candles(
        instrument=instrument,
        timeframe='1h',
        delta=timedelta(hours=1),
        now=now,
    )

    _save_aggregated_candles(
        instrument=instrument,
        timeframe='4h',
        delta=timedelta(hours=4),
        now=now,
    )


def _bucket_start(now, timeframe):
    """Начало текущего бакета для таймфрейма 1h или 4h."""
    if timeframe == '1h':
        return now.replace(minute=0, second=0, microsecond=0)

    # Пока базовый интервал 4h: 00:00-04:00-08:00...
    # Позже для разных инструментов понадобится сдвиг, например для XAUUSD: 01:00-05:00-09:00...
    hour_block = (now.hour // 4) * 4
    return now.replace(hour=hour_block, minute=0, second=0, microsecond=0)


def _save_aggregated_candles(instrument, timeframe, delta, now):
    """
    Агрегирует 5m в указанный таймфрейм и сохраняет.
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
    candles_for_db = build_candles_for_db(
        candles=aggregated_data,
        code=instrument.code,
        interval=timeframe,
    )

    if candles_for_db:
        Candle.objects.bulk_create(
            candles_for_db,
            update_conflicts=True,
            unique_fields=['instrument', 'timeframe', 'datetime'],
            update_fields=['open_price', 'high_price', 'low_price', 'close_price'],
        )


# Экономический календарь
@shared_task
def sync_economic_calendar():
    """Celery задача. Создаёт или обновляет события экономического календаря в БД."""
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
            event_id=event['eventId'],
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
