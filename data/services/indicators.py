import pandas as pd
import numpy as np

"""Нужно понять, что period - это не количество свечей которые нужно закинуть в индикатор для подсчета,
   количество свечей, а точнее их список, мы закидываем в prices,
   а период это такое количесвто свечей, которое будет влиять на следующую свечу.
   Например, даны 100 свечей и период = 14 для RSI, это значит что каждая следующая свеча начиная с первой в списке будет зависеть от 14 предыдущих,
   то есть например чтобы посчитать значение RSI для 35 свечи, нужно просканировать предыдущие 14 свечей, то есть от 20 до 34, и на основе этого посчитать 35 свечу"""


def calculate_sma(prices, period=50):
    """SMA(скользящая средняя) это индикатор, который жестко считает среднюю цену актива за определенный период времени. для подсчета нужно минимум period свечей"""
    sma = pd.Series(prices).rolling(window=period).mean()
    return {'sma': sma.where(pd.notnull(sma), None)}


def calculate_ema(prices, period=20):
    """EMA(экспоненциальная скользящая средняя) это индикатор, считающий среднюю цену актива за определенный период времени, придавая больший вес последним (свежим) ценам"""
    ema = pd.Series(prices).ewm(span=period, adjust=False).mean()
    return {'ema': ema.where(pd.notnull(ema), None)}


def calculate_rsi(prices, period=14):
    """RSI(Индекс относительной силы) это осциллятор, который измеряет скорость и силу изменения цены актива(0-100%)"""
    df = pd.Series(prices)
    delta = df.diff()

    gain = pd.Series(np.where(delta > 0, delta, 0))
    loss = pd.Series(np.where(delta < 0, -delta, 0))

    avg_gain = gain.ewm(alpha=1/period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1/period, adjust=False).mean()

    rs = avg_gain / avg_loss
    rsi = 100 - (100 / (1 + rs))

    rsi = rsi.replace([np.inf, -np.inf], 100) 
    rsi = rsi.fillna(50)
    
    return {'rsi': rsi}

def calculate_macd(prices, fast=12, slow=26, signal=9):
    ema_fast = calculate_ema(prices, fast)['ema']
    ema_slow = calculate_ema(prices, slow)['ema']

    macd_line = ema_fast - ema_slow
    signal_line = calculate_ema(macd_line, signal)['ema']
    histogram = macd_line - signal_line

    return {'macd': macd_line, 'signal': signal_line, 'histogram': histogram}

def calculate_bollinger(prices, period=20, multiplier=2):
    series = pd.Series(prices)
    middle = series.rolling(window=period).mean()
    std = series.rolling(window=period).std(ddof=0)
    upper = middle + std * multiplier
    lower = middle - std * multiplier
    return {'upper': upper, 'middle': middle, 'lower': lower}


INDICATOR_SPECS = {
    'rsi': {
        'func': calculate_rsi,
        'params': {'period': {'default': 14, 'min': 1, 'max': 1000}},
        'lines': ['rsi'],
        'warmup': lambda p: p['period'] * 7,
    },
    'ema': {
        'func': calculate_ema,
        'params': {'period': {'default': 20, 'min': 1, 'max': 1000}},
        'lines': ['ema'],
        'warmup': lambda p: p['period'] * 4,
    },
    'sma': {
        'func': calculate_sma,
        'params': {'period': {'default': 50, 'min': 1, 'max': 1000}},
        'lines': ['sma'],
        'warmup': lambda p: p['period'] - 1,
    },
    'macd': {
        'func': calculate_macd,
        'params': {
            'fast': {'default': 12, 'min': 1, 'max': 1000},
            'slow': {'default': 26, 'min': 1, 'max': 1000},
            'signal': {'default': 9, 'min': 1, 'max': 1000},
        },
        'lines': ['macd', 'signal', 'histogram'],
        'warmup': lambda p: 4 * (max(p['fast'], p['slow']) + p['signal']),
    },
    'bollinger': {
        'func': calculate_bollinger,
        'params': {
            'period': {'default': 20, 'min': 1, 'max': 1000},
            'multiplier': {'default': 2, 'min': 0, 'max': 10},
        },
        'lines': ['upper', 'middle', 'lower'],
        'warmup': lambda p: p['period'] - 1,
    }
}
