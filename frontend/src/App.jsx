import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet-draw/dist/leaflet.draw.css';
import 'leaflet-draw';

const MOSCOW_CENTER = [55.760236, 37.618498];
const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Moscow',
});
const MONEY_FORMAT = new Intl.NumberFormat('ru-RU');

function formatDate(value) {
  if (!value) return 'Дата не указана';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Дата не указана' : DATE_FORMAT.format(date);
}

function formatPrice(value) {
  if (value === 0) return 'Бесплатно';
  if (value === null || value === undefined) return 'Цена не указана';
  return `${MONEY_FORMAT.format(value)} ₽`;
}

function getErrorMessage(body, status) {
  return body?.error?.message || body?.detail || `Ошибка сервера (${status})`;
}

async function getJson(url) {
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(getErrorMessage(body, response.status));
  return body;
}

function pointOnSegment(x, y, x1, y1, x2, y2) {
  const cross = (x - x1) * (y2 - y1) - (y - y1) * (x2 - x1);
  if (Math.abs(cross) > 1e-9) return false;
  const dot = (x - x1) * (x2 - x1) + (y - y1) * (y2 - y1);
  if (dot < -1e-9) return false;
  const lengthSquared = (x2 - x1) ** 2 + (y2 - y1) ** 2;
  return dot <= lengthSquared + 1e-9;
}

