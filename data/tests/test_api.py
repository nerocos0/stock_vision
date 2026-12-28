from decimal import Decimal
from unittest.mock import patch
from types import SimpleNamespace
from datetime import datetime, timezone, timedelta

import redis
from django.core.cache import cache
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APITestCase

from ..models import Candle, Instrument
from ..views import IndicatorView, get_live_candle


class APITests(APITestCase):
    """Тестируем эндпоинты"""

    def setUp(self):
        cache.clear()

        self.instrument = Instrument.objects.create(
            code="EURUSD", name="Euro / USD", instrument_type="forex"
        )

        self.dt = datetime.now(timezone.utc)

        for i in range(5):
            Candle.objects.create(
                instrument=self.instrument,
                timeframe="1h",
                datetime=self.dt - timedelta(hours=i),
                open_price=Decimal("1.1000"),
                high_price=Decimal("1.1100"),
                low_price=Decimal("1.0900"),
                close_price=Decimal("1.1050")
            )

        for i in range(20):
            Candle.objects.create(
                instrument=self.instrument,
                timeframe="1h",
                datetime=self.dt - timedelta(days=2, hours=i),
                open_price=Decimal("1.1000"),
                high_price=Decimal("1.1100"),
                low_price=Decimal("1.0900"),
                close_price=Decimal("1.1050")
            )

    def test_instruments_list(self):
        """GET /api/instruments/ - должен вернуть список"""
        url = reverse('data:instruments-list')
        response = self.client.get(url)
        
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(len(response.data['results']), 1)
        self.assertEqual(response.data['results'][0]['code'], "EURUSD")

    def test_candles_list_with_filter(self):
        """GET /api/candles/ - проверяем фильтрацию по символу и ТФ"""
        url = reverse('data:candles-list')

        response = self.client.get(url, {'symbol': 'EURUSD', 'timeframe': '1h'})
        
        self.assertEqual(response.status_code, status.HTTP_200_OK)

        data = response.data

        self.assertEqual(len(data), 25)

    def test_indicators_endpoint(self):
        """GET /api/indicators/ - проверяем расчет RSI через API"""
        url = '/api/indicators/'

        params = {
            'symbol': 'EURUSD',
            'timeframe': '1h',
            'type': 'rsi',
            'period': 3,
            'from': (self.dt - timedelta(hours=5)).strftime('%Y-%m-%d %H:%M:%S'),
            'to': self.dt.strftime('%Y-%m-%d %H:%M:%S')
        }
        
        response = self.client.get(url, params)
        
        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data['indicator'], 'rsi')
        self.assertEqual(response.data['params'], {'period': 3})
        self.assertEqual(response.data['lines'], ['rsi'])

        points = response.data['points']
        self.assertTrue(len(points) > 0, "IndicatorView вернул пустой список")

        first_item = points[0]
        self.assertIn('time', first_item)
        self.assertIn('rsi', first_item)

        self.assertTrue(0 <= first_item['rsi'] <= 100)


class LiveCandleTests(APITestCase):
    def setUp(self):
        cache.clear()
        self.raw_candle = (
            '{"open": 1.1, "high": 1.2, "low": 1.0, "close": 1.15, '
            '"time": "2026-12-16 12:00:00"}'
        ).encode()
        self.dt = datetime(2026, 12, 16, 12, 0, tzinfo=timezone.utc)

    @patch('data.views.redis_client.get', return_value=None)
    def test_current_returns_404_without_live_candle(self, mock_get):
        response = self.client.get(
            '/api/candles/current/',
            {'symbol': 'EURUSD', 'timeframe': '1h'},
        )

        self.assertEqual(response.status_code, status.HTTP_404_NOT_FOUND)

    @patch('data.views.redis_client.get')
    def test_current_returns_live_candle_in_old_format(self, mock_get):
        mock_get.return_value = self.raw_candle

        response = self.client.get(
            '/api/candles/current/',
            {'symbol': 'EURUSD', 'timeframe': '1h'},
        )

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data, {
            'open': 1.1,
            'high': 1.2,
            'low': 1.0,
            'close': 1.15,
            'time': int(self.dt.timestamp()),
        })

    @patch('data.views.redis_client.get', side_effect=redis.ConnectionError('redis down'))
    def test_get_live_candle_returns_none_when_redis_unavailable(self, mock_get):
        self.assertIsNone(get_live_candle('EURUSD', '1h'))

    @patch('data.views.redis_client.get', return_value=b'not json')
    def test_get_live_candle_returns_none_for_bad_json(self, mock_get):
        self.assertIsNone(get_live_candle('EURUSD', '1h'))


