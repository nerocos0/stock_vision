import { fetchInstruments, fetchCandles, fetchCurrentCandle, fetchIndicator, addFavorite, removeFavorite, fetchFavorites, fetchSummary, reorderFavorites, getSessionOwner, exportCandles } from './api.js';
import { initAuthUI } from './auth.js';
import { showToast, toUnixSeconds } from './utils.js';
import { createDrawingLayer } from './drawings.js';

// ==========================================
// 1. КОНСТАНТЫ И СОСТОЯНИЕ (STATE)
// ==========================================
const DEFAULT_SYMBOL = 'EURUSD';
const DEFAULT_TIMEFRAME = '1h';
const WS_RECONNECT_DELAY = 3000;
const INDICATOR_REFRESH_DELAY = 500;

const state = {
    symbol: DEFAULT_SYMBOL,
    timeframe: DEFAULT_TIMEFRAME,
    indicators: {
        rsi: { enabled: false, period: 14 },
        ema: { enabled: false, period: 20 },
        sma: { enabled: false, period: 50 },
        bollinger: { enabled: false, period: 20 },
        macd: { enabled: false },
    }
};

const loader = document.getElementById('loader');

let currentTimezoneOffset = parseInt(localStorage.getItem('timezoneOffset') || '0');

let loadId = 0;
let lastBarTime = 0;

// ==========================================
// ЛЕНИВАЯ ЗАГРУЗКА
// ==========================================
let allCandles = [];
let isLoadingHistory = false;
let hasMoreHistory = true;
let currentHistoryToDate = null;
let lastIndicatorUpdate = 0;
let indicatorRefreshTimer = null;
let indicatorsRefreshing = false;
let indicatorRefreshQueued = false;
const indicatorRequestIds = {};

// ==========================================
// 2. ВРЕМЯ
// ==========================================
function formatTick(time) {
    const date = new Date((time + currentTimezoneOffset * 3600) * 1000);
    const hours = String(date.getUTCHours()).padStart(2, '0');
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
}

function formatCrosshairTime(time) {
    const date = new Date((time + currentTimezoneOffset * 3600) * 1000);
    const days = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
    const months = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек'];
    const dayOfWeek = days[date.getUTCDay()];
    const day = String(date.getUTCDate()).padStart(2, '0');
    const month = months[date.getUTCMonth()];
    const year = String(date.getUTCFullYear()).slice(-2);
    const hours = String(date.getUTCHours()).padStart(2, '0');
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    return `${dayOfWeek} ${day} ${month} '${year}  ${hours}:${minutes}`;
}

// ==========================================
// 3. ИНИЦИАЛИЗАЦИЯ ГРАФИКА
// ==========================================
const chartContainer = document.getElementById('chart-container');
const chart = LightweightCharts.createChart(chartContainer, {
    width: chartContainer.clientWidth,
    height: chartContainer.clientHeight,
    layout: { background: { color: '#131722' }, textColor: '#d1d4dc' },
    grid: { vertLines: { color: '#2B2B43' }, horzLines: { color: '#2B2B43' } },
    timeScale: {
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 100,
        tickMarkFormatter: formatTick,
    },
    localization: {
        timeFormatter: formatCrosshairTime,
    },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
});

const resizeObserver = new ResizeObserver(entries => {
    for (let entry of entries) {
        chart.applyOptions({
            width: entry.contentRect.width,
            height: entry.contentRect.height
        });
    }
});
resizeObserver.observe(chartContainer);

const candleSeries = chart.addCandlestickSeries({
    upColor: '#26a69a', downColor: '#ef5350', borderVisible: false,
    wickUpColor: '#26a69a', wickDownColor: '#ef5350'
});