// Точка на границе считается находящейся внутри многоугольника.
function isPointInsidePolygon(longitude, latitude, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;

  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const xi = polygon[i].lng;
    const yi = polygon[i].lat;
    const xj = polygon[j].lng;
    const yj = polygon[j].lat;

    if (pointOnSegment(longitude, latitude, xi, yi, xj, yj)) return true;

    const intersects = (yi > latitude) !== (yj > latitude)
      && longitude < ((xj - xi) * (latitude - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }

  return inside;
}

function createPopup(event, genreName) {
  const root = document.createElement('div');
  root.className = 'map-popup';

  const title = document.createElement('strong');
  title.textContent = event.title || 'Без названия';
  root.appendChild(title);

  const date = document.createElement('span');
  date.textContent = formatDate(event.starts_at);
  root.appendChild(date);

  const venue = document.createElement('span');
  venue.textContent = event.venue?.formatted_address || event.venue?.name || 'Площадка не указана';
  root.appendChild(venue);

  const meta = document.createElement('span');
  meta.textContent = `${genreName} · ${formatPrice(event.price_rub)}`;
  root.appendChild(meta);
  return root;
}

function toEvent(feature) {
  const properties = feature.properties || {};
  const coordinates = feature.geometry?.coordinates || [];
  return {
    ...properties,
    id: feature.id || properties.id,
    longitude: coordinates[0],
    latitude: coordinates[1],
    venue: properties.venue || null,
  };
}

function buildFilterQuery({ genre, dateFrom, dateTo, polygon }) {
  const longitudes = polygon.map((point) => point.lng);
  const latitudes = polygon.map((point) => point.lat);
  const params = new URLSearchParams({
    bbox: [
      Math.min(...longitudes),
      Math.min(...latitudes),
      Math.max(...longitudes),
      Math.max(...latitudes),
    ].join(','),
    limit: '1000',
  });

  if (genre) params.set('genre_code', genre);
  if (dateFrom) params.set('starts_from', `${dateFrom}T00:00:00+03:00`);
  if (dateTo) {
    const nextDay = new Date(`${dateTo}T00:00:00`);
    nextDay.setDate(nextDay.getDate() + 1);
    const year = nextDay.getFullYear();
    const month = String(nextDay.getMonth() + 1).padStart(2, '0');
    const day = String(nextDay.getDate()).padStart(2, '0');
    params.set('starts_to', `${year}-${month}-${day}T00:00:00+03:00`);
  }
  return params;
}

export default function App() {
  const mapElementRef = useRef(null);
  const mapRef = useRef(null);
  const drawnItemsRef = useRef(null);
  const polygonRef = useRef(null);
  const markersRef = useRef(null);
  const markerByIdRef = useRef(new Map());

  const [polygon, setPolygon] = useState(null);
  const [genres, setGenres] = useState([]);
  const [genre, setGenre] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [results, setResults] = useState([]);
  const [selectedEventId, setSelectedEventId] = useState(null);
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [candidateCount, setCandidateCount] = useState(null);
  const [backendVersion, setBackendVersion] = useState('');

  const genreNames = useMemo(
    () => Object.fromEntries(genres.map((item) => [item.code, item.name])),
    [genres],
  );

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      getJson('/api/v1/meta/genres'),
      getJson('/api/v1/meta'),
    ]).then(([catalog, meta]) => {
      if (cancelled) return;
      setGenres(catalog.data || []);
      setBackendVersion(meta.backend_version || '');
    }).catch((loadError) => {
      if (!cancelled) setError(`Не удалось подключиться к API: ${loadError.message}`);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!mapElementRef.current || mapRef.current) return undefined;

    const map = L.map(mapElementRef.current, {
      center: MOSCOW_CENTER,
      zoom: 11,
      zoomControl: true,
      preferCanvas: true,
    });
    mapRef.current = map;

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);

    const drawnItems = new L.FeatureGroup();
    map.addLayer(drawnItems);
    drawnItemsRef.current = drawnItems;

    const drawControl = new L.Control.Draw({
      position: 'topleft',
      draw: {
        polygon: {
          allowIntersection: false,
          showArea: true,
          shapeOptions: { color: '#18a879', weight: 3, fillOpacity: 0.13 },
        },
        polyline: false,
        rectangle: false,
        circle: false,
        circlemarker: false,
        marker: false,
      },
      edit: { featureGroup: drawnItems, edit: true, remove: true },
    });
    map.addControl(drawControl);

    const readPolygon = () => {
      const layer = drawnItems.getLayers()[0];
      if (!layer) {
        polygonRef.current = null;
        setPolygon(null);
        setResults([]);
        setCandidateCount(null);
        setSelectedEventId(null);
        setStatus('idle');
        return;
      }
      const rings = layer.getLatLngs();
      const outerRing = Array.isArray(rings[0]) ? rings[0] : rings;
      const points = outerRing.map(({ lat, lng }) => ({ lat, lng }));
      polygonRef.current = points;
      setPolygon(points);
      setResults([]);
      setCandidateCount(null);
      setSelectedEventId(null);
      setStatus('ready');
    };

    map.on(L.Draw.Event.CREATED, (event) => {
      drawnItems.clearLayers();
      drawnItems.addLayer(event.layer);
      readPolygon();
      map.fitBounds(event.layer.getBounds(), { padding: [35, 35] });
    });
    map.on(L.Draw.Event.EDITED, readPolygon);
    map.on(L.Draw.Event.DELETED, readPolygon);

    markersRef.current = L.layerGroup().addTo(map);
    window.setTimeout(() => map.invalidateSize(), 100);

    return () => {
      map.remove();
      mapRef.current = null;
      drawnItemsRef.current = null;
      markersRef.current = null;
      markerByIdRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const markerLayer = markersRef.current;
    const map = mapRef.current;
    if (!markerLayer || !map) return;

    markerLayer.clearLayers();
    markerByIdRef.current.clear();

    results.forEach((event) => {
      if (!Number.isFinite(event.latitude) || !Number.isFinite(event.longitude)) return;
      const selected = event.id === selectedEventId;
      const marker = L.circleMarker([event.latitude, event.longitude], {
        radius: selected ? 9 : 6,
        color: '#ffffff',
        weight: 2,
        fillColor: selected ? '#f08c38' : '#168c68',
        fillOpacity: 1,
      });
      marker.bindPopup(createPopup(event, genreNames[event.genre_code] || event.genre_code || 'Событие'));
      marker.on('click', () => setSelectedEventId(event.id));
      marker.addTo(markerLayer);
      markerByIdRef.current.set(event.id, marker);
    });

    if (selectedEventId && markerByIdRef.current.has(selectedEventId)) {
      markerByIdRef.current.get(selectedEventId).openPopup();
    }
  }, [results, selectedEventId, genreNames]);

  const handleClearPolygon = useCallback(() => {
    drawnItemsRef.current?.clearLayers();
    polygonRef.current = null;
    setPolygon(null);
    setResults([]);
    setCandidateCount(null);
    setSelectedEventId(null);
    setError('');
    setStatus('idle');
  }, []);

  const handleSearch = useCallback(async () => {
    const selectedPolygon = polygonRef.current;
    if (!selectedPolygon || selectedPolygon.length < 3) {
      setError('Сначала нарисуйте на карте многоугольник минимум с тремя вершинами.');
      return;
    }
    if (dateFrom && dateTo && dateFrom > dateTo) {
      setError('Начальная дата не может быть позже конечной.');
      return;
    }

    setStatus('loading');
    setError('');
    setSelectedEventId(null);

    try {
      const params = buildFilterQuery({ genre, dateFrom, dateTo, polygon: selectedPolygon });
      const collection = await getJson(`/api/v1/events/geojson?${params.toString()}`);
      const candidates = (collection.features || []).map(toEvent);
      const inside = candidates.filter((event) => (
        Number.isFinite(event.longitude)
        && Number.isFinite(event.latitude)
        && isPointInsidePolygon(event.longitude, event.latitude, selectedPolygon)
      ));
      inside.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));

      setCandidateCount(candidates.length);
      setResults(inside);
      setStatus('done');
    } catch (searchError) {
      setError(`Не удалось выполнить поиск: ${searchError.message}`);
      setStatus('error');
    }
  }, [genre, dateFrom, dateTo]);

  const selectEvent = useCallback((event) => {
    setSelectedEventId(event.id);
    const map = mapRef.current;
    if (map && Number.isFinite(event.latitude) && Number.isFinite(event.longitude)) {
      map.panTo([event.latitude, event.longitude]);
      markerByIdRef.current.get(event.id)?.openPopup();
    }
  }, []);

  const polygonReady = polygon && polygon.length >= 3;

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="МосСобытия — на главную">
          <span className="brand-mark"><span /></span>
          <span className="brand-copy">
            <strong>МосСобытия</strong>
            <small>городская афиша на карте</small>
          </span>
        </a>
        <div className="topbar-right">
          <span className="api-indicator"><i /> API {backendVersion ? `v${backendVersion}` : 'подключение'}</span>
          <a className="docs-link" href="/docs" target="_blank" rel="noreferrer">Документация API ↗</a>
        </div>
      </header>

      <main className="page-content">
        <section className="intro">
          <div>
            <div className="eyebrow"><span /> ПОИСК ПО ТЕРРИТОРИИ</div>
            <h1>События там,<br className="mobile-break" /> где вам удобно</h1>
            <p>Обведите нужную область на карте — и найдите мероприятия внутри неё.</p>
          </div>
          <div className="intro-note">
            <span className="note-icon">⌖</span>
            <span><b>Ваш район — ваши события</b><small>Вы сами задаёте границы поиска</small></span>
          </div>
        </section>

        {error && (
          <div className="error-banner" role="alert">
            <span>!</span><p>{error}</p>
            <button type="button" onClick={() => setError('')} aria-label="Закрыть сообщение">×</button>
          </div>
        )}

        <section className="workspace">
          <div className="map-card panel">
            <div className="panel-heading map-heading">
              <div>
                <span className="section-kicker">01 / ОБЛАСТЬ ПОИСКА</span>
                <h2>Выберите место на карте</h2>
              </div>
              <div className={`polygon-state ${polygonReady ? 'is-ready' : ''}`}>
                <span />{polygonReady ? `${polygon.length} вершин` : 'Область не выбрана'}
              </div>
            </div>
            <div className="map-frame">
              <div ref={mapElementRef} className="map" aria-label="Карта для рисования области поиска" />
              {!polygonReady && (
                <div className="map-tip">
                  <span className="map-tip-icon">✎</span>
                  <span><b>Нарисуйте многоугольник</b><small>Нажмите на инструмент «Полигон» слева на карте и отметьте вершины</small></span>
                </div>
              )}
            </div>
            <div className="map-footer">
              <span><i className="legend-dot" /> События внутри выбранной области</span>
              <button type="button" className="text-button" onClick={handleClearPolygon} disabled={!polygonReady && results.length === 0}>Очистить карту</button>
            </div>
          </div>

          <aside className="side-column">
            <section className="filter-card panel">
              <div className="panel-heading">
                <div>
                  <span className="section-kicker">02 / ПАРАМЕТРЫ</span>
                  <h2>Настройте поиск</h2>
                </div>
                <span className="filter-symbol">☷</span>
              </div>

              <div className="field-group">
                <label htmlFor="genre">Категория события</label>
                <select id="genre" value={genre} onChange={(event) => setGenre(event.target.value)}>
                  <option value="">Все категории</option>
                  {genres.map((item) => <option value={item.code} key={item.code}>{item.name}</option>)}
                </select>
              </div>

              <div className="date-fields">
                <div className="field-group">
                  <label htmlFor="date-from">Дата с</label>
                  <input id="date-from" type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
                </div>
                <div className="field-group">
                  <label htmlFor="date-to">Дата по</label>
                  <input id="date-to" type="date" value={dateTo} min={dateFrom || undefined} onChange={(event) => setDateTo(event.target.value)} />
                </div>
              </div>

              <button className="search-button" type="button" onClick={handleSearch} disabled={!polygonReady || status === 'loading'}>
                {status === 'loading' ? <><span className="spinner" /> Ищем события…</> : <>Найти события <span>→</span></>}
              </button>
              <p className="filter-hint">Поиск выполняется среди опубликованных мероприятий с координатами площадки.</p>
            </section>

            <section className="results-card panel">
              <div className="results-heading">
                <div>
                  <span className="section-kicker">03 / РЕЗУЛЬТАТ</span>
                  <h2>Найденные события</h2>
                </div>
                <span className="result-count">{status === 'done' ? results.length : '—'}</span>
              </div>

              {status === 'idle' || status === 'ready' ? (
                <div className="empty-state">
                  <div className="empty-illustration"><span>⌕</span></div>
                  <b>Пока ничего не ищем</b>
                  <p>Нарисуйте область на карте и нажмите «Найти события».</p>
                </div>
              ) : null}

              {status === 'loading' && (
                <div className="empty-state loading-state"><span className="spinner large" /><b>Подбираем события</b><p>Проверяем мероприятия в выбранной области.</p></div>
              )}

              {status === 'error' && (
                <div className="empty-state"><b>Не удалось загрузить результаты</b><p>Проверьте соединение и попробуйте ещё раз.</p></div>
              )}

              {status === 'done' && results.length === 0 && (
                <div className="empty-state">
                  <div className="empty-illustration"><span>⌕</span></div>
                  <b>В этой области событий нет</b>
                  <p>Попробуйте расширить многоугольник или изменить фильтры.</p>
                </div>
              )}

              {status === 'done' && results.length > 0 && (
                <>
                  <p className="results-caption">Показано {results.length} из {candidateCount} событий в пределах охватывающего прямоугольника</p>
                  <div className="event-list">
                    {results.map((event) => (
                      <button
                        type="button"
                        className={`event-item ${selectedEventId === event.id ? 'is-selected' : ''}`}
                        key={event.id}
                        onClick={() => selectEvent(event)}
                      >
                        <span className="event-date"><b>{new Date(event.starts_at).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', timeZone: 'Europe/Moscow' })}</b></span>
                        <span className="event-info">
                          <b className="event-title">{event.title || 'Без названия'}</b>
                          <span>{genreNames[event.genre_code] || event.genre_code || 'Событие'}</span>
                          <small>{event.venue?.name || event.venue?.formatted_address || 'Площадка не указана'}</small>
                        </span>
                        <span className="event-price">{formatPrice(event.price_rub)}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </section>
          </aside>
        </section>

        <footer className="page-footer">
          <span>МосСобытия <i>·</i> учебный интерфейс геопоиска</span>
          <span>Карта © OpenStreetMap</span>
        </footer>
      </main>
    </div>
  );
}
