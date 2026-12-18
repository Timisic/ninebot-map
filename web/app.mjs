import { NATURE_TITLE } from './place-geography.mjs';
import { readRideMap, mergePlaceGroups, savePlaceName } from './model.mjs';
import { createRouteLayer, createBasemap } from './map-layer.mjs';
import { icon } from './icons.mjs';
import { installWheelZoom } from './wheel-zoom.mjs';
const $ = id => document.getElementById(id);
if (!window.alongStartup) {
  $('error').textContent = '地图页面未能加载，请稍后刷新。'; $('error').hidden = false;
  $('local-status').textContent = '页面加载失败'; $('update-status').hidden = true;
  for (const id of ['visible-stat', 'history-stat']) $(id).querySelector('strong').textContent = '未能读取';
} else if (!window.alongStartup.closed) {
const readOnlyPlaces = document.documentElement.hasAttribute('data-readonly-places');
$('edit-place').hidden = $('place-storage-note').hidden = readOnlyPlaces;
const launch = new URLSearchParams(location.hash.slice(1));
const map = L.map('map', { scrollWheelZoom: false, zoomControl: false, attributionControl: true, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false, preferCanvas: true, minZoom: 3, maxZoom: 19, zoomSnap: 0, zoomDelta: 1 }).setView([0, 0], 13);
map.attributionControl.setPrefix(false);
L.control.zoom({ position: 'bottomright' }).addTo(map);
for (const [selector, name] of [['.leaflet-control-zoom-in', 'plus'], ['.leaflet-control-zoom-out', 'minus']]) document.querySelector(selector).replaceChildren(icon(name));
$('fit').replaceChildren(icon('expand'));
$('fit').title = '查看全部路线';
$('update-map').replaceChildren(icon('refresh'), Object.assign(document.createElement('span'), { textContent: '更新' }));
installWheelZoom(map);
const routeLayer = createRouteLayer(map), markers = L.layerGroup().addTo(map);
let state = { phase: 'loading', model: null, view: null, selected: null, editing: null, labels: {}, merges: [], merging: false, saving: false, storageKey: null, placeCue: null };
const lifecycle = new AbortController();
const placeCueDuration = 3000;
let placeCueTimer = null;
let tiles = null, importVersion = 0;
let datasetFrame = null, datasetTimer = null, datasetResume = null;
let serverRevision = null, refreshBusy = false, refreshTimer = null;
let themePreference = document.documentElement.dataset.themePreference || 'system';
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
let theme;
function applyTheme() {
  theme = themePreference === 'system' ? systemTheme.matches ? 'dark' : 'light' : themePreference;
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.themePreference = themePreference;
  const label = { system: '跟随系统', light: '浅色', dark: '深色' }[themePreference];
  $('theme-toggle').replaceChildren(icon(theme === 'dark' ? 'moon' : 'sun'));
  $('theme-toggle').setAttribute('aria-label', `外观，${label}`);
  $('theme-toggle').title = `外观，${label}`;
  for (const button of document.querySelectorAll('button[data-theme-preference]')) button.setAttribute('aria-pressed', String(button.dataset.themePreference === themePreference));
  if (state.view) paintRoutes();
}
for (const button of document.querySelectorAll('button[data-theme-preference]')) button.addEventListener('click', () => {
  themePreference = button.dataset.themePreference;
  try { localStorage.setItem('ride-map-theme', themePreference); } catch {}
  $('theme-options').open = false;
  applyTheme(); $('theme-toggle').focus();
});
systemTheme.addEventListener('change', () => { if (themePreference === 'system') applyTheme(); });
applyTheme();
for (const element of document.querySelectorAll('.map-settings, .toolbar, #places-panel')) {
  L.DomEvent.disableClickPropagation(element);
  L.DomEvent.disableScrollPropagation(element);
}
const km = value => value === null ? '里程不完整' : `${(value / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} km`;
function showError(message) { $('error').textContent = message; $('error').hidden = !message; }
function setSidebar(open) {
  if (open) $('map-options').open = false;
  else expandPlaces(false);
  $('workspace').classList.toggle('places-hidden', !open);
  $('toggle-places').setAttribute('aria-expanded', String(open));
  $('toggle-places').textContent = '常去地点';
  $('toggle-places').setAttribute('aria-pressed', String(open));
}
setSidebar(false);
$('map-options').addEventListener('toggle', () => { if ($('map-options').open) setSidebar(false); });
window.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!$('inline-hint').hidden) hideHint();
  else if ($('theme-options').open) { $('theme-options').open = false; $('theme-toggle').focus(); }
  else if ($('map-options').open) $('map-options').open = false;
  else { setSidebar(false); $('toggle-places').focus(); }
});
for (const summary of document.querySelectorAll('#map-options>summary, .place-method>summary')) summary.append(icon('chevron-down'));
function stopTiles(repaint = true) {
  if (tiles) { map.removeLayer(tiles); tiles.off(); tiles = null; }
  map.setMaxZoom(19);
  $('basemap').checked = false; $('map').classList.remove('online-basemap'); if (repaint && state.view) paintRoutes(); $('local-status').textContent = '路线已就绪';
}
function fit(core = false) {
  if (!state.view?.tracks.length) return;
  const { tracks } = state.view;
  previousOrigin = null;
  let bounds = L.latLngBounds();
  if (core) {
    // Give each ride equal weight, regardless of sample rate or trip length.
    const endpoints = tracks.flatMap(t => [t.paths[0][0], t.paths.at(-1).at(-1)]);
    const range = axis => {
      const coords = endpoints.map(p => p[axis]).sort((a, b) => a - b);
      const trim = Math.floor(coords.length * .05);
      return [coords[trim], coords[coords.length - 1 - trim]];
    };
    const lat = range(0), lng = range(1);
    bounds = L.latLngBounds([lat[0], lng[0]], [lat[1], lng[1]]).pad(.12);
  } else {
    for (const track of tracks) for (const path of track.paths) for (const point of path) bounds.extend(point);
  }
  const size = map.getSize();
  const margin = Math.min(110, size.y * .2);
  map.fitBounds(bounds, { paddingTopLeft: [28, margin], paddingBottomRight: [Math.min(74, size.x * .2), margin], maxZoom: 16, animate: false });
}
function paintRoutes() {
  const selected = state.view.destinations.find(place => place.id === state.selected);
  const heat = $('show-grid').checked;
  const min = Number($('heat-min').value);
  $('heat-options').hidden = $('heat-legend').hidden = !heat;
  document.querySelector('.route-legend').hidden = heat;
  $('heat-value').textContent = min + ' 次';
  $('heat-min').setAttribute('aria-valuetext', min + ' 次');
  $('heat-low').textContent = min;
  $('heat-high').textContent = $('heat-min').max + ' 次';
  const peak = Number($('heat-min').max);
  $('heat-legend').querySelector('i').style.background = routeLayer.heatLegend(min, peak);
  $('workspace').classList.toggle('heat', heat);
  routeLayer.setView(state.model, state.view, heat, selected && new Set(selected.visibleMemberIds), theme === 'light', min, $('heat-mode').value);
}
function expandPlaces(expanded) {
  $('workspace').classList.toggle('expanded', expanded);
  $('expand-places').textContent = expanded ? '收起' : '展开';
  $('expand-places').setAttribute('aria-expanded', String(expanded));
}
$('expand-places').onclick = () => expandPlaces(!$('workspace').classList.contains('expanded'));
const heading = document.querySelector('.panel-heading');
let swipeStart;
heading.addEventListener('pointerdown', event => {
  if (!event.target.closest('button')) {
    swipeStart = event.clientY;
    heading.setPointerCapture(event.pointerId);
  }
});
heading.addEventListener('pointerup', event => {
  if (Math.abs(event.clientY - swipeStart) > 25) expandPlaces(event.clientY < swipeStart);
  swipeStart = undefined;
});
heading.addEventListener('pointercancel', () => { swipeStart = undefined; });
$('place-search').oninput = $('place-sort').onchange = () => {
  if (state.view) {
    renderList(state.view);
    $('places').scrollTop = 0;
  }
};
function placeName(place) { return place.label; }
function placeCount(place) { return place.activityKind === 'badminton' ? `${place.days} 次羽毛球骑行日，同日返回只计一次` : `${place.count} 次行程终点`; }
function placeIcon(place) { return place.activityKind === 'badminton' ? 'badminton' : 'map-pin'; }
function natureStat(place) {
  const stat = Object.assign(document.createElement('span'), { className: 'nature-stat' });
  const seconds = place.nature ? place.nature.knownStopCount ? place.nature.durationS : place.nature.unknownStopCount || place.nature.uncertainStopCount ? null : 0 : place.stopDurationS;
  const knownStopCount = place.nature?.knownStopCount ?? place.knownStopCount;
  const uncertainStopCount = place.nature?.uncertainStopCount ?? 0;
  const unknownStopCount = place.nature?.unknownStopCount ?? place.unknownStopCount;
  const minutes = seconds === null ? null : Math.floor(seconds / 60);
  const value = minutes === null ? uncertainStopCount ? '停车位置待确认' : '暂无停留数据' : `${Math.floor(minutes / 60)} h ${minutes % 60} min${unknownStopCount ? ' · 部分估算' : ''}`;
  stat.append(NATURE_TITLE + ' ', icon('sun'), ` ${value}`);
  stat.title = `由到达与下一次附近出发的时刻估算车辆停放时长，不代表人的实际停留。已知 ${knownStopCount} 次，未知 ${unknownStopCount} 次。${place.nature ? `只计奥森停车范围内至少 5 分钟的闭合停留。另 ${uncertainStopCount} 段位置待确认，不计入累计。` : ''}`;
  stat.setAttribute('aria-label', `${NATURE_TITLE} ${value}。${stat.title}`);
  return stat;
}
function clearPlaceCue() {
  clearTimeout(placeCueTimer); placeCueTimer = null; state.placeCue = null;
}
function cuePlace(id) {
  clearPlaceCue();
  const cue = { datasetId: state.model.datasetId, id, expiresAt: performance.now() + placeCueDuration };
  state.placeCue = cue;
  placeCueTimer = setTimeout(() => {
    if (state.placeCue !== cue || state.phase === 'closed') return;
    clearPlaceCue(); renderMarkers();
  }, placeCueDuration);
}
let previousOrigin;
map.on('dragstart zoomstart resize', () => { previousOrigin = null; });
function clearSelection() {
  if (previousOrigin) {
    const origin = map.getPixelOrigin().add(map.containerPointToLayerPoint([0, 0]));
    map.panBy(previousOrigin.subtract(origin), { animate: false });
  }
  previousOrigin = null;
  clearPlaceCue(); state.selected = null; state.editing = null; state.merging = false; render();
}
function choosePlace(id, fromMarker = false) {
  if (!state.view?.destinations.some(place => place.id === id)) return;
  if (fromMarker) setSidebar(true);
  if (fromMarker) $('place-search').value = '';
  expandPlaces(false);
  map.invalidateSize({ animate: false });
  const place = state.view.destinations.find(p => p.id === id);
  const point = map.latLngToContainerPoint(place.anchor), size = map.getSize();
  if (point.x < 90 || point.x > size.x - 90 || point.y < 140 || point.y > size.y - 150) {
    previousOrigin ??= map.getPixelOrigin().add(map.containerPointToLayerPoint([0, 0]));
    map.panTo(place.anchor, { animate: false });
  }
  cuePlace(id);
  if (state.selected !== id) { state.selected = id; state.editing = null; state.merging = false; }
  render();
  [...$('places').querySelectorAll('.place-button')].find(button => button.dataset.placeId === id)?.scrollIntoView({ block: 'nearest' });
}

