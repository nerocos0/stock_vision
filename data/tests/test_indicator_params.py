import warnings
from unittest import mock
from decimal import Decimal
from datetime import datetime, timezone, timedelta

from django.core.cache import cache
from django.core.cache.backends.base import CacheKeyWarning
from rest_framework import status
from rest_framework.test import APITestCase

from data.models import Candle, Instrument


class IndicatorParamsTests(APITestCase):
    url = '/api/indicators/'

    def setUp(self):
        cache.clear()

        self.instrument = Instrument.objects.create(
            code='EURUSD', name='Euro / USD', instrument_type='forex'
        )
        self.dt = datetime.now(timezone.utc)

        for i in range(40):
            Candle.objects.create(
                instrument=self.instrument,
                timeframe='1h',
                datetime=self.dt - timedelta(hours=i),
                open_price=Decimal('1.1000'),
                high_price=Decimal('1.1100'),
                low_price=Decimal('1.0900'),
                close_price=Decimal('1.1050'),
            )

    def _params(self, **overrides):
        params = {'symbol': 'EURUSD', 'timeframe': '1h', 'type': 'rsi'}
        params.update(overrides)
        return params

    # period
    def test_period_not_a_number_returns_400(self):
        response = self.client.get(self.url, self._params(period='abc'))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'period' in response.data

    def test_period_zero_returns_400(self):
        response = self.client.get(self.url, self._params(period=0))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'period' in response.data

    def test_period_negative_returns_400(self):
        response = self.client.get(self.url, self._params(period=-5))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'period' in response.data

    def test_empty_period_returns_400(self):
        response = self.client.get(self.url, self._params(period=''))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'period' in response.data

    def test_period_above_max_returns_400(self):
        with mock.patch('data.views.MAX_INDICATOR_PERIOD', 20):
            response = self.client.get(self.url, self._params(period=21))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'period' in response.data

    def test_period_equal_to_max_is_allowed(self):
        with mock.patch('data.views.MAX_INDICATOR_PERIOD', 20):
            response = self.client.get(self.url, self._params(period=20))

        assert response.status_code == status.HTTP_200_OK

    def test_period_defaults_to_14(self):
        explicit = self.client.get(self.url, self._params(period=14))
        cache.clear()
        implicit = self.client.get(self.url, self._params())

        assert explicit.status_code == status.HTTP_200_OK
        assert implicit.data == explicit.data

    # type
    def test_missing_type_returns_400(self):
        response = self.client.get(self.url, {'symbol': 'EURUSD', 'timeframe': '1h'})

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data['type'] == ['Обязательный параметр']

    def test_unknown_type_returns_400(self):
        response = self.client.get(self.url, self._params(type='bollinger'))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'bollinger' in response.data['type'][0]

    # symbol и timeframe
    def test_missing_symbol_returns_400(self):
        response = self.client.get(self.url, {'timeframe': '1h', 'type': 'rsi'})

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data['symbol'] == ['Обязательный параметр']

    def test_missing_timeframe_returns_400(self):
        response = self.client.get(self.url, {'symbol': 'EURUSD', 'type': 'rsi'})

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data['timeframe'] == ['Обязательный параметр']

    # даты
    def test_no_dates_uses_last_30_days(self):
        response = self.client.get(self.url, self._params())

        assert response.status_code == status.HTTP_200_OK
        assert len(response.data) > 0

    def test_invalid_from_date_returns_400(self):
        response = self.client.get(self.url, self._params(**{'from': 'garbage'}))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'from' in response.data

    # macd
    def test_macd_accepts_zero_period(self):
        response = self.client.get(self.url, self._params(type='macd', period=0))

        assert response.status_code == status.HTTP_200_OK
        assert len(response.data) > 0

    def test_macd_ignores_period(self):
        zero = self.client.get(self.url, self._params(type='macd', period=0))
        other = self.client.get(self.url, self._params(type='macd', period=50))

        assert zero.status_code == status.HTTP_200_OK
        assert other.data == zero.data

    # кэш
    def test_cache_key_produces_no_warning(self):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            self.client.get(self.url, self._params())

        cache_warnings = [w for w in caught if issubclass(w.category, CacheKeyWarning)]
        assert cache_warnings == []
