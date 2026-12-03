import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Feature from 'ol/Feature.js';
import OlMap from 'ol/Map.js';
import Overlay from 'ol/Overlay.js';
import View from 'ol/View.js';
import Draw from 'ol/interaction/Draw.js';
import Modify from 'ol/interaction/Modify.js';
import Snap from 'ol/interaction/Snap.js';
import Point from 'ol/geom/Point.js';
import TileLayer from 'ol/layer/Tile.js';
import VectorLayer from 'ol/layer/Vector.js';
import Cluster from 'ol/source/Cluster.js';
import OSM from 'ol/source/OSM.js';
import VectorSource from 'ol/source/Vector.js';
import CircleStyle from 'ol/style/Circle.js';
import Fill from 'ol/style/Fill.js';
import Stroke from 'ol/style/Stroke.js';
import Style from 'ol/style/Style.js';
import Text from 'ol/style/Text.js';
import { fromLonLat, toLonLat } from 'ol/proj.js';

const MOSCOW_CENTER = [37.618498, 55.760236];
const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Moscow',
});
const MONEY_FORMAT = new Intl.NumberFormat('ru-RU');

const polygonStyle = new Style({
  fill: new Fill({ color: 'rgba(24, 168, 121, 0.14)' }),
  stroke: new Stroke({ color: '#18a879', width: 3 }),
});

function eventMarkerStyle(selected = false) {
  return new Style({
    image: new CircleStyle({
      radius: selected ? 9 : 6,
      fill: new Fill({ color: selected ? '#f08c38' : '#168c68' }),
      stroke: new Stroke({ color: '#ffffff', width: 2 }),
    }),
  });
}

const clusterStyleCache = new Map();

function eventClusterStyle(clusterFeature) {
  const members = clusterFeature.get('features') || [];
  if (members.length <= 1) {
    return eventMarkerStyle(Boolean(members[0]?.get('selected')));
  }

  const selected = members.some((feature) => feature.get('selected'));
  const cacheKey = `${members.length}-${selected}`;
  if (!clusterStyleCache.has(cacheKey)) {
    const radius = members.length < 10 ? 17 : members.length < 100 ? 20 : 23;
    clusterStyleCache.set(cacheKey, new Style({
      image: new CircleStyle({
        radius,
        fill: new Fill({ color: selected ? '#e58a3a' : '#168c68' }),
        stroke: new Stroke({ color: '#ffffff', width: 3 }),
      }),
      text: new Text({
        text: String(members.length),
        font: '700 12px "DM Sans", sans-serif',
        fill: new Fill({ color: '#ffffff' }),
        textAlign: 'center',
        textBaseline: 'middle',
      }),
    }));
  }
  return clusterStyleCache.get(cacheKey);
}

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

function createPopup(event, genreName, onClose) {
  const root = document.createElement('div');
  root.className = 'map-popup-content';

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'map-popup-close';
  close.setAttribute('aria-label', 'Закрыть карточку');
  close.textContent = '×';
  close.addEventListener('click', onClose);
  root.appendChild(close);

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

function createClusterPopup(events, onSelect, onClose) {
  const root = document.createElement('div');
  root.className = 'map-popup-content map-cluster-popup-content';

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'map-popup-close';
  close.setAttribute('aria-label', 'Закрыть список событий');
  close.textContent = '×';
  close.addEventListener('click', onClose);
  root.appendChild(close);

  const title = document.createElement('strong');
  title.textContent = `События рядом: ${events.length}`;
  root.appendChild(title);

  const hint = document.createElement('span');
  hint.className = 'cluster-popup-hint';
  hint.textContent = 'Выберите мероприятие, чтобы открыть его карточку';
  root.appendChild(hint);

  const list = document.createElement('div');
  list.className = 'cluster-popup-list';
  events
    .slice()
    .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))
    .forEach((event) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'cluster-popup-event';

      const eventTitle = document.createElement('b');
      eventTitle.textContent = event.title || 'Без названия';
      item.appendChild(eventTitle);

      const eventDetails = document.createElement('span');
      const venue = event.venue?.name || event.venue?.formatted_address || 'Площадка не указана';
      eventDetails.textContent = `${formatDate(event.starts_at)} · ${venue}`;
      item.appendChild(eventDetails);

      item.addEventListener('click', () => onSelect(event));
      list.appendChild(item);
    });
  root.appendChild(list);
  return root;
}

