import warnings
from unittest import mock
from decimal import Decimal
from datetime import datetime, timezone, timedelta

from django.core.cache import cache
from django.core.cache.backends.base import CacheKeyWarning
from rest_framework import status
from rest_framework.test import APITestCase

from data.models import Candle, Instrument
from data.services.indicators import INDICATOR_SPECS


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
        with mock.patch.dict(INDICATOR_SPECS['rsi']['params']['period'], {'max': 20}):
            response = self.client.get(self.url, self._params(period=21))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'period' in response.data

    def test_period_equal_to_max_is_allowed(self):
        with mock.patch.dict(INDICATOR_SPECS['rsi']['params']['period'], {'max': 20}):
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
        response = self.client.get(self.url, self._params(type='stochastic'))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'stochastic' in response.data['type'][0]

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
        assert len(response.data['points']) > 0

    def test_invalid_from_date_returns_400(self):
        response = self.client.get(self.url, self._params(**{'from': 'garbage'}))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'from' in response.data

    # macd
    def test_macd_accepts_zero_period(self):
        response = self.client.get(self.url, self._params(type='macd', period=0))

        assert response.status_code == status.HTTP_200_OK
        assert len(response.data['points']) > 0

    def test_macd_ignores_period(self):
        zero = self.client.get(self.url, self._params(type='macd', period=0))
        other = self.client.get(self.url, self._params(type='macd', period=50))

        assert zero.status_code == status.HTTP_200_OK
        assert other.data == zero.data

    def test_macd_accepts_custom_params(self):
        response = self.client.get(
            self.url, self._params(type='macd', fast=5, slow=10, signal=3)
        )

        assert response.status_code == status.HTTP_200_OK
        assert response.data['params'] == {'fast': 5, 'slow': 10, 'signal': 3}
        assert response.data['lines'] == ['macd', 'signal', 'histogram']
        assert len(response.data['points']) > 0

    def test_macd_param_not_a_number_returns_400(self):
        response = self.client.get(self.url, self._params(type='macd', fast='abc'))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'fast' in response.data

    def test_macd_param_out_of_range_returns_400(self):
        response = self.client.get(self.url, self._params(type='macd', signal=0))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'signal' in response.data

    # bollinger
    def test_bollinger_defaults(self):
        response = self.client.get(self.url, self._params(type='bollinger'))

        assert response.status_code == status.HTTP_200_OK
        assert response.data['params'] == {'period': 20, 'multiplier': 2}
        assert response.data['lines'] == ['upper', 'middle', 'lower']
        assert len(response.data['points']) > 0
        first = response.data['points'][0]
        assert set(first.keys()) == {'time', 'upper', 'middle', 'lower'}
        assert first['lower'] <= first['middle'] <= first['upper']

    def test_bollinger_custom_params(self):
        response = self.client.get(
            self.url, self._params(type='bollinger', period=10, multiplier=3)
        )

        assert response.status_code == status.HTTP_200_OK
        assert response.data['params'] == {'period': 10, 'multiplier': 3}
        assert len(response.data['points']) > 0

    def test_bollinger_zero_multiplier_collapses_bands(self):
        response = self.client.get(self.url, self._params(type='bollinger', multiplier=0))

        assert response.status_code == status.HTTP_200_OK
        assert response.data['params']['multiplier'] == 0
        for point in response.data['points']:
            assert point['upper'] == point['middle'] == point['lower']

    def test_bollinger_multiplier_above_max_returns_400(self):
        response = self.client.get(self.url, self._params(type='bollinger', multiplier=11))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'multiplier' in response.data

    def test_bollinger_invalid_period_returns_400(self):
        response = self.client.get(self.url, self._params(type='bollinger', period='abc'))

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'period' in response.data

    # warmup
    def test_warmup_for_each_indicator(self):
        warmups = {
            'rsi': (14, 98),
            'ema': (20, 80),
            'sma': (50, 49),
            'bollinger': (20, 19),
        }

        for indicator_type, (period, expected) in warmups.items():
            assert INDICATOR_SPECS[indicator_type]['warmup']({'period': period}) == expected

        assert INDICATOR_SPECS['rsi']['warmup']({'period': 5}) == 35
        assert INDICATOR_SPECS['sma']['warmup']({'period': 1}) == 0
        assert INDICATOR_SPECS['bollinger']['warmup']({'period': 1}) == 0

        macd_warmup = INDICATOR_SPECS['macd']['warmup']
        assert macd_warmup({'fast': 12, 'slow': 26, 'signal': 9}) == 140
        assert macd_warmup({'fast': 100, 'slow': 10, 'signal': 5}) == 420

    # формат ответа
    def test_response_envelope_for_rsi(self):
        response = self.client.get(self.url, self._params())

        assert response.status_code == status.HTTP_200_OK
        data = response.data
        assert set(data.keys()) == {'indicator', 'params', 'lines', 'points'}
        assert data['indicator'] == 'rsi'
        assert data['params'] == {'period': 14}
        assert data['lines'] == ['rsi']
        assert len(data['points']) > 0

        times = [point['time'] for point in data['points']]
        assert times == sorted(times)
        for point in data['points']:
            assert set(point.keys()) == {'time', 'rsi'}
            assert isinstance(point['time'], int)
            assert 0 <= point['rsi'] <= 100

    def test_explicit_period_is_echoed_in_params(self):
        response = self.client.get(self.url, self._params(period=5))

        assert response.status_code == status.HTTP_200_OK
        assert response.data['params'] == {'period': 5}

    def test_defaults_for_each_indicator(self):
        expected = {
            'rsi': ({'period': 14}, ['rsi']),
            'ema': ({'period': 20}, ['ema']),
            'sma': ({'period': 50}, ['sma']),
            'bollinger': ({'period': 20, 'multiplier': 2}, ['upper', 'middle', 'lower']),
            'macd': ({'fast': 12, 'slow': 26, 'signal': 9}, ['macd', 'signal', 'histogram']),
        }

        for indicator_type, (params, lines) in expected.items():
            response = self.client.get(self.url, self._params(type=indicator_type))

            assert response.status_code == status.HTTP_200_OK
            assert response.data['indicator'] == indicator_type
            assert response.data['params'] == params
            assert response.data['lines'] == lines

    def test_points_have_every_declared_line(self):
        for indicator_type, spec in INDICATOR_SPECS.items():
            params = self._params(type=indicator_type)
            if indicator_type != 'macd':
                params['period'] = 10

            response = self.client.get(self.url, params)

            assert response.status_code == status.HTTP_200_OK
            assert response.data['lines'] == spec['lines']
            assert len(response.data['points']) > 0
            for point in response.data['points']:
                assert set(point.keys()) == {'time', *spec['lines']}

    def test_points_without_values_are_omitted(self):
        response = self.client.get(self.url, self._params(type='sma'))

        assert response.status_code == status.HTTP_200_OK
        assert response.data['params'] == {'period': 50}
        assert response.data['points'] == []

    def test_partial_nulls_in_multi_line_point(self):
        def fake_macd(prices, **kwargs):
            n = len(prices)
            return {
                'macd': [None] + [1.23456789] * (n - 1),
                'signal': [None] * n,
                'histogram': [None] + [-0.5] * (n - 1),
            }

        with mock.patch.dict(INDICATOR_SPECS['macd'], {'func': fake_macd}):
            response = self.client.get(self.url, self._params(type='macd'))

        assert response.status_code == status.HTTP_200_OK
        points = response.data['points']
        assert len(points) == 39
        assert points[0]['signal'] is None
        assert points[0]['histogram'] == -0.5
        assert points[0]['macd'] == 1.234568

    def test_empty_range_returns_empty_points(self):
        response = self.client.get(self.url, self._params(**{
            'from': (self.dt - timedelta(days=20)).strftime('%Y-%m-%d %H:%M:%S'),
            'to': (self.dt - timedelta(days=10)).strftime('%Y-%m-%d %H:%M:%S'),
        }))

        assert response.status_code == status.HTTP_200_OK
        assert response.data['points'] == []

    def test_unknown_query_params_are_ignored(self):
        response = self.client.get(self.url, self._params(type='macd', period='abc', foo='bar'))

        assert response.status_code == status.HTTP_200_OK
        assert response.data['params'] == {'fast': 12, 'slow': 26, 'signal': 9}

    def test_cache_separates_different_periods(self):
        first = self.client.get(self.url, self._params(period=5))
        second = self.client.get(self.url, self._params(period=10))

        assert first.status_code == status.HTTP_200_OK
        assert second.status_code == status.HTTP_200_OK
        assert first.data['params'] != second.data['params']

    def test_cache_separates_macd_params(self):
        first = self.client.get(self.url, self._params(type='macd', fast=5))
        second = self.client.get(self.url, self._params(type='macd', fast=10))

        assert first.status_code == status.HTTP_200_OK
        assert second.status_code == status.HTTP_200_OK
        assert first.data['params'] != second.data['params']

    # кэш
    def test_cache_key_produces_no_warning(self):
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            self.client.get(self.url, self._params())

        cache_warnings = [w for w in caught if issubclass(w.category, CacheKeyWarning)]
        assert cache_warnings == []