const emaSeries = chart.addLineSeries({ color: '#FF9800', lineWidth: 2 });
const smaSeries = chart.addLineSeries({ color: '#2196F3', lineWidth: 2 });
const BOLLINGER_SERIES_OPTIONS = {
    priceLineVisible: false,
    lastValueVisible: true,
};
const bollingerUpperSeries = chart.addLineSeries({
    ...BOLLINGER_SERIES_OPTIONS,
    color: '#26C6DA',
    lineWidth: 1,
});
const bollingerMiddleSeries = chart.addLineSeries({
    ...BOLLINGER_SERIES_OPTIONS,
    color: '#FFD54F',
    lineWidth: 2,
});
const bollingerLowerSeries = chart.addLineSeries({
    ...BOLLINGER_SERIES_OPTIONS,
    color: '#26C6DA',
    lineWidth: 1,
});
const MACD_SERIES_OPTIONS = {
    priceScaleId: 'macd',
    priceFormat: { type: 'price', precision: 5, minMove: 0.00001 },
    priceLineVisible: false,
    lastValueVisible: true,
};
// гистограмма создаётся раньше линий, чтобы линии рисовались поверх неё
const macdHistogramSeries = chart.addHistogramSeries({
    ...MACD_SERIES_OPTIONS,
    color: '#26a69a',
});
const macdSeries = chart.addLineSeries({
    ...MACD_SERIES_OPTIONS,
    color: '#E91E63',
    lineWidth: 2,
});
const macdSignalSeries = chart.addLineSeries({
    ...MACD_SERIES_OPTIONS,
    color: '#FFC107',
    lineWidth: 2,
});
const rsiSeries = chart.addLineSeries({ color: '#7E57C2', lineWidth: 2, priceScaleId: 'rsi' });

const SERIES_MAP = {
    rsi: { rsi: rsiSeries },
    ema: { ema: emaSeries },
    sma: { sma: smaSeries },
    bollinger: { upper: bollingerUpperSeries, middle: bollingerMiddleSeries, lower: bollingerLowerSeries },
    macd: { macd: macdSeries, signal: macdSignalSeries, histogram: macdHistogramSeries },
};

updateOscillatorScales();

// ==========================================
// СЛОЙ РИСОВАНИЯ (разметка поверх графика)
// ==========================================
const drawingLayer = createDrawingLayer({
    chart,
    series: candleSeries,
    container: chartContainer,
    canvas: document.getElementById('drawing-canvas'),
    toolbar: document.getElementById('drawing-toolbar'),
    scope: () => `${getSessionOwner()}|${state.symbol}|${state.timeframe}`,
    legacyScope: () => `${state.symbol}|${state.timeframe}`,
    candles: () => allCandles,
});

// ============================================
// 4. WEBSOCKET ДЛЯ REAL-TIME СВЕЧЕЙ
// ============================================
let candleWs = null;
let reconnectTimer = null;
let needsHistoryReload = false;   // true, если сокет оборвался и нужно перезагрузить историю

function closeCandleWebSocket() {
    clearTimeout(reconnectTimer);
    if (candleWs) {
        const old = candleWs;
        candleWs = null;      // старый сокет больше не актуален
        old.onopen = null;
        old.onclose = null;   // его onclose ничего не планирует
        old.onmessage = null;
        old.onerror = null;
        old.close();
    }
}

function connectCandleWebSocket() {
    closeCandleWebSocket();

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${protocol}://${window.location.host}/ws/candle/${state.symbol}/${state.timeframe}/`;
    const ws = new WebSocket(url);
    candleWs = ws;

    ws.onopen = () => {
        if (candleWs !== ws) return;
        // После обрыва могла закрыться свеча — подтягиваем актуальную историю
        if (needsHistoryReload) {
            needsHistoryReload = false;
            updateChart();
        }
    };

    ws.onmessage = (event) => {
        if (candleWs !== ws) return;
        try {
            const candle = JSON.parse(event.data);
            const formattedCandle = {
                time: toUnixSeconds(candle.time),
                open: parseFloat(candle.open),
                high: parseFloat(candle.high),
                low: parseFloat(candle.low),
                close: parseFloat(candle.close),
            };

            // Запоздавший тик из прошлого — пропускаем
            if (formattedCandle.time < lastBarTime) return;

            candleSeries.update(formattedCandle);
            lastBarTime = formattedCandle.time;
            scheduleIndicatorUpdate();
        } catch (e) {
            console.error("Ошибка обработки WebSocket-сообщения:", e, event.data);
        }
    };

    ws.onerror = (error) => console.error("Ошибка WebSocket:", error);

    ws.onclose = () => {
        if (candleWs !== ws) return;   // закрыли намеренно или сокет уже заменён
        console.log(`WebSocket закрыт. Переподключение через ${WS_RECONNECT_DELAY / 1000} секунды...`);
        needsHistoryReload = true;
        reconnectTimer = setTimeout(connectCandleWebSocket, WS_RECONNECT_DELAY);
    };
}