class IndicatorLiveCandleTests(APITestCase):
    def setUp(self):
        cache.clear()
        self.instrument = Instrument.objects.create(
            code='EURUSD', name='Euro / USD', instrument_type='FOREX'
        )
        self.base = datetime(2026, 12, 16, 12, 0, tzinfo=timezone.utc)
        self._create_candles('1h', timedelta(hours=1))

    def _create_candles(self, timeframe, step):
        for i in range(30):
            price = Decimal('1.1000') + Decimal('0.0001') * i
            Candle.objects.create(
                instrument=self.instrument,
                timeframe=timeframe,
                datetime=self.base - step * (29 - i),
                open_price=price,
                high_price=price + Decimal('0.0005'),
                low_price=price - Decimal('0.0005'),
                close_price=price,
            )

    def _request_indicator(self, from_dt, to_dt, timeframe='1h', indicator_type='rsi', period=3):
        return self.client.get('/api/indicators/', {
            'symbol': 'EURUSD',
            'timeframe': timeframe,
            'type': indicator_type,
            'period': period,
            'from': from_dt.strftime('%Y-%m-%d %H:%M:%S'),
            'to': to_dt.strftime('%Y-%m-%d %H:%M:%S'),
        })

    @patch('data.views.get_live_candle')
    def test_adds_newer_live_candle(self, mock_get_live_candle):
        live_dt = self.base + timedelta(hours=1)
        mock_get_live_candle.return_value = SimpleNamespace(
            datetime=live_dt,
            open=1.10,
            high=1.12,
            low=1.09,
            close=1.11,
        )

        response = self._request_indicator(
            self.base - timedelta(hours=4),
            live_dt + timedelta(hours=1),
        )

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data['points'][-1]['time'], int(live_dt.timestamp()))

    def test_ignores_live_candle_with_same_time(self):
        for timeframe, step in (
            ('5min', timedelta(minutes=5)),
            ('1day', timedelta(days=1)),
        ):
            with self.subTest(timeframe=timeframe):
                cache.clear()
                self._create_candles(timeframe, step)
                from_dt = self.base - step * 4
                to_dt = self.base

                with patch('data.views.get_live_candle', return_value=None):
                    db_response = self._request_indicator(from_dt, to_dt, timeframe=timeframe)

                live_candle = SimpleNamespace(
                    datetime=self.base,
                    open=1.10,
                    high=9.99,
                    low=1.09,
                    close=9.99,
                )
                with patch('data.views.get_live_candle', return_value=live_candle):
                    live_response = self._request_indicator(from_dt, to_dt, timeframe=timeframe)

                self.assertEqual(live_response.data, db_response.data)

    def test_replaces_close_for_live_candle_with_same_time(self):
        for timeframe, step in (
            ('1h', timedelta(hours=1)),
            ('4h', timedelta(hours=4)),
        ):
            with self.subTest(timeframe=timeframe):
                cache.clear()
                if timeframe == '4h':
                    self._create_candles(timeframe, step)
                from_dt = self.base - step * 4
                to_dt = self.base

                with patch('data.views.get_live_candle', return_value=None):
                    db_response = self._request_indicator(
                        from_dt, to_dt, timeframe=timeframe, indicator_type='sma',
                    )

                live_candle = SimpleNamespace(
                    datetime=self.base,
                    open=1.10,
                    high=9.99,
                    low=1.09,
                    close=9.99,
                )
                with patch('data.views.get_live_candle', return_value=live_candle):
                    live_response = self._request_indicator(
                        from_dt, to_dt, timeframe=timeframe, indicator_type='sma',
                    )

                db_points = db_response.data['points']
                live_points = live_response.data['points']
                self.assertEqual(len(live_points), len(db_points))
                self.assertEqual(live_points[-1]['time'], int(self.base.timestamp()))
                self.assertNotEqual(live_points[-1]['sma'], db_points[-1]['sma'])

    @patch('data.views.get_live_candle')
    def test_ignores_live_candle_outside_requested_range(self, mock_get_live_candle):
        live_dt = self.base + timedelta(hours=1)
        mock_get_live_candle.return_value = SimpleNamespace(
            datetime=live_dt,
            open=1.10,
            high=1.12,
            low=1.09,
            close=1.11,
        )

        response = self._request_indicator(
            self.base - timedelta(hours=4),
            self.base,
        )

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response.data['points'][-1]['time'], int(self.base.timestamp()))

    @patch('data.views.redis_client.get', side_effect=redis.ConnectionError('redis down'))
    def test_falls_back_to_db_when_redis_unavailable(self, mock_get):
        response = self._request_indicator(
            self.base - timedelta(hours=4),
            self.base,
        )

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertTrue(response.data['points'])
        self.assertEqual(response.data['points'][-1]['time'], int(self.base.timestamp()))

    def test_cache_key_depends_on_live_candle(self):
        params = {
            'indicator_type': 'rsi',
            'symbol': 'EURUSD',
            'timeframe': '1h',
            'from_dt': self.base - timedelta(hours=4),
            'to_dt': self.base,
            'internal_params': {'period': 14},
        }
        view = IndicatorView()
        live = SimpleNamespace(datetime=self.base, close=1.1)

        key_without_live = view._indicators_cache_key(params, None)
        key_first = view._indicators_cache_key(params, live)
        key_changed_close = view._indicators_cache_key(
            params, SimpleNamespace(datetime=self.base, close=1.2)
        )
        key_changed_time = view._indicators_cache_key(
            params, SimpleNamespace(datetime=self.base + timedelta(hours=1), close=1.1)
        )

        self.assertNotEqual(key_without_live, key_first)
        self.assertNotEqual(key_first, key_changed_close)
        self.assertNotEqual(key_first, key_changed_time)