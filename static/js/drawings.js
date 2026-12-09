const STORAGE_KEY = 'stockvision_drawings_v1';
const HIT_TOLERANCE = 6;
const COLOR_DEFAULT = '#2962FF';
const COLOR_SELECTED = '#FFB74D';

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
    let draft = null;             // незаконченный объект (trend/rect)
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
            const previewPoints = [draft.points[0], draft.cursor];
            drawShape({ ...draft, points: previewPoints }, true);
        }

        ctx.restore();

        // Бейджи с ценой рисуем поверх шкалы цен
        for (const d of drawings) {
            if (d.type === 'hline') {
                drawPriceBadge(d, pane, canvasWidth);
            }
        }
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
        ctx.setLineDash(isPreview ? [5, 4] : []);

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

                if (isSelected) drawHandles([a, b], color);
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

                if (isSelected) drawHandles([a, b], color);
            }
        }

        ctx.setLineDash([]);
    }

    function drawHandles(points, color) {
        ctx.fillStyle = color;
        for (const p of points) {
            ctx.beginPath();
            ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
            ctx.fill();
        }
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
            }
        }
        return null;
    }

    function findDrawing(id) {
        return drawings.find(d => d.id === id) || null;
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
        persist();
        dirty = true;
    }

    function setTool(nextTool) {
        tool = nextTool;
        draft = null;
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
            const id = hitTest(x, y);

            if (id) {
                selectedId = id;
                const d = findDrawing(id);
                dragging = {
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

        if (tool === 'trend' || tool === 'rect') {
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
            return;
        }

        // --- Предпросмотр второго конца линии/прямоугольника ---
        if (draft && draft.points.length === 1) {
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
            container.style.cursor = id ? 'move' : 'default';
        }
    }

    function onMouseUp() {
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

        if (e.key === 'Escape') {
            if (draft) {
                draft = null;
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

        requestAnimationFrame(frame);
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