// ==========================================
// 5. ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
// ==========================================
function getDateRange(timeframe) {
    const now = new Date();
    const toDate = now.toISOString().split('T')[0] + ' 23:59:59';
    const date = new Date();
    let monthsToSubtract = 12;
    if (timeframe === '5min') monthsToSubtract = 1;
    else if (timeframe === '1h') monthsToSubtract = 12;
    else if (timeframe === '4h') monthsToSubtract = 24;
    else monthsToSubtract = 60;
    date.setMonth(date.getMonth() - monthsToSubtract);
    const fromDate = date.toISOString().split('T')[0];
    return { fromDate, toDate };
}

// ==========================================
// 6. ЗАГРУЗКА И ОТРИСОВКА ДАННЫХ
// ==========================================
async function updateChart() {
    const myId = ++loadId;
    closeCandleWebSocket();
    resetIndicatorRefresh();

    const symbol = state.symbol;
    const timeframe = state.timeframe;

    try {
        loader.classList.add('visible');

        allCandles = [];
        hasMoreHistory = true;
        currentHistoryToDate = null;

        await loadHistory(300, null, myId);
        if (myId !== loadId) return;

        const currentCandle = await fetchCurrentCandle(symbol, timeframe);
        if (myId !== loadId) return;

        if (currentCandle) {
            const last = allCandles[allCandles.length - 1];
            if (!last || currentCandle.time > last.time) {
                allCandles.push(currentCandle);
            } else if (currentCandle.time === last.time && (timeframe === '1h' || timeframe === '4h')) {
                allCandles[allCandles.length - 1] = currentCandle;
            }
        }

        if (allCandles.length > 0) {
            const lastPrice = allCandles[allCandles.length - 1].close;
            let precision = 2; let minMove = 0.01;
            if (lastPrice < 10) { precision = 5; minMove = 0.00001; }
            else if (lastPrice < 100) { precision = 4; minMove = 0.0001; }
            else if (lastPrice < 1000) { precision = 3; minMove = 0.001; }
            else { precision = 2; minMove = 0.01; }
            candleSeries.applyOptions({
                priceFormat: { type: 'price', precision: precision, minMove: minMove }
            });
        }

        candleSeries.setData(allCandles);
        lastBarTime = allCandles.length > 0 ? allCandles[allCandles.length - 1].time : 0;

        // Загружаем разметку для нового symbol+timeframe
        drawingLayer?.reload();

        needsHistoryReload = false;
        connectCandleWebSocket();

        candleSeries.priceScale().applyOptions({ autoScale: true });

        await updateAllActiveIndicators();
        if (myId !== loadId) return;

        requestAnimationFrame(() => {
            const visibleBars = 150;
            const totalBars = allCandles.length;

            if (totalBars > visibleBars) {
                chart.timeScale().setVisibleLogicalRange({
                    from: totalBars - visibleBars,
                    to: totalBars + 100
                });
            } else {
                chart.timeScale().fitContent();
            }
        });

    } catch (error) {
        if (myId !== loadId) return;
        console.error("Ошибка при обновлении графика:", error);
        showToast('Ошибка загрузки графика', 'error');
    } finally {
        if (myId === loadId) loader.classList.remove('visible');
    }
}

