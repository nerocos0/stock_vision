import math
from django.test import TestCase

from ..services.indicators import (
    INDICATOR_SPECS,
    calculate_bollinger,
    calculate_ema,
    calculate_macd,
    calculate_rsi,
    calculate_sma,
)


class IndicatorsLogicTests(TestCase):

    def setUp(self):
        self.prices = [1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9]

    def test_sma_calculation(self):
        sma = calculate_sma(self.prices, period=3)['sma']

        self.assertTrue(math.isnan(sma.iloc[0]))
        self.assertTrue(math.isnan(sma.iloc[1]))

        self.assertAlmostEqual(float(sma.iloc[2]), 1.1, places=4)

    def test_ema_calculation(self):
        ema = calculate_ema(self.prices, period=3)['ema']
        self.assertIsNotNone(ema.iloc[0])
        self.assertEqual(len(ema), len(self.prices))

    def test_rsi_calculation(self):
        rsi = calculate_rsi(self.prices, period=3)['rsi']

        self.assertFalse(rsi.isna().any(), "RSI не должен содержать NaN!")

        for val in rsi:
            if val is not None:
                self.assertTrue(0 <= val <= 100)

    def test_bollinger_calculation(self):
        result = calculate_bollinger([1.0, 2.0, 3.0, 4.0], period=3, multiplier=2)

        self.assertEqual(set(result.keys()), {'upper', 'middle', 'lower'})
        self.assertTrue(math.isnan(result['middle'].iloc[0]))
        self.assertTrue(math.isnan(result['upper'].iloc[1]))

        std = math.sqrt(2 / 3)
        self.assertAlmostEqual(float(result['middle'].iloc[2]), 2.0, places=6)
        self.assertAlmostEqual(float(result['upper'].iloc[2]), 2.0 + 2 * std, places=6)
        self.assertAlmostEqual(float(result['lower'].iloc[2]), 2.0 - 2 * std, places=6)

        collapsed = calculate_bollinger([1.0, 2.0, 3.0], period=3, multiplier=0)
        self.assertAlmostEqual(float(collapsed['upper'].iloc[2]), 2.0, places=6)
        self.assertAlmostEqual(float(collapsed['lower'].iloc[2]), 2.0, places=6)

    def test_macd_calculation(self):
        result = calculate_macd(self.prices, fast=2, slow=4, signal=2)

        self.assertEqual(set(result.keys()), {'macd', 'signal', 'histogram'})
        self.assertEqual(len(result['macd']), len(self.prices))
        self.assertEqual(len(result['signal']), len(self.prices))
        self.assertEqual(len(result['histogram']), len(self.prices))
        self.assertTrue((result['histogram'] == result['macd'] - result['signal']).all())

    def test_calc_result_keys_match_spec_lines(self):
        results = {
            'rsi': calculate_rsi(self.prices, period=3),
            'ema': calculate_ema(self.prices, period=3),
            'sma': calculate_sma(self.prices, period=3),
            'bollinger': calculate_bollinger(self.prices, period=3),
            'macd': calculate_macd(self.prices),
        }

        for indicator_type, spec in INDICATOR_SPECS.items():
            self.assertEqual(list(results[indicator_type].keys()), spec['lines'])
