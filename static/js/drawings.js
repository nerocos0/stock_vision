const STORAGE_KEY = 'stockvision_drawings_v1';
const STYLE_KEY = 'stockvision_drawing_style_v1';
const HIT_TOLERANCE = 6;
const HANDLE_RADIUS = 4;
const HANDLE_HIT = 9;
const BRUSH_MIN_DIST = 2.5;
const BRUSH_SIMPLIFY_EPSILON = 3.4;
const MAGNET_TOLERANCE = 120;
const COLOR_DEFAULT = '#2962FF';
const COLOR_SELECTED = '#FFB74D';
const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_KEY_LEVELS = new Set([0, 0.5, 0.618, 1]);
const FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
const POINTS_NEEDED = {
    trend: 2,
    arrow: 2,
    rect: 2,
    fib: 2,
    measure: 2,
    channel: 3,
};
// Для этих инструментов Shift делает второй конец горизонтальным.
const SHIFT_HORIZONTAL_TOOLS = new Set(['trend', 'arrow', 'measure', 'channel']);

export function createDrawingLayer({ chart, series, container, canvas, toolbar, scope, legacyScope, candles }) {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        console.error('Не удалось получить 2d-контекст для слоя рисования');
        return null;
    }

    const timeScale = chart.timeScale();
    const getCandles = typeof candles === 'function' ? candles : null;

    let drawings = [];
    let tool = 'cursor';          // cursor | hline | trend | arrow | channel | rect | fib | brush | text | measure
    let selectedIds = new Set();
    let draft = null;
    let painting = false;
    let dragging = null;
    let marquee = null;
    let quickMeasure = null;
    let hoverId = null;
    let lastPointer = null;
    let magneticCrosshair = false;
    let dirty = true;
    let lastSignature = '';
    let style = loadStyle();

    // ХРАНИЛИЩЕ
    function loadAll() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            const parsed = raw ? JSON.parse(raw) : {};
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (e) {
            console.error('Не удалось прочитать разметку из localStorage', e);
            return {};
        }
    }

    function persist() {
        const all = loadAll();
        const key = getScopeKey();
        if (drawings.length > 0) {
            all[key] = drawings;
        } else {
            delete all[key];
        }
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
        } catch (e) {
            console.error('Не удалось сохранить разметку', e);
        }
    }

    function loadStyle() {
        try {
            const raw = localStorage.getItem(STYLE_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            if (parsed && typeof parsed === 'object') {
                return {
                    color: parsed.color || COLOR_DEFAULT,
                    width: Number(parsed.width) || 2,
                };
            }
        } catch (e) {
            console.error('Не удалось прочитать стиль разметки', e);
        }
        return { color: COLOR_DEFAULT, width: 2 };
    }

    function saveStyle() {
        try {
            localStorage.setItem(STYLE_KEY, JSON.stringify(style));
        } catch (e) {
            console.error('Не удалось сохранить стиль разметки', e);
        }
    }

    function getScopeKey() {
        return typeof scope === 'function' ? String(scope()) : String(scope || 'default');
    }

    function getLegacyKey() {
        return typeof legacyScope === 'function' ? String(legacyScope()) : '';
    }

    // Переносим разметку старого формата (без владельца) текущему пользователю.
    function readScope(all, key) {
        if (Array.isArray(all[key])) return all[key];

        const legacyKey = getLegacyKey();
        if (!legacyKey || legacyKey === key || !Array.isArray(all[legacyKey])) return null;

        const legacy = all[legacyKey];
        all[key] = legacy;
        delete all[legacyKey];
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
        } catch (e) {
            console.error('Не удалось перенести старую разметку', e);
        }
        return legacy;
    }

    function reload() {
        const stored = readScope(loadAll(), getScopeKey());
        drawings = Array.isArray(stored) ? stored : [];
        selectedIds = new Set();
        draft = null;
        painting = false;
        dragging = null;
        marquee = null;
        quickMeasure = null;
        hoverId = null;
        dirty = true;
    }

    // Индексы всех баров увеличились на count.
    function shiftByBars(count) {
        if (!count || drawings.length === 0) return;
        for (const d of drawings) {
            if (!Array.isArray(d.points)) continue;
            for (const p of d.points) {
                if (typeof p.logical === 'number') p.logical += count;
            }
        }
        persist();
        dirty = true;
    }

    // КООРДИНАТЫ
    function paneSize() {
        const priceScaleWidth = series.priceScale().width() || 0;
        const timeScaleHeight = timeScale.height() || 0;
        return {
            width: Math.max(0, container.clientWidth - priceScaleWidth),
            height: Math.max(0, container.clientHeight - timeScaleHeight),
        };
    }

    // Ближайшая цена OHLC свечи в пределах магнита.
    function snapToCandle(x, y) {
        if (!getCandles) return null;

        const list = getCandles();
        if (!Array.isArray(list) || list.length === 0) return null;

        const logical = timeScale.coordinateToLogical(x);
        if (logical == null) return null;

        // Если курсор в пустой области, берём ближайшую свечу.
        const index = Math.max(0, Math.min(list.length - 1, Math.round(logical)));

        const candle = list[index];
        let best = null;
        let bestDistance = MAGNET_TOLERANCE + 1;

        for (const candidate of [candle.open, candle.high, candle.low, candle.close]) {
            if (typeof candidate !== 'number') continue;
            const candidateY = series.priceToCoordinate(candidate);
            if (candidateY == null) continue;

            const distance = Math.abs(candidateY - y);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = candidate;
            }
        }

        if (best == null) return null;

        // Прижимаем не только цену, но и время — к центру этой свечи.
        return { price: best, logical: index, time: candle.time };
    }

    // При Ctrl крест тоже прижимается к свече.
    function updateMagneticCrosshair(x, y, active) {
        if (typeof chart.setCrosshairPosition !== 'function') return;

        if (!active) {
            magneticCrosshair = false;
            return;
        }

        const pane = paneSize();
        const inside = x >= 0 && y >= 0 && x <= pane.width && y <= pane.height;
        if (!inside) {
            magneticCrosshair = false;
            return;
        }

        const snapped = snapToCandle(x, y);
        if (!snapped || snapped.time == null) {
            magneticCrosshair = false;
            return;
        }

        magneticCrosshair = true;
        chart.setCrosshairPosition(snapped.price, snapped.time, series);
    }

    // Крест под курсором после отпускания Ctrl.
    function pointerCrosshair(x, y) {
        if (typeof chart.setCrosshairPosition !== 'function') return;

        const pane = paneSize();
        const inside = x >= 0 && y >= 0 && x <= pane.width && y <= pane.height;
        if (!inside) {
            clearMagneticCrosshair();
            return;
        }

        const price = series.coordinateToPrice(y);
        let time = timeScale.coordinateToTime(x);

        // В пустой области справа берём ближайшую свечу.
        if (time == null && getCandles) {
            const list = getCandles();
            const logical = timeScale.coordinateToLogical(x);
            if (Array.isArray(list) && list.length > 0 && logical != null) {
                const index = Math.max(0, Math.min(list.length - 1, Math.round(logical)));
                time = list[index].time;
            }
        }

        if (price == null || time == null) {
            clearMagneticCrosshair();
            return;
        }

        magneticCrosshair = true;
        chart.setCrosshairPosition(price, time, series);
    }

    function clearMagneticCrosshair() {
        if (!magneticCrosshair) return;
        magneticCrosshair = false;

        if (typeof chart.clearCrosshairPosition === 'function') {
            chart.clearCrosshairPosition();
        }
    }

    function makePoint(x, y, snap = false) {
        let price = series.coordinateToPrice(y);
        let logical = timeScale.coordinateToLogical(x);
        if (price == null || logical == null) return null;

        let time = timeScale.coordinateToTime(x);

        if (snap) {
            const snapped = snapToCandle(x, y);
            if (snapped) {
                price = snapped.price;
                logical = snapped.logical;
                if (snapped.time != null) time = snapped.time;
            }
        }

        return {
            price: Number(price),
            logical: Number(logical),
            time: time == null ? null : time,
        };
    }

    function pointXY(p) {
        let x = null;
        if (p.time != null) x = timeScale.timeToCoordinate(p.time);
        if (x == null) x = timeScale.logicalToCoordinate(p.logical);

        const y = series.priceToCoordinate(p.price);
        if (x == null || y == null) return null;
        return { x, y };
    }

    function eventPos(e) {
        const rect = container.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    function formatPrice(price) {
        const abs = Math.abs(price);
        if (abs < 10) return price.toFixed(5);
        if (abs < 100) return price.toFixed(4);
        if (abs < 1000) return price.toFixed(3);
        return price.toFixed(2);
    }

    function formatDuration(seconds) {
        if (seconds < 60) return `${Math.round(seconds)} сек`;
        if (seconds < 3600) return `${Math.round(seconds / 60)} мин`;
        if (seconds < 86400) {
            const hours = Math.floor(seconds / 3600);
            const minutes = Math.round((seconds % 3600) / 60);
            return minutes > 0 ? `${hours} ч ${minutes} м` : `${hours} ч`;
        }
        const days = Math.floor(seconds / 86400);
        const hours = Math.round((seconds % 86400) / 3600);
        return hours > 0 ? `${days} д ${hours} ч` : `${days} д`;
    }

    // ОТРИСОВКА
    function resizeCanvas() {
        const width = container.clientWidth;
        const height = container.clientHeight;
        const dpr = window.devicePixelRatio || 1;

        const pixelWidth = Math.max(1, Math.round(width * dpr));
        const pixelHeight = Math.max(1, Math.round(height * dpr));

        if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
            canvas.width = pixelWidth;
            canvas.height = pixelHeight;
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
        }

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function render() {
        resizeCanvas();

        const canvasWidth = container.clientWidth;
        const canvasHeight = container.clientHeight;
        const pane = paneSize();

        ctx.clearRect(0, 0, canvasWidth, canvasHeight);

        // Всё, что рисуем внутри области графика, обрезаем по её границам
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, pane.width, pane.height);
        ctx.clip();

        for (const d of drawings) {
            drawShape(d, false);
        }

        if (draft && draft.points.length > 0) {
            drawShape(previewShape(), true);
        }

        if (quickMeasure && quickMeasure.current) {
            drawMeasure({
                type: 'measure',
                points: [quickMeasure.start, quickMeasure.current],
                color: style.color,
                width: style.width,
            }, style.color, false);
        }

        if (marquee) {
            drawMarquee(marquee);
        }

        ctx.restore();

        for (const d of drawings) {
            if (d.type === 'hline') {
                drawPriceBadge(d, pane, canvasWidth);
            }
        }
    }

    function previewShape() {
        if (!draft) return null;
        if (draft.type === 'brush') {
            // Сглаживаем кисть один раз в onMouseUp, иначе линия дрожит.
            return draft;
        }

        const points = draft.points.slice();
        if (draft.cursor) points.push(draft.cursor);

        return {
            ...draft,
            points,
            color: style.color,
            width: style.width,
        };
    }

    function drawsHandles(d) {
        return (
            d.type === 'trend' ||
            d.type === 'rect' ||
            d.type === 'fib' ||
            d.type === 'arrow' ||
            d.type === 'measure' ||
            d.type === 'channel'
        );
    }

    function drawShape(d, isPreview) {
        const isSelected = !isPreview && selectedIds.has(d.id);
        const color = isPreview
            ? style.color
            : (isSelected ? COLOR_SELECTED : (d.color || COLOR_DEFAULT));
        const baseWidth = isPreview ? style.width : (Number(d.width) || 1.5);

        ctx.strokeStyle = color;
        ctx.lineWidth = isSelected ? Math.max(baseWidth, 2) : baseWidth;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.setLineDash(isPreview && d.type !== 'brush' ? [5, 4] : []);

        if (d.type === 'hline') {
            const y = series.priceToCoordinate(d.points[0].price);
            if (y != null) {
                const py = Math.round(y) + 0.5;
                ctx.beginPath();
                ctx.moveTo(0, py);
                ctx.lineTo(paneSize().width, py);
                ctx.stroke();
            }
        } else if (d.type === 'trend') {
            const a = pointXY(d.points[0]);
            const b = pointXY(d.points[1]);
            if (a && b) {
                ctx.beginPath();
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(b.x, b.y);
                ctx.stroke();

                if (isSelected) drawHandles(d, color);
            }
        } else if (d.type === 'arrow') {
            drawArrow(d);
            if (isSelected) drawHandles(d, color);
        } else if (d.type === 'channel') {
            drawChannel(d, color, isSelected);
        } else if (d.type === 'rect') {
            const a = pointXY(d.points[0]);
            const b = pointXY(d.points[1]);
            if (a && b) {
                const left = Math.min(a.x, b.x);
                const top = Math.min(a.y, b.y);
                const w = Math.abs(b.x - a.x);
                const h = Math.abs(b.y - a.y);

                if (isSelected) {
                    ctx.fillStyle = 'rgba(255, 183, 77, 0.08)';
                    ctx.fillRect(left, top, w, h);
                }

                ctx.strokeRect(left, top, w, h);

                if (isSelected) drawHandles(d, color);
            }
        } else if (d.type === 'fib') {
            drawFib(d, color, isSelected);
        } else if (d.type === 'brush') {
            drawBrush(d);
        } else if (d.type === 'text') {
            drawText(d, color, isSelected);
        } else if (d.type === 'measure') {
            drawMeasure(d, color, isSelected);
        }

        ctx.setLineDash([]);
    }

    function drawHandles(d, color) {
        ctx.save();
        ctx.setLineDash([]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = color;
        ctx.fillStyle = '#131722';

        for (const p of handlePoints(d)) {
            if (!p) continue;
            ctx.beginPath();
            ctx.arc(p.x, p.y, HANDLE_RADIUS, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
        }
        ctx.restore();
    }

    function drawArrow(d) {
        const a = pointXY(d.points[0]);
        const b = pointXY(d.points[1]);
        if (!a || !b) return;

        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();

        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        const head = 11;

        ctx.save();
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(
            b.x - head * Math.cos(angle - 0.42),
            b.y - head * Math.sin(angle - 0.42)
        );
        ctx.lineTo(
            b.x - head * Math.cos(angle + 0.42),
            b.y - head * Math.sin(angle + 0.42)
        );
        ctx.closePath();
        ctx.fill();
        ctx.restore();
    }

    function channelPoints(d) {
        const a = pointXY(d.points[0]);
        const b = pointXY(d.points[1]);
        if (!a || !b) return null;

        if (d.points.length < 3) {
            return { a, b, c: null, d: null };
        }

        const c = pointXY(d.points[2]);
        if (!c) return null;

        return {
            a,
            b,
            c,
            d: { x: c.x + (b.x - a.x), y: c.y + (b.y - a.y) },
        };
    }

    function drawChannel(d, color, isSelected) {
        const q = channelPoints(d);
        if (!q) return;

        if (q.c && q.d) {
            ctx.save();
            ctx.fillStyle = color;
            ctx.globalAlpha = isSelected ? 0.08 : 0.05;
            ctx.beginPath();
            ctx.moveTo(q.a.x, q.a.y);
            ctx.lineTo(q.b.x, q.b.y);
            ctx.lineTo(q.d.x, q.d.y);
            ctx.lineTo(q.c.x, q.c.y);
            ctx.closePath();
            ctx.fill();
            ctx.restore();

            ctx.beginPath();
            ctx.moveTo(q.c.x, q.c.y);
            ctx.lineTo(q.d.x, q.d.y);
            ctx.stroke();
        }

        ctx.beginPath();
        ctx.moveTo(q.a.x, q.a.y);
        ctx.lineTo(q.b.x, q.b.y);
        ctx.stroke();

        if (isSelected) drawHandles(d, color);
    }

    function drawFib(d, color, isSelected) {
        const a = pointXY(d.points[0]);
        const b = pointXY(d.points[1]);
        if (!a || !b) return;

        const pane = paneSize();
        const xStart = Math.max(0, Math.min(a.x, b.x));
        const xEnd = Math.min(pane.width, Math.max(a.x, b.x));
        if (xEnd - xStart < 1) return;

        const price0 = d.points[0].price;
        const price1 = d.points[1].price;

        const levels = FIB_LEVELS
            .map(level => {
                const price = price0 + (price1 - price0) * level;
                return { level, price, y: series.priceToCoordinate(price) };
            })
            .filter(item => item.y != null);

        if (levels.length === 0) return;

        ctx.save();
        ctx.fillStyle = color;
        ctx.globalAlpha = isSelected ? 0.08 : 0.045;
        for (let i = 0; i < levels.length - 1; i++) {
            const top = Math.min(levels[i].y, levels[i + 1].y);
            const height = Math.abs(levels[i + 1].y - levels[i].y);
            if (height > 0) ctx.fillRect(xStart, top, xEnd - xStart, height);
        }
        ctx.restore();

        ctx.save();
        ctx.font = `10px ${FONT_STACK}`;
        ctx.textBaseline = 'bottom';

        for (const item of levels) {
            const key = FIB_KEY_LEVELS.has(item.level);
            ctx.globalAlpha = key ? 1 : 0.7;
            ctx.lineWidth = key ? 1.6 : 1;

            ctx.beginPath();
            ctx.moveTo(xStart, item.y);
            ctx.lineTo(xEnd, item.y);
            ctx.stroke();
        }

        const topY = Math.min(...levels.map(item => item.y));
        const bottomY = Math.max(...levels.map(item => item.y));
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(xStart, topY);
        ctx.lineTo(xStart, bottomY);
        ctx.moveTo(xEnd, topY);
        ctx.lineTo(xEnd, bottomY);
        ctx.stroke();

        // Пропускаем подписи, которые наезжают друг на друга.
        const sorted = levels.slice().sort((l1, l2) => l1.y - l2.y);
        const usedLabelYs = [];

        for (const item of sorted) {
            if (usedLabelYs.some(y => Math.abs(y - item.y) < 11)) continue;
            usedLabelYs.push(item.y);

            const labelY = item.y - 2;
            ctx.globalAlpha = FIB_KEY_LEVELS.has(item.level) ? 1 : 0.7;
            ctx.fillStyle = color;

            ctx.textAlign = 'left';
            ctx.fillText(item.level.toFixed(3).replace(/0+$/, '').replace(/\.$/, ''), xStart + 4, labelY);

            if (xEnd - xStart >= 110) {
                ctx.textAlign = 'right';
                ctx.fillText(formatPrice(item.price), xEnd - 4, labelY);
            }
        }

        ctx.restore();

        if (isSelected) drawHandles(d, color);
    }

    function brushScreenPoints(d) {
        return d.points.map(pointXY);
    }

    function drawBrush(d) {
        const points = brushScreenPoints(d).filter(Boolean);
        if (points.length === 0) return;

        if (points.length === 1) {
            const p = points[0];
            ctx.beginPath();
            ctx.arc(p.x, p.y, 1.6, 0, Math.PI * 2);
            ctx.fillStyle = ctx.strokeStyle;
            ctx.fill();
            return;
        }

        ctx.beginPath();

        const first = points[0];
        ctx.moveTo(first.x, first.y);

        for (let i = 1; i < points.length - 1; i++) {
            const current = points[i];
            const next = points[i + 1];
            const midX = (current.x + next.x) / 2;
            const midY = (current.y + next.y) / 2;
            ctx.quadraticCurveTo(current.x, current.y, midX, midY);
        }

        const last = points[points.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
    }

    function textBox(d) {
        const p = pointXY(d.points[0]);
        if (!p) return null;

        const fontSize = 12 + (Number(d.width) || 2) * 2;
        ctx.save();
        ctx.font = `${fontSize}px ${FONT_STACK}`;
        const textWidth = ctx.measureText(d.text || '').width;
        ctx.restore();

        const padX = 5;
        const padY = 3;

        return {
            x: p.x,
            y: p.y,
            left: p.x - padX,
            top: p.y - fontSize - padY,
            width: textWidth + padX * 2,
            height: fontSize + padY * 2,
            fontSize,
        };
    }

    function drawText(d, color, isSelected) {
        const box = textBox(d);
        if (!box) return;

        ctx.save();
        ctx.fillStyle = 'rgba(19, 23, 34, 0.82)';
        ctx.fillRect(box.left, box.top, box.width, box.height);

        if (isSelected) {
            ctx.strokeStyle = color;
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 3]);
            ctx.strokeRect(box.left, box.top, box.width, box.height);
            ctx.setLineDash([]);
        }

        ctx.fillStyle = color;
        ctx.font = `${box.fontSize}px ${FONT_STACK}`;
        ctx.textBaseline = 'bottom';
        ctx.textAlign = 'left';
        ctx.fillText(d.text || '', box.x, box.y);
        ctx.restore();
    }

    function drawMeasure(d, color, isSelected) {
        const a = pointXY(d.points[0]);
        const b = pointXY(d.points[1]);
        if (!a || !b) return;

        const price0 = d.points[0].price;
        const price1 = d.points[1].price;
        const delta = price1 - price0;
        const percent = price0 !== 0 ? (delta / price0) * 100 : 0;
        const up = delta >= 0;
        const accent = up ? '#26a69a' : '#ef5350';
        const fill = up ? 'rgba(38, 166, 154, 0.16)' : 'rgba(239, 83, 80, 0.16)';
        const pane = paneSize();

        const left = Math.min(a.x, b.x);
        const right = Math.max(a.x, b.x);
        const top = Math.min(a.y, b.y);
        const bottom = Math.max(a.y, b.y);
        const width = Math.max(1, right - left);
        const height = Math.max(1, bottom - top);

        ctx.save();

        // Область измерения — залитый прямоугольник, как в TradingView.
        ctx.fillStyle = fill;
        ctx.fillRect(left, top, width, height);

        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;
        ctx.strokeRect(
            Math.round(left) + 0.5,
            Math.round(top) + 0.5,
            Math.max(0, Math.round(width) - 1),
            Math.max(0, Math.round(height) - 1)
        );

        ctx.fillStyle = accent;
        for (const p of [a, b]) {
            ctx.beginPath();
            ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2);
            ctx.fill();
        }

        const bars = Math.round(Math.abs(
            (d.points[1].logical || 0) - (d.points[0].logical || 0)
        ));

        let duration = '';
        if (d.points[0].time != null && d.points[1].time != null) {
            const seconds = Math.abs(d.points[1].time - d.points[0].time);
            if (seconds > 0) duration = ` · ${formatDuration(seconds)}`;
        }

        const sign = delta >= 0 ? '+' : '-';
        const line1 = `${sign}${formatPrice(Math.abs(delta))} (${sign}${Math.abs(percent).toFixed(2)}%)`;
        const line2 = `${bars} бар${duration}`;
        const fontSize = 11;

        ctx.font = `${fontSize}px ${FONT_STACK}`;
        const boxWidth = Math.max(
            ctx.measureText(line1).width,
            ctx.measureText(line2).width
        ) + 16;
        const boxHeight = 38;

        let boxLeft = b.x + 10;
        if (boxLeft + boxWidth > pane.width - 4) boxLeft = b.x - boxWidth - 10;
        if (boxLeft < 4) boxLeft = 4;

        let boxTop = b.y - boxHeight - 10;
        if (boxTop < 4) boxTop = b.y + 10;
        if (boxTop + boxHeight > pane.height - 4) boxTop = pane.height - boxHeight - 4;

        ctx.fillStyle = 'rgba(19, 23, 34, 0.94)';
        ctx.fillRect(boxLeft, boxTop, boxWidth, boxHeight);

        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;
        ctx.strokeRect(boxLeft + 0.5, boxTop + 0.5, boxWidth - 1, boxHeight - 1);

        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = accent;
        ctx.fillText(line1, boxLeft + 8, boxTop + 12);
        ctx.fillStyle = '#d1d4dc';
        ctx.fillText(line2, boxLeft + 8, boxTop + 27);
        ctx.restore();

        if (isSelected) drawHandles(d, color);
    }

    function drawMarquee(m) {
        const left = Math.min(m.startX, m.x);
        const top = Math.min(m.startY, m.y);
        const width = Math.abs(m.x - m.startX);
        const height = Math.abs(m.y - m.startY);

        ctx.save();
        ctx.fillStyle = 'rgba(41, 98, 255, 0.12)';
        ctx.fillRect(left, top, width, height);

        ctx.strokeStyle = 'rgba(41, 98, 255, 0.9)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(Math.round(left) + 0.5, Math.round(top) + 0.5, width, height);
        ctx.restore();
    }

    function drawPriceBadge(d, pane, canvasWidth) {
        const y = series.priceToCoordinate(d.points[0].price);
        if (y == null || y < 0 || y > pane.height) return;

        const color = selectedIds.has(d.id) ? COLOR_SELECTED : (d.color || COLOR_DEFAULT);
        const text = formatPrice(d.points[0].price);

        ctx.font = `11px ${FONT_STACK}`;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';

        const padding = 4;
        const boxHeight = 16;
        const boxWidth = ctx.measureText(text).width + padding * 2;

        let x = pane.width + 2;
        if (x + boxWidth > canvasWidth - 2) x = canvasWidth - boxWidth - 2;
        const boxY = Math.min(Math.max(y - boxHeight / 2, 0), pane.height - boxHeight);

        ctx.fillStyle = color;
        ctx.fillRect(x, boxY, boxWidth, boxHeight);

        ctx.fillStyle = '#ffffff';
        ctx.fillText(text, x + padding, boxY + boxHeight / 2 + 0.5);
    }

    // ПОПАДАНИЕ КУРСОРОМ
    function distanceToSegment(px, py, x1, y1, x2, y2) {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const lengthSq = dx * dx + dy * dy;

        if (lengthSq === 0) return Math.hypot(px - x1, py - y1);

        let t = ((px - x1) * dx + (py - y1) * dy) / lengthSq;
        t = Math.max(0, Math.min(1, t));

        return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    }

    function pointInPolygon(px, py, polygon) {
        let inside = false;

        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const xi = polygon[i].x;
            const yi = polygon[i].y;
            const xj = polygon[j].x;
            const yj = polygon[j].y;

            const intersects = ((yi > py) !== (yj > py)) &&
                (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);

            if (intersects) inside = !inside;
        }

        return inside;
    }

    function hitTest(x, y) {
        // Сверху лежат последние нарисованные объекты — их и проверяем первыми
        for (let i = drawings.length - 1; i >= 0; i--) {
            const d = drawings[i];

            if (d.type === 'hline') {
                const yy = series.priceToCoordinate(d.points[0].price);
                if (yy != null && Math.abs(y - yy) <= HIT_TOLERANCE) return d.id;

            } else if (d.type === 'trend' || d.type === 'arrow') {
                const a = pointXY(d.points[0]);
                const b = pointXY(d.points[1]);
                if (a && b && distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= HIT_TOLERANCE) {
                    return d.id;
                }

            } else if (d.type === 'measure') {
                const a = pointXY(d.points[0]);
                const b = pointXY(d.points[1]);
                if (!a || !b) continue;

                const left = Math.min(a.x, b.x) - HIT_TOLERANCE;
                const right = Math.max(a.x, b.x) + HIT_TOLERANCE;
                const top = Math.min(a.y, b.y) - HIT_TOLERANCE;
                const bottom = Math.max(a.y, b.y) + HIT_TOLERANCE;

                if (x >= left && x <= right && y >= top && y <= bottom) {
                    return d.id;
                }

            } else if (d.type === 'channel') {
                const q = channelPoints(d);
                if (!q) continue;

                if (distanceToSegment(x, y, q.a.x, q.a.y, q.b.x, q.b.y) <= HIT_TOLERANCE) {
                    return d.id;
                }

                if (q.c && q.d) {
                    if (distanceToSegment(x, y, q.c.x, q.c.y, q.d.x, q.d.y) <= HIT_TOLERANCE) {
                        return d.id;
                    }
                    if (pointInPolygon(x, y, [q.a, q.b, q.d, q.c])) {
                        return d.id;
                    }
                }

            } else if (d.type === 'rect') {
                const a = pointXY(d.points[0]);
                const b = pointXY(d.points[1]);
                if (!a || !b) continue;

                const left = Math.min(a.x, b.x);
                const right = Math.max(a.x, b.x);
                const top = Math.min(a.y, b.y);
                const bottom = Math.max(a.y, b.y);

                if (x >= left - HIT_TOLERANCE && x <= right + HIT_TOLERANCE &&
                    y >= top - HIT_TOLERANCE && y <= bottom + HIT_TOLERANCE) {
                    return d.id;
                }

            } else if (d.type === 'fib') {
                const a = pointXY(d.points[0]);
                const b = pointXY(d.points[1]);
                if (!a || !b) continue;

                const left = Math.min(a.x, b.x);
                const right = Math.max(a.x, b.x);
                if (x < left - HIT_TOLERANCE || x > right + HIT_TOLERANCE) continue;

                const price0 = d.points[0].price;
                const price1 = d.points[1].price;

                for (const level of FIB_LEVELS) {
                    const ly = series.priceToCoordinate(price0 + (price1 - price0) * level);
                    if (ly != null && Math.abs(y - ly) <= HIT_TOLERANCE) return d.id;
                }

            } else if (d.type === 'brush') {
                const points = brushScreenPoints(d).filter(Boolean);
                for (let j = 0; j < points.length - 1; j++) {
                    const p1 = points[j];
                    const p2 = points[j + 1];
                    if (distanceToSegment(x, y, p1.x, p1.y, p2.x, p2.y) <= HIT_TOLERANCE) {
                        return d.id;
                    }
                }

            } else if (d.type === 'text') {
                const box = textBox(d);
                if (box &&
                    x >= box.left && x <= box.left + box.width &&
                    y >= box.top && y <= box.top + box.height) {
                    return d.id;
                }
            }
        }
        return null;
    }

    function findDrawing(id) {
        return drawings.find(d => d.id === id) || null;
    }

    function handlePoints(d) {
        if (drawsHandles(d)) {
            return d.points.map(pointXY);
        }
        return [];
    }

    function handleHitTest(d, x, y) {
        const points = handlePoints(d);
        for (let i = 0; i < points.length; i++) {
            const p = points[i];
            if (!p) continue;
            if (Math.hypot(x - p.x, y - p.y) <= HANDLE_HIT) return i;
        }
        return -1;
    }

    // Упрощение кисти по алгоритму Рамера — Дугласа — Пекера.
    function simplifyBrush(points) {
        if (points.length <= 2) return points;

        const screen = points.map(pointXY);
        if (screen.some(p => !p)) return points;

        const keep = new Array(points.length).fill(false);
        keep[0] = true;
        keep[points.length - 1] = true;

        const split = (first, last) => {
            let maxDist = 0;
            let index = -1;

            for (let i = first + 1; i < last; i++) {
                const dist = distanceToSegment(
                    screen[i].x, screen[i].y,
                    screen[first].x, screen[first].y,
                    screen[last].x, screen[last].y
                );
                if (dist > maxDist) {
                    maxDist = dist;
                    index = i;
                }
            }

            if (maxDist > BRUSH_SIMPLIFY_EPSILON && index !== -1) {
                keep[index] = true;
                split(first, index);
                split(index, last);
            }
        };

        split(0, points.length - 1);

        return points.filter((_, i) => keep[i]);
    }

    // ГРАНИЦЫ И РАМКА ВЫДЕЛЕНИЯ
    function drawingBounds(d) {
        const points = [];

        if (d.type === 'hline') {
            const y = series.priceToCoordinate(d.points[0].price);
            if (y == null) return null;
            return { left: 0, right: paneSize().width, top: y, bottom: y };
        }

        if (d.type === 'text') {
            const box = textBox(d);
            if (!box) return null;
            return {
                left: box.left,
                right: box.left + box.width,
                top: box.top,
                bottom: box.top + box.height,
            };
        }

        if (d.type === 'channel') {
            const q = channelPoints(d);
            if (!q) return null;
            points.push(q.a, q.b);
            if (q.c && q.d) points.push(q.c, q.d);
        } else if (d.type === 'fib') {
            const a = pointXY(d.points[0]);
            const b = pointXY(d.points[1]);
            if (!a || !b) return null;
            points.push(a, b);
        } else {
            for (const p of d.points) {
                const xy = pointXY(p);
                if (xy) points.push(xy);
            }
        }

        if (points.length === 0) return null;

        return {
            left: Math.min(...points.map(p => p.x)),
            right: Math.max(...points.map(p => p.x)),
            top: Math.min(...points.map(p => p.y)),
            bottom: Math.max(...points.map(p => p.y)),
        };
    }

    function drawingsInMarquee(m) {
        const left = Math.min(m.startX, m.x);
        const right = Math.max(m.startX, m.x);
        const top = Math.min(m.startY, m.y);
        const bottom = Math.max(m.startY, m.y);

        const ids = [];

        for (const d of drawings) {
            const b = drawingBounds(d);
            if (!b) continue;

            const intersects =
                b.right >= left &&
                b.left <= right &&
                b.bottom >= top &&
                b.top <= bottom;

            if (intersects) ids.push(d.id);
        }

        return ids;
    }

    // ДЕЙСТВИЯ
    function uid() {
        return 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    }

    function addDrawing(drawing) {
        drawings.push(drawing);
        selectedIds = new Set([drawing.id]);
        persist();
        dirty = true;

        // Кисть остаётся активной, чтобы рисовать несколько штрихов подряд.
        if (tool === 'brush') {
            selectedIds = new Set();
            draft = null;
            painting = false;
            dirty = true;
            return;
        }

        // Остальные инструменты после завершения возвращают курсор.
        if (tool !== 'cursor') {
            tool = 'cursor';
            draft = null;
            painting = false;
            updateToolbarActive();
            container.style.cursor = 'default';
        }
    }

    function setSelection(ids) {
        selectedIds = new Set(ids);
        dirty = true;
    }

    function deleteSelected() {
        if (selectedIds.size === 0) return;
        drawings = drawings.filter(d => !selectedIds.has(d.id));
        selectedIds = new Set();
        persist();
        dirty = true;
    }

    // ДИАЛОГИ
    // Свои окна вместо window.prompt/confirm: браузер может их заблокировать.
    let dialogEl = null;

    function closeDialog() {
        if (!dialogEl) return;
        dialogEl.remove();
        dialogEl = null;
    }

    function createDialog({ title, message, input, initialValue, confirmLabel, danger, onConfirm }) {
        closeDialog();

        const overlay = document.createElement('div');
        overlay.className = 'dt-modal-overlay';

        const modal = document.createElement('div');
        modal.className = 'dt-modal';

        const heading = document.createElement('h3');
        heading.className = 'dt-modal-title';
        heading.textContent = title;
        modal.appendChild(heading);

        if (message) {
            const text = document.createElement('p');
            text.className = 'dt-modal-text';
            text.textContent = message;
            modal.appendChild(text);
        }

        let field = null;
        if (input) {
            field = document.createElement('input');
            field.type = 'text';
            field.className = 'dt-modal-input';
            field.value = initialValue || '';
            modal.appendChild(field);
        }

        const actions = document.createElement('div');
        actions.className = 'dt-modal-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'dt-modal-btn secondary';
        cancelBtn.textContent = 'Отмена';

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'dt-modal-btn ' + (danger ? 'danger' : 'primary');
        confirmBtn.textContent = confirmLabel;

        actions.append(cancelBtn, confirmBtn);
        modal.appendChild(actions);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        dialogEl = overlay;

        const submit = () => {
            const value = field ? field.value : null;
            closeDialog();
            onConfirm(value);
        };

        cancelBtn.addEventListener('click', closeDialog);
        confirmBtn.addEventListener('click', submit);

        overlay.addEventListener('mousedown', (e) => {
            if (e.target === overlay) closeDialog();
        });

        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeDialog();
            } else if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                submit();
            }
        });

        if (field) {
            field.focus();
            field.select();
        } else {
            confirmBtn.focus();
        }
    }

    function openTextDialog(initialValue, onConfirm) {
        createDialog({
            title: 'Текст на графике',
            input: true,
            initialValue,
            confirmLabel: 'OK',
            onConfirm,
        });
    }

    function openConfirmDialog(message, onConfirm) {
        createDialog({
            title: 'Очистить разметку',
            message,
            confirmLabel: 'Удалить',
            danger: true,
            onConfirm,
        });
    }

    function clearAll() {
        if (drawings.length === 0) return;
        drawings = [];
        selectedIds = new Set();
        draft = null;
        painting = false;
        marquee = null;
        quickMeasure = null;
        persist();
        dirty = true;
    }

    function requestClearAll() {
        if (drawings.length === 0) return;
        openConfirmDialog(
            'Удалить всю разметку на этом инструменте и таймфрейме?',
            clearAll
        );
    }

    function setTool(nextTool) {
        tool = nextTool;
        draft = null;
        painting = false;
        marquee = null;
        quickMeasure = null;
        hoverId = null;
        selectedIds = new Set();

        updateToolbarActive();

        container.style.cursor = tool === 'cursor' ? 'default' : 'crosshair';
        dirty = true;
    }

    function updateToolbarActive() {
        if (!toolbar) return;
        toolbar.querySelectorAll('[data-tool]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tool === tool);
        });
    }

    function updateStylePanel() {
        if (!toolbar) return;

        toolbar.querySelectorAll('.dt-color').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.color === style.color);
        });

        toolbar.querySelectorAll('.dt-width').forEach(btn => {
            btn.classList.toggle('active', Number(btn.dataset.width) === style.width);
        });

        const styleBtn = toolbar.querySelector('#dt-style');
        if (styleBtn) styleBtn.style.color = style.color;
    }

    function applyStyleToSelection() {
        if (selectedIds.size === 0) return;

        for (const d of drawings) {
            if (!selectedIds.has(d.id)) continue;
            d.color = style.color;
            d.width = style.width;
        }

        persist();
        dirty = true;
    }

    function onStyleChange(next) {
        style = { ...style, ...next };
        saveStyle();
        updateStylePanel();
        applyStyleToSelection();
    }

    function applyShiftConstraint(point, e, activeDraft) {
        if (!point || !e.shiftKey || !activeDraft) return point;
        if (!SHIFT_HORIZONTAL_TOOLS.has(activeDraft.type)) return point;
        if (activeDraft.points.length !== 1) return point;

        const first = activeDraft.points[0];
        if (!first) return point;

        return { ...point, price: first.price };
    }

    function startMarquee(x, y) {
        marquee = { startX: x, startY: y, x, y };
        // Во время рамки магнит на крест отключаем.
        clearMagneticCrosshair();
        container.style.cursor = 'crosshair';
        dirty = true;
    }

    // Магнит при захвате: сдвигаем фигуру, не меняя её форму.
    function snapOnGrab(item, x, y) {
        const d = findDrawing(item.id);
        if (!d) return;

        if (d.type === 'hline') {
            const snapped = snapToCandle(x, y);
            if (snapped) {
                d.points[0].price = snapped.price;
                dirty = true;
            }
            return;
        }

        const rawPrice = series.coordinateToPrice(y);
        const snapped = snapToCandle(x, y);
        if (rawPrice == null || !snapped) return;

        const delta = snapped.price - rawPrice;
        if (delta === 0) return;

        for (const p of d.points) {
            p.price += delta;
        }
        dirty = true;
    }

    function finishBrush(points) {
        if (points.length < 2) return;

        const simplified = simplifyBrush(points);
        if (simplified.length < 2) return;

        addDrawing({
            id: uid(),
            type: 'brush',
            points: simplified,
            color: style.color,
            width: style.width,
        });
    }

    // МЫШЬ
    function onMouseDown(e) {
        if (dialogEl) return;
        if (e.button !== 0) return;
        if (toolbar && toolbar.contains(e.target)) return;

        const { x, y } = eventPos(e);
        const pane = paneSize();
        const inPane = x >= 0 && y >= 0 && x <= pane.width && y <= pane.height;
        if (!inPane) return;

        lastPointer = { x, y };
        updateMagneticCrosshair(x, y, e.ctrlKey);

        if (tool === 'cursor') {
            const single = selectedIds.size === 1 ? findDrawing(Array.from(selectedIds)[0]) : null;
            const handleIndex = single ? handleHitTest(single, x, y) : -1;

            if (single && handleIndex >= 0) {
                if (e.ctrlKey) {
                    let point = makePoint(x, y, true);

                    if (point && e.shiftKey && SHIFT_HORIZONTAL_TOOLS.has(single.type)) {
                        const other = single.points[handleIndex === 0 ? 1 : 0];
                        if (other) point = { ...point, price: other.price };
                    }

                    if (point) {
                        single.points[handleIndex] = point;
                    }
                }

                dragging = {
                    mode: 'handle',
                    id: single.id,
                    index: handleIndex,
                    startX: x,
                    startY: y,
                };
                container.style.cursor = 'grabbing';
                e.preventDefault();
                e.stopPropagation();
                dirty = true;
                return;
            }

            const id = hitTest(x, y);

            if (id) {
                e.preventDefault();
                e.stopPropagation();

                if (!selectedIds.has(id)) {
                    setSelection([id]);
                }

                const items = Array.from(selectedIds)
                    .map(selectedId => {
                        const d = findDrawing(selectedId);
                        if (!d) return null;
                        return {
                            id: selectedId,
                            type: d.type,
                            screenPoints: d.points.map(p => pointXY(p)),
                        };
                    })
                    .filter(Boolean);

                dragging = {
                    mode: 'move',
                    startX: x,
                    startY: y,
                    items,
                };

                if (e.ctrlKey && items.length === 1) {
                    snapOnGrab(items[0], x, y);
                }

                container.style.cursor = 'grabbing';
                dirty = true;
                return;
            }

            // Без Ctrl пустое место отдаём графику для панорамирования.
            if (!e.ctrlKey && !e.shiftKey) {
                if (selectedIds.size > 0) {
                    selectedIds = new Set();
                    dirty = true;
                }
                return;
            }

            // Ctrl + ЛКМ — рамка выделения
            if (e.ctrlKey) {
                e.preventDefault();
                e.stopPropagation();
                startMarquee(x, y);
                return;
            }

            // Shift + ЛКМ — быстрое измерение, как в TradingView
            const start = makePoint(x, y, false);
            if (!start) return;

            e.preventDefault();
            e.stopPropagation();
            quickMeasure = { start, current: start, startX: x, startY: y };
            container.style.cursor = 'crosshair';
            dirty = true;
            return;
        }

        e.preventDefault();
        e.stopPropagation();

        const point = makePoint(x, y, e.ctrlKey);
        if (!point) return;

        if (tool === 'hline') {
            addDrawing({
                id: uid(),
                type: 'hline',
                points: [{ price: point.price }],
                color: style.color,
                width: style.width,
            });
            return;
        }

        if (tool === 'brush') {
            draft = { type: 'brush', points: [point], cursor: point, lastScreen: { x, y } };
            painting = true;
            dirty = true;
            return;
        }

        if (tool === 'text') {
            const target = point;
            openTextDialog('', (text) => {
                const trimmed = String(text || '').trim();
                if (!trimmed) return;

                addDrawing({
                    id: uid(),
                    type: 'text',
                    points: [target],
                    text: trimmed,
                    color: style.color,
                    width: style.width,
                });
            });
            return;
        }

        if (POINTS_NEEDED[tool]) {
            if (!draft) {
                draft = { type: tool, points: [point], cursor: point };
                dirty = true;
                return;
            }

            const nextPoint = applyShiftConstraint(point, e, draft);
            draft.points.push(nextPoint);
            draft.cursor = nextPoint;

            const needed = POINTS_NEEDED[draft.type] || 2;
            if (draft.points.length >= needed) {
                addDrawing({
                    id: uid(),
                    type: draft.type,
                    points: draft.points,
                    color: style.color,
                    width: style.width,
                });
                draft = null;
            }

            dirty = true;
        }
    }

    function onMouseMove(e) {
        if (dialogEl) return;

        const { x, y } = eventPos(e);
        lastPointer = { x, y };

        updateMagneticCrosshair(x, y, e.ctrlKey && !marquee);

        if (quickMeasure) {
            const point = makePoint(x, y, e.ctrlKey);
            if (point) {
                quickMeasure.current = point;
                dirty = true;
            }
            return;
        }

        if (marquee) {
            marquee.x = x;
            marquee.y = y;
            dirty = true;
            return;
        }

        if (dragging) {
            const dx = x - dragging.startX;
            const dy = e.shiftKey ? 0 : y - dragging.startY;

            if (dragging.mode === 'handle') {
                const d = findDrawing(dragging.id);
                if (d) {
                    let point = makePoint(x, y, e.ctrlKey);

                    // Shift на ручке выравнивает точку по горизонтали.
                    if (point && e.shiftKey && SHIFT_HORIZONTAL_TOOLS.has(d.type)) {
                        const other = d.points[dragging.index === 0 ? 1 : 0];
                        if (other) point = { ...point, price: other.price };
                    }

                    if (point) {
                        d.points[dragging.index] = point;
                        dirty = true;
                    }
                }
                return;
            }

            const allowSnap = dragging.items.length === 1;

            for (const item of dragging.items) {
                const d = findDrawing(item.id);
                if (!d) continue;

                if (d.type === 'hline') {
                    const start = item.screenPoints[0];
                    if (!start) continue;

                    let price = series.coordinateToPrice(start.y + dy);
                    if (price == null) continue;

                    if (allowSnap && e.ctrlKey) {
                        const snapped = snapToCandle(start.x + dx, start.y + dy);
                        if (snapped) price = snapped.price;
                    }

                    d.points[0].price = Number(price);
                } else {
                    const start = item.screenPoints[0];

                    // При магните сдвигаем фигуру целиком, чтобы не искажать форму.
                    let snapDelta = 0;
                    if (allowSnap && e.ctrlKey && start) {
                        const raw = makePoint(start.x + dx, start.y + dy, false);
                        const snapped = snapToCandle(start.x + dx, start.y + dy);
                        if (raw && snapped) snapDelta = snapped.price - raw.price;
                    }

                    const moved = item.screenPoints.map(sp => {
                        if (!sp) return null;
                        return makePoint(sp.x + dx, sp.y + dy, false);
                    });

                    if (moved.every(Boolean)) {
                        d.points = moved.map(p => (
                            snapDelta ? { ...p, price: p.price + snapDelta } : p
                        ));
                    }
                }
            }

            dirty = true;
            return;
        }

        if (draft && draft.type === 'brush' && painting) {
            const inside = x >= 0 && y >= 0 &&
                x <= container.clientWidth && y <= container.clientHeight;
            if (!inside) return;

            const last = draft.lastScreen;
            if (!last || Math.hypot(x - last.x, y - last.y) >= BRUSH_MIN_DIST) {
                const point = makePoint(x, y, false);
                if (point && draft.points.length < 2000) {
                    draft.points.push(point);
                    draft.cursor = point;
                    draft.lastScreen = { x, y };
                    dirty = true;
                }
            }
            return;
        }

        if (draft && draft.type !== 'brush' && draft.points.length > 0) {
            const inside = x >= 0 && y >= 0 &&
                x <= container.clientWidth && y <= container.clientHeight;
            if (!inside) return;

            const point = makePoint(x, y, e.ctrlKey);
            if (point) {
                draft.cursor = applyShiftConstraint(point, e, draft);
                dirty = true;
            }
            return;
        }

        if (tool === 'cursor') {
            // Пока зажата кнопка мыши, курсором управляет график.
            if (e.buttons !== 0) return;

            const pane = paneSize();
            const inPane = x >= 0 && y >= 0 && x <= pane.width && y <= pane.height;
            const id = inPane ? hitTest(x, y) : null;

            if (id !== hoverId) {
                hoverId = id;
                dirty = true;
            }

            let cursor = id ? 'move' : 'default';

            if (id && selectedIds.size === 1 && selectedIds.has(id)) {
                const d = findDrawing(id);
                if (d && handleHitTest(d, x, y) >= 0) cursor = 'crosshair';
            }

            container.style.cursor = cursor;
        }
    }

    function onMouseUp() {
        if (dialogEl) return;

        if (draft && draft.type === 'brush' && painting) {
            painting = false;
            const points = draft.points;
            draft = null;
            finishBrush(points);
            dirty = true;
            return;
        }

        if (quickMeasure) {
            quickMeasure = null;
            container.style.cursor = 'default';
            dirty = true;
            return;
        }

        if (marquee) {
            const box = marquee;
            marquee = null;

            const width = Math.abs(box.x - box.startX);
            const height = Math.abs(box.y - box.startY);

            if (width < 4 && height < 4) {
                selectedIds = new Set();
            } else {
                setSelection(drawingsInMarquee(box));
            }

            container.style.cursor = 'default';
            dirty = true;
            return;
        }

        if (!dragging) return;
        dragging = null;
        persist();
        dirty = true;
        container.style.cursor = 'default';
    }

    function onMouseLeave() {
        lastPointer = null;
        clearMagneticCrosshair();

        if (hoverId) {
            hoverId = null;
            dirty = true;
        }
    }

    function onDoubleClick(e) {
        if (dialogEl) return;
        if (tool !== 'cursor') return;

        const { x, y } = eventPos(e);
        const id = hitTest(x, y);
        if (!id) return;

        const d = findDrawing(id);
        if (!d || d.type !== 'text') return;

        e.preventDefault();
        e.stopPropagation();

        openTextDialog(d.text || '', (next) => {
            const trimmed = String(next || '').trim();
            if (!trimmed) return;

            d.text = trimmed;
            persist();
            dirty = true;
        });
    }

    // КЛАВИАТУРА
    function onKeyDown(e) {
        // Пока открыт диалог, горячие клавиши графика не работают.
        if (dialogEl) return;

        const target = e.target;
        const isTyping = target && (
            target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable
        );
        if (isTyping) return;

        // Ctrl сразу включает магнит, даже без движения мыши.
        if (e.key === 'Control' && lastPointer && !marquee) {
            updateMagneticCrosshair(lastPointer.x, lastPointer.y, true);
        }

        const shortcuts = {
            v: 'cursor',
            h: 'hline',
            t: 'trend',
            a: 'arrow',
            c: 'channel',
            r: 'rect',
            f: 'fib',
            b: 'brush',
            x: 'text',
            m: 'measure',
        };
        const shortcut = shortcuts[e.key.toLowerCase()];

        if (shortcut && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            setTool(shortcut);
            return;
        }

        if (e.key === 'Escape') {
            if (draft || marquee || quickMeasure) {
                draft = null;
                painting = false;
                marquee = null;
                quickMeasure = null;
                dirty = true;
            } else if (selectedIds.size > 0) {
                selectedIds = new Set();
                dirty = true;
            } else if (tool !== 'cursor') {
                setTool('cursor');
            }
            return;
        }

        if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.size > 0) {
            e.preventDefault();
            deleteSelected();
        }
    }

    function onKeyUp(e) {
        if (e.key === 'Control') {
            // Возвращаем крест к мыши после отпускания Ctrl.
            if (lastPointer) {
                pointerCrosshair(lastPointer.x, lastPointer.y);
            } else {
                clearMagneticCrosshair();
            }
        }
    }

    // ЦИКЛ ОТРИСОВКИ
    // Lightweight Charts не сообщает обо всех изменениях, поэтому сравниваем подпись состояния.
    function frame() {
        try {
            resizeCanvas();

            const range = timeScale.getVisibleLogicalRange();
            const pane = paneSize();
            const middlePrice = pane.height > 0 ? series.coordinateToPrice(pane.height / 2) : null;

            const signature = [
                range ? range.from.toFixed(2) : '-',
                range ? range.to.toFixed(2) : '-',
                pane.width,
                pane.height,
                container.clientWidth,
                container.clientHeight,
                middlePrice == null ? '-' : middlePrice,
            ].join('|');

            if (dirty || signature !== lastSignature) {
                lastSignature = signature;
                dirty = false;
                render();
            }
        } catch (error) {
            // Не даём одному неудачному кадру остановить всю отрисовку
            console.error('Ошибка отрисовки разметки', error);
        } finally {
            requestAnimationFrame(frame);
        }
    }

    // ИНИЦИАЛИЗАЦИЯ
    function setupToolbar() {
        if (!toolbar) return;

        toolbar.querySelectorAll('[data-tool]').forEach(btn => {
            btn.addEventListener('click', () => setTool(btn.dataset.tool));
        });

        const deleteBtn = toolbar.querySelector('#dt-delete');
        if (deleteBtn) deleteBtn.addEventListener('click', deleteSelected);

        const clearBtn = toolbar.querySelector('#dt-clear');
        if (clearBtn) clearBtn.addEventListener('click', requestClearAll);

        const styleBtn = toolbar.querySelector('#dt-style');
        const stylePanel = toolbar.querySelector('#dt-style-panel');

        if (styleBtn && stylePanel) {
            styleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                stylePanel.classList.toggle('open');
            });

            document.addEventListener('click', (e) => {
                if (!stylePanel.contains(e.target) && !styleBtn.contains(e.target)) {
                    stylePanel.classList.remove('open');
                }
            });
        }

        toolbar.querySelectorAll('.dt-color').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                onStyleChange({ color: btn.dataset.color });
            });
        });

        toolbar.querySelectorAll('.dt-width').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                onStyleChange({ width: Number(btn.dataset.width) });
            });
        });
    }

    container.addEventListener('mousedown', onMouseDown, true);
    container.addEventListener('mouseleave', onMouseLeave);
    container.addEventListener('dblclick', onDoubleClick, true);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearMagneticCrosshair);

    reload();
    setupToolbar();
    updateStylePanel();
    setTool('cursor');
    requestAnimationFrame(frame);

    return {
        reload,
        shiftByBars,
        setTool,
        clearAll,
    };
}
