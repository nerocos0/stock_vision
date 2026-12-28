import os
import csv
import math
import json
import logging
import hashlib
from types import SimpleNamespace
from datetime import datetime, UTC
from functools import cached_property

import redis
from dateutil.relativedelta import relativedelta
from django.core.cache import cache
from django.http import HttpResponse
from django.utils import timezone
from django.utils.dateparse import parse_date, parse_datetime
from django_filters.rest_framework import DjangoFilterBackend
from redis.backoff import NoBackoff
from redis.retry import Retry
from rest_framework import filters, status
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView
from rest_framework.viewsets import ReadOnlyModelViewSet

from data.models import Candle, EconomicEvent, Instrument
from data.serializers import CandleSerializer, EconomicEventSerializer, InstrumentSerializer
from data.services.factory import DataServiceFactory
from data.services.indicators import INDICATOR_SPECS


MAX_LIMIT_CANDLES = 10000


logger = logging.getLogger(__name__)


redis_client = redis.Redis(
    host=os.getenv('REDIS_HOST', 'localhost'),
    port=6379,
    db=0,
    socket_timeout=1,
    socket_connect_timeout=1,
    retry=Retry(NoBackoff(), 0),
)


def get_live_candle(symbol, timeframe):
    try:
        raw = redis_client.get(f"candle:{symbol}:{timeframe}")
    except redis.RedisError as e:
        logger.warning(f"Живая свеча недоступна: {e}")
        return None

    if raw is None:
        return None

    try:
        candle = json.loads(raw)
        dt = datetime.strptime(candle["time"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=UTC)
        return SimpleNamespace(
            datetime=dt,
            open=float(candle["open"]),
            high=float(candle["high"]),
            low=float(candle["low"]),
            close=float(candle["close"]),
        )
    except (ValueError, KeyError, TypeError) as e:
        logger.warning(f"Некорректная живая свеча в Redis: {e}")
        return None


class DateParseMixin:
    def _parse_date_param(self, date_str, field_name):
        if not date_str:
            return None
        dt = parse_datetime(date_str)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=UTC)
            return dt

        d = parse_date(date_str)
        if d is not None:
            dt = datetime.combine(d, datetime.min.time()).replace(tzinfo=UTC)
            return dt
        raise ValidationError({field_name: f"Неверный формат даты: {date_str}"}, code='invalid')


class CandleView(DateParseMixin, ReadOnlyModelViewSet):
    serializer_class = CandleSerializer
    pagination_class = None

    # вспомогательные методы
    def _parse_limit_param(self, limit_str):
        if limit_str is None:
            return None
        try:
            limit = int(limit_str)
        except (ValueError, TypeError):
            raise ValidationError({"limit": "Limit должен быть числом"}, code='invalid')
        if limit <= 0:
            raise ValidationError({"limit": "Limit должен быть больше нуля"}, code='invalid')
        if limit > MAX_LIMIT_CANDLES:
            raise ValidationError({"limit": f"Limit не должен превышать {MAX_LIMIT_CANDLES}"}, code='invalid')
        return limit

    def _limited(self, queryset, limit):
        if limit is None:
            return list(queryset)
        return list(queryset.order_by('-datetime')[:limit])[::-1]

    @cached_property
    def _params(self):
        qp = self.request.query_params

        errors = {}
        if not qp.get('symbol'):
            errors['symbol'] = ['Обязательный параметр']
        if not qp.get('timeframe'):
            errors['timeframe'] = ['Обязательный параметр']
        if errors:
            raise ValidationError(errors)

        return {
            'symbol': qp['symbol'],
            'timeframe': qp['timeframe'],
            'from_dt': self._parse_date_param(qp.get('from'), 'from'),
            'to_dt': self._parse_date_param(qp.get('to'), 'to'),
            'limit': self._parse_limit_param(qp.get('limit')),
        }

    def _candles_cache_key(self, params):
        from_ts = int(params['from_dt'].timestamp()) if params['from_dt'] else '-'
        to_ts = int(params['to_dt'].timestamp()) if params['to_dt'] else '-'
        limit_part = params['limit'] if params['limit'] is not None else 'all'
        raw = f"candles:v2:{params['symbol']}:{params['timeframe']}:{from_ts}:{to_ts}:{limit_part}"
        return 'candles:' + hashlib.md5(raw.encode()).hexdigest()

    def get_queryset(self):
        params = self._params
        queryset = Candle.objects.select_related('instrument').filter(
            instrument__code=params['symbol'], timeframe=params['timeframe'],
        ).order_by('datetime')

        if params['from_dt']:
            queryset = queryset.filter(datetime__gte=params['from_dt'])
        if params['to_dt']:
            queryset = queryset.filter(datetime__lte=params['to_dt'])

        return queryset

    def list(self, request, *args, **kwargs):
        params = self._params
        cache_key = self._candles_cache_key(params)

        cached_data = cache.get(cache_key)
        if cached_data is not None:
            logger.debug(f"ВЗЯЛИ ИЗ КЭША: {cache_key}")
            return Response(cached_data)

        candles = self._limited(self.filter_queryset(self.get_queryset()), params['limit'])
        serialized_data = self.get_serializer(candles, many=True).data

        cache.set(cache_key, serialized_data, timeout=240)

        return Response(serialized_data)

    @action(detail=False, methods=['get'], permission_classes=[IsAuthenticated])
    def export(self, request):
        candles = self._limited(self.get_queryset(), self._params['limit'])

        if not candles:
            return Response({"error": "Нет данных для экспорта"}, status=404)

        candle_example = candles[0]

        response = HttpResponse(content_type='text/csv')
        response['Content-Disposition'] = f'attachment; filename="{candle_example.instrument.code}_{candle_example.timeframe}.csv"'

        writer = csv.writer(response, delimiter=';')
        writer.writerow(['Date', 'Open', 'High', 'Low', 'Close'])

        for candle in candles:
            writer.writerow([
                candle.datetime.strftime('%Y-%m-%d %H:%M:%S'),
                candle.open_price,
                candle.high_price,
                candle.low_price,
                candle.close_price,
            ])

        return response

    @action(detail=False, methods=['get'])
    def current(self, request):
        symbol = self._params['symbol']
        timeframe = self._params['timeframe']

        live_candle = get_live_candle(symbol, timeframe)
        if live_candle is None:
            return Response({"detail": "Нет данных"}, status=status.HTTP_404_NOT_FOUND)

        return Response({
            'open': live_candle.open,
            'high': live_candle.high,
            'low': live_candle.low,
            'close': live_candle.close,
            'time': int(live_candle.datetime.timestamp()),
        })