async function loadHistory(limit = 300, toDate = null, myId = null) {
    if (isLoadingHistory || !hasMoreHistory) return;
    isLoadingHistory = true;

    try {
        const symbol = state.symbol;
        const timeframe = state.timeframe;
        
        let fromDate, to;
        if (toDate) {
            fromDate = '2000-01-01';
            to = toDate;
        } else {
            const range = getDateRange(timeframe);
            fromDate = range.fromDate;
            to = range.toDate;
        }

        const data = await fetchCandles(symbol, timeframe, fromDate, to, limit);
        if (myId && myId !== loadId) return;

        const dataArray = Array.isArray(data) ? data : data.results;
        
        if (dataArray.length === 0) {
            hasMoreHistory = false;
            return;
        }

        const formatted = dataArray.map(candle => ({
            time: Math.floor(new Date(candle.datetime).getTime() / 1000),
            open: parseFloat(candle.open_price),
            high: parseFloat(candle.high_price),
            low: parseFloat(candle.low_price),
            close: parseFloat(candle.close_price),
        }));

        const existingTimes = new Set(allCandles.map(c => c.time));
        const newCandles = formatted.filter(c => !existingTimes.has(c.time));
        
        if (newCandles.length === 0) {
            hasMoreHistory = false;
            return;
        }

        allCandles = [...newCandles, ...allCandles];

        // Догрузили историю слева — индексы баров сдвинулись,
        // поэтому сдвигаем и привязку разметки.
        if (toDate !== null) {
            drawingLayer?.shiftByBars(newCandles.length);
        }

        const visibleRange = chart.timeScale().getVisibleLogicalRange();

        candleSeries.setData(allCandles);

        const now = Date.now();
        if (now - lastIndicatorUpdate > 500) {
            lastIndicatorUpdate = now;
            await updateAllActiveIndicators();
        }

        if (visibleRange && toDate !== null) {
            const shift = newCandles.length;
            chart.timeScale().setVisibleLogicalRange({
                from: visibleRange.from + shift,
                to: visibleRange.to + shift,
            });
        }

        currentHistoryToDate = new Date(allCandles[0].time * 1000).toISOString().split('T')[0] + ' 23:59:59';

        if (dataArray.length < limit) {
            hasMoreHistory = false;
        }
    } catch (error) {
        console.error("Ошибка загрузки истории:", error);
    } finally {
        isLoadingHistory = false;
    }
}

function setupLazyLoading() {
    chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (!range) return;
        
        if (range.from < 10 && !isLoadingHistory && hasMoreHistory && allCandles.length > 0) {
            if (!currentHistoryToDate) return;
            loadHistory(300, currentHistoryToDate);
        }
    });
}

async function updateIndicator(type) {
    const seriesByName = SERIES_MAP[type];
    const config = state.indicators[type];

    const requestId = (indicatorRequestIds[type] || 0) + 1;
    indicatorRequestIds[type] = requestId;

    if (!config.enabled) {
        Object.values(seriesByName).forEach((series) => series.setData([]));
        return;
    }

    const myId = loadId;
    try {
        let fromDate, toDate;
        if (allCandles.length > 0) {
            const first = new Date(allCandles[0].time * 1000);
            const lastTime = Math.max(allCandles[allCandles.length - 1].time, lastBarTime);
            const last = new Date(lastTime * 1000);
            fromDate = first.toISOString().split('T')[0];
            toDate = last.toISOString().split('T')[0] + ' 23:59:59';
        } else {
            const range = getDateRange(state.timeframe);
            fromDate = range.fromDate;
            toDate = range.toDate;
        }

        const params = type === 'macd' ? {} : { period: config.period };
        const data = await fetchIndicator(state.symbol, state.timeframe, type, params, fromDate, toDate);
        if (myId !== loadId || indicatorRequestIds[type] !== requestId) return;

        for (const line of data.lines) {
            const points = data.points.filter((point) => point[line] !== null);
            if (line === 'histogram') {
                seriesByName[line].setData(points.map((point) => ({
                    time: point.time,
                    value: point[line],
                    color: point[line] >= 0 ? '#26a69a' : '#ef5350',
                })));
            } else {
                seriesByName[line].setData(points.map((point) => ({
                    time: point.time,
                    value: point[line],
                })));
            }
        }
    } catch (error) {
        console.error(`Ошибка загрузки ${type}:`, error);
    }
}

function scheduleIndicatorUpdate() {
    if (indicatorRefreshTimer !== null) return;
    if (!Object.values(state.indicators).some((config) => config.enabled)) return;

    indicatorRefreshTimer = setTimeout(() => {
        indicatorRefreshTimer = null;
        refreshIndicatorsOnTick();
    }, INDICATOR_REFRESH_DELAY);
}

async function refreshIndicatorsOnTick() {
    if (indicatorsRefreshing) {
        indicatorRefreshQueued = true;
        return;
    }

    indicatorsRefreshing = true;
    try {
        await updateAllActiveIndicators();
    } finally {
        indicatorsRefreshing = false;
        if (indicatorRefreshQueued) {
            indicatorRefreshQueued = false;
            scheduleIndicatorUpdate();
        }
    }
}

function resetIndicatorRefresh() {
    if (indicatorRefreshTimer !== null) {
        clearTimeout(indicatorRefreshTimer);
        indicatorRefreshTimer = null;
    }
    indicatorRefreshQueued = false;
}

