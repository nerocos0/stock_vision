from decimal import Decimal
from datetime import UTC, datetime
from unittest.mock import MagicMock, patch

from django.test import TestCase

from data.models import Candle, Instrument
from data.tasks import update_realtime_5m_candles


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