class InstrumentView(ReadOnlyModelViewSet):
    serializer_class = InstrumentSerializer
    lookup_field = 'code'
    lookup_url_kwarg = 'code'
    filter_backends = [DjangoFilterBackend, filters.SearchFilter, filters.OrderingFilter]
    search_fields = ['code']
    ordering = ['code']

    queryset = Instrument.objects.filter(is_active=True)

    @action(detail=False, methods=['get'])
    def summary(self, request):

        cache_key = 'instruments_summary'
        summary_cache_ttl = 300
        item_cache_ttl = 60 * 60 * 24

        cached_data = cache.get(cache_key)
        if cached_data is not None:
            logger.debug(f"ВЗЯЛИ ИЗ КЭША: {cache_key}")
            return Response(cached_data)

        data_list = []
        for instrument in Instrument.objects.filter(is_active=True):
            item_cache_key = f'instruments_summary:{instrument.code}'
            data = None

            try:
                service = DataServiceFactory.get_summary_service(instrument)
                data = service.get_summary(instrument)
            except ValueError as e:
                logger.error(f"Нет источника сводки для {instrument.code}: {e}")
            except Exception as e:
                logger.error(f"Ошибка получения сводки для {instrument.code}: {e}")

            if data:
                cache.set(item_cache_key, data, timeout=item_cache_ttl)
                data_list.append(data)
                continue

            last_good = cache.get(item_cache_key)
            if last_good:
                logger.warning(f"Сводка для {instrument.code} недоступна, использую последнее значение")
                data_list.append(last_good)

        if data_list:
            cache.set(cache_key, data_list, timeout=summary_cache_ttl)

        return Response(data_list)