async function updateAllActiveIndicators() {
    for (const type of ['rsi', 'ema', 'sma', 'bollinger', 'macd']) {
        if (!state.indicators[type].enabled) continue;
        await updateIndicator(type);
    }
}

function updateOscillatorScales() {
    const hasRsi = state.indicators.rsi.enabled;
    const hasMacd = state.indicators.macd.enabled;

    if (!hasRsi) {
        chart.priceScale('rsi').applyOptions({ scaleMargins: { top: 1, bottom: 0 } });
    }
    if (!hasMacd) {
        chart.priceScale('macd').applyOptions({ scaleMargins: { top: 1, bottom: 0 } });
    }

    if (hasRsi && hasMacd) {
        chart.priceScale('rsi').applyOptions({ scaleMargins: { top: 0.7, bottom: 0.15 } });
        chart.priceScale('macd').applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
    } else if (hasRsi) {
        chart.priceScale('rsi').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    } else if (hasMacd) {
        chart.priceScale('macd').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    }
}

// ==========================================
// 7. ИНИЦИАЛИЗАЦИЯ ИНСТРУМЕНТОВ (СЕЛЕКТ)
// ==========================================
async function initInstruments() {
    try {
        const data = await fetchInstruments();
        const select = document.getElementById('symbol-select');
        select.innerHTML = '';
        data.results.forEach(inst => {
            const option = document.createElement('option');
            option.value = inst.code;
            option.textContent = `${inst.code} — ${inst.name}`;
            if (inst.code === state.symbol) option.selected = true;
            select.appendChild(option);
        });
    } catch (error) {
        console.error("Ошибка при загрузке инструментов:", error);
    }
}

// ==========================================
// 8. ИЗБРАННОЕ (КНОПКА В ШАПКЕ)
// ==========================================
async function updateFavoriteButton() {
    const favBtn = document.getElementById('fav-btn');
    const token = localStorage.getItem('access_token');

    if (!token) {
        favBtn.style.display = 'none';
        return;
    }

    favBtn.style.display = 'flex';

    try {
        const favoritesData = await fetchFavorites();
        const favorite = favoritesData.results.find(fav => fav.instrument_code === state.symbol);

        if (favorite) {
            favBtn.innerHTML = '★';
            favBtn.classList.add('active');
            favBtn.title = 'Удалить из избранного';
            favBtn.onclick = async () => {
                await removeFavorite(favorite.id);
                await updateFavoriteButton();
                await updateWatchlist();
            };
        } else {
            favBtn.innerHTML = '☆';
            favBtn.classList.remove('active');
            favBtn.title = 'Добавить в избранное';
            favBtn.onclick = async () => {
                await addFavorite(state.symbol);
                await updateFavoriteButton();
                await updateWatchlist();
            };
        }
    } catch (error) {
        console.error("Ошибка при проверке избранного:", error);
    }
}

