import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  ArrowLeftRight,
  Bookmark,
  Car,
  CloudRain,
  Compass,
  ExternalLink,
  MapPin,
  Navigation,
  Play,
  Route,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_SCENERY_SETTINGS,
  DEFAULT_TTS_SETTINGS,
  VEHICLE_SPECS,
  type GeoPoint,
  type RouteData,
  type SavedFavoriteRoute,
  type SceneryPreset,
  type SimulationConfig,
  type TimeOfDay,
  type VehicleClassId,
  type WeatherMode,
} from '../types/sim';
import { IrodoriTtsSettingsPanel } from './IrodoriTtsSettingsPanel';
import {
  buildStreetViewUrl,
  deleteFavoriteRoute,
  fetchRealOsmRoute,
  loadFavoriteRoutes,
  saveFavoriteRoute,
  searchJapaneseAddress,
  type GeocodeResult,
} from '../services/mapDataService';
import {
  buildDrillNarrowRoute,
  buildDrillPickupRoute,
  buildPresetCommuteRoute,
} from '../services/presetRoutes';

interface RouteSetupViewProps {
  route: RouteData;
  config: SimulationConfig;
  onSelectRoute: (route: RouteData) => void;
  onChangeConfig: (next: SimulationConfig) => void;
  onStartDrive: () => void;
}