function render() {
  const focusPlace = document.activeElement?.dataset?.placeId;
  const focusMarker = document.activeElement?.closest('.destination-marker');
  const listScroll = $('places').scrollTop;
  const { model } = state;
  if (!model) return;
  if (model.publishedMerges !== null) state.merging = false;
  $('merge-place').hidden = readOnlyPlaces || model.publishedMerges !== null;
  const view = state.view ??= model.select({ labels: state.labels, merges: state.merges });
  if (state.placeCue && (state.placeCue.datasetId !== model.datasetId || state.placeCue.expiresAt <= performance.now() || !view.destinations.some(place => place.id === state.placeCue.id))) clearPlaceCue();
  const selectedPlace = view.destinations.find(p => p.id === state.selected);
  if (!selectedPlace) { state.selected = null; state.editing = null; }
  paintRoutes();
  $('history-stat').replaceChildren('全部历史 ', Object.assign(document.createElement('strong'), { textContent: `${model.totals.ride_count} 次 · ${km(model.totals.total_distance_m)}` }));
  $('visible-stat').replaceChildren('当前地图 ', Object.assign(document.createElement('strong'), { textContent: `${view.rideCount} 次 · ${km(view.distance)}` }));
  const natureMinutes = Math.floor(view.nature.durationS / 60);
  const natureValue = view.nature.knownStopCount ? `${Math.floor(natureMinutes / 60)} h ${natureMinutes % 60} min` : view.nature.unknownStopCount ? '暂无停留数据' : '0 h 0 min';
  $('nature-total').replaceChildren(icon('sun'), Object.assign(document.createElement('span'), { textContent: `${NATURE_TITLE} ${natureValue}` }));
  $('nature-total').title = `${NATURE_TITLE} ${natureValue}`;
  $('nature-total').setAttribute('aria-label', `${NATURE_TITLE} ${natureValue}`);
  $('badminton-stat').replaceChildren(icon('badminton'), ` ${view.badmintonDays} 次`);
  $('badminton-stat').setAttribute('aria-label', `羽毛球 ${view.badmintonDays} 次，所有含羽毛球符号的命名地点按骑行日去重，同日多处或返回只计一次`);
  renderList(view);
  renderMarkers();
  $('places').scrollTop = listScroll;
  if (focusPlace) [...document.querySelectorAll(focusMarker ? '.destination-marker button' : '.place-button')].find(button => button.dataset.placeId === focusPlace)?.focus({ preventScroll: true });
  document.querySelector('.place-detail').hidden = !selectedPlace;
  $('selection-summary').hidden = !selectedPlace || state.editing === state.selected || state.merging;
  $('merge-form').hidden = !selectedPlace || !state.merging;
  $('selection-empty').hidden = !!selectedPlace;
  $('label-form').hidden = !selectedPlace || state.editing !== state.selected;
  if (selectedPlace) {
    $('selection-name').textContent = placeName(selectedPlace);
    $('selection-count').textContent = `${selectedPlace.count} 次行程终点 · ${selectedPlace.days} 个骑行日`;
    if (state.merging) {
      const previousTarget = $('merge-target').value;
      $('merge-target').replaceChildren(...view.destinations.filter(place => place.id !== selectedPlace.id).map(place => Object.assign(document.createElement('option'), { value: place.id, textContent: placeName(place) })));
      if ([...$('merge-target').options].some(option => option.value === previousTarget)) $('merge-target').value = previousTarget;
    }
    $('merge-place').disabled = $('edit-place').disabled || view.destinations.length < 2;
    $('place-label').setAttribute('aria-label', `为${selectedPlace.defaultLabel}命名`);
  }
  $('empty').hidden = view.rideCount > 0;
  if (!view.rideCount) { $('empty-title').textContent = '历史已保留，暂无地图轨迹'; $('empty-description').textContent = '缺失、单点与简化轨迹不连线。等待后续可用采样轨迹。'; }
}
function renderList(view) {
  const query = $('place-search').value.trim().toLocaleLowerCase();
  const places = view.destinations.filter(p => [p.label, p.defaultLabel].some(name => name.toLocaleLowerCase().includes(query)));
  if ($('place-sort').value === 'count') places.sort((a, b) =>
    (b.activityKind === 'badminton' ? b.days : b.count) - (a.activityKind === 'badminton' ? a.days : a.count));
  if ($('place-sort').value === 'days') places.sort((a, b) => b.days - a.days);
  if ($('place-sort').value === 'name') places.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true }));
  $('places-empty').hidden = places.length > 0;
  $('places-empty').textContent = query ? '没有匹配的地点' : '数据中没有符合范围的行程终点。';
  $('place-total').textContent = `${places.length} 处${places.length > 100 ? ' · 展示前 100' : ''}`;
  $('places').replaceChildren();
  for (const place of places.slice(0, 100)) {
    const button = document.createElement('button'); button.className = 'place-button'; button.type = 'button';
    button.setAttribute('aria-pressed', String(place.id === state.selected)); button.setAttribute('aria-label', `${placeName(place)}，${placeCount(place)}`); button.dataset.placeId = place.id;
    const glyph = icon(placeIcon(place));
    const copy = Object.assign(document.createElement('span'), { className: 'place-copy' });
    copy.append(Object.assign(document.createElement('span'), { className: 'place-name', textContent: placeName(place) }), Object.assign(document.createElement('span'), { className: 'place-days', textContent: `${place.days} 个骑行日` }));
    if (place.activityKind === 'nature') copy.lastElementChild.append(natureStat(place));
    const count = Object.assign(document.createElement('span'), { className: 'place-count', textContent: place.activityKind === 'badminton' ? place.days : place.count }); count.append(Object.assign(document.createElement('small'), { textContent: '次' }));
    button.append(glyph, copy, count); button.addEventListener('click', () => choosePlace(place.id));
    const li = document.createElement('li'); li.append(button); $('places').append(li);
  }
}