// ==========================================
// 9. WATCHLIST (СПИСОК ИЗБРАННОГО)
// ==========================================
async function updateWatchlist() {
    const container = document.getElementById('watchlist-items');
    const token = localStorage.getItem('access_token');

    if (!token) {
        container.innerHTML = '<p style="color: #787b86; font-size: 14px; padding: 10px;">Войдите, чтобы видеть избранное</p>';
        return;
    }

    try {
        const data = await fetchFavorites();
        container.innerHTML = '';

        if (data.results.length === 0) {
            container.innerHTML = '<p style="color: #787b86; font-size: 14px; padding: 10px;">Список пуст</p>';
            return;
        }

        const summaryData = await fetchSummary();
        const summaryMap = {};
        if (Array.isArray(summaryData)) {
            summaryData.forEach(item => { summaryMap[item.code] = item; });
        }

        data.results.forEach(fav => {
            const favId = String(fav.id);   // dataTransfer и dataset всегда отдают строки

            const btn = document.createElement('div');
            btn.className = 'watchlist-item';
            btn.draggable = true;
            btn.dataset.id = favId;
            if (fav.instrument_code === state.symbol) btn.classList.add('active');

            const info = summaryMap[fav.instrument_code] || {};
            const price = info.close ? parseFloat(info.close).toFixed(4) : '...';
            const change = info.percent_change ? parseFloat(info.percent_change).toFixed(2) : '0.00';
            const isUp = change >= 0;

            btn.innerHTML = `
                <div class="wl-left">
                    <div class="wl-symbol">${fav.instrument_code}</div>
                    <div class="wl-price">${price}</div>
                    <div class="wl-change ${isUp ? 'up' : 'down'}">${isUp ? '+' : ''}${change}%</div>
                </div>
                <button class="wl-delete" data-id="${favId}">✕</button>
            `;

            // Клик по элементу (переключение графика)
            btn.onclick = (e) => {
                if (e.target.closest('.wl-delete')) return;
                state.symbol = fav.instrument_code;
                window.history.pushState({}, '', `${window.location.pathname}?symbol=${state.symbol}`);
                document.getElementById('symbol-select').value = state.symbol;
                updateChart();
                updateFavoriteButton();
                updateWatchlist();
            };

            // Удаление
            const deleteBtn = btn.querySelector('.wl-delete');
            deleteBtn.onclick = async (e) => {
                e.stopPropagation();
                await removeFavorite(fav.id);
                showToast('Инструмент удален', 'info');
                await updateWatchlist();
                await updateFavoriteButton();
            };

            // Drag-and-drop
            btn.addEventListener('dragstart', (e) => {
                e.dataTransfer.setData('text/plain', favId);
                e.dataTransfer.effectAllowed = 'move';
                setTimeout(() => btn.classList.add('dragging'), 0);
            });

            btn.addEventListener('dragend', () => { btn.classList.remove('dragging'); });
            btn.addEventListener('dragover', (e) => { e.preventDefault(); btn.classList.add('drag-over'); });
            btn.addEventListener('dragleave', () => { btn.classList.remove('drag-over'); });

            btn.addEventListener('drop', async (e) => {
                e.preventDefault();
                btn.classList.remove('drag-over');
                const draggedId = e.dataTransfer.getData('text/plain');
                if (draggedId === favId) return;

                const items = Array.from(container.children);
                const draggedIndex = items.findIndex(item => item.dataset.id === draggedId);
                const targetIndex = items.findIndex(item => item.dataset.id === favId);
                if (draggedIndex === -1 || targetIndex === -1) return;

                if (draggedIndex < targetIndex) {
                    container.insertBefore(items[draggedIndex], btn.nextSibling);
                } else {
                    container.insertBefore(items[draggedIndex], btn);
                }

                const newOrder = Array.from(container.children).map((item, index) => ({
                    id: parseInt(item.dataset.id),
                    order: index
                }));

                try {
                    await reorderFavorites(newOrder);
                } catch (error) {
                    console.error("Ошибка сохранения порядка:", error);
                }
            });

            container.appendChild(btn);
        });
    } catch (error) {
        console.error("Ошибка при загрузке Watchlist:", error);
        container.innerHTML = '<p style="color: #ef5350; font-size: 14px; padding: 10px;">Ошибка загрузки</p>';
    }
}

// Изменение ширины панели
function setupResizer() {
    const resizer = document.getElementById('dragMe');
    const sidebar = document.getElementById('watchlist-sidebar');
    let isResizing = false;

    resizer.addEventListener('mousedown', () => {
        isResizing = true;
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    });

    document.addEventListener('mousemove', (e) => {
        if (!isResizing) return;
        const newWidth = document.body.clientWidth - e.clientX;
        if (newWidth > 150 && newWidth < 500) {
            sidebar.style.width = `${newWidth}px`;
            localStorage.setItem('sidebarWidth', newWidth);
        }
    });

    document.addEventListener('mouseup', () => {
        if (isResizing) {
            isResizing = false;
            document.body.style.cursor = 'default';
            document.body.style.userSelect = '';
        }
    });
}