function toEvent(feature) {
  const properties = feature.properties || {};
  const coordinates = feature.geometry?.coordinates || [];
  return {
    ...properties,
    id: feature.id ?? properties.id,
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

function readPolygonCoordinates(feature) {
  const ring = feature?.getGeometry()?.getCoordinates()?.[0] || [];
  if (ring.length < 4) return [];

  const coordinates = ring.slice();
  const first = coordinates[0];
  const last = coordinates[coordinates.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) coordinates.pop();

  return coordinates.map((coordinate) => {
    const [lng, lat] = toLonLat(coordinate);
    return { lng, lat };
  });
}

export default function App() {
  const mapElementRef = useRef(null);
  const popupElementRef = useRef(null);
  const mapRef = useRef(null);
  const polygonSourceRef = useRef(null);
  const markerSourceRef = useRef(null);
  const clusterSourceRef = useRef(null);
  const markerLayerRef = useRef(null);
  const drawInteractionRef = useRef(null);
  const modifyInteractionRef = useRef(null);
  const overlayRef = useRef(null);
  const polygonRef = useRef(null);
  const markerByIdRef = useRef(new Map());
  const drawModeRef = useRef('navigate');
  const popupModeRef = useRef('none');
  const genreNamesRef = useRef({});

  const [drawMode, setDrawMode] = useState('navigate');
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
    genreNamesRef.current = genreNames;
  }, [genreNames]);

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

    const polygonSource = new VectorSource({ wrapX: false });
    const markerSource = new VectorSource({ wrapX: false });
    const clusterSource = new Cluster({
      source: markerSource,
      distance: 42,
      minDistance: 16,
    });
    polygonSourceRef.current = polygonSource;
    markerSourceRef.current = markerSource;
    clusterSourceRef.current = clusterSource;

    const polygonLayer = new VectorLayer({ source: polygonSource, style: polygonStyle });
    polygonLayer.setZIndex(10);

    const markerLayer = new VectorLayer({
      source: clusterSource,
      style: eventClusterStyle,
    });
    markerLayer.setZIndex(20);
    markerLayerRef.current = markerLayer;

    const map = new OlMap({
      target: mapElementRef.current,
      layers: [
        new TileLayer({ source: new OSM() }),
        polygonLayer,
        markerLayer,
      ],
      view: new View({
        center: fromLonLat(MOSCOW_CENTER),
        zoom: 11,
        minZoom: 8,
        maxZoom: 19,
      }),
    });
    mapRef.current = map;

    const popupOverlay = new Overlay({
      element: popupElementRef.current,
      positioning: 'bottom-center',
      offset: [0, -14],
      stopEvent: true,
      autoPan: { animation: { duration: 250 } },
    });
    map.addOverlay(popupOverlay);
    overlayRef.current = popupOverlay;

    const hidePopup = () => {
      popupModeRef.current = 'none';
      popupOverlay.setPosition(undefined);
      if (popupElementRef.current) popupElementRef.current.hidden = true;
      setSelectedEventId(null);
    };

    const clearSearchResults = () => {
      setResults([]);
      setCandidateCount(null);
      setSelectedEventId(null);
      setStatus('ready');
      setError('');
      hidePopup();
    };

    const applyPolygon = (feature) => {
      const points = readPolygonCoordinates(feature);
      if (points.length < 3) return;
      polygonRef.current = points;
      setPolygon(points);
      clearSearchResults();
    };

    const drawInteraction = new Draw({
      source: polygonSource,
      type: 'Polygon',
      stopClick: true,
      style: polygonStyle,
    });
    drawInteraction.setActive(false);
    drawInteraction.on('drawstart', () => {
      polygonSource.clear();
      polygonRef.current = null;
      setPolygon(null);
      clearSearchResults();
    });
    drawInteraction.on('drawend', (event) => {
      polygonSource.getFeatures().slice().forEach((feature) => {
        if (feature !== event.feature) polygonSource.removeFeature(feature);
      });
      applyPolygon(event.feature);
      // Draw dispatches drawend before placing the feature in the VectorSource.
      // Deactivate it on the next task so the completed geometry is committed first.
      window.setTimeout(() => {
        drawInteraction.setActive(false);
        modifyInteraction.setActive(true);
      }, 0);
      drawModeRef.current = 'edit';
      setDrawMode('edit');
      const geometry = event.feature.getGeometry();
      if (geometry) map.getView().fit(geometry.getExtent(), {
        padding: [75, 75, 75, 75],
        maxZoom: 15,
        duration: 300,
      });
    });

    const modifyInteraction = new Modify({
      source: polygonSource,
      pixelTolerance: 12,
    });
    modifyInteraction.setActive(false);
    modifyInteraction.on('modifyend', () => {
      const feature = polygonSource.getFeatures()[0];
      if (feature) applyPolygon(feature);
    });

    const snapInteraction = new Snap({ source: polygonSource });
    map.addInteraction(drawInteraction);
    map.addInteraction(modifyInteraction);
    // Snap добавляется последним, чтобы первым обрабатывать перемещение указателя.
    map.addInteraction(snapInteraction);

    drawInteractionRef.current = drawInteraction;
    modifyInteractionRef.current = modifyInteraction;

    map.on('singleclick', (event) => {
      if (drawModeRef.current === 'draw') return;
      const hit = map.forEachFeatureAtPixel(event.pixel, (feature, layer) => (
        layer === markerLayer ? feature : undefined
      ));
      if (hit) {
        const members = hit.get('features') || [];
        const mapPopup = popupElementRef.current;
        if (!mapPopup) return;
        if (members.length > 1) {
          popupModeRef.current = 'cluster';
          setSelectedEventId(null);
          mapPopup.replaceChildren(createClusterPopup(
            members.map((feature) => feature.get('eventData')).filter(Boolean),
            (selectedEvent) => {
              const marker = markerByIdRef.current.get(selectedEvent.id);
              if (!marker) return;
              popupModeRef.current = 'event';
              setSelectedEventId(selectedEvent.id);
              mapPopup.replaceChildren(createPopup(
                selectedEvent,
                genreNamesRef.current[selectedEvent.genre_code] || selectedEvent.genre_code || 'Событие',
                hidePopup,
              ));
              mapPopup.hidden = false;
              popupOverlay.setPosition(marker.getGeometry().getCoordinates());
              markerLayer.changed();
            },
            hidePopup,
          ));
          mapPopup.hidden = false;
          popupOverlay.setPosition(hit.getGeometry().getCoordinates());
        } else if (members.length === 1) {
          const member = members[0];
          const selectedEvent = member.get('eventData');
          const marker = markerByIdRef.current.get(member.get('eventId'));
          if (selectedEvent && marker) {
            popupModeRef.current = 'event';
            setSelectedEventId(selectedEvent.id);
            mapPopup.replaceChildren(createPopup(
              selectedEvent,
              genreNamesRef.current[selectedEvent.genre_code] || selectedEvent.genre_code || 'Событие',
              hidePopup,
            ));
            mapPopup.hidden = false;
            popupOverlay.setPosition(marker.getGeometry().getCoordinates());
          }
        }
      } else {
        popupModeRef.current = 'none';
        popupOverlay.setPosition(undefined);
        if (popupElementRef.current) popupElementRef.current.hidden = true;
        setSelectedEventId(null);
      }
    });

    const resizeTimer = window.setTimeout(() => map.updateSize(), 120);

    return () => {
      window.clearTimeout(resizeTimer);
      map.setTarget(undefined);
      mapRef.current = null;
      polygonSourceRef.current = null;
      markerSourceRef.current = null;
      clusterSourceRef.current = null;
      markerLayerRef.current = null;
      drawInteractionRef.current = null;
      modifyInteractionRef.current = null;
      overlayRef.current = null;
      markerByIdRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const source = markerSourceRef.current;
    if (!source) return;
    source.clear(true);
    markerByIdRef.current.clear();

    results.forEach((event) => {
      if (!Number.isFinite(event.latitude) || !Number.isFinite(event.longitude)) return;
      const marker = new Feature({
        geometry: new Point(fromLonLat([event.longitude, event.latitude])),
      });
      marker.set('eventId', event.id);
      marker.set('eventData', event);
      source.addFeature(marker);
      markerByIdRef.current.set(event.id, marker);
    });
  }, [results]);

  useEffect(() => {
    const overlay = overlayRef.current;
    const popupElement = popupElementRef.current;
    if (!overlay || !popupElement) return;

    markerByIdRef.current.forEach((feature, id) => {
      feature.set('selected', id === selectedEventId);
    });

    markerLayerRef.current?.changed();

    // Пока открыт список кластера, не заменяем его пустой карточкой выбора.
    if (popupModeRef.current === 'cluster' && selectedEventId === null) return;

    const event = results.find((item) => item.id === selectedEventId);
    const marker = markerByIdRef.current.get(selectedEventId);
    if (!event || !marker) {
      overlay.setPosition(undefined);
      popupElement.hidden = true;
      if (popupModeRef.current !== 'cluster') popupModeRef.current = 'none';
      return;
    }

    popupModeRef.current = 'event';
    popupElement.replaceChildren(createPopup(
      event,
      genreNames[event.genre_code] || event.genre_code || 'Событие',
      () => setSelectedEventId(null),
    ));
    popupElement.hidden = false;
    overlay.setPosition(marker.getGeometry().getCoordinates());
  }, [results, selectedEventId, genreNames]);

  const handleToggleDraw = useCallback(() => {
    const nextMode = drawMode === 'draw' ? 'navigate' : 'draw';
    if (nextMode !== 'draw') drawInteractionRef.current?.abortDrawing();
    drawInteractionRef.current?.setActive(nextMode === 'draw');
    modifyInteractionRef.current?.setActive(nextMode === 'edit');
    drawModeRef.current = nextMode;
    setDrawMode(nextMode);
    if (nextMode === 'draw') setError('');
  }, [drawMode]);

  const handleToggleEdit = useCallback(() => {
    const nextMode = drawMode === 'edit' ? 'navigate' : 'edit';
    drawInteractionRef.current?.setActive(false);
    modifyInteractionRef.current?.setActive(nextMode === 'edit');
    drawModeRef.current = nextMode;
    setDrawMode(nextMode);
  }, [drawMode]);

  const handleFinishDrawing = useCallback(() => {
    const finishedFeature = drawInteractionRef.current?.finishDrawing();
    if (!finishedFeature) {
      setError('Чтобы завершить многоугольник, добавьте минимум три вершины.');
    }
  }, []);

  const handleClearPolygon = useCallback(() => {
    drawInteractionRef.current?.abortDrawing();
    polygonSourceRef.current?.clear();
    markerSourceRef.current?.clear();
    drawInteractionRef.current?.setActive(false);
    modifyInteractionRef.current?.setActive(false);
    polygonRef.current = null;
    markerByIdRef.current.clear();
    overlayRef.current?.setPosition(undefined);
    if (popupElementRef.current) popupElementRef.current.hidden = true;
    drawModeRef.current = 'navigate';
    setDrawMode('navigate');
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
    popupModeRef.current = 'event';
    setSelectedEventId(event.id);
    const map = mapRef.current;
    if (map && Number.isFinite(event.latitude) && Number.isFinite(event.longitude)) {
      map.getView().animate({
        center: fromLonLat([event.longitude, event.latitude]),
        zoom: Math.max(map.getView().getZoom() || 11, 14),
        duration: 350,
      });
    }
  }, []);

  const polygonReady = Boolean(polygon && polygon.length >= 3);
  const showMapTip = !polygonReady || drawMode === 'draw' || drawMode === 'edit';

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
              <div
                ref={mapElementRef}
                className={`map ${drawMode === 'draw' ? 'draw-mode' : ''}`}
                aria-label="Карта для рисования области поиска"
              />
              <div className="map-toolbar" aria-label="Инструменты карты">
                <button
                  type="button"
                  className={`map-tool-button ${drawMode === 'draw' ? 'is-active' : ''}`}
                  onClick={handleToggleDraw}
                  aria-pressed={drawMode === 'draw'}
                >
                  <span aria-hidden="true">＋</span> Нарисовать полигон
                </button>
                <button
                  type="button"
                  className={`map-tool-button ${drawMode === 'edit' ? 'is-active' : ''}`}
                  onClick={handleToggleEdit}
                  disabled={!polygonReady}
                  aria-pressed={drawMode === 'edit'}
                >
                  <span aria-hidden="true">⌁</span> Изменить вершины
                </button>
                {drawMode === 'draw' && (
                  <button type="button" className="map-tool-button map-tool-finish" onClick={handleFinishDrawing}>
                    <span aria-hidden="true">✓</span> Готово
                  </button>
                )}
              </div>
              <div ref={popupElementRef} className="ol-event-popup" hidden />
              {showMapTip && (
                <div className="map-tip">
                  <span className="map-tip-icon">✎</span>
                  <span>
                    <b>{drawMode === 'draw' ? 'Добавляйте вершины щелчками' : polygonReady ? 'Редактирование области' : 'Нарисуйте многоугольник'}</b>
                    <small>
                      {drawMode === 'draw'
                        ? 'Каждый щелчок добавляет вершину. После трёх точек нажмите «Готово».'
                        : polygonReady
                          ? 'Перетаскивайте вершины, чтобы изменить границы поиска.'
                          : 'Нажмите «Нарисовать полигон», затем отметьте минимум три точки.'}
                    </small>
                  </span>
                </div>
              )}
            </div>
            <div className="map-footer">
              <span><i className="legend-dot" /> События внутри области · число на маркере — количество событий</span>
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