function renderMarkers() {
  markers.clearLayers();
  const groups = [], singles = [];
  for (const place of state.view.destinations) {
    if (place.id === state.selected) { singles.push(place); continue; }
    if (!place.named) continue;
    const point = map.latLngToLayerPoint(place.anchor);
    const group = map.getZoom() < map.getMaxZoom() && groups.find(g => g.point.distanceTo(point) < 42);
    if (group) group.items.push(place);
    else groups.push({ point, items: [place] });
  }
  for (const { items } of groups) {
    if (items.length === 1) { singles.push(items[0]); continue; }
    const bounds = L.latLngBounds(items.map(p => p.anchor));
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = items.length;
    button.title = items.map(placeName).join('、');
    button.setAttribute('aria-label', '放大查看 ' + items.length + ' 处地点');
    button.onclick = event => {
      event.stopPropagation();
      map.setView(bounds.getCenter(), Math.min(map.getMaxZoom(), map.getZoom() + 2), { animate: false });
    };
    L.marker(bounds.getCenter(), { icon: L.divIcon({ className: 'place-cluster', html: button, iconSize: [44, 44] }), keyboard: false, bubblingMouseEvents: false }).addTo(markers);
  }
  for (const [index, place] of singles.entries()) {
    const cued = state.placeCue?.id === place.id;

    const markerButton = document.createElement('button'); markerButton.type = 'button'; markerButton.dataset.placeId = place.id; markerButton.append(icon(placeIcon(place))); markerButton.title = `${placeName(place)} · ${placeCount(place)}`;
    markerButton.setAttribute('aria-label', markerButton.title); markerButton.setAttribute('aria-pressed', String(place.id === state.selected));
    markerButton.addEventListener('click', event => { event.stopPropagation(); choosePlace(place.id, true); });
    if (cued) {
      markerButton.style.setProperty('--cue-elapsed', `${state.placeCue.expiresAt - performance.now() - placeCueDuration}ms`);
      markerButton.dataset.cueExpiresAt = state.placeCue.expiresAt;
    }
    if (place.id === state.selected) {
      markerButton.append(Object.assign(document.createElement('span'), { className: 'place-cue-name', textContent: placeName(place) }));
      markerButton.lastElementChild.setAttribute('aria-hidden', 'true');
    }
    L.marker(place.anchor, { icon: L.divIcon({ className: `destination-marker${cued ? ' is-cued' : ''}`, html: markerButton, iconSize: [44, 44], iconAnchor: [22, 22] }), keyboard: false, zIndexOffset: place.id === state.selected ? 20000 : 10000 - index, bubblingMouseEvents: false }).addTo(markers);
  }
}

