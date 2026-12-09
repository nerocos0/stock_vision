const STORAGE_KEY = 'stockvision_drawings_v1';
const HIT_TOLERANCE = 6;
const HANDLE_RADIUS = 4;
const HANDLE_HIT = 9;
const BRUSH_MIN_DIST = 2.5;
const BRUSH_SIMPLIFY_EPSILON = 3.4;
const COLOR_DEFAULT = '#2962FF';
const COLOR_SELECTED = '#FFB74D';
const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_KEY_LEVELS = new Set([0, 0.5, 0.618, 1]);

export function createDrawingLayer({ chart, series, container, canvas, toolbar, scope }) {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        console.error('Не удалось получить 2d-контекст для слоя рисования');
        return null;
    }

    const timeScale = chart.timeScale();

    let drawings = [];            // все объекты текущего symbol+timeframe
    let tool = 'cursor';          // cursor | hline | trend | rect
    let selectedId = null;
    let draft = null;             // незаконченный объект (trend/rect/fib/brush)
    let painting = false;         // идёт рисование кистью
    let dragging = null;          // активное перетаскивание
    let hoverId = null;           // объект под курсором
    let dirty = true;             // нужно перерисовать
    let lastSignature = '';       // подпись состояния графика

    // ------------------------------------------
    // ХРАНИЛИЩЕ
    // ------------------------------------------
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

    function getScopeKey() {
        return typeof scope === 'function' ? String(scope()) : String(scope || 'default');
    }

    function reload() {
        const stored = loadAll()[getScopeKey()];
        drawings = Array.isArray(stored) ? stored : [];
        selectedId = null;
        draft = null;
        painting = false;
        dragging = null;
        hoverId = null;
        dirty = true;
    }

    // Вызывается, когда слева подгрузили старую историю:
    // индексы всех баров увеличились на count.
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

    // ------------------------------------------
    // КООРДИНАТЫ
    // ------------------------------------------
    function paneSize() {
        // Ширина области свечей = контейнер минус правая шкала цен.
        // Высота = контейнер минус нижняя шкала времени.
        const priceScaleWidth = series.priceScale().width() || 0;
        const timeScaleHeight = timeScale.height() || 0;
        return {
            width: Math.max(0, container.clientWidth - priceScaleWidth),
            height: Math.max(0, container.clientHeight - timeScaleHeight),
        };
    }

    function makePoint(x, y) {
        const price = series.coordinateToPrice(y);
        const logical = timeScale.coordinateToLogical(x);
        if (price == null || logical == null) return null;

        const time = timeScale.coordinateToTime(x);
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

    // ------------------------------------------
    // ОТРИСОВКА
    // ------------------------------------------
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

        ctx.restore();

        // Бейджи с ценой рисуем поверх шкалы цен
        for (const d of drawings) {
            if (d.type === 'hline') {
                drawPriceBadge(d, pane, canvasWidth);
            }
        }
    }

    function previewShape() {
        if (!draft) return null;
        if (draft.type === 'brush') {
            // Во время рисования показываем точки как есть: если упрощать
            // весь след на каждом движении, готовая часть линии «дрожит».
            // Сглаживание делаем один раз в onMouseUp.
            return draft;
        }
        return { ...draft, points: [draft.points[0], draft.cursor] };
    }

    function drawShape(d, isPreview) {
        const isSelected = !isPreview && d.id === selectedId;
        const color = isPreview
            ? COLOR_DEFAULT
            : (isSelected ? COLOR_SELECTED : (d.color || COLOR_DEFAULT));

        ctx.strokeStyle = color;
        ctx.lineWidth = isSelected ? 2 : 1.5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        // Кисть рисуем сразу сплошной линией, остальные инструменты — пунктиром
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

        // Полупрозрачная заливка между уровнями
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
        ctx.font = '10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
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

        // Боковые границы прямоугольника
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

        // Подписи уровней: если линии стоят слишком близко, часть подписей
        // пропускаем, иначе текст наезжает друг на друга.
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
            if (!current || !next) continue;

            const midX = (current.x + next.x) / 2;
            const midY = (current.y + next.y) / 2;
            ctx.quadraticCurveTo(current.x, current.y, midX, midY);
        }

        const last = points[points.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
    }

    function drawPriceBadge(d, pane, canvasWidth) {
        const y = series.priceToCoordinate(d.points[0].price);
        if (y == null || y < 0 || y > pane.height) return;

        const color = d.id === selectedId ? COLOR_SELECTED : (d.color || COLOR_DEFAULT);
        const text = formatPrice(d.points[0].price);

        ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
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

    // ------------------------------------------
    // ПОПАДАНИЕ КУРСОРОМ
    // ------------------------------------------
    function distanceToSegment(px, py, x1, y1, x2, y2) {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const lengthSq = dx * dx + dy * dy;

        if (lengthSq === 0) return Math.hypot(px - x1, py - y1);

        let t = ((px - x1) * dx + (py - y1) * dy) / lengthSq;
        t = Math.max(0, Math.min(1, t));

        return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    }

    function hitTest(x, y) {
        // Сверху лежат последние нарисованные объекты — их и проверяем первыми
        for (let i = drawings.length - 1; i >= 0; i--) {
            const d = drawings[i];

            if (d.type === 'hline') {
                const yy = series.priceToCoordinate(d.points[0].price);
                if (yy != null && Math.abs(y - yy) <= HIT_TOLERANCE) return d.id;

            } else if (d.type === 'trend') {
                const a = pointXY(d.points[0]);
                const b = pointXY(d.points[1]);
                if (a && b && distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= HIT_TOLERANCE) {
                    return d.id;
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
            }
        }
        return null;
    }

    function findDrawing(id) {
        return drawings.find(d => d.id === id) || null;
    }

    // Ручки редактирования есть у объектов с двумя опорными точками.
    function handlePoints(d) {
        if (d.type === 'trend' || d.type === 'rect' || d.type === 'fib') {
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

    // Упрощение кисти: выбрасываем точки, которые почти лежат на прямой
    // между соседними (алгоритм Рамера — Дугласа — Пекера).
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

    // ------------------------------------------
    // ДЕЙСТВИЯ
    // ------------------------------------------
    function uid() {
        return 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    }

    function addDrawing(drawing) {
        drawings.push(drawing);
        selectedId = drawing.id;
        persist();
        dirty = true;
    }

    function deleteSelected() {
        if (!selectedId) return;
        drawings = drawings.filter(d => d.id !== selectedId);
        selectedId = null;
        persist();
        dirty = true;
    }

    function clearAll() {
        if (drawings.length === 0) return;
        const ok = window.confirm('Удалить всю разметку на этом инструменте и таймфрейме?');
        if (!ok) return;
        drawings = [];
        selectedId = null;
        draft = null;
        painting = false;
        persist();
        dirty = true;
    }

    function setTool(nextTool) {
        tool = nextTool;
        draft = null;
        painting = false;
        hoverId = null;
        selectedId = null;

        if (toolbar) {
            toolbar.querySelectorAll('[data-tool]').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.tool === tool);
            });
        }

        container.style.cursor = tool === 'cursor' ? 'default' : 'crosshair';
        dirty = true;
    }

    // ------------------------------------------
    // МЫШЬ
    // ------------------------------------------
    function onMouseDown(e) {
        if (e.button !== 0) return;
        if (toolbar && toolbar.contains(e.target)) return;

        const { x, y } = eventPos(e);
        const pane = paneSize();
        const inPane = x >= 0 && y >= 0 && x <= pane.width && y <= pane.height;
        if (!inPane) return;

        // --- Режим выбора ---
        if (tool === 'cursor') {
            const selected = selectedId ? findDrawing(selectedId) : null;
            const handleIndex = selected ? handleHitTest(selected, x, y) : -1;

            // Потянули за ручку — двигаем только одну точку
            if (selected && handleIndex >= 0) {
                dragging = {
                    mode: 'handle',
                    id: selected.id,
                    index: handleIndex,
                    startX: x,
                    startY: y,
                    screenPoints: selected.points.map(p => pointXY(p)),
                };
                container.style.cursor = 'grabbing';
                e.preventDefault();
                e.stopPropagation();
                dirty = true;
                return;
            }

            const id = hitTest(x, y);

            if (id) {
                selectedId = id;
                const d = findDrawing(id);
                dragging = {
                    mode: 'move',
                    id,
                    startX: x,
                    startY: y,
                    type: d.type,
                    screenPoints: d.points.map(p => pointXY(p)),
                };
                container.style.cursor = 'grabbing';
                e.preventDefault();
                e.stopPropagation();
                dirty = true;
            } else if (selectedId) {
                selectedId = null;
                dirty = true;
            }
            return;
        }

        // --- Режим рисования: забираем клик себе ---
        e.preventDefault();
        e.stopPropagation();

        const point = makePoint(x, y);
        if (!point) return;

        if (tool === 'hline') {
            addDrawing({
                id: uid(),
                type: 'hline',
                points: [{ price: point.price }],
                color: COLOR_DEFAULT,
            });
            return;
        }

        if (tool === 'brush') {
            draft = { type: 'brush', points: [point], cursor: point, lastScreen: { x, y } };
            painting = true;
            dirty = true;
            return;
        }

        if (tool === 'trend' || tool === 'rect' || tool === 'fib') {
            if (!draft) {
                draft = { type: tool, points: [point], cursor: point };
                dirty = true;
            } else {
                addDrawing({
                    id: uid(),
                    type: draft.type,
                    points: [draft.points[0], point],
                    color: COLOR_DEFAULT,
                });
                draft = null;
            }
        }
    }

    function onMouseMove(e) {
        const { x, y } = eventPos(e);

        // --- Перетаскивание ---
        if (dragging) {
            const d = findDrawing(dragging.id);
            if (d) {
                if (dragging.mode === 'handle') {
                    const point = makePoint(x, y);
                    if (point) {
                        d.points[dragging.index] = point;
                        dirty = true;
                    }
                } else {
                    const dx = x - dragging.startX;
                    const dy = y - dragging.startY;

                    if (d.type === 'hline') {
                        const start = dragging.screenPoints[0];
                        if (start) {
                            const price = series.coordinateToPrice(start.y + dy);
                            if (price != null) d.points[0].price = Number(price);
                        }
                    } else {
                        const moved = dragging.screenPoints.map(sp => {
                            if (!sp) return null;
                            return makePoint(sp.x + dx, sp.y + dy);
                        });
                        if (moved.every(Boolean)) d.points = moved;
                    }
                    dirty = true;
                }
            }
            return;
        }

        // --- Свободное рисование кистью ---
        if (draft && draft.type === 'brush' && painting) {
            const inside = x >= 0 && y >= 0 &&
                x <= container.clientWidth && y <= container.clientHeight;
            if (!inside) return;

            const last = draft.lastScreen;
            if (!last || Math.hypot(x - last.x, y - last.y) >= BRUSH_MIN_DIST) {
                const point = makePoint(x, y);
                if (point && draft.points.length < 2000) {
                    draft.points.push(point);
                    draft.cursor = point;
                    draft.lastScreen = { x, y };
                    dirty = true;
                }
            }
            return;
        }

        // --- Предпросмотр второго конца линии/прямоугольника/Fibonacci ---
        if (draft && draft.type !== 'brush' && draft.points.length === 1) {
            const inside = x >= 0 && y >= 0 &&
                x <= container.clientWidth && y <= container.clientHeight;
            if (!inside) return;

            const point = makePoint(x, y);
            if (point) {
                draft.cursor = point;
                dirty = true;
            }
            return;
        }

        // --- Подсветка объекта под курсором в режиме выбора ---
        if (tool === 'cursor') {
            const pane = paneSize();
            const inPane = x >= 0 && y >= 0 && x <= pane.width && y <= pane.height;
            const id = inPane ? hitTest(x, y) : null;

            if (id !== hoverId) {
                hoverId = id;
                dirty = true;
            }

            let cursor = id ? 'move' : 'default';
            if (id && id === selectedId) {
                const d = findDrawing(id);
                if (d && handleHitTest(d, x, y) >= 0) cursor = 'crosshair';
            }
            container.style.cursor = cursor;
        }
    }

    function onMouseUp() {
        if (draft && draft.type === 'brush' && painting) {
            painting = false;
            const points = draft.points;
            draft = null;

            if (points.length >= 2) {
                const simplified = simplifyBrush(points);
                if (simplified.length >= 2) {
                    addDrawing({
                        id: uid(),
                        type: 'brush',
                        points: simplified,
                        color: COLOR_DEFAULT,
                    });
                }
            }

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
        if (hoverId) {
            hoverId = null;
            dirty = true;
        }
    }

    // ------------------------------------------
    // КЛАВИАТУРА
    // ------------------------------------------
    function onKeyDown(e) {
        const target = e.target;
        const isTyping = target && (
            target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable
        );
        if (isTyping) return;

        const shortcuts = {
            v: 'cursor',
            h: 'hline',
            t: 'trend',
            r: 'rect',
            f: 'fib',
            b: 'brush',
        };
        const shortcut = shortcuts[e.key.toLowerCase()];

        if (shortcut && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            setTool(shortcut);
            return;
        }

        if (e.key === 'Escape') {
            if (draft) {
                draft = null;
                painting = false;
                dirty = true;
            } else if (tool !== 'cursor') {
                setTool('cursor');
            }
            return;
        }

        if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
            e.preventDefault();
            deleteSelected();
        }
    }

    // ------------------------------------------
    // ЦИКЛ ОТРИСОВКИ
    // ------------------------------------------
    // Lightweight Charts не сообщает обо всех изменениях (например,
    // о перетаскивании шкалы цен), поэтому раз в кадр сравниваем
    // «подпись» состояния и перерисовываем только при изменениях.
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

    // ------------------------------------------
    // ИНИЦИАЛИЗАЦИЯ
    // ------------------------------------------
    function setupToolbar() {
        if (!toolbar) return;

        toolbar.querySelectorAll('[data-tool]').forEach(btn => {
            btn.addEventListener('click', () => setTool(btn.dataset.tool));
        });

        const deleteBtn = toolbar.querySelector('#dt-delete');
        if (deleteBtn) deleteBtn.addEventListener('click', deleteSelected);

        const clearBtn = toolbar.querySelector('#dt-clear');
        if (clearBtn) clearBtn.addEventListener('click', clearAll);
    }

    container.addEventListener('mousedown', onMouseDown, true);
    container.addEventListener('mouseleave', onMouseLeave);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);

    reload();
    setupToolbar();
    setTool('cursor');
    requestAnimationFrame(frame);

    return {
        reload,
        shiftByBars,
        setTool,
        clearAll,
    };
}
