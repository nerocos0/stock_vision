from decimal import Decimal
from unittest.mock import MagicMock, patch
from datetime import UTC, datetime, timedelta

from django.test import TestCase

from data.models import Candle, Instrument
from data.tasks import update_realtime_5m_candles, update_realtime_other_candles


class UpdateRealtime5mCandlesTests(TestCase):
    def setUp(self):
        self.instrument = Instrument.objects.create(
            code='EURUSD',
            name='EUR / USD',
            instrument_type='FOREX',
            twelvedata_symbol='EUR/USD',
            biquote_symbol='EURUSD',
        )

    @patch('data.tasks.DataServiceFactory.get_history_service')
    @patch('data.tasks.timezone.now')
    def test_keeps_existing_candle_and_adds_missing_closed(self, mock_now, mock_get_service):
        mock_now.return_value = datetime(2026, 12, 16, 12, 12, tzinfo=UTC)
        Candle.objects.create(
            instrument=self.instrument,
            timeframe='5min',
            datetime=datetime(2026, 12, 16, 12, 0, tzinfo=UTC),
            open_price=Decimal('1.1000'),
            high_price=Decimal('1.1010'),
            low_price=Decimal('1.0990'),
            close_price=Decimal('1.1005'),
        )
        mock_service = MagicMock()
        mock_service.get_history.return_value = [
            {'datetime': '2026-12-16 12:00:00', 'open': '2.0', 'high': '2.1', 'low': '1.9', 'close': '2.05'},
            {'datetime': '2026-12-16 12:05:00', 'open': '1.2', 'high': '1.3', 'low': '1.1', 'close': '1.25'},
        ]
        mock_get_service.return_value = mock_service

        update_realtime_5m_candles(self.instrument.code)

        loaded = Candle.objects.get(
            instrument=self.instrument,
            timeframe='5min',
            datetime=datetime(2026, 12, 16, 12, 0, tzinfo=UTC),
        )
        self.assertEqual(loaded.close_price, Decimal('1.1005'))
        added = Candle.objects.get(
            instrument=self.instrument,
            timeframe='5min',
            datetime=datetime(2026, 12, 16, 12, 5, tzinfo=UTC),
        )
        self.assertEqual(added.close_price, Decimal('1.2500000000'))

    @patch('data.tasks.DataServiceFactory.get_history_service')
    @patch('data.tasks.timezone.now')
    def test_skips_open_bucket(self, mock_now, mock_get_service):
        mock_now.return_value = datetime(2026, 12, 16, 12, 7, tzinfo=UTC)
        mock_service = MagicMock()
        mock_service.get_history.return_value = [
            {'datetime': '2026-12-16 12:05:00', 'open': '1.2', 'high': '1.3', 'low': '1.1', 'close': '1.25'},
        ]
        mock_get_service.return_value = mock_service

        update_realtime_5m_candles(self.instrument.code)

        self.assertFalse(
            Candle.objects.filter(
                instrument=self.instrument,
                timeframe='5min',
                datetime=datetime(2026, 12, 16, 12, 5, tzinfo=UTC),
            ).exists()
        )