let markerTimer;
map.on('zoomend', () => {
  clearTimeout(markerTimer);
  markerTimer = setTimeout(() => { if (state.view && state.phase !== 'closed') renderMarkers(); }, 100);
});
async function hashText(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
}
async function loadLabels(model) {
  const keys = await Promise.all(['unverified', 'wgs84'].map(async interpretation => {
    return 'ride-map-labels:' + await hashText(`${model.datasetId}|${interpretation}|destinations-fixed-anchor-100m-v1`);
  }));
  const storageKey = keys[0];
  const labels = { ...model.sharedLabels };
  if (model.publishedMerges !== null) return { storageKey, labels, merges: model.publishedMerges, labelNote: '' };
  let merges = [];
  try {
    const storedMerges = JSON.parse(localStorage.getItem(storageKey + ':merges') || '[]');
    if (Array.isArray(storedMerges)) merges = storedMerges.filter(group => group && typeof group.anchorId === 'string' && Array.isArray(group.memberIds) && group.memberIds.length <= 25000 && group.memberIds.every(id => typeof id === 'string'));
  } catch { merges = []; }
  return { storageKey, labels, merges, labelNote: '' };
}
async function loadDataset(text, fitView = true) {
  if (state.phase === 'closed') return;
  const version = ++importVersion;
  state = { ...state, phase: 'loading' }; $('local-status').textContent = '正在读取…'; showError('');
  await new Promise(resolve => {
    datasetResume = resolve;
    datasetFrame = requestAnimationFrame(() => {
      datasetFrame = null;
      datasetTimer = setTimeout(() => { datasetTimer = null; datasetResume = null; resolve(); }, 0);
    });
  });
  if (version !== importVersion) return;
  try {
    const model = readRideMap(text, 'unverified');
    const saved = await loadLabels(model);
    if (version !== importVersion) return;
    stopTiles(false); state = { phase: 'ready', model, view: model.select({ labels: saved.labels, merges: saved.merges }), selected: null, editing: null, merging: false, placeCue: state.placeCue, ...saved, saving: state.saving };
    hideCell();
    let peak = 1;
    for (const count of state.view.passages.values()) peak = Math.max(peak, count);
    $('heat-min').max = peak;
    $('heat-min').disabled = peak === 1;
    $('focus-area').disabled = !state.view.tracks.length;
    $('label-note').textContent = saved.labelNote;
    for (const id of ['show-grid', 'basemap', 'fit']) $(id).disabled = false;
    const updatedAt = new Date(model.updatedAt);
    $('updated-at').textContent = '更新于 ' + new Intl.DateTimeFormat('zh-CN', { timeZone: model.timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(updatedAt);
    $('updated-at').dateTime = model.updatedAt;
    $('updated-at').title = new Intl.DateTimeFormat('zh-CN', { timeZone: model.timezone, dateStyle: 'full', timeStyle: 'long' }).format(updatedAt);
    render(); renderUpdate(); if (fitView) fit();
    return true;
  } catch (error) {
    if (version !== importVersion) return;
    state = { ...state, phase: 'error' }; showError(`数据读取失败：${error.message}${state.model ? '。已保留上一份有效地图。' : ''}`);
    if (state.model) render();
    else {
      $('local-status').textContent = '数据读取失败';
      for (const id of ['visible-stat', 'history-stat']) $(id).querySelector('strong').textContent = '未能读取';
    }
    renderUpdate();
  }
}
$('fit').addEventListener('click', () => fit());
$('focus-area').onclick = () => { $('map-options').open = false; fit(true); };
$('heat-min').oninput = $('heat-mode').onchange = paintRoutes;
$('toggle-places').addEventListener('click', () => setSidebar($('toggle-places').getAttribute('aria-expanded') !== 'true'));
$('show-grid').addEventListener('change', () => { hideCell(); paintRoutes(); });
$('clear-selection').addEventListener('click', clearSelection);
$('close-places').addEventListener('click', () => { setSidebar(false); $('toggle-places').focus(); });
$('edit-place').addEventListener('click', () => {
  const place = state.view.destinations.find(item => item.id === state.selected);
  if (!place) return;
  state.editing = state.selected; $('place-label').value = placeName(place); $('label-note').textContent = '';
  render(); $('place-label').focus();
});
$('cancel-edit').addEventListener('click', () => { state.editing = null; render(); $('edit-place').focus(); });
$('locate-place').addEventListener('click', () => {
  const place = state.view.destinations.find(item => item.id === state.selected);
  if (place) { expandPlaces(false); map.invalidateSize({ animate: false }); cuePlace(place.id); render(); map.panTo(place.anchor, { animate: false }); }
});
$('label-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (readOnlyPlaces || state.saving || !state.selected) return;
  const place = state.view.destinations.find(item => item.id === state.selected);
  if (!place) return;
  state.saving = true;
  try {
    state.labels = await savePlaceName(place, $('place-label').value, state.labels, state.merges);
    window.alongStartup.forget();
    state.view = null;
    $('label-note').textContent = '已保存，其他打开此地图的人会看到。';
    state.editing = null;
    render();
    $('edit-place').focus();
  } catch (error) {
    $('label-note').textContent = error.message;
  } finally {
    state.saving = false;
  }
});
$('merge-place').addEventListener('click', () => { if (state.model?.publishedMerges !== null) return; state.merging = true; render(); $('merge-target').focus(); });
$('cancel-merge').addEventListener('click', () => { state.merging = false; render(); $('merge-place').focus(); });
$('merge-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (readOnlyPlaces || state.saving || state.model?.publishedMerges !== null) return;
  const source = state.view.destinations.find(place => place.id === state.selected);
  const target = state.view.destinations.find(place => place.id === $('merge-target').value);
  if (!source || !target || source.id === target.id) return;
  const merges = mergePlaceGroups(state.merges, source, target);
  const label = target.named ? target.label : source.named ? source.label : '';
  state.saving = true;
  try {
    state.labels = await savePlaceName(target, label, state.labels, merges);
    state.merges = merges;
    window.alongStartup.forget();
    state.view = null;
    state.selected = target.id;
    state.merging = false;
    try { localStorage.setItem(state.storageKey + ':merges', JSON.stringify(merges)); }
    catch { showError('无法保存到浏览器，合并仅本次有效。'); }
    render();
    $('edit-place').focus();
  } catch (error) {
    showError(error.message);
  } finally {
    state.saving = false;
  }
});
function updateBasemap() {
  const enabled = $('basemap').checked;
  if (!enabled) { stopTiles(); return; }
  if (!state.model) { stopTiles(); return; }
  tiles = createBasemap('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { className: 'basemap-tiles', detectRetina: true, maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors', crossOrigin: true }).addTo(map);
  map.setMaxZoom(tiles.options.maxZoom);
  tiles.on('tileerror', () => showError('在线底图未能加载。轨迹仍可使用，也可关闭底图恢复离线。'));
  $('map').classList.add('online-basemap'); paintRoutes();
  $('local-status').textContent = '道路预览';
}
$('basemap').addEventListener('change', updateBasemap);
let hoveredCell, outline;
function hideCell() {
  $('cell-info').hidden = true;
  if (outline) outline.remove();
  outline = hoveredCell = null;
}
function showCell(event) {
  if (!state.model || !$('show-grid').checked) return;
  const key = state.model.cellAt(event.latlng.lat, event.latlng.lng), count = state.view.passages.get(key) || 0;
  if (key === hoveredCell) return;
  hoveredCell = key;
  if (!outline) outline = L.rectangle(state.model.cellBounds(key), { interactive: false, color: theme === 'light' ? '#16383c' : '#fff', weight: 1.5, fillOpacity: .08 }).addTo(map);
  else outline.setBounds(state.model.cellBounds(key));
  $('cell-info').hidden = false; $('cell-info').replaceChildren(Object.assign(document.createElement('strong'), {textContent: count}), '次行程经过这个区域');
}
map.on('mousemove click', showCell); map.on('mouseout movestart', hideCell);

