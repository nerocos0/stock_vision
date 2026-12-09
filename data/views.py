import os
import csv
import math
import json
import redis
import logging
from django.core.cache import cache
from rest_framework import status
from rest_framework.viewsets import ReadOnlyModelViewSet
from rest_framework.views import APIView
from rest_framework.decorators import action
from rest_framework.response import Response
from django.http import HttpResponse
from django_filters.rest_framework import DjangoFilterBackend
from rest_framework import filters
from datetime import datetime, UTC
from django.utils import timezone
from calendar import timegm
from django.utils.dateparse import parse_datetime, parse_date
from dateutil.relativedelta import relativedelta

from data.models import Candle, Instrument, EconomicEvent
from data.serializers import CandleSerializer, InstrumentSerializer, EconomicEventSerializer
from data.services.indicators import calculate_rsi, calculate_ema, calculate_sma, calculate_macd
from data.services.factory import DataServiceFactory


INDICATORS_MAP = {
    'rsi': calculate_rsi,
    'ema': calculate_ema,
    'sma': calculate_sma,
    'macd': calculate_macd,
}


logger = logging.getLogger(__name__)

redis_client = redis.Redis(host=os.getenv('REDIS_HOST', 'localhost'), port=6379, db=0)


class DateParseMixin:
    def _parse_date_param(self, date_str):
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
        return None   


class CandleView(DateParseMixin, ReadOnlyModelViewSet):
    serializer_class = CandleSerializer
    pagination_class = None

    def get_queryset(self):
        queryset = Candle.objects.all().order_by('datetime')
        symbol = self.request.query_params.get('symbol')
        timeframe = self.request.query_params.get('timeframe')
        from_str = self.request.query_params.get('from')
        to_str = self.request.query_params.get('to')
        limit = int(self.request.query_params.get('limit', 0))        

        if symbol:
            queryset = queryset.filter(instrument__code=symbol)
        if timeframe:
            queryset = queryset.filter(timeframe=timeframe)

        if from_str and timeframe:
            from_dt = self._parse_date_param(from_str)
            if from_dt:
                queryset = queryset.filter(datetime__gte=from_dt)

        if to_str and timeframe:
            to_dt = self._parse_date_param(to_str)
            if to_dt:
                queryset = queryset.filter(datetime__lte=to_dt) 

        if limit > 0:
            queryset = list(queryset.order_by('-datetime')[:limit])[::-1]
            
        return queryset

    def list(self, request, *args, **kwargs):
        symbol = self.request.query_params.get('symbol')
        timeframe = self.request.query_params.get('timeframe')
        from_str = self.request.query_params.get('from')
        to_str = self.request.query_params.get('to')
        limit = int(self.request.query_params.get('limit', 0))
        
        cache_key = f'candles:{symbol}:{timeframe}:{from_str}:{to_str}:{limit}'

        cached_data = cache.get(cache_key)
        if cached_data is not None:
            logger.debug(f"ВЗЯЛИ ИЗ КЭША: {cache_key}")
            return Response(cached_data)

        serialized_data = super().list(request, *args, **kwargs)

        cache.set(cache_key, serialized_data.data, timeout=240)

        return serialized_data

    @action(detail=False, methods=['get'])
    def export(self, request):
        queryset = self.get_queryset()
        if not queryset.exists():
            return Response({"error": "Нет данных для экспорта"}, status=404)
        
        candle_example = queryset.first()

        response = HttpResponse(content_type='text/csv')
        response['Content-Disposition'] = f'attachment; filename="{candle_example.instrument.code}_{candle_example.timeframe}.csv"'

        writer = csv.writer(response, delimiter=';')
        writer.writerow(['Date', 'Open', 'High', 'Low', 'Close'])

        for candle in queryset:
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
        symbol = request.query_params.get('symbol')
        timeframe = request.query_params.get('timeframe')

        if not symbol or not timeframe:
            return Response({"detail": "Нужны symbol и timeframe"}, status=status.HTTP_400_BAD_REQUEST)

        raw = redis_client.get(f"candle:{symbol}:{timeframe}")
        if raw is None:
            return Response({"detail": "Нет данных"}, status=status.HTTP_404_NOT_FOUND)

        candle = json.loads(raw)
        dt = datetime.strptime(candle["time"], "%Y-%m-%d %H:%M:%S")
        candle["time"] = timegm(dt.timetuple())
        return Response(candle)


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
    def get(self, request):
        indicator_type = self.request.query_params.get('type')
        symbol = self.request.query_params.get('symbol')
        timeframe = self.request.query_params.get('timeframe')
        from_str = self.request.query_params.get('from')
        to_str = self.request.query_params.get('to')
        period = int(self.request.query_params.get('period', 14))

        cache_key = f'indicators:{symbol}:{timeframe}:{indicator_type}:{period}:{from_str}:{to_str}'

        cached_data = cache.get(cache_key)
        if cached_data is not None:
            logger.debug(f"ВЗЯЛИ ИЗ КЭША: {cache_key}")
            return Response(cached_data)

        indicators_data = self._get_indicators_data(indicator_type, symbol, timeframe, from_str, to_str, period)

        if isinstance(indicators_data, dict) and 'error' in indicators_data:
            return Response(indicators_data, status=400)        

        cache.set(cache_key, indicators_data, timeout=240)

        return Response(indicators_data)        


    def _get_indicators_data(self, indicator_type, symbol, timeframe, from_str, to_str, period):
        calculate_func = INDICATORS_MAP.get(indicator_type)
        if not calculate_func:
            return {"error": f"Индикатор '{indicator_type}' не поддерживается"}

        to_dt = self._parse_date_param(to_str) or datetime.now(UTC)
        from_dt = self._parse_date_param(from_str)
        if from_dt is None:
            #Если from не передан, берем данные за последние 30 дней
            from_dt = to_dt - relativedelta(days=30)

        main_candles = list(Candle.objects.filter(
            instrument__code=symbol,
            timeframe=timeframe,
            datetime__lte=to_dt,
            datetime__gte=from_dt
            ).order_by('datetime'))

        count_main_candles = len(main_candles)

        warmup = period * 4

        warmup_candles = list(Candle.objects.filter(
            instrument__code=symbol,
            timeframe=timeframe,
            datetime__lt=from_dt,
        ).order_by('-datetime')[:warmup])
        warmup_candles.reverse()

        all_candles = warmup_candles + main_candles

        close_prices = [float(candle.close_price) for candle in all_candles]

        values = list(calculate_func(close_prices, period))
        main_values = values[-count_main_candles:]

        result = []
        for i in range(count_main_candles):
            candle = main_candles[i]
            value = main_values[i]

            if value is None or (isinstance(value, float) and math.isnan(value)):
                continue

            timestamp = int(candle.datetime.timestamp())

            result.append({
                'time': timestamp,
                'value': round(value, 6),
            })

        return result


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