// ==========================================
// 10. ОБРАБОТЧИКИ СОБЫТИЙ
// ==========================================
function setupEventListeners() {
    document.querySelectorAll('.tf-btn').forEach(button => {
        button.addEventListener('click', (event) => {
            document.querySelectorAll('.tf-btn').forEach(btn => btn.classList.remove('active'));
            event.target.classList.add('active');
            state.timeframe = event.target.dataset.tf;
            updateChart();
        });
    });

    document.getElementById('timezone-select').addEventListener('change', (event) => {
        currentTimezoneOffset = parseInt(event.target.value);
        localStorage.setItem('timezoneOffset', event.target.value);

        // Форматтеры читают currentTimezoneOffset при вызове,
        // applyOptions нужен, чтобы график перерисовал подписи
        chart.applyOptions({
            timeScale: { tickMarkFormatter: formatTick },
            localization: { timeFormatter: formatCrosshairTime },
        });
    });

    document.getElementById('symbol-select').addEventListener('change', (event) => {
        state.symbol = event.target.value;
        window.history.pushState({}, '', `${window.location.pathname}?symbol=${state.symbol}`);
        updateChart();
        updateFavoriteButton();
        updateWatchlist();
    });

    document.getElementById('export-btn').addEventListener('click', async () => {
        if (getSessionOwner() === 'guest') {
            showToast('Войдите, чтобы скачать CSV', 'info');
            return;
        }

        const { fromDate, toDate } = getDateRange(state.timeframe);

        try {
            const { blob, filename } = await exportCandles(state.symbol, state.timeframe, fromDate, toDate);
            const url = URL.createObjectURL(blob);

            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);

            setTimeout(() => URL.revokeObjectURL(url), 1000);
            showToast('Файл CSV скачан', 'success');
        } catch (error) {
            console.error(error);
            showToast('Не удалось скачать CSV', 'error');
        }
    });

    const dropBtn = document.getElementById('indicator-btn');
    const dropMenu = document.querySelector('.indicator-dropdown');

    dropBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dropMenu.classList.toggle('open');
    });

    document.addEventListener('click', (e) => {
        if (!dropMenu.contains(e.target)) dropMenu.classList.remove('open');
    });

    ['rsi', 'ema', 'sma', 'bollinger', 'macd'].forEach(type => {
        const checkbox = document.getElementById(`chk-${type}`);
        const periodInput = document.getElementById(`period-${type}`);

        checkbox.addEventListener('change', (e) => {
            state.indicators[type].enabled = e.target.checked;
            saveIndicatorSettings();
            updateIndicator(type);
            updateOscillatorScales();
        });

        if (periodInput && !periodInput.disabled) {
            periodInput.addEventListener('change', (e) => {
                let val = parseInt(e.target.value);
                if (isNaN(val) || val < 2) val = 2;
                if (val > 200) val = 200;
                e.target.value = val;

                state.indicators[type].period = val;
                saveIndicatorSettings();

                if (state.indicators[type].enabled) {
                    updateIndicator(type);
                }
            });
        }
    });
}

function saveIndicatorSettings() {
    localStorage.setItem('indicatorSettings', JSON.stringify(state.indicators));
}

// ==========================================
// 11. ТОЧКА ВХОДА
// ==========================================
async function init() {
    const savedIndicators = localStorage.getItem('indicatorSettings');
    if (savedIndicators) {
        try {
            const parsed = JSON.parse(savedIndicators);
            for (const type in parsed) {
                if (state.indicators[type]) {
                    state.indicators[type].enabled = parsed[type].enabled;
                    if (type !== 'macd') {
                        state.indicators[type].period = parsed[type].period;
                    }

                    const checkbox = document.getElementById(`chk-${type}`);
                    const periodInput = document.getElementById(`period-${type}`);
                    if (checkbox) checkbox.checked = parsed[type].enabled;
                    if (periodInput) periodInput.value = parsed[type].period;
                }
            }
        } catch (e) {
            console.error("Ошибка парсинга настроек индикаторов", e);
        }
    }

    const urlParams = new URLSearchParams(window.location.search);
    const symbolFromUrl = urlParams.get('symbol');
    if (symbolFromUrl) state.symbol = symbolFromUrl;

    const savedOffset = localStorage.getItem('timezoneOffset');
    if (savedOffset) {
        currentTimezoneOffset = parseInt(savedOffset);
        document.getElementById('timezone-select').value = savedOffset;
    }

    const savedWidth = localStorage.getItem('sidebarWidth');
    if (savedWidth) document.getElementById('watchlist-sidebar').style.width = `${savedWidth}px`;

    await initInstruments();
    setupEventListeners();
    await updateChart();
    setupLazyLoading();
    await updateFavoriteButton();
    await updateWatchlist();
    setupResizer();
    updateOscillatorScales();
}

init();
initAuthUI();