let updateState = { phase: 'unavailable', canRequest: false, requestedAt: null, nextAllowedAt: null, request: 'idle', timer: null };
let hintTimer;
function hideHint() { clearTimeout(hintTimer); $('inline-hint').hidden = true; }
function showHint(anchor, message) {
  hideHint();
  const hint = $('inline-hint'); hint.textContent = message; hint.hidden = false;
  const box = anchor.getBoundingClientRect();
  hint.style.top = `${box.bottom + 6}px`;
  hint.style.left = `${Math.max(12, Math.min(box.left, innerWidth - hint.offsetWidth - 12))}px`;
  hintTimer = setTimeout(hideHint, 3500);
}
$('running').addEventListener('click', () => showHint($('running'), '正在running中...'));
window.addEventListener('resize', hideHint);
function updatedDatasetObserved() {
  return !!state.model && !!updateState.requestedAt && new Date(state.model.updatedAt) >= new Date(updateState.requestedAt);
}
function renderUpdate() {
  const button = $('update-map');
  button.disabled = updateState.phase === 'unavailable' || updateState.request === 'dispatching';
  button.querySelector('span').textContent = updateState.request === 'dispatching' ? '提交中' : '更新';
  button.setAttribute('aria-label', updateState.request === 'dispatching' ? '正在提交更新请求' : '获取最新骑行数据');
  button.title = updateState.phase === 'unavailable' ? '当前站点暂不支持在线更新。' : '获取最新骑行数据，所有访客共用 12 小时间隔。';
  const text = state.phase === 'loading' && !state.model ? '正在加载路线…' : {
    idle: '', queued: '等待更新', running: '更新中', unknown: '正在确认更新状态', unavailable: '', failed: '更新未完成，请稍后重试。',
    succeeded: updatedDatasetObserved() ? '地图已更新' : '等待地图更新'
  }[updateState.phase];
  $('update-status').textContent = text; $('update-status').hidden = !text;
  $('update-status').classList.toggle('visually-hidden', updateState.phase === 'succeeded' && updatedDatasetObserved());
}
function parseUpdate(value) {
  const phases = ['idle', 'queued', 'running', 'succeeded', 'failed', 'unknown', 'unavailable'];
  const validTime = time => time === null || typeof time === 'string' && Number.isFinite(Date.parse(time));
  if (!value || !phases.includes(value.phase) || typeof value.can_request !== 'boolean' || !validTime(value.requested_at) || !validTime(value.next_allowed_at)) throw new Error('Invalid update status');
  return { phase: value.phase, canRequest: value.can_request, requestedAt: value.requested_at, nextAllowedAt: value.next_allowed_at };
}
function scheduleUpdateStatus() {
  clearTimeout(updateState.timer);
  if (state.phase === 'closed') return;
  const pending = ['queued', 'running', 'unknown'].includes(updateState.phase) || updateState.phase === 'succeeded' && !updatedDatasetObserved();
  updateState.timer = pending ? setTimeout(async () => {
    if (!document.hidden) {
      await readUpdateStatus();
      if (state.phase === 'closed') return;
      await refreshServer();
      if (state.phase === 'closed') return;
      renderUpdate();
    }
    scheduleUpdateStatus();
  }, 5000) : null;
}
async function readUpdateStatus() {
  if (updateState.request !== 'idle' || state.phase === 'closed') return;
  updateState.request = 'reading';
  try {
    const response = await fetch('./api/update', { cache: 'no-store', signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10000)]) });
    if (state.phase === 'closed') return;
    if (response.status === 404) updateState = { ...updateState, phase: 'unavailable', canRequest: false };
    else {
      const status = parseUpdate(await response.json());
      if (state.phase === 'closed') return;
      updateState = { ...updateState, ...status };
    }
  } catch {
    if (state.phase === 'closed') return;
    updateState = { ...updateState, phase: updateState.phase === 'unavailable' ? 'unavailable' : 'unknown', canRequest: false };
  } finally {
    updateState.request = 'idle';
    if (state.phase !== 'closed') { renderUpdate(); scheduleUpdateStatus(); }
  }
}
$('update-map').addEventListener('click', async () => {
  if (updateState.request !== 'idle') return;
  if (!updateState.canRequest && updateState.nextAllowedAt && Date.parse(updateState.nextAllowedAt) <= Date.now()) await readUpdateStatus();
  if (!updateState.canRequest) { showHint($('update-map'), '正在Riding中...'); return; }
  updateState.request = 'dispatching'; renderUpdate();
  try {
    const response = await fetch('./api/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000) });
    if (response.status === 403) {
      showHint($('update-map'), '更新请求被拒绝，请刷新页面后重试。');
      updateState = { ...updateState, phase: 'unavailable', canRequest: false };
    } else {
      updateState = { ...updateState, ...parseUpdate(await response.json()) };
      if (response.status === 429) showHint($('update-map'), '正在Riding中...');
      else if (response.status === 503) showHint($('update-map'), '更新服务暂不可用，请稍后重试。');
      else if (response.status === 502) showHint($('update-map'), '更新未能开始，请稍后重试。');
    }
  } catch { updateState = { ...updateState, phase: 'unknown', canRequest: false }; }
  finally { updateState.request = 'idle'; renderUpdate(); scheduleUpdateStatus(); }
});

const observer = new ResizeObserver(() => { if (state.phase !== 'closed') map.invalidateSize({ animate: false }); }); observer.observe($('map'));
window.addEventListener('pagehide', () => { state.phase = 'closed'; importVersion++; lifecycle.abort(); cancelAnimationFrame(datasetFrame); clearTimeout(datasetTimer); datasetResume?.(); datasetResume = null; clearPlaceCue(); clearInterval(refreshTimer); clearTimeout(markerTimer); clearTimeout(updateState.timer); clearTimeout(hintTimer); observer.disconnect(); if (tiles) { map.removeLayer(tiles); tiles.off(); } routeLayer.remove(); map.remove(); }, { once: true });
function enableEditing() {
  $('edit-place').disabled = false;
  $('merge-place').disabled = state.view.destinations.length < 2;
}
async function replaceDataset(text, nextRevision, etag, allowed) {
  const wasOnline = $('basemap').checked;
  const selection = { selected: state.selected, editing: state.editing, draft: $('place-label').value, merging: state.merging, mergeTarget: $('merge-target').value, datasetId: state.model?.datasetId };
  if (await loadDataset(text, !state.model)) {
    if (state.model.datasetId === selection.datasetId && state.view.destinations.some(place => place.id === selection.selected)) {
      state.selected = selection.selected;
      state.editing = selection.editing;
      state.merging = state.model.publishedMerges === null && selection.merging;
      $('place-label').value = selection.draft;
      render();
      if (state.merging) $('merge-target').value = selection.mergeTarget;
    }
    serverRevision = nextRevision;
    enableEditing();
    startup.remember(text, etag, allowed);
    if (wasOnline && state.model) { $('basemap').checked = true; updateBasemap(); }
    $('local-status').textContent = '数据已更新'; renderUpdate();
  }
}
const startup = window.alongStartup;
let preview = false;
if (startup.cached) {
  preview = await loadDataset(startup.cached.text);
  if (preview) {
    serverRevision = startup.cached.etag;
    $('edit-place').disabled = $('merge-place').disabled = true;
    $('update-status').hidden = false;
    $('update-status').textContent = '正在检查更新…';
  } else startup.forget();
}
delete startup.cached;
let initial = await startup.dataset;
if (!preview && initial.kind === 'unchanged' && state.phase !== 'closed') {
  // A syntactically valid but unusable cache entry must not strand the viewer.
  try {
    const response = await fetch('./dataset.json', { cache: 'no-store', signal: lifecycle.signal });
    if (!response.ok) throw new Error();
    initial = { kind: 'available', text: await response.text(), etag: response.headers.get('ETag'), allowed: response.headers.get('X-Along-Cache') === 'public-v1' };
  } catch { initial = { kind: 'failed', message: '地图服务暂时无法连接，请稍后刷新。' }; }
}
delete window.alongStartup.dataset;
if (state.phase !== 'closed') {
  if (initial.kind === 'unchanged') {
    enableEditing();
    renderUpdate();
  } else if (initial.kind === 'available') {
    if (preview) {
      await replaceDataset(initial.text, initial.etag || await hashText(initial.text), initial.etag, initial.allowed);
    } else if (await loadDataset(initial.text)) {
      const revision = initial.etag || await hashText(initial.text);
      if (state.phase !== 'closed') {
        serverRevision = revision;
        startup.remember(initial.text, initial.etag, initial.allowed);
        $('edit-place').disabled = false;
      }
    }
  } else if (preview && initial.kind === 'failed') {
    showError('暂时无法连接，正在显示上次的地图。');
  } else if (preview && initial.kind === 'missing') {
    // The public dataset was withdrawn. Drop the preview and its controls.
    clearPlaceCue();
    hideCell();
    stopTiles(false);
    markers.clearLayers();
    routeLayer.setView(null, { tracks: [] }, false, null);
    state.model = state.view = state.selected = serverRevision = null;
    state.phase = 'empty';
    setSidebar(false);
    $('show-grid').checked = false;
    $('workspace').classList.remove('heat');
    $('heat-options').hidden = $('heat-legend').hidden = true;
    document.querySelector('.route-legend').hidden = false;
    for (const id of ['show-grid', 'basemap', 'fit', 'focus-area']) $(id).disabled = true;
    for (const id of ['updated-at', 'nature-total', 'badminton-stat', 'places', 'place-total']) $(id).replaceChildren();
    document.querySelector('.place-detail').hidden = true;
    for (const id of ['visible-stat', 'history-stat']) $(id).querySelector('strong').textContent = '暂无数据';
    $('empty').hidden = false;
    renderUpdate();
  } else if (initial.kind === 'missing' || initial.kind === 'failed') {
    state.phase = initial.kind === 'missing' ? 'empty' : 'error';
    $('local-status').textContent = initial.kind === 'missing' ? '等待地图数据' : '地图服务暂不可用';
    for (const id of ['visible-stat', 'history-stat']) $(id).querySelector('strong').textContent = initial.kind === 'missing' ? '暂无数据' : '未能读取';
    $('empty').hidden = initial.kind !== 'missing';
    if (initial.kind === 'failed') showError(initial.message);
    renderUpdate();
  }
}
if (state.phase === 'ready' && launch.get('basemap') === 'osm' && !$('basemap').checked) {
  $('basemap').checked = true; updateBasemap();
}
initial = null;
await readUpdateStatus();

async function refreshServer() {
  if (refreshBusy || document.hidden || ['loading', 'closed'].includes(state.phase)) return;
  refreshBusy = true;
  const requestVersion = importVersion;
  try {
    const head = await fetch('./dataset.json', { method: 'HEAD', cache: 'no-store', signal: lifecycle.signal });
    if (state.phase === 'closed') return;
    const revision = head.headers.get('ETag');
    if (!head.ok) return;
    if (revision && revision === serverRevision) {
      if ($('edit-place').disabled) { enableEditing(); showError(''); }
      return;
    }
    const response = await fetch('./dataset.json', { cache: 'no-store', signal: lifecycle.signal });
    const text = await response.text();
    const nextRevision = response.headers.get('ETag') || await hashText(text);
    if (nextRevision === serverRevision) return;
    if (!response.ok || state.phase === 'loading' || requestVersion !== importVersion) return;
    await replaceDataset(text, nextRevision, response.headers.get('ETag'), response.headers.get('X-Along-Cache') === 'public-v1');
  } catch { /* A temporary offline server leaves the visible map intact. */ }
  finally { refreshBusy = false; }
}
if (state.phase !== 'closed') refreshTimer = setInterval(refreshServer, 60000);
window.addEventListener('focus', refreshServer);
window.addEventListener('focus', readUpdateStatus);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshServer(); readUpdateStatus(); } });
}