export const RouteSetupView: React.FC<RouteSetupViewProps> = ({
  route,
  config,
  onSelectRoute,
  onChangeConfig,
  onStartDrive,
}) => {
  const [setupTab, setSetupTab] = useState<'route' | 'drills'>('route');
  const [mapLayer, setMapLayer] = useState<'gsi' | 'osm'>('gsi');
  const [pickMode, setPickMode] = useState<'start' | 'end' | null>(null);
  const [startPoint, setStartPoint] = useState<GeoPoint>(route.origin);
  const [endPoint, setEndPoint] = useState<GeoPoint>(() => {
    const last = route.samples[route.samples.length - 1];
    return last ? { lat: last.lat, lng: last.lng } : { lat: 35.69, lng: 139.56 };
  });
  const [startLabel, setStartLabel] = useState(route.startLabel);
  const [endLabel, setEndLabel] = useState(route.endLabel);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchTarget, setSearchTarget] = useState<'start' | 'end'>('start');
  const [searchResults, setSearchResults] = useState<GeocodeResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [loadingRoute, setLoadingRoute] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<SavedFavoriteRoute[]>(() => loadFavoriteRoutes());

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const routeLayerGroupRef = useRef<L.LayerGroup | null>(null);
  const pickModeRef = useRef(pickMode);
  pickModeRef.current = pickMode;
  const startPointRef = useRef(startPoint);
  startPointRef.current = startPoint;
  const endPointRef = useRef(endPoint);
  endPointRef.current = endPoint;
  const startLabelRef = useRef(startLabel);
  startLabelRef.current = startLabel;
  const endLabelRef = useRef(endLabel);
  endLabelRef.current = endLabel;
  const fetchSeqRef = useRef(0);

  const loadRealRouteFor = async (
    sPt: GeoPoint,
    ePt: GeoPoint,
    sLbl: string,
    eLbl: string,
  ) => {
    const seq = ++fetchSeqRef.current;
    setLoadingRoute(true);
    setErrorMessage(null);
    setStatusMessage('実在の道路に沿ったルートを検索中...');
    try {
      const fetched = await fetchRealOsmRoute(sPt, ePt, sLbl, eLbl, (msg) => {
        if (fetchSeqRef.current === seq) setStatusMessage(msg);
      });
      if (fetchSeqRef.current !== seq) return;
      onSelectRoute(fetched);
      setStatusMessage(
        `実道路ルート取得完了：${(fetched.totalLengthMeters / 1000).toFixed(1)} km（約${fetched.estimatedMinutes}分）`,
      );
    } catch (err) {
      if (fetchSeqRef.current !== seq) return;
      setErrorMessage(err instanceof Error ? err.message : 'ルートの取得に失敗しました。');
      setStatusMessage(null);
    } finally {
      if (fetchSeqRef.current === seq) setLoadingRoute(false);
    }
  };

  // Initialize Leaflet map once
  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;
    const map = L.map(mapContainerRef.current, {
      center: [route.origin.lat, route.origin.lng],
      zoom: 14,
      zoomControl: true,
    });
    mapRef.current = map;
    routeLayerGroupRef.current = L.layerGroup().addTo(map);

    map.on('click', (ev: L.LeafletMouseEvent) => {
      const mode = pickModeRef.current;
      if (!mode) return;
      const pt = { lat: ev.latlng.lat, lng: ev.latlng.lng };
      if (mode === 'start') {
        const lbl = `地図指定の出発地 (${pt.lat.toFixed(4)}, ${pt.lng.toFixed(4)})`;
        setStartPoint(pt);
        setStartLabel(lbl);
        setPickMode('end');
      } else {
        const lbl = `地図指定の目的地 (${pt.lat.toFixed(4)}, ${pt.lng.toFixed(4)})`;
        setEndPoint(pt);
        setEndLabel(lbl);
        setPickMode(null);
        // Automatically fetch real road route once destination is picked!
        void loadRealRouteFor(startPointRef.current, pt, startLabelRef.current, lbl);
      }
    });

    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Switch map tile provider (GSI standard map vs OpenStreetMap)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const url =
      mapLayer === 'gsi'
        ? 'https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png'
        : 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
    const attribution =
      mapLayer === 'gsi'
        ? '地図データ: 国土地理院'
        : '&copy; OpenStreetMap contributors';
    tileLayerRef.current = L.tileLayer(url, { maxZoom: 18, attribution }).addTo(map);
  }, [mapLayer]);

  // Render full-resolution route polyline, active segment highlight, and feature markers on Leaflet map
  useEffect(() => {
    const map = mapRef.current;
    const layer = routeLayerGroupRef.current;
    if (!map || !layer) return;
    layer.clearLayers();

    // Check whether start/end pins still correspond to the currently loaded route
    const routeFirst = route.samples[0];
    const routeLast = route.samples[route.samples.length - 1];
    const pinsMatchRoute =
      Boolean(routeFirst && routeLast) &&
      Math.hypot(routeFirst.lat - startPoint.lat, routeFirst.lng - startPoint.lng) < 0.008 &&
      Math.hypot(routeLast.lat - endPoint.lat, routeLast.lng - endPoint.lng) < 0.008;

    if (pinsMatchRoute && route.samples.length >= 2) {
      // Draw EVERY sample (no decimation) so curves follow real streets faithfully
      const fullCoords: [number, number][] = route.samples.map((s) => [s.lat, s.lng]);
      L.polyline(fullCoords, {
        color: '#94a3b8',
        weight: 5,
        opacity: 0.75,
        dashArray: '6 6',
      }).addTo(layer);

      const segCoords: [number, number][] = route.samples
        .filter((s) => s.s >= config.segmentStartS && s.s <= config.segmentEndS)
        .map((s) => [s.lat, s.lng]);

      if (segCoords.length >= 2) {
        const activeLine = L.polyline(segCoords, {
          color: '#0e5bb5',
          weight: 7,
          opacity: 0.95,
        }).addTo(layer);
        if (!pickMode) {
          map.fitBounds(activeLine.getBounds(), { padding: [46, 150], maxZoom: 16 });
        }
      }

      // Feature markers inside active segment
      for (const f of route.features) {
        if (f.s < config.segmentStartS || f.s > config.segmentEndS) continue;
        const color =
          f.kind === 'stop_sign'
            ? '#dc2626'
            : f.kind === 'traffic_signal'
              ? '#0e5bb5'
              : f.kind === 'crosswalk'
                ? '#d97706'
                : '#16834a';
        L.circleMarker([f.lat, f.lng], {
          radius: 5,
          color: '#ffffff',
          weight: 1.5,
          fillColor: color,
          fillOpacity: 0.9,
        })
          .bindPopup(`<strong>${f.label}</strong><br/>${f.description ?? ''}`)
          .addTo(layer);
      }
    }

    // Start & End markers
    L.circleMarker([startPoint.lat, startPoint.lng], {
      radius: 9,
      color: '#ffffff',
      weight: 3,
      fillColor: '#16834a',
      fillOpacity: 1,
    })
      .bindPopup(`出発地：${startLabel}`)
      .addTo(layer);

    L.circleMarker([endPoint.lat, endPoint.lng], {
      radius: 9,
      color: '#ffffff',
      weight: 3,
      fillColor: '#c92a2a',
      fillOpacity: 1,
    })
      .bindPopup(`目的地：${endLabel}`)
      .addTo(layer);
  }, [route, config.segmentStartS, config.segmentEndS, startPoint, endPoint, startLabel, endLabel, pickMode]);

  const handleAddressSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    setErrorMessage(null);
    const res = await searchJapaneseAddress(searchQuery);
    setSearchResults(res);
    setSearching(false);
    if (res.length === 0) {
      setErrorMessage('該当する場所が見つかりませんでした。地図上のクリックでも指定できます。');
    }
  };

  const applySearchResult = (item: GeocodeResult) => {
    const pt = { lat: item.lat, lng: item.lng };
    setSearchResults([]);
    setSearchQuery('');
    mapRef.current?.setView([item.lat, item.lng], 15);
    if (searchTarget === 'start') {
      setStartPoint(pt);
      setStartLabel(item.label);
      // Automatically route if destination is already set and different
      if (Math.hypot(pt.lat - endPoint.lat, pt.lng - endPoint.lng) > 0.0005) {
        void loadRealRouteFor(pt, endPoint, item.label, endLabel);
      }
    } else {
      setEndPoint(pt);
      setEndLabel(item.label);
      if (Math.hypot(startPoint.lat - pt.lat, startPoint.lng - pt.lng) > 0.0005) {
        void loadRealRouteFor(startPoint, pt, startLabel, item.label);
      }
    }
  };

  const handleLoadRealRoute = async () => {
    await loadRealRouteFor(startPoint, endPoint, startLabel, endLabel);
  };

  const handleSwapDirection = () => {
    const nextStart = endPoint;
    const nextStartLabel = endLabel;
    const nextEnd = startPoint;
    const nextEndLabel = startLabel;
    setStartPoint(nextStart);
    setStartLabel(nextStartLabel);
    setEndPoint(nextEnd);
    setEndLabel(nextEndLabel);
    void loadRealRouteFor(nextStart, nextEnd, nextStartLabel, nextEndLabel);
  };

  const handleSaveFavorite = () => {
    const next = saveFavoriteRoute({
      name: `${startLabel} → ${endLabel}`,
      start: startPoint,
      end: endPoint,
      startLabel,
      endLabel,
    });
    setFavorites(next);
    setStatusMessage('このPCのブラウザ内にルートを保存しました（外部送信なし）');
  };

  const handleLoadPreset = (kind: 'commute' | 'narrow' | 'pickup') => {
    const next =
      kind === 'commute'
        ? buildPresetCommuteRoute()
        : kind === 'narrow'
          ? buildDrillNarrowRoute()
          : buildDrillPickupRoute();
    const last = next.samples[next.samples.length - 1];
    setStartPoint(next.origin);
    setStartLabel(next.startLabel);
    if (last) setEndPoint({ lat: last.lat, lng: last.lng });
    setEndLabel(next.endLabel);
    onSelectRoute(next);
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const segmentFeatures = useMemo(
    () => route.features.filter((f) => f.s >= config.segmentStartS && f.s <= config.segmentEndS),
    [route.features, config.segmentStartS, config.segmentEndS],
  );

  const segmentLengthKm = Math.max(0.1, (config.segmentEndS - config.segmentStartS) / 1000);
  const segmentEstMin = Math.max(
    1,
    Math.round((segmentLengthKm / Math.max(0.1, route.totalLengthMeters / 1000)) * route.estimatedMinutes),
  );

  return (
    <div className="setup-layout">
      <aside className="setup-sidebar">
        <div className="setup-scroll">
          <div className="mode-tabs">
            <button
              type="button"
              className={`mode-tab ${setupTab === 'route' ? 'active' : ''}`}
              onClick={() => setSetupTab('route')}
            >
              <Route size={16} /> 実ルート設定
            </button>
            <button
              type="button"
              className={`mode-tab ${setupTab === 'drills' ? 'active' : ''}`}
              onClick={() => setSetupTab('drills')}
            >
              <ShieldCheck size={16} /> 基礎練習ドリル
            </button>
          </div>

          {setupTab === 'route' ? (
            <div className="section-block">
              <h2 className="section-heading">
                <span>出発地（自宅）→ 目的地（高校）</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleSwapDirection}
                  title="行き・帰りを反転"
                >
                  <ArrowLeftRight size={14} /> 行き/帰り反転
                </button>
              </h2>
              <p className="section-hint">
                住所や施設名で検索するか、右の地図をクリックして設定します（入力情報はブラウザ内のみ保存）。
              </p>

              <button
                type="button"
                className={`point-pill-btn ${pickMode === 'start' ? 'active' : ''}`}
                onClick={() => setPickMode(pickMode === 'start' ? null : 'start')}
              >
                <span className="point-badge start">出</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                  {startLabel}
                </span>
                <span style={{ fontSize: '0.73rem', color: 'var(--sign-blue)', fontWeight: 700 }}>
                  {pickMode === 'start' ? '地図をクリック' : '地図指定'}
                </span>
              </button>

              <button
                type="button"
                className={`point-pill-btn ${pickMode === 'end' ? 'active' : ''}`}
                onClick={() => setPickMode(pickMode === 'end' ? null : 'end')}
              >
                <span className="point-badge end">着</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                  {endLabel}
                </span>
                <span style={{ fontSize: '0.73rem', color: 'var(--sign-blue)', fontWeight: 700 }}>
                  {pickMode === 'end' ? '地図をクリック' : '地図指定'}
                </span>
              </button>

              <form onSubmit={handleAddressSearch} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="field-row">
                  <select
                    className="text-input"
                    style={{ width: 92, flexShrink: 0 }}
                    value={searchTarget}
                    onChange={(e) => setSearchTarget(e.target.value as 'start' | 'end')}
                    aria-label="検索対象"
                  >
                    <option value="start">出発地</option>
                    <option value="end">目的地</option>
                  </select>
                  <input
                    className="text-input"
                    type="text"
                    placeholder="駅名・高校名・住所を検索（例：調布駅）"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  <button type="submit" className="btn btn-secondary btn-sm" disabled={searching}>
                    <Search size={15} />
                  </button>
                </div>
                {searchResults.length > 0 && (
                  <div
                    style={{
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 8,
                      background: '#fff',
                      overflow: 'hidden',
                    }}
                  >
                    {searchResults.map((item, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => applySearchResult(item)}
                        style={{
                          width: '100%',
                          textAlign: 'left',
                          padding: '7px 10px',
                          border: 'none',
                          borderBottom: '1px solid var(--border-subtle)',
                          background: '#fff',
                          fontSize: '0.8rem',
                        }}
                      >
                        <MapPin size={12} style={{ marginRight: 5 }} />
                        {item.label}
                      </button>
                    ))}
                  </div>
                )}
              </form>

              <div className="field-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ flex: 1 }}
                  disabled={loadingRoute}
                  onClick={handleLoadRealRoute}
                >
                  <Navigation size={15} />
                  {loadingRoute ? '実ルート取得中...' : 'OpenStreetMapから実ルート作成'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleSaveFavorite}
                  title="いつものルートとして保存"
                >
                  <Bookmark size={15} />
                </button>
              </div>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleLoadPreset('commute')}
              >
                <Sparkles size={14} /> 内蔵・日本の標準30分モデルルート（自宅→高校）に戻す
              </button>

              {statusMessage && (
                <div style={{ fontSize: '0.8rem', color: 'var(--signal-green)', fontWeight: 600 }}>
                  {statusMessage}
                </div>
              )}
              {errorMessage && (
                <div style={{ fontSize: '0.8rem', color: 'var(--signal-red)', fontWeight: 600 }}>
                  {errorMessage}
                </div>
              )}

              {favorites.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                  <div style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-muted)' }}>
                    保存済みルート（このPCのみ）
                  </div>
                  {favorites.map((fav) => (
                    <div
                      key={fav.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '6px 8px',
                        borderRadius: 6,
                        background: 'var(--bg-surface-subtle)',
                        fontSize: '0.78rem',
                      }}
                    >
                      <button
                        type="button"
                        style={{
                          flex: 1,
                          border: 'none',
                          background: 'transparent',
                          textAlign: 'left',
                          fontWeight: 600,
                          color: 'var(--text-primary)',
                        }}
                        onClick={() => {
                          setStartPoint(fav.start);
                          setEndPoint(fav.end);
                          setStartLabel(fav.startLabel);
                          setEndLabel(fav.endLabel);
                          void loadRealRouteFor(fav.start, fav.end, fav.startLabel, fav.endLabel);
                        }}
                      >
                        {fav.name}
                      </button>
                      <button
                        type="button"
                        style={{ border: 'none', background: 'transparent', color: 'var(--text-muted)' }}
                        onClick={() => setFavorites(deleteFavoriteRoute(fav.id))}
                        aria-label="削除"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="section-block">
              <h2 className="section-heading">基礎ウォーミングアップ（City Car Driving着想）</h2>
              <p className="section-hint">
                実ルートへ出る前に、車両感覚・狭い道のすれ違い・高校送迎の幅寄せ停車を短時間で集中練習できます。
              </p>
              <button
                type="button"
                className={`choice-card ${route.source === 'drill_narrow' ? 'selected' : ''}`}
                onClick={() => handleLoadPreset('narrow')}
                style={{ padding: 12 }}
              >
                <span className="choice-title">① 狭路すれ違い・路駐＆膨らむ自転車回避ドリル</span>
                <span className="choice-sub">約1.2km（4分）：左端の車幅感覚、対向車譲り合い、一時停止、横断歩道</span>
              </button>
              <button
                type="button"
                className={`choice-card ${route.source === 'drill_pickup' ? 'selected' : ''}`}
                onClick={() => handleLoadPreset('pickup')}
                style={{ padding: 12 }}
              >
                <span className="choice-title">② 高校送迎・左折巻き込み＆幅寄せ停車ドリル</span>
                <span className="choice-sub">約0.8km（3分）：左ミラー確認、クリープ微調整、左縁石50cm以内の安全停車</span>
              </button>
            </div>
          )}

          {/* Vehicle Class Selection */}
          <div className="section-block">
            <h2 className="section-heading">
              <span>自宅の車に近いサイズ（AT・右ハンドル）</span>
              <Car size={16} color="#4a5968" />
            </h2>
            <div className="choice-grid">
              {(Object.keys(VEHICLE_SPECS) as VehicleClassId[]).map((vid) => {
                const sp = VEHICLE_SPECS[vid];
                return (
                  <button
                    key={vid}
                    type="button"
                    className={`choice-card ${config.vehicleClass === vid ? 'selected' : ''}`}
                    onClick={() => onChangeConfig({ ...config, vehicleClass: vid })}
                  >
                    <span className="choice-title">{sp.name}</span>
                    <span className="choice-sub">幅 {sp.width.toFixed(2)}m</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Time, Weather, and City Car Driving-style Density Sliders */}
          <div className="section-block">
            <h2 className="section-heading">
              <span>時間帯・天候・交通ハザード調整</span>
              <CloudRain size={16} color="#4a5968" />
            </h2>

            <div className="choice-grid two-col">
              {(
                [
                  ['morning', '朝 7:45（通学）'],
                  ['day', '昼 13:00（標準）'],
                  ['dusk', '夕方 17:15（薄暮）'],
                  ['night', '夜 20:00（ライト）'],
                ] as [TimeOfDay, string][]
              ).map(([t, lbl]) => (
                <button
                  key={t}
                  type="button"
                  className={`choice-card ${config.timeOfDay === t ? 'selected' : ''}`}
                  onClick={() => onChangeConfig({ ...config, timeOfDay: t })}
                >
                  <span className="choice-title">{lbl}</span>
                </button>
              ))}
            </div>

            <div className="choice-grid">
              {(
                [
                  ['clear', '晴れ'],
                  ['cloudy', 'くもり'],
                  ['rain', '雨（制動1.3x）'],
                ] as [WeatherMode, string][]
              ).map(([w, lbl]) => (
                <button
                  key={w}
                  type="button"
                  className={`choice-card ${config.weather === w ? 'selected' : ''}`}
                  onClick={() => onChangeConfig({ ...config, weather: w })}
                >
                  <span className="choice-title">{lbl}</span>
                </button>
              ))}
            </div>

            <div className="slider-group" style={{ marginTop: 4 }}>
              <div className="slider-row">
                <div className="slider-label-row">
                  <span>交通量（対向車・路駐・前走車）</span>
                  <span className="slider-value">{config.trafficDensity}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={config.trafficDensity}
                  onChange={(e) => onChangeConfig({ ...config, trafficDensity: Number(e.target.value) })}
                />
              </div>

              <div className="slider-row">
                <div className="slider-label-row">
                  <span>歩行者・通学生徒・自転車の多さ</span>
                  <span className="slider-value">{config.pedestrianCyclistDensity}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={config.pedestrianCyclistDensity}
                  onChange={(e) =>
                    onChangeConfig({ ...config, pedestrianCyclistDensity: Number(e.target.value) })
                  }
                />
              </div>

              <div className="slider-row">
                <div className="slider-label-row">
                  <span>ヒヤリハット発生率（膨らむ自転車・飛び出し・急停車）</span>
                  <span className="slider-value">{config.hazardFrequency}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={config.hazardFrequency}
                  onChange={(e) => onChangeConfig({ ...config, hazardFrequency: Number(e.target.value) })}
                />
              </div>
            </div>
          </div>

          {/* Coaching & Pre-drive options */}
          <div className="section-block">
            <h2 className="section-heading">教習モード＆リアル手順</h2>
            <div className="choice-grid two-col">
              <button
                type="button"
                className={`choice-card ${config.coachingMode === 'assist' ? 'selected' : ''}`}
                onClick={() => onChangeConfig({ ...config, coachingMode: 'assist' })}
              >
                <span className="choice-title">サポート教習（推奨）</span>
                <span className="choice-sub">危険80m手前でAI先読み音声</span>
              </button>
              <button
                type="button"
                className={`choice-card ${config.coachingMode === 'exam' ? 'selected' : ''}`}
                onClick={() => onChangeConfig({ ...config, coachingMode: 'exam' })}
              >
                <span className="choice-title">実践テスト</span>
                <span className="choice-sub">事前ヒントなし・講評のみ</span>
              </button>
            </div>

            <label className="toggle-row">
              <span>発進前手順（シートベルト・エンジン・P→D・サイドB）</span>
              <input
                type="checkbox"
                checked={config.requirePreDriveRoutine}
                onChange={(e) => onChangeConfig({ ...config, requirePreDriveRoutine: e.target.checked })}
              />
            </label>
            <label className="toggle-row">
              <span>AI教官の日本語音声コーチング（危険予知・アドバイス）</span>
              <input
                type="checkbox"
                checked={config.voiceCoachEnabled}
                onChange={(e) => onChangeConfig({ ...config, voiceCoachEnabled: e.target.checked })}
              />
            </label>
          </div>

          {/* Car Navi / Smartphone Navi Training */}
          <div className="section-block">
            <h2 className="section-heading">カーナビ・スマホナビ練習</h2>
            <p className="section-hint">
              実車の地図（進行方向上回転）を見ながら、300m・100m・まもなく右左折のナビ音声に従って運転する練習ができます。
            </p>
            <div className="choice-grid">
              {(
                [
                  ['smartphone', 'スマホ縦置き', 'Yahoo!/Google風'],
                  ['carnavi', '車載ナビ横', 'ワイド地図表示'],
                  ['off', 'ナビOFF', '画面表示なし'],
                ] as const
              ).map(([m, title, sub]) => (
                <button
                  key={m}
                  type="button"
                  className={`choice-card ${(config.naviDisplayMode ?? 'carnavi') === m ? 'selected' : ''}`}
                  onClick={() => onChangeConfig({ ...config, naviDisplayMode: m })}
                >
                  <span className="choice-title">{title}</span>
                  <span className="choice-sub">{sub}</span>
                </button>
              ))}
            </div>

            <label className="toggle-row">
              <span>カーナビ音声案内（300m先・100m先・まもなく右左折）</span>
              <input
                type="checkbox"
                checked={config.naviVoiceEnabled ?? true}
                onChange={(e) => onChangeConfig({ ...config, naviVoiceEnabled: e.target.checked })}
              />
            </label>
            <label className="toggle-row">
              <span>地図を進行方向上（ヘディングアップ）で回転表示</span>
              <input
                type="checkbox"
                checked={config.naviHeadingUp ?? true}
                onChange={(e) => onChangeConfig({ ...config, naviHeadingUp: e.target.checked })}
              />
            </label>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                onChangeConfig({
                  ...config,
                  coachingMode: 'exam',
                  voiceCoachEnabled: false,
                  naviDisplayMode: 'carnavi',
                  naviVoiceEnabled: true,
                  naviHeadingUp: true,
                })
              }
            >
              ナビ本番モード（AI教官OFF・スマホナビの地図と声だけで走る）
            </button>
          </div>

          {/* 3D Scenery: PLATEAU 3D Tiles, OSM Detailed Buildings/Structures & GSI DEM Terrain */}
          <div className="section-block">
            <h2 className="section-heading">3D街並み・立体地形（PLATEAU / OSM）</h2>
            <p className="section-hint">
              実ルートでは国土交通省 PLATEAU の3D都市モデルと国土地理院 5m/10m 標高地形＋空中写真、OSM の屋根・橋梁・鉄道・街路樹を組み合わせて描画します。
            </p>
            {(() => {
              const sc = config.scenery ?? DEFAULT_SCENERY_SETTINGS;
              const updateScenery = (patch: Partial<typeof sc>) =>
                onChangeConfig({ ...config, scenery: { ...sc, ...patch } });
              const isPlateau =
                sc.preset === 'plateau_standard' || sc.preset === 'plateau_ultra';
              return (
                <>
                  <div className="choice-grid two-col">
                    {(
                      [
                        ['plateau_standard', '標準・PLATEAU (推奨)', 'LOD2 屋根・テクスチャ＋橋梁'],
                        ['plateau_ultra', '最高品質・PLATEAU', 'LOD3＋都市設備・植生'],
                        ['osm_detailed', 'OSM高精細（軽快）', 'OSM屋根・構造物＋3D地形'],
                        ['lightweight', '最軽量', 'シンプル表示・低負荷'],
                      ] as Array<[SceneryPreset, string, string]>
                    ).map(([preset, title, sub]) => (
                      <button
                        key={preset}
                        type="button"
                        className={`choice-card ${sc.preset === preset ? 'selected' : ''}`}
                        onClick={() => updateScenery({ preset })}
                      >
                        <span className="choice-title">{title}</span>
                        <span className="choice-sub">{sub}</span>
                      </button>
                    ))}
                  </div>

                  {isPlateau && (
                    <>
                      <label className="toggle-row">
                        <span>
                          PLATEAU {sc.preset === 'plateau_ultra' ? '橋梁・都市設備・植生' : '橋梁モデル'}
                          も整備エリアで自動表示
                        </span>
                        <input
                          type="checkbox"
                          checked={sc.enablePlateauStructures}
                          onChange={(e) =>
                            updateScenery({ enablePlateauStructures: e.target.checked })
                          }
                        />
                      </label>
                      <label className="toggle-row">
                        <span>PLATEAU 建物の実写テクスチャを表示（OFFで軽量化）</span>
                        <input
                          type="checkbox"
                          checked={sc.plateauTexture}
                          onChange={(e) => updateScenery({ plateauTexture: e.target.checked })}
                        />
                      </label>
                    </>
                  )}

                  {sc.preset !== 'lightweight' && (
                    <label className="toggle-row">
                      <span>国土地理院 3D立体地形（5m/10m標高）＋空中写真ドレープ</span>
                      <input
                        type="checkbox"
                        checked={sc.enableDemTerrain}
                        onChange={(e) => updateScenery({ enableDemTerrain: e.target.checked })}
                      />
                    </label>
                  )}
                </>
              );
            })()}
          </div>

          <IrodoriTtsSettingsPanel
            settings={config.ttsSettings ?? DEFAULT_TTS_SETTINGS}
            onChange={(ttsSettings) => onChangeConfig({ ...config, ttsSettings })}
          />
        </div>

        <div className="setup-footer">
          <button
            id="start-drive-btn"
            type="button"
            className="btn btn-success btn-lg"
            style={{ width: '100%' }}
            onClick={onStartDrive}
          >
            <Play size={18} />
            運転シミュレーションを開始（{segmentLengthKm.toFixed(1)} km / 約{segmentEstMin}分）
          </button>
        </div>
      </aside>

      <section className="setup-map-stage">
        <div className="map-overlay-toolbar">
          {loadingRoute && (
            <span
              className="stat-chip"
              style={{ background: '#0e5bb5', color: '#fff', boxShadow: 'var(--shadow-md)' }}
            >
              実在の道路ルートを検索中...
            </span>
          )}
          {!loadingRoute && route.source !== 'osm' && (
            <span
              className="stat-chip"
              style={{ background: 'rgba(255,255,255,0.95)', border: '1px solid var(--border-subtle)' }}
            >
              サンプル模擬コース（出発地・目的地を指定すると実道路ルートへ自動切替）
            </span>
          )}
          <button
            type="button"
            className={`btn btn-sm ${mapLayer === 'gsi' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setMapLayer('gsi')}
          >
            国土地理院地図
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mapLayer === 'osm' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setMapLayer('osm')}
          >
            OpenStreetMap
          </button>
        </div>

        <div ref={mapContainerRef} className="leaflet-container-wrap" />

        <div className="map-summary-drawer">
          <div className="route-stats-row">
            <div>
              <div style={{ fontWeight: 700, fontSize: '0.94rem' }}>{route.name}</div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                選択区間: {(config.segmentStartS / 1000).toFixed(2)} km 〜{' '}
                {(config.segmentEndS / 1000).toFixed(2)} km（約{segmentEstMin}分）
              </div>
            </div>
            <div className="stat-chips">
              {route.source === 'osm' && (
                <span
                  className="stat-chip"
                  style={
                    route.plateauDatasets && route.plateauDatasets.length > 0
                      ? { background: '#e0f2fe', color: '#0369a1', border: '1px solid #7dd3fc' }
                      : undefined
                  }
                  title="国土交通省 PLATEAU 3D都市モデルの対応状況"
                >
                  {route.plateauDatasets && route.plateauDatasets.length > 0
                    ? `PLATEAU 3D対応 (${Array.from(new Set(route.plateauDatasets.map((d) => d.featureType))).join('/')})`
                    : 'OSM高精細＋GSI 3D地形'}
                </span>
              )}
              {(() => {
                const segSamples = route.samples.filter(
                  (s) => s.s >= config.segmentStartS && s.s <= config.segmentEndS,
                );
                let minY = 0;
                let maxY = 0;
                let maxGrade = 0;
                if (segSamples.length > 0) {
                  minY = segSamples[0].y ?? 0;
                  maxY = minY;
                  for (const s of segSamples) {
                    const y = s.y ?? 0;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                    if (Math.abs(s.grade ?? 0) > maxGrade) maxGrade = Math.abs(s.grade ?? 0);
                  }
                }
                return (
                  <span className="stat-chip" title="選択区間の高低差と最大勾配">
                    高低差 {Math.round(maxY - minY)}m（最大 {(maxGrade * 100).toFixed(1)}%）
                  </span>
                );
              })()}
              <span className="stat-chip">
                信号 {segmentFeatures.filter((f) => f.kind === 'traffic_signal').length}
              </span>
              <span className="stat-chip">
                一時停止 {segmentFeatures.filter((f) => f.kind === 'stop_sign').length}
              </span>
              <span className="stat-chip">
                横断歩道 {segmentFeatures.filter((f) => f.kind === 'crosswalk').length}
              </span>
            </div>
          </div>

          {/* Chapter quick-select buttons for slicing 30-min route */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${
                config.segmentStartS <= 10 && config.segmentEndS >= route.totalLengthMeters - 10
                  ? 'btn-primary'
                  : 'btn-secondary'
              }`}
              onClick={() =>
                onChangeConfig({
                  ...config,
                  segmentStartS: 0,
                  segmentEndS: route.totalLengthMeters,
                })
              }
            >
              全区間（約{route.estimatedMinutes}分）
            </button>
            {route.chapters.map((ch) => {
              const selected =
                Math.abs(config.segmentStartS - ch.startS) < 15 &&
                Math.abs(config.segmentEndS - ch.endS) < 15;
              return (
                <button
                  key={ch.id}
                  type="button"
                  className={`btn btn-sm ${selected ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() =>
                    onChangeConfig({
                      ...config,
                      segmentStartS: ch.startS,
                      segmentEndS: ch.endS,
                    })
                  }
                  title={ch.subtitle}
                >
                  {ch.title}（{ch.estimatedMinutes}分）
                </button>
              );
            })}
          </div>

          {/* Hazard preview + Street View official link */}
          {segmentFeatures.length > 0 && (
            <div className="hazard-preview-list">
              {segmentFeatures.slice(0, 8).map((f) => (
                <div key={f.id} className="hazard-preview-item">
                  <Compass size={14} color="#0e5bb5" />
                  <div>
                    <div style={{ fontWeight: 700 }}>{f.label}</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                      {(f.s / 1000).toFixed(2)} km地点
                    </div>
                  </div>
                  <a
                    href={buildStreetViewUrl(f.lat, f.lng, f.heading)}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-secondary btn-sm"
                    style={{ textDecoration: 'none', padding: '4px 8px' }}
                    title="Googleストリートビューで実際の風景を予習"
                  >
                    実景 <ExternalLink size={12} />
                  </a>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
