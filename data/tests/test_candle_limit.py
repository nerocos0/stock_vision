from datetime import datetime, timezone, timedelta
from decimal import Decimal
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APITestCase
from rest_framework import status
from data.models import Instrument, Candle


class CandleLimitTests(APITestCase):
    def setUp(self):
        cache.clear()

        self.user = get_user_model().objects.create_user(
            username='tester', password='pass12345'
        )

        self.instrument = Instrument.objects.create(
            code='EURUSD', name='Euro', instrument_type='FOREX'
        )
        now = datetime.now(timezone.utc)
        for i in range(500):
            Candle.objects.create(
                instrument=self.instrument, timeframe='1h',
                datetime=now - timedelta(hours=i),
                open_price=Decimal('1.1'), high_price=Decimal('1.2'),
                low_price=Decimal('1.0'), close_price=Decimal('1.15')
            )

    def test_limit_returns_last_n(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 10
        })
        assert response.status_code == status.HTTP_200_OK
        data = response.data
        assert len(data) == 10
        datetimes = [item['datetime'] for item in data]
        assert datetimes == sorted(datetimes)

    def test_limit_with_to_date(self):
        now = datetime.now(timezone.utc)
        to_date = (now - timedelta(hours=100)).strftime('%Y-%m-%d %H:%M:%S')
        to_dt = datetime.fromisoformat(to_date).replace(tzinfo=timezone.utc)

        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 10, 'to': to_date
        })
        assert response.status_code == status.HTTP_200_OK
        data = response.data
        assert len(data) == 10
        for item in data:
            assert datetime.fromisoformat(item['datetime']) <= to_dt

    def test_from_date_excludes_older_candles(self):
        now = datetime.now(timezone.utc)
        from_date = (now - timedelta(hours=100)).strftime('%Y-%m-%d %H:%M:%S')
        to_date = (now - timedelta(hours=50)).strftime('%Y-%m-%d %H:%M:%S')
        from_dt = datetime.fromisoformat(from_date).replace(tzinfo=timezone.utc)

        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h',
            'from': from_date, 'to': to_date, 'limit': 10,
        })
        assert response.status_code == status.HTTP_200_OK
        data = response.data
        assert len(data) == 10
        for item in data:
            assert datetime.fromisoformat(item['datetime']) >= from_dt

    def test_date_only_format_is_accepted(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'from': '2020-01-01'
        })

        assert response.status_code == status.HTTP_200_OK
        assert len(response.data) == 500

    def test_no_limit_returns_all(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h'
        })
        assert response.status_code == status.HTTP_200_OK
        data = response.data
        assert len(data) == 500

    def test_missing_symbol_and_timeframe_returns_400(self):
        response = self.client.get('/api/candles/')

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert set(response.data) == {'symbol', 'timeframe'}

    def test_invalid_limit_returns_400(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 'abc'
        })
        assert response.status_code == status.HTTP_400_BAD_REQUEST

    def test_negative_limit_returns_400(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': -1
        })
        assert response.status_code == status.HTTP_400_BAD_REQUEST

    def test_zero_limit_returns_400(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 0
        })

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert 'limit' in response.data

    def test_too_large_limit_returns_400(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 100000
        })
        assert response.status_code == status.HTTP_400_BAD_REQUEST

    def test_invalid_from_returns_400(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'from': 'not-a-date'
        })
        assert response.status_code == status.HTTP_400_BAD_REQUEST

    def test_invalid_to_returns_400(self):
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'to': 'not-a-date'
        })
        assert response.status_code == status.HTTP_400_BAD_REQUEST

    def test_export_requires_authentication(self):
        response = self.client.get('/api/candles/export/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 10
        })

        assert response.status_code == status.HTTP_401_UNAUTHORIZED

    def test_export_with_limit_returns_csv(self):
        self.client.force_authenticate(self.user)

        response = self.client.get('/api/candles/export/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 10
        })

        assert response.status_code == status.HTTP_200_OK
        lines = response.content.decode('utf-8').strip().splitlines()
        assert len(lines) == 11

    def test_export_without_data_returns_404(self):
        self.client.force_authenticate(self.user)

        response = self.client.get('/api/candles/export/', {
            'symbol': 'EURUSD', 'timeframe': '4h'
        })

        assert response.status_code == status.HTTP_404_NOT_FOUND

    def test_second_request_is_served_from_cache(self):
        params = {'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 10}
        first = self.client.get('/api/candles/', params)

        with CaptureQueriesContext(connection) as queries:
            second = self.client.get('/api/candles/', params)

        assert second.data == first.data
        assert len(queries) == 0

    def test_cache_key_separates_different_limits(self):
        self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 10
        })
        response = self.client.get('/api/candles/', {
            'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 20
        })

        assert response.status_code == status.HTTP_200_OK
        assert len(response.data) == 20

    def test_list_does_not_query_instrument_per_candle(self):
        with CaptureQueriesContext(connection) as queries:
            response = self.client.get('/api/candles/', {
                'symbol': 'EURUSD', 'timeframe': '1h', 'limit': 100
            })

        assert response.status_code == status.HTTP_200_OK
        assert len(queries) < 10