class IndicatorView(DateParseMixin, APIView):
    # вспомогательные методы
    def _parse_indicator_params(self, spec, qp):
        parsed = {}
        errors = {}
        for name, rule in spec['params'].items():
            raw = qp.get(name)
            if raw is None:
                parsed[name] = rule['default']
                continue
            try:
                value = int(raw)
            except (ValueError, TypeError):
                errors[name] = 'Должно быть числом'
                continue
            if value < rule['min'] or value > rule['max']:
                errors[name] = f"Допустимо от {rule['min']} до {rule['max']}"
                continue
            parsed[name] = value
        if errors:
            raise ValidationError(errors)
        return parsed

    @cached_property
    def _params(self):
        qp = self.request.query_params

        errors = {}
        if not qp.get('symbol'):
            errors['symbol'] = ['Обязательный параметр']
        if not qp.get('timeframe'):
            errors['timeframe'] = ['Обязательный параметр']
        if not qp.get('type'):
            errors['type'] = ['Обязательный параметр']
        elif qp.get('type') not in INDICATOR_SPECS:
            errors['type'] = [f"Индикатор '{qp.get('type')}' не поддерживается"]

        if errors:
            raise ValidationError(errors)

        return {
            'indicator_type': qp.get('type'),
            'symbol': qp['symbol'],
            'timeframe': qp['timeframe'],
            'from_dt': self._parse_date_param(qp.get('from'), 'from'),
            'to_dt': self._parse_date_param(qp.get('to'), 'to'),
            'internal_params': self._parse_indicator_params(spec=INDICATOR_SPECS.get(qp.get('type')), qp=qp),
        }

    def _indicators_cache_key(self, params, live_candle):
        from_ts = int(params['from_dt'].timestamp()) if params['from_dt'] else '-'
        to_ts = int(params['to_dt'].timestamp()) if params['to_dt'] else '-'
        params_part = ':'.join(f'{k}={v}' for k, v in sorted(params['internal_params'].items()))
        live_part = f"live={int(live_candle.datetime.timestamp())}:{live_candle.close}" if live_candle else "live=-"
        raw = f"indicators:v2:{params['indicator_type']}:{params['symbol']}:{params['timeframe']}:{from_ts}:{to_ts}:{params_part}:{live_part}"
        return 'indicators:' + hashlib.md5(raw.encode()).hexdigest()

    def get(self, request):
        params = self._params
        live_candle = get_live_candle(params['symbol'], params['timeframe'])
        cache_key = self._indicators_cache_key(params, live_candle)

        cached_data = cache.get(cache_key)
        if cached_data is not None:
            logger.debug(f"ВЗЯЛИ ИЗ КЭША: {cache_key}")
            return Response(cached_data)

        indicators_data = self._get_indicators_data(params, live_candle)

        cache.set(cache_key, indicators_data, timeout=240)

        return Response(indicators_data)


    def _get_indicators_data(self, params, live_candle):
        spec = INDICATOR_SPECS[params['indicator_type']]
        inner_params = params['internal_params']
        symbol = params['symbol']
        timeframe = params['timeframe']
        from_dt = params['from_dt']
        to_dt = params['to_dt'] or datetime.now(UTC)


        if from_dt is None:
            #Если from не передан, берем данные за последние 30 дней
            from_dt = to_dt - relativedelta(days=30)

        main_candles = list(Candle.objects.filter(
            instrument__code=symbol,
            timeframe=timeframe,
            datetime__lte=to_dt,
            datetime__gte=from_dt
            ).order_by('datetime'))

        if live_candle and from_dt <= live_candle.datetime <= to_dt:
            if not main_candles or live_candle.datetime > main_candles[-1].datetime:
                main_candles.append(SimpleNamespace(
                    datetime=live_candle.datetime,
                    close_price=live_candle.close,
                ))
            elif live_candle.datetime == main_candles[-1].datetime and timeframe in ('1h', '4h'):
                main_candles[-1] = SimpleNamespace(
                    datetime=live_candle.datetime,
                    close_price=live_candle.close,
                )

        count_main_candles = len(main_candles)

        warmup = spec['warmup'](inner_params)

        warmup_candles = list(Candle.objects.filter(
            instrument__code=symbol,
            timeframe=timeframe,
            datetime__lt=from_dt,
        ).order_by('-datetime')[:warmup])
        warmup_candles.reverse()

        all_candles = warmup_candles + main_candles

        close_prices = [float(candle.close_price) for candle in all_candles]

        values = spec['func'](close_prices, **inner_params)

        main_series = {}
        for line in spec['lines']:
            line_values = list(values[line])
            main_series[line] = line_values[-count_main_candles:] if count_main_candles else []

        points = []
        for i, candle in enumerate(main_candles):
            point = {'time': int(candle.datetime.timestamp())}

            has_value = False
            for line in spec['lines']:
                value = main_series[line][i]

                if value is None or (isinstance(value, float) and math.isnan(value)):
                    point[line] = None
                else:
                    point[line] = round(float(value), 6)
                    has_value = True

            if has_value:
                points.append(point)

        return {
            'indicator': params['indicator_type'],
            'params': inner_params,
            'lines': spec['lines'],
            'points': points,
        }


class EconomicEventView(ReadOnlyModelViewSet):
    serializer_class = EconomicEventSerializer
    pagination_class = None

    def get_queryset(self):
        now = timezone.now()
        future_events_date = now + relativedelta(days=7)

        queryset = EconomicEvent.objects.filter(
            time__gte=now,
            time__lte=future_events_date
        ).order_by('time')

        return queryset

    @action(detail=False, methods=['get'])
    def currencies(self, request):
        currencies = EconomicEvent.objects.values_list('currency', flat=True).order_by().distinct()
        return Response(list(currencies))