class UpdateRealtimeOtherCandlesTests(TestCase):
    def setUp(self):
        self.instrument = Instrument.objects.create(
            code='EURUSD',
            name='EUR / USD',
            instrument_type='FOREX',
            twelvedata_symbol='EUR/USD',
            biquote_symbol='EURUSD',
        )

    def _create_5m_candles(self, start, count, base_price=Decimal('1.1000')):
        step = Decimal('0.0010')
        for i in range(count):
            price = base_price + step * i
            Candle.objects.create(
                instrument=self.instrument,
                timeframe='5min',
                datetime=start + timedelta(minutes=5 * i),
                open_price=price,
                high_price=price + Decimal('0.0005'),
                low_price=price - Decimal('0.0005'),
                close_price=price + Decimal('0.0002'),
            )

    @patch('data.tasks.timezone.now')
    def test_reaggregates_previous_hour(self, mock_now):
        mock_now.return_value = datetime(2026, 12, 16, 14, 5, tzinfo=UTC)
        self._create_5m_candles(datetime(2026, 12, 16, 13, 0, tzinfo=UTC), 12)

        update_realtime_other_candles(self.instrument)

        hour = Candle.objects.get(
            instrument=self.instrument,
            timeframe='1h',
            datetime=datetime(2026, 12, 16, 13, 0, tzinfo=UTC),
        )
        self.assertAlmostEqual(float(hour.open_price), 1.1000, places=6)
        self.assertAlmostEqual(float(hour.high_price), 1.1115, places=6)
        self.assertAlmostEqual(float(hour.low_price), 1.0995, places=6)
        self.assertAlmostEqual(float(hour.close_price), 1.1112, places=6)

    @patch('data.tasks.timezone.now')
    def test_updates_previous_hour_when_it_is_the_last_candle(self, mock_now):
        mock_now.return_value = datetime(2026, 12, 16, 14, 5, tzinfo=UTC)
        Candle.objects.create(
            instrument=self.instrument,
            timeframe='1h',
            datetime=datetime(2026, 12, 16, 13, 0, tzinfo=UTC),
            open_price=Decimal('1.1000'),
            high_price=Decimal('1.1050'),
            low_price=Decimal('1.0950'),
            close_price=Decimal('1.1000'),
        )
        self._create_5m_candles(datetime(2026, 12, 16, 13, 0, tzinfo=UTC), 12)

        update_realtime_other_candles(self.instrument)

        hour = Candle.objects.get(
            instrument=self.instrument,
            timeframe='1h',
            datetime=datetime(2026, 12, 16, 13, 0, tzinfo=UTC),
        )
        self.assertAlmostEqual(float(hour.close_price), 1.1112, places=6)

    @patch('data.tasks.timezone.now')
    def test_fills_gaps_back_to_last_candle(self, mock_now):
        mock_now.return_value = datetime(2026, 12, 16, 14, 5, tzinfo=UTC)
        Candle.objects.create(
            instrument=self.instrument,
            timeframe='1h',
            datetime=datetime(2026, 12, 16, 11, 0, tzinfo=UTC),
            open_price=Decimal('1.1000'),
            high_price=Decimal('1.1100'),
            low_price=Decimal('1.0900'),
            close_price=Decimal('1.1050'),
        )
        self._create_5m_candles(datetime(2026, 12, 16, 12, 0, tzinfo=UTC), 24)

        update_realtime_other_candles(self.instrument)

        hours = list(
            Candle.objects.filter(instrument=self.instrument, timeframe='1h')
            .order_by('datetime')
            .values_list('datetime', flat=True)
        )
        expected = [
            datetime(2026, 12, 16, hour, 0, tzinfo=UTC)
            for hour in (11, 12, 13)
        ]
        self.assertEqual(hours, expected)

        untouched = Candle.objects.get(
            instrument=self.instrument,
            timeframe='1h',
            datetime=datetime(2026, 12, 16, 11, 0, tzinfo=UTC),
        )
        self.assertEqual(untouched.close_price, Decimal('1.1050'))

    @patch('data.tasks.timezone.now')
    def test_reaggregates_previous_4h(self, mock_now):
        mock_now.return_value = datetime(2026, 12, 16, 16, 5, tzinfo=UTC)
        self._create_5m_candles(datetime(2026, 12, 16, 12, 0, tzinfo=UTC), 48)

        update_realtime_other_candles(self.instrument)

        block = Candle.objects.get(
            instrument=self.instrument,
            timeframe='4h',
            datetime=datetime(2026, 12, 16, 12, 0, tzinfo=UTC),
        )
        self.assertAlmostEqual(float(block.open_price), 1.1000, places=6)
        self.assertAlmostEqual(float(block.close_price), 1.1472, places=6)
