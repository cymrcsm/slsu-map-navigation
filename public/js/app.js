const MAP_WIDTH = FRAME.width;
const MAP_HEIGHT = FRAME.height;

function toLeafletCoords(xyCoords) {
  return svgToLatLng(xyCoords);
}

function fromLeafletCoords(latlng) {
  return latLngToSvg(latlng);
}

const UNCATEGORISED_COLOR = '#7C736A';

function getCategoryColor(categoryId) {
  const cat = CATEGORIES.find(c => c.id === categoryId);
  return cat && cat.color ? cat.color : UNCATEGORISED_COLOR;
}

function getCategoryName(categoryId) {
  const cat = CATEGORIES.find(c => c.id === categoryId);
  return cat ? cat.name : categoryId;
}

const primaryCategory = loc => (loc.categories && loc.categories[0]) || null;
// A building's entrance: a place whose name says so ("Administration Building -
// Main Entrance"). It wears a door, in navy when it has no category, and is
// where "Ask for Directions to this building" leads (buildingTarget).
const ENTRANCE_COLOR = '#12294D';
const isEntrance = loc => /entrance/i.test(loc.name || '');
const locationColor = loc => (isEntrance(loc) && !primaryCategory(loc)) ? ENTRANCE_COLOR : getCategoryColor(primaryCategory(loc));
// The data files every place outside a real building under "SLSU Main
// Campus"; the kiosk calls that group Campus Grounds (section 7).
const CAMPUS_GROUNDS = 'SLSU Main Campus';
// A place shared by neighbouring buildings - a comfort room between them -
// names them all, separated by semicolons, and is listed under each.
const buildingsOf = loc => (loc.building || CAMPUS_GROUNDS).split(';').map(b => b.trim()).filter(Boolean);
const buildingText = loc => buildingsOf(loc).map(buildingLabel).join(', ');
const buildingLabel = b => (b === CAMPUS_GROUNDS ? 'Campus Grounds' : b);

// A building filter id: 'B|<building>|<category id or *>' (section 7).
const filterId = (building, category) => 'B|' + building + '|' + category;
function parseFilter(id) {
  if (typeof id !== 'string' || id.indexOf('B|') !== 0) return null;
  const cut = id.lastIndexOf('|');
  return { building: id.slice(2, cut), category: id.slice(cut + 1) };
}

// What a filter is called on screen: "Laboratories · Engineering Building".
function filterName(id) {
  const f = parseFilter(id);
  if (!f) return getCategoryName(id);
  return f.category === '*' ? buildingLabel(f.building)
    : getCategoryName(f.category) + ' · ' + buildingLabel(f.building);
}

function inCategory(loc, id) {
  if (id === 'ALL') return true;
  const f = parseFilter(id);
  if (!f) return !!(loc.categories && loc.categories.indexOf(id) !== -1);
  return buildingsOf(loc).indexOf(f.building) !== -1 &&
    (f.category === '*' || !!(loc.categories && loc.categories.indexOf(f.category) !== -1));
}

// campus-data.js is generated and never written to at runtime, so locations
// added or removed from the kiosk are kept as a layer on top of it, in this
// browser. PLACES is that combined view and is what the whole UI reads.
// Locations added, edited or hidden through the kiosk are held by the server,
// not by this browser. The authorization code is checked there and is never
// sent to the page, so a tampered client cannot change the map: the worst it
// can do is lie to itself until the next reload.
const API = {
  overrides: 'api/overrides',
  locations: 'api/locations',
  kioskPosition: 'api/kiosk-position'
};

async function adminFetch(method, url, code, body) {
  const headers = { 'X-Admin-Code': code };
  if (body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(url, {
      method: method,
      headers: headers,
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (err) {
    throw new Error('Cannot reach the server.');
  }
  let data = null;
  try { data = await res.json(); } catch (err) { data = null; }
  if (!res.ok) throw new Error((data && data.error) || 'Server refused (' + res.status + ').');
  return data;
}

let customPlaces = [];
let removedIds = [];
let editedFields = {};

const EDITABLE = ['name', 'acronym', 'floor', 'building'];

function buildPlaces() {
  const gone = new Set(removedIds);
  // A custom location can appear on both sides: tools/build-data.js bakes the
  // overrides into campus-data.js so the phone pages can see them, while the
  // row it was baked from stays on the kiosk. Without this the pin, its label
  // and its search hit would all come out twice. The override wins - it is the
  // newer of the two, and the one the admin panel edits.
  const fromOverrides = new Set(customPlaces.map(p => p.id));
  const base = LOCATIONS.filter(l => !gone.has(l.id) && !fromOverrides.has(l.id));
  // Written onto the same objects rather than copies, so markers and the open
  // detail panel keep pointing at the entry they already hold.
  base.forEach(l => {
    const e = editedFields[l.id];
    if (e) {
      EDITABLE.forEach(k => { if (typeof e[k] === 'string') l[k] = e[k]; });
      if (Array.isArray(e.categories)) l.categories = e.categories.slice();
      if (Array.isArray(e.coords) && e.coords.length === 2) l.coords = e.coords.slice();
    }
  });
  return base.concat(customPlaces);
}

let PLACES = buildPlaces();

// The server is the only copy that matters, so after any change the whole
// override set is pulled back rather than patched by hand. One extra request
// per admin action, in exchange for the page never drifting from the truth.
async function loadOverrides() {
  let data;
  try {
    const res = await fetch(API.overrides, { cache: 'no-store' });
    if (!res.ok) return false;
    data = await res.json();
  } catch (err) {
    return false;
  }
  customPlaces = Array.isArray(data.custom) ? data.custom : [];
  removedIds = Array.isArray(data.removed) ? data.removed : [];
  editedFields = (data.edited && typeof data.edited === 'object') ? data.edited : {};
  applyServerKioskPosition(data.kiosk);
  return true;
}

// Where the kiosk stands is kept by the server too (section 6), so it survives
// a new card or a reset browser. The browser's own copy is only what is drawn
// before the server answers.
function applyServerKioskPosition(saved) {
  if (!saved || !Array.isArray(saved.coords) || saved.coords.length !== 2) return;
  const [x, y] = saved.coords.map(Number);
  const level = Number(saved.level);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(level)) return;
  if (level < 0 || level >= FLOOR_ASSETS.length) return;
  kioskCoords = [x, y];
  kioskLevel = level;
  try {
    localStorage.setItem('kiosk_coords', JSON.stringify(kioskCoords));
    localStorage.setItem('kiosk_level', String(kioskLevel));
  } catch (err) { /* the server copy is the one that counts */ }
}

function rebuildAllMarkers() {
  markerLayer.clearLayers();
  dimLayer.clearLayers();
  markerFor.clear();
  PLACES.forEach(createMarker);
}

async function syncWithServer() {
  const ok = await loadOverrides();
  renderKioskMarker();
  PLACES = buildPlaces();
  rebuildAllMarkers();
  recountCategories();
  if (typeof refreshCategoryCounts === 'function') refreshCategoryCounts();
  if (typeof refreshBuildingOptions === 'function') refreshBuildingOptions();
  renderMarkers(activeCategory, markerQuery);
  return ok;
}

// ==========================================
// 4. LEAFLET MAP INITIALIZATION
// ==========================================

const ZOOM_FLOOR = 0.5 + GEO_ZOOM_SHIFT;
const ROUTE_MAX_ZOOM = 4 + GEO_ZOOM_SHIFT;
const FIT_PADDING = 16;
const PIN_ZOOM = 2.4 + GEO_ZOOM_SHIFT;
// Below this the markers are hidden (section 8, syncMarkerVisibility). The
// whole-campus view on the kiosk screen is about 1.2; this is two taps of +.
const MARKER_ZOOM = 1.9 + GEO_ZOOM_SHIFT;
const MAX_ZOOM = 6.5 + GEO_ZOOM_SHIFT;
const READABLE_PX = 15;
const MIN_ROOM_ZOOM = 3 + GEO_ZOOM_SHIFT;
// How far a route may leave the walkpaths, at the very start and the very end.
// Inside this budget the last step is drawn straight to the pin; beyond it the
// route stops on the walkway and says how much further the destination is.
//
// Two units - two pixels of the 320x570 drawing, which the georeference makes
// two metres. The route is meant to be the drawn lines and nothing else, so
// this is only the allowance for a pin that sits just off the corridor it
// belongs to, not a licence to cut a corner. Anything further is reported as a
// distance to walk rather than drawn as a line nobody surveyed.
const OFFPATH_LIMIT = 2;

// The floor drawing over the street map. Full strength: the drawing is solid
// only where it draws something (outside it the street map's roads and grounds
// show anyway), and at 0.85 OpenStreetMap's own building names - "Student
// Center", "Office of the President", "Clinic" - showed through faintly
// behind the buildings, under the kiosk's own names.
const OVERLAY_OPACITY_OVER_BASEMAP = 1;

function readableZoom(loc) {
  const h = loc && loc.textH > 0 ? loc.textH : 0.75;
  return Math.min(MAX_ZOOM,
    Math.max(MIN_ROOM_ZOOM, Math.log2(READABLE_PX / h) + GEO_ZOOM_SHIFT));
}
const OVERVIEW_SCALE = 1.25;

const map = L.map('map', {
  minZoom: ZOOM_FLOOR,
  maxZoom: MAX_ZOOM,
  zoomSnap: 0,
  zoomDelta: 0.5,
  wheelPxPerZoomLevel: 120,
  maxBoundsViscosity: 1.0,
  zoomControl: false,
  attributionControl: false,
  // New tiles appear at once rather than fading in: on the Raspberry Pi every
  // fading tile is one more layer to blend, frame after frame, after a zoom.
  fadeAnimation: false
});

// A layer cannot be added before the map has a centre, so seed the view here
// and let autoCenterCampus() refine it once the panes exist.
map.setView(svgToLatLng([MAP_WIDTH / 2, MAP_HEIGHT / 2]), 18, { animate: false });

// Every animated view change goes through these two.
//
// Leaflet starts a new animation on top of one already running, and the two
// here pull opposite ways: selecting a room flies in tight (readableZoom, up
// to MAX_ZOOM) while asking for directions pulls back to frame the whole walk
// (ROUTE_MAX_ZOOM, about two and a half levels wider). Clicking between them
// faster than 0.8s leaves each one abandoned mid-flight, and the next starts
// from wherever that frame landed rather than from a settled view.
//
// map.stop() ends the running animation first. With zoomSnap: 0 it also fires
// viewreset, which is what GeoImageOverlay._reset listens for - so the floor
// drawings recompute their size and position from the map rather than keeping
// the half-applied scale a cancelled zoom animation left on them. That is the
// part that shows: the artwork drifting out of register with the route and the
// street map under it.
//
// The moves themselves read in two steps, so the eye can follow: first the map
// glides over to the place at the zoom it is already at, then it zooms in
// gradually. Pulling back - to frame a whole route or a building's rooms - is a
// single smooth move. Each new move cancels whatever is left of the last.
// Paced for the Raspberry Pi: a slower move gives it time to draw each frame
// and to load the tiles it is heading for, and between the steps of a move
// (pan, then zoom; out, then in) the map waits until the floor and street
// tiles on screen have loaded (whenMapDrawn), so it never zooms on into a
// picture that is still blank or blurred.
const PAN_SECONDS_PER_SCREEN = 0.7;
const PAN_MAX_SECONDS = 1.6;
const ZOOM_SECONDS_PER_LEVEL = 0.6;
const ZOOM_MIN_SECONDS = 0.9;
const ZOOM_MAX_SECONDS = 2.4;
const RECENTRE_SECONDS = 1.4;
const ROUTE_FRAME_SECONDS = 1.8;   // Ask for Directions framing the walk
const TILE_WAIT_MAX_MS = 1500;   // never wait longer than this for tiles
let viewMove = 0;

// Run `then` once the tiles the map is showing have loaded - the active floor
// and, when it is on, the street map - or after TILE_WAIT_MAX_MS, whichever
// comes first. A frame's delay first: the layers start loading on the same
// moveend that usually calls this.
function whenMapDrawn(then) {
  let done = false;
  const finish = () => { if (!done) { done = true; then(); } };
  requestAnimationFrame(() => {
    const layers = [];
    if (typeof floorOverlays !== 'undefined' && USE_FLOOR_TILES) {
      const floor = floorOverlays[activeLevel];
      if (floor && map.hasLayer(floor)) layers.push(floor);
    }
    if (typeof basemap !== 'undefined' && map.hasLayer(basemap)) layers.push(basemap);
    const loading = layers.filter(l => l.isLoading && l.isLoading());
    if (!loading.length) { finish(); return; }
    let left = loading.length;
    loading.forEach(l => l.once('load', () => { if (--left === 0) finish(); }));
    setTimeout(finish, TILE_WAIT_MAX_MS);
  });
}

// The side panels float over the full-screen map, so the part of the map that
// can be seen is the gap between them. These are the pixels each one covers
// (offsetLeft/offsetWidth ignore the slide-aside transform: the gap is where
// the panels come back to).
function mapInsets() {
  // a route shown on its own has the whole screen (routeFocus, section 11)
  if (typeof routeFocus !== 'undefined' && routeFocus && activeRouteLayers.length) return { left: 0, right: 0 };
  const left = document.querySelector('.panel-left');
  const right = document.querySelector('.panel-right');
  const w = map.getSize().x;
  return {
    left: left ? left.offsetLeft + left.offsetWidth : 0,
    right: right ? w - right.offsetLeft : 0
  };
}

// The map centre that puts `latlng` in the middle of that gap at `zoom`.
function centreInGap(latlng, zoom) {
  const ins = mapInsets();
  const shift = L.point((ins.left - ins.right) / 2, 0);
  return map.unproject(map.project(latlng, zoom).subtract(shift), zoom);
}

// minSeconds: the shortest the zoom may take (framing a route is given longer).
function moveView(latlng, zoom, minSeconds = ZOOM_MIN_SECONDS) {
  map.stop();
  const move = ++viewMove;
  zoom = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), zoom));
  const size = map.getSize();
  const ins = mapInsets();
  const gapMid = L.point((ins.left + size.x - ins.right) / 2, size.y / 2);
  const off = map.latLngToContainerPoint(latlng).subtract(gapMid);
  latlng = centreInGap(latlng, zoom);
  const screens = Math.hypot(off.x / size.x, off.y / size.y);
  const zoomBy = zoom - map.getZoom();
  const zoomSeconds = Math.max(minSeconds,
    Math.min(ZOOM_MAX_SECONDS, Math.abs(zoomBy) * ZOOM_SECONDS_PER_LEVEL));

  // Pulling back, or already over the place: one move.
  if (zoomBy <= 0.05 || screens < 0.12) {
    map.flyTo(latlng, zoom, { duration: zoomSeconds });
    return;
  }
  map.once('moveend', () => {
    if (move !== viewMove) return;
    whenMapDrawn(() => {
      if (move === viewMove) map.flyTo(latlng, zoom, { duration: zoomSeconds });
    });
  });
  map.panTo(latlng, {
    animate: true, easeLinearity: 0.3,
    duration: Math.min(PAN_MAX_SECONDS, 0.35 + screens * PAN_SECONDS_PER_SCREEN)
  });
}

function flyToView(latlng, zoom) {
  moveView(latlng, zoom);
}

// The zoom fitBounds would pick, fitted to the gap between the panels.
function fitZoom(bounds, options = {}) {
  const pad = L.point(options.padding || [0, 0]);
  const ins = mapInsets();
  let zoom = map.getBoundsZoom(bounds, false, pad.multiplyBy(2).add([ins.left + ins.right, 0]));
  if (options.maxZoom !== undefined) zoom = Math.min(zoom, options.maxZoom);
  return zoom;
}

// Where fitBounds would end up, reached by the same two steps.
function fitView(bounds, options = {}) {
  moveView(bounds.getCenter(), fitZoom(bounds, options), options.minSeconds);
}

// OpenStreetMap requires visible credit wherever its tiles are shown.
L.control.attribution({ position: 'bottomleft', prefix: false }).addTo(map);

// Tiles are cached under public/tiles by fetch-tiles.js, covering the campus
// boundary padded to match setMaxBounds() below, at z15-19. Nothing here
// reaches the network, so the street map works with the kiosk offline.
// The OpenStreetMap credit stays: it is an ODbL licence condition and does not
// lapse because the tiles are served locally. It is text, not a link: on the
// kiosk a tap on a link would leave the app, and kiosk mode has no back button.
// The campus grounds on these tiles are recoloured from OpenStreetMap's school
// cream to its lawn green (tools/recolor-campus-tiles.py). TILE_VERSION is
// part of each tile's address: bump it whenever the tiles change, so a browser
// holding the old ones (they are cached for 30 days, server.js) fetches anew.
const TILE_VERSION = 3;
const basemap = L.tileLayer('tiles/{z}/{x}/{y}.png?v=' + TILE_VERSION, {
  minNativeZoom: 15,
  maxNativeZoom: 19,
  maxZoom: MAX_ZOOM,
  // Mid-pinch, scale the tiles already shown rather than fetch every level
  // passed through (the floor tiles do the same).
  updateWhenZooming: false,
  attribution: '&copy; OpenStreetMap contributors'
});

// One drawing per level, in the same order as WALK_PATHS.levels. They share the
// 320x570 frame and the same georeference, so they stack exactly.
const FLOOR_ASSETS = ['assets/groundFloor_layer.svg',
                      'assets/secondFloor_layer.svg',
                      'assets/thirdFloor_layer.svg'];

// The same drawings cut into map tiles by tools/build-floor-tiles.mjs - what
// the kiosk normally draws. As one SVG image, a floor zoomed in to read a room
// is ~17,000 x 31,000 px, and the Raspberry Pi repainted the 14 MB drawing on
// every pan and zoom: the map lagged. As tiles, like the street map, only the
// squares on screen are loaded, at the zoom on screen. The tiles are cut for
// georef.js's default placement, so a calibration saved in this browser
// (calibrate.html) brings the SVGs back - they follow it, the tiles cannot.
// Re-run the tool after re-exporting a floor, or the kiosk shows the old one.
const FLOOR_TILES = ['floor-tiles/ground', 'floor-tiles/second', 'floor-tiles/third'];
const FLOOR_TILE_MIN_ZOOM = 18;   // build-floor-tiles.mjs --zmin
const FLOOR_TILE_MAX_ZOOM = 23;   // build-floor-tiles.mjs --zmax
const USE_FLOOR_TILES = !GEOREF_IS_CALIBRATED;
let activeLevel = 0;

// Only the floor being viewed is drawn. The other floors used to stay faint
// underneath it so the building kept its shape between switches, but on the
// Raspberry Pi 4 drawing three stacked plans on every zoom and pan made the map
// lag. Set SHOW_INACTIVE_FLOORS to true for the old look. The floor a route
// happens to end on does not decide which floor shows - the floor the user is
// looking at does.
const SHOW_INACTIVE_FLOORS = false;
const INACTIVE_FLOOR_OPACITY = 0.18;

// Floors sit over the street map and under routes and pins: a pane of their
// own, between the tile pane (200) and the overlay pane (400) routes draw in.
map.createPane('floorPane').style.zIndex = 350;

// Fully transparent tiles are never written, and the server answers for them
// with a 404 (server.js); Leaflet then puts this in place of a broken image.
const BLANK_TILE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

// The frame's corners - the same for every floor, tiles or SVG.
const bounds = L.latLngBounds(canvasCornersLatLng(MAP_WIDTH, MAP_HEIGHT));
// Wider east-west than north-south: the map runs under the side panels, so at
// the campus overview the screen is wider than the campus plus a quarter, and
// Leaflet would then pin the view to the middle and undo centreInGap().
(function () {
  const p = bounds.pad(0.25);
  const extra = (p.getEast() - p.getWest()) * 0.6;
  map.setMaxBounds(L.latLngBounds([p.getSouth(), p.getWest() - extra], [p.getNorth(), p.getEast() + extra]));
})();

// Between whole zoom levels Leaflet scales tiles by a fraction and the browser
// softens the edges of each one; with zoomSnap: 0 nearly every zoom is in
// between. Where two softened edges meet, a hairline shows - a faint grid over
// the drawing. So floor tiles are 257 px images laid 256 px apart: the extra
// row and column is the neighbour's real first row and column
// (build-floor-tiles.mjs), so every seam pixel has drawing under it. Leaflet
// blends tiles with plus-lighter, which would add that overlap up into a
// bright line instead, so floor tiles blend normally.
const FloorTileLayer = L.TileLayer.extend({
  _initTile: function (tile) {
    L.TileLayer.prototype._initTile.call(this, tile);
    const size = this.getTileSize();
    tile.style.width = (size.x + 1) + 'px';
    tile.style.height = (size.y + 1) + 'px';
    tile.style.mixBlendMode = 'normal';
  }
});

const floorOverlays = USE_FLOOR_TILES
  ? FLOOR_TILES.map(dir => new FloorTileLayer(dir + '/{z}/{x}/{y}.webp', {
      pane: 'floorPane',
      minNativeZoom: FLOOR_TILE_MIN_ZOOM,
      maxNativeZoom: FLOOR_TILE_MAX_ZOOM,
      // Leaflet rounds the zoom before comparing it with maxZoom, so a limit of
      // MAX_ZOOM itself (23.73) would hide the floor above zoom 23.5.
      maxZoom: Math.ceil(MAX_ZOOM),
      bounds: bounds,
      errorTileUrl: BLANK_TILE,
      // Mid-pinch, scale the tiles already loaded rather than fetch every level
      // passed through; the right ones load when the fingers lift.
      updateWhenZooming: false,
      // a wider ring of loaded tiles kept around the screen, so a pan shows
      // drawing rather than gaps while the next tiles load
      keepBuffer: 4,
      className: 'campus-overlay'
    }))
  : FLOOR_ASSETS.map(url => new GeoImageOverlay(url, {
      pane: 'floorPane',
      canvasWidth: MAP_WIDTH,
      canvasHeight: MAP_HEIGHT,
      bearingDeg: GEOREF.bearingDeg,
      className: 'campus-overlay'
    }));

function applyFloorOpacity() {
  const front = basemapVisible ? OVERLAY_OPACITY_OVER_BASEMAP : 1;
  floorOverlays.forEach((ov, i) => {
    const isActive = i === activeLevel;
    const show = isActive || SHOW_INACTIVE_FLOORS;
    ov.setOpacity(isActive ? front : INACTIVE_FLOOR_OPACITY);
    if (ov.setZIndex) ov.setZIndex(isActive ? 2 : 1);
    if (USE_FLOOR_TILES) {
      // A tile layer keeps fetching tiles on every pan and zoom while it is on
      // the map, seen or not, so a hidden floor leaves the map.
      if (show && !map.hasLayer(ov)) ov.addTo(map);
      else if (!show && map.hasLayer(ov)) map.removeLayer(ov);
    } else {
      // A hidden SVG stays on the map - display: none - so switching back to it
      // does not decode the drawing again. A faint floor shown underneath is
      // painted small and stretched (geo-overlay.js, setLowRes).
      const el = ov.getElement();
      if (el) el.style.display = show ? '' : 'none';
      ov.setLowRes(!isActive);
    }
  });
}

let basemapVisible = false;

function applyBasemap(on) {
  basemapVisible = on;
  if (on) { basemap.addTo(map); } else if (map.hasLayer(basemap)) { map.removeLayer(basemap); }
  applyFloorOpacity();
}

// Tile floors go on in applyFloorOpacity(), the active one only; the SVG
// floors all go on now and are hidden there.
if (!USE_FLOOR_TILES) floorOverlays.forEach(ov => ov.addTo(map));
applyBasemap(true);

const CAMPUS_CENTER = toLeafletCoords([MAP_WIDTH / 2, MAP_HEIGHT / 2]);

function overviewZoom() {
  const size = map.getSize();
  const ins = mapInsets();
  const usableX = Math.max(1, size.x - ins.left - ins.right - FIT_PADDING * 2);
  const usableY = Math.max(1, size.y - FIT_PADDING * 2);
  const scale = Math.min(usableX / MAP_WIDTH, usableY / MAP_HEIGHT) * OVERVIEW_SCALE;
  return Math.max(ZOOM_FLOOR, Math.log2(scale) + GEO_ZOOM_SHIFT);
}

function autoCenterCampus(animate = true) {
  // Same reason as flyToView/fitView: the recentre button is next to the floor
  // and directions controls, so it lands mid-animation as often as not.
  const zoom = overviewZoom();
  const centre = centreInGap(CAMPUS_CENTER, zoom);
  if (!animate) { map.setView(centre, zoom, { animate: false }); return; }
  map.stop();
  ++viewMove;
  map.flyTo(centre, zoom, { duration: RECENTRE_SECONDS });
}

function clampZoomOut() {
  map.setMinZoom(ZOOM_FLOOR);
  map.setMinZoom(overviewZoom());
}

map.on('resize', clampZoomOut);
clampZoomOut();
autoCenterCampus(false);

setTimeout(() => {
  map.invalidateSize();
  clampZoomOut();
  autoCenterCampus(false);
}, 200);

// ==========================================
// 5. UI ELEMENT REFERENCES
// ==========================================

const searchInput = document.getElementById('search-input');
const clearSearchBtn = document.getElementById('clear-search-btn');
const suggestionList = document.getElementById('search-suggestions');
const categoryListEl = document.getElementById('category-list');
const panelBody = document.querySelector('.panel-body');

const tutorialView = document.getElementById('tutorial-view');
const categoryView = document.getElementById('category-view');
const detailView = document.getElementById('detail-view');
const categoryViewTitle = document.getElementById('category-view-title');
const categoryViewKind = document.getElementById('category-view-kind');
const categoryViewCount = document.getElementById('category-view-count');
const categoryResults = document.getElementById('category-results');
const backFromCategoryBtn = document.getElementById('back-from-category-btn');
const backToTutorialBtn = document.getElementById('back-to-tutorial-btn');

// Which category button is pressed. 'ALL' means no filter.
let activeCategory = 'ALL';
const getDirectionsBtn = document.getElementById('get-directions-btn');
// "Take this on my phone" only appears once a route is on screen.
const sendToPhoneBtn = document.getElementById('send-to-phone-btn');
const setKioskBtn = document.getElementById('set-kiosk-btn');
const inspector = document.getElementById('coord-inspector');

const detailBadge = document.getElementById('detail-badge');
const detailTitle = document.getElementById('detail-title');
const detailBuilding = document.getElementById('detail-building');
const detailFloor = document.getElementById('detail-floor');
const detailCenter = document.getElementById('detail-center');
const detailCoords = document.getElementById('detail-coords');

let activeSelectedLocation = null;
let activeRouteLayers = [];
const markerLayer = L.layerGroup().addTo(map);
// The places left out of a building or search, faded (section 8, renderMarkers)
const dimLayer = L.layerGroup();

// ==========================================
// 6. KIOSK POSITIONING (PERSISTENT STATE)
// ==========================================

const DEFAULT_KIOSK_COORDS = [196.1, 334.2];

function readStoredKioskCoords() {
  try {
    const saved = JSON.parse(localStorage.getItem('kiosk_coords'));
    if (!Array.isArray(saved) || saved.length !== 2) return null;
    const [x, y] = saved;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (x < 0 || x > MAP_WIDTH || y < 0 || y > MAP_HEIGHT) return null;
    return [x, y];
  } catch (err) {
    return null;
  }
}

let kioskCoords = readStoredKioskCoords() || DEFAULT_KIOSK_COORDS;

// The floor the kiosk stands on: whichever floor was showing when its position
// was set. Routes start there, so a kiosk placed on the second floor sends
// people down the stairs to a ground-floor room - walkway > FINISH > stairs >
// START > ground walkway - the same chain walked the other way.
function readStoredKioskLevel() {
  const n = Number(localStorage.getItem('kiosk_level'));
  return Number.isInteger(n) && n >= 0 && n < FLOOR_ASSETS.length ? n : 0;
}
let kioskLevel = readStoredKioskLevel();
let isSettingKioskLocation = false;
let kioskMarker = null;

// The pin that labels the kiosk on the map, inline so it takes the tooltip's
// own colour the way every other icon on the panel does.
const KIOSK_TIP_ICON = '<svg class="icon kiosk-tip-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><line x1="12" y1="21.6666" x2="12" y2="16.3333" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"></line><path d="M 19 16.3333 c -0.1187 -0.932 -0.424 -2.3467 -1.292 -3.8333 -0.4467 -0.7653 -0.9373 -1.3707 -1.3747 -1.8333 V 5 c 0 -1.4733 -1.1933 -2.6667 -2.6667 -2.6667 h -3.3333 c -1.4733 0 -2.6667 1.1933 -2.6667 2.6667 v 5.6667 c -0.4387 0.4627 -0.9293 1.068 -1.3747 1.8333 -0.8667 1.4867 -1.1733 2.9013 -1.292 3.8333 H 19 Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"></path></svg>';

// The "You Are Here (Kiosk)" label is part of the marker's own icon, drawn
// with Leaflet's tooltip look (style.css .kiosk-label). It used to be a
// permanent Leaflet tooltip, and Leaflet places a tooltip by reading its width
// and height on every frame of a zoom - each read made the browser lay out the
// whole page again, which was most of the time a camera move took on the Pi.
// As part of the icon it simply moves with the marker.
const kioskIcon = L.divIcon({
  className: 'kiosk-custom-icon',
  html: '<span class="leaflet-tooltip leaflet-tooltip-top kiosk-label"><span class="kiosk-tip">' +
        KIOSK_TIP_ICON + '<span>You Are Here (Kiosk)</span></span></span>' +
        '<div class="kiosk-pulsing-marker" title="Current Kiosk Location"></div>',
  iconSize: [22, 22],
  iconAnchor: [11, 11]
});

function renderKioskMarker() {
  const leafletPos = toLeafletCoords(kioskCoords);
  if (kioskMarker) {
    kioskMarker.setLatLng(leafletPos);
  } else {
    kioskMarker = L.marker(leafletPos, { icon: kioskIcon, zIndexOffset: 1000 });
  }
  // "You are here" is only true on the floor the kiosk stands on.
  const shouldShow = activeLevel === kioskLevel;
  if (shouldShow && !map.hasLayer(kioskMarker)) kioskMarker.addTo(map);
  if (!shouldShow && map.hasLayer(kioskMarker)) map.removeLayer(kioskMarker);
}
renderKioskMarker();

// ==========================================
// 7. BUILDING LIST
// ==========================================
// The right panel lists buildings, not categories. Each building opens into
// the categories found inside it - its classrooms, labs, comfort rooms - with
// a count for each, and choosing one of those lists and shows those places.
// Places filed under no real building (the data's "SLSU Main Campus") are the
// outdoor ones and come last, as Campus Grounds.
//
// The choice is still kept in activeCategory, as a filter id that inCategory()
// understands, so search, the markers and the results list need no changes:
//   'ALL'                          everything
//   'B|<building>|*'               every place in one building
//   'B|<building>|<category id>'   one category inside one building

let categoryCounts = {};
let buildingCounts = {};   // building -> { '*': n, <category id>: n }

function recountCategories() {
  categoryCounts = {};
  buildingCounts = {};
  PLACES.forEach(l => {
    (l.categories || []).forEach(id => { categoryCounts[id] = (categoryCounts[id] || 0) + 1; });
    buildingsOf(l).forEach(b => {
      const counts = buildingCounts[b] || (buildingCounts[b] = { '*': 0 });
      counts['*']++;
      (l.categories || []).forEach(id => { counts[id] = (counts[id] || 0) + 1; });
    });
  });
}
recountCategories();

const countFor = id => {
  if (id === 'ALL') return PLACES.length;
  const f = parseFilter(id);
  if (f) return (buildingCounts[f.building] || {})[f.category] || 0;
  return categoryCounts[id] || 0;
};

const categoryButtons = new Map();   // filter id -> button
let openBuilding = null;             // the building whose dropdown is open

// Buildings A-Z, Campus Grounds last.
function buildingsInOrder() {
  return Object.keys(buildingCounts).sort((a, b) =>
    (a === CAMPUS_GROUNDS) - (b === CAMPUS_GROUNDS) || buildingLabel(a).localeCompare(buildingLabel(b)));
}

function filterButton(id, labelText, swatchColor, extraClass) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cat-btn' + (extraClass ? ' ' + extraClass : '');
  btn.dataset.category = id;
  btn.setAttribute('aria-pressed', 'false');
  if (swatchColor) {
    const swatch = document.createElement('span');
    swatch.className = 'cat-swatch';
    swatch.style.background = swatchColor;
    btn.appendChild(swatch);
  }
  const label = document.createElement('span');
  label.className = 'cat-label';
  label.textContent = labelText;
  const count = document.createElement('span');
  count.className = 'cat-count';
  count.textContent = countFor(id);
  btn.append(label, count);
  btn.addEventListener('click', () => selectCategory(id));
  categoryButtons.set(id, btn);
  return btn;
}

function buildBuildingList() {
  categoryListEl.innerHTML = '';
  categoryButtons.clear();
  categoryListEl.appendChild(filterButton('ALL', 'All Buildings', 'var(--text-muted)'));

  buildingsInOrder().forEach(building => {
    const group = document.createElement('div');
    group.className = 'bldg-group';
    group.dataset.building = building;

    // The building row only opens and closes its dropdown; what to show is
    // chosen inside it.
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'cat-btn bldg-btn';
    head.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span');
    label.className = 'cat-label';
    label.textContent = buildingLabel(building);
    const count = document.createElement('span');
    count.className = 'cat-count';
    count.textContent = buildingCounts[building]['*'];
    head.append(label, count);
    head.addEventListener('click', () => toggleBuilding(building));

    // No category level under a building (expert review): opening it lists all
    // of its places on the left, grouped by floor.
    group.append(head);
    categoryListEl.appendChild(group);
  });
  showOpenBuilding();
  paintCategoryButtons();
}

// Opening a building chooses all of its places straight away; tapping it again
// closes it and lets that choice go - the map stays where it is.
function toggleBuilding(building) {
  if (openBuilding === building) {
    openBuilding = null;
    showOpenBuilding();
    if (parseFilter(activeCategory)) selectCategory(activeCategory);   // a re-tap deselects
    return;
  }
  openBuilding = building;
  showOpenBuilding();
  const everything = filterId(building, '*');
  if (activeCategory !== everything) selectCategory(everything);
  // A building low in the list opens below the bottom edge; bring the whole
  // dropdown into view (no smooth scrolling - it is a frame-by-frame repaint).
  const group = [...categoryListEl.querySelectorAll('.bldg-group')]
    .find(g => g.dataset.building === openBuilding);
  if (group) group.scrollIntoView({ block: 'nearest' });
}

// One dropdown open at a time, so the list stays short enough to read.
function showOpenBuilding() {
  categoryListEl.querySelectorAll('.bldg-group').forEach(group => {
    const open = group.dataset.building === openBuilding;
    group.classList.toggle('open', open);
    const subs = group.querySelector('.bldg-subs');
    if (subs) subs.hidden = !open;
    group.querySelector('.bldg-btn').setAttribute('aria-expanded', open ? 'true' : 'false');
  });
}

function paintCategoryButtons() {
  categoryButtons.forEach((btn, id) => {
    const on = id === activeCategory;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const f = parseFilter(id);
    const cat = f ? f.category : id;
    const color = (cat === 'ALL' || cat === '*') ? 'var(--primary-strong)' : getCategoryColor(cat);
    btn.style.borderColor = on ? color : '';
    // One selected ground for every category, so the pressed state reads the
    // same everywhere; the border keeps the category colour as the identity.
    btn.style.background = on ? 'var(--map-stone)' : '';
  });
}

buildBuildingList();

// ==========================================
// 8. MARKERS
// ==========================================

// Every place is painted on one canvas: a dot when zoomed out, a pin when
// zoomed in. As page elements - one per place - the browser had to move and
// restyle all of them on every zoom, and build a hundred pins from scratch each
// time the view crossed into pin zoom. On a Raspberry Pi that was most of the
// time a zoom took. On the canvas a redraw is a few hundred small stamps.

// The marker itself - dot, pin stamp, hit testing - is MapMarks in map-marks.js,
// shared with the phone page so both maps draw places alike.

function pinZoom() { return map.getZoom() >= PIN_ZOOM; }

// No extra tap tolerance: the canvas hands a tap to the top-most marker in
// reach, so a margin would only widen the overlap between neighbours. Which of
// the overlapping ones opens is settled by markerAt() below.
// padding 0.2: the canvas reaches a fifth of a screen past each edge - enough
// for a short drag - rather than half, which made it four times the screen's
// area to clear and repaint after every zoom.
const markerRenderer = L.canvas({ padding: 0.2, tolerance: 0 });

const markerFor = new Map();   // location id -> PlaceMarker

// The symbol in a place's pin (MapMarks.ICONS): its category's, if that has
// one. "Parking & Transit Waiting Areas" holds the waiting areas too, and a P
// on a bench would send someone looking for a car park, so those get a bench.
function pinIconFor(loc) {
  if (isEntrance(loc)) return 'entrance';
  const cat = primaryCategory(loc);
  if (cat === 'parking-waiting' && !/parking/i.test(loc.name)) return 'waiting';
  return cat;
}

function createMarker(loc) {
  const color = locationColor(loc);
  // A tap on a marker is the marker's, not also the map's (the map's own
  // click handlers would otherwise run under it): bubblingMouseEvents is off.
  const marker = MapMarks.placeMarker(toLeafletCoords(loc.coords), color, markerRenderer, PIN_ZOOM,
                                      pinIconFor(loc));
  marker.on('click', e => {
    // While a location is being added, the pins are scenery: opening one would
    // swap the form out from under the user, and a tap meant for the spot
    // picker next to a pin must not land on the pin instead.
    if (!addView.classList.contains('hidden')) return;
    // The tap is read from the raw event: for a circle this small Leaflet
    // reports the circle's own centre as e.containerPoint.
    const id = markerAt(map.mouseEventToLayerPoint(e.originalEvent)) || loc.id;
    // in, never out: if the map is already closer than the reading zoom, stay
    const tapped = PLACES.find(p => p.id === id) || loc;
    showLocationDetails(tapped, Math.max(map.getZoom(), readableZoom(tapped)), 'pin');
  });
  markerFor.set(loc.id, marker);
  return marker;
}

PLACES.forEach(createMarker);

let visibleIds = new Set(PLACES.map(l => l.id));

// The search text the markers were last filtered by. Only typing filters them
// (the search box's input handler); once a result is chosen they show its
// building (selectBuildingOf, query ''), though the box still holds the
// result's name. A redraw for another reason - a floor change, a server sync -
// keeps this rather than re-reading the box, which after a search for a
// second-floor room used to leave that one room alone on the map.
var markerQuery = '';

function renderMarkers(selectedCategory = 'ALL', searchQuery = '') {
  markerQuery = searchQuery;
  const q = searchQuery.trim().toLowerCase();
  const matches = PLACES.filter(loc => {
    if (!inCategory(loc, selectedCategory)) return false;
    if (!q) return true;
    return scoreMatch(loc, q) !== null;     // the same matching as the suggestions
  });

  // Pins are drawn for the floor on screen only - a second-floor room plotted
  // over the ground-floor drawing is in the wrong place by a whole storey. The
  // returned list stays complete so search and category counts still span the
  // whole campus.
  const onThisFloor = matches.filter(loc => levelOfFloor(loc.floor) === activeLevel);
  visibleIds = new Set(onThisFloor.map(l => l.id));

  // A building or a search chosen: its places stand out and every other place
  // on this floor stays on the map, faded (user testing: with the rest hidden,
  // people who went on looking around the map found it empty). The chip over
  // the map says what is shown and lets it go (updateFilterChip).
  const filtering = selectedCategory !== 'ALL' || !!q;
  const chosen = new Set(onThisFloor.map(l => l.id));
  const others = filtering
    ? PLACES.filter(loc => !chosen.has(loc.id) && levelOfFloor(loc.floor) === activeLevel)
    : [];
  visibleIds = new Set([...chosen, ...others.map(l => l.id)]);

  // Northernmost first, so where pins overlap the one lower on screen is
  // painted over the one above it - the order the page elements used to stack.
  const byLat = (a, b) => b.getLatLng().lat - a.getLatLng().lat;
  markerLayer.clearLayers();
  dimLayer.clearLayers();
  others.map(loc => markerFor.get(loc.id)).filter(Boolean).sort(byLat)
    .forEach(m => dimLayer.addLayer(m.setDim(true)));
  onThisFloor.map(loc => markerFor.get(loc.id)).filter(Boolean).sort(byLat)
    .forEach(m => markerLayer.addLayer(m.setDim(false)));
  syncMarkerVisibility(searchQuery);
  updateFilterChip(selectedCategory, q, matches);
  return matches;
}

// The chip over the map: what the bold pins are ("Showing: Library · 12
// places", "Search: cr · 43 places") and an x that shows every place again
// without moving the map. Hidden when nothing is chosen. Elements are looked
// up here: renderMarkers runs once while the page is still loading.
// When some of them are on other floors it says how many are where ("1 on this
// floor, 11 on 2F"), or the 11 not on screen look missing.
const FLOOR_SHORT = ['GF', '2F', '3F'];
function updateFilterChip(selectedCategory, q, matches) {
  const chip = document.getElementById('filter-chip');
  if (!chip) return;
  const count = matches.length;
  let places = count === 1 ? '1 place' : count + ' places';
  const perLevel = {};
  matches.forEach(l => { const v = levelOfFloor(l.floor); perLevel[v] = (perLevel[v] || 0) + 1; });
  const here = perLevel[activeLevel] || 0;
  if (here !== count) {
    const elsewhere = Object.keys(perLevel).map(Number).filter(v => v !== activeLevel).sort()
      .map(v => perLevel[v] + ' on ' + (FLOOR_SHORT[v] || LEVELS[v]));
    places += ' · ' + here + ' on this floor, ' + elsewhere.join(', ');
  }
  let text = '';
  if (q) text = 'Search: “' + markerQuery.trim() + '” · ' + places;
  else if (selectedCategory !== 'ALL') text = 'Showing: ' + filterName(selectedCategory) + ' · ' + places;
  chip.hidden = !text;
  document.getElementById('filter-chip-text').textContent = text;
}
function showAllPlaces() {
  searchInput.value = '';
  closeSuggestions();
  releaseFilterForSearch();          // the building let go, the map left where it is
  renderMarkers('ALL', '');
  if (typeof KioskLog !== 'undefined') KioskLog.event('ui', { what: 'show-all' });
}

// Zoomed out to the whole campus the markers are left off: a few hundred dots
// over the drawing said little but "there is a lot here", and the building
// names say more. They come on past MARKER_ZOOM - and whenever the map is
// showing a choice (a building, a category, a search), so a filtered result is
// never hidden.
function syncMarkerVisibility(searchQuery) {
  const q = searchQuery !== undefined ? searchQuery : markerQuery;
  const want = map.getZoom() >= MARKER_ZOOM || activeCategory !== 'ALL' || !!q.trim();
  // the faded rest follow the usual rule: only from MARKER_ZOOM in, so the whole
  // campus is not a haze of dots
  const wantDim = map.getZoom() >= MARKER_ZOOM && dimLayer.getLayers().length > 0;
  if (wantDim && !map.hasLayer(dimLayer)) {
    dimLayer.addTo(map);
    if (map.hasLayer(markerLayer)) { map.removeLayer(markerLayer); markerLayer.addTo(map); }  // bold on top
  } else if (!wantDim && map.hasLayer(dimLayer)) map.removeLayer(dimLayer);
  if (want && !map.hasLayer(markerLayer)) markerLayer.addTo(map);
  else if (!want && map.hasLayer(markerLayer)) map.removeLayer(markerLayer);
}
map.on('zoomend', () => syncMarkerVisibility());

// Crossing pin zoom changes every marker's shape and size.
MapMarks.redrawOnPinZoom(map, markerLayer, PIN_ZOOM);

// Where markers overlap the canvas reports whichever was painted last; open
// the one the finger is closest to instead - the nearest dot, or the nearest
// pin head among the pins under the tap.
function markerAt(layerPoint) {
  let best = null, bestD = Infinity;
  visibleIds.forEach(id => {
    const m = markerFor.get(id);
    if (!m || !m._point) return;
    const dim = !!m.options.dim;
    if (dim ? !(map.hasLayer(dimLayer) && dimLayer.hasLayer(m)) : !markerLayer.hasLayer(m)) return;
    if (!dim && pinZoom() && !m._containsPoint(layerPoint)) return;
    let d = m._aim().distanceTo(layerPoint);
    if (dim) { if (d > 16) return; d += 10; }      // a chosen pin wins over a faded dot
    if (d < bestD) { bestD = d; best = id; }
  });
  return best;
}


// ==========================================
// 8b. BUILDING NAMES
// ==========================================
// Building and gate names over the map (positions in building-labels.js), drawn
// on top of the floor drawing - whose own names are small text along the
// walls - and under the routes and pins. They size with the zoom the way a
// street map's do: small over the whole campus, larger closer in, and where
// two would collide the one earlier in the list is drawn and the other waits.
//
// They are painted on a canvas of their own, like the markers: during a zoom
// the canvas is scaled as a picture and repainted once when the zoom settles,
// so the names cost nothing per frame.

// Drawn by MapMarks.addBuildingLabels (map-marks.js), shared with the phone
// page: a canvas pane (z 450) above the floor drawing, routes and pins, under
// the kiosk marker, and never in the way of a tap.
const buildingLabelLayer = MapMarks.addBuildingLabels(map,
  typeof BUILDING_LABELS !== 'undefined' ? BUILDING_LABELS : [], toLeafletCoords,
  { scale: 1.25 });   // read from a step back: a size up from the phone's

// ==========================================
// 9. DETAIL PANEL
// ==========================================

// reveal: true when found from a list or search - the map finds it the long
// way (revealAt); 'pin' for a marker tapped on the map - the red pin drops and
// the map zooms straight in; false - it just glides over.
function showLocationDetails(loc, flyZoom = readableZoom(loc), reveal = false) {
  activeSelectedLocation = loc;
  findPinLevel = levelOfFloor(loc.floor);
  clearActiveRoute();
  clearBuildingPin();

  const cats = loc.categories || [];
  detailBadge.innerHTML = '';
  detailBadge.removeAttribute('style');
  if (!cats.length) {
    const chip = document.createElement('span');
    chip.className = 'cat-chip';
    chip.textContent = String(loc.id).startsWith('bldg:') ? 'Building' : 'Uncategorised';
    chip.style.background = UNCATEGORISED_COLOR + '1A';
    chip.style.color = UNCATEGORISED_COLOR;
    detailBadge.appendChild(chip);
  } else {
    cats.forEach(id => {
      const color = getCategoryColor(id);
      const chip = document.createElement('span');
      chip.className = 'cat-chip';
      chip.textContent = getCategoryName(id);
      chip.style.background = color + '1A';
      chip.style.color = color;
      detailBadge.appendChild(chip);
    });
  }

  detailTitle.textContent = loc.name;
  detailBuilding.textContent = loc.acronym || '';
  detailFloor.textContent = loc.floor;
  detailCenter.textContent = loc.building === loc.name ? 'SLSU Main Campus' : buildingText(loc);
  const ll = svgToLatLng(loc.coords);
  detailCoords.textContent = ll[0].toFixed(6) + ', ' + ll[1].toFixed(6);
  resetRemovePrompt();
  resetMovePrompt();
  resetEditPanel();
  closeEditMenu();

  // Coming from a category listing, "back" should return to that listing.
  backToTutorialBtn.textContent = activeCategory === 'ALL'
    ? '← Back'
    : '← Back to ' + filterName(activeCategory);

  // Show the floor this room is on, otherwise its pin is filtered out and the
  // map flies to an empty spot on the wrong drawing.
  if (typeof setActiveLevel === 'function') setActiveLevel(levelOfFloor(loc.floor), false);

  showPanel(detailView);
  // 'none': a route is about to be drawn and frames the walk itself
  if (reveal === 'none') return;
  const at = toLeafletCoords(loc.coords);
  // Already zoomed in near the place - a room picked from the list of the
  // building being looked at, or a search for the room next door: no trip out
  // to the campus and back. It is found the way a tapped marker is: the pin
  // drops and the map slides over, zooming in only if it has to, never out.
  if (reveal === true && zoomedInNear(at)) {
    reveal = 'pin';
    flyZoom = Math.max(map.getZoom(), flyZoom);
  }
  if (reveal === true) revealAt(at, at, flyZoom);
  else if (reveal === 'pin' && flyZoom - map.getZoom() <= 0.05) {
    // at reading zoom or closer: slide it to the middle, no zoom at all (a fly
    // arcs out and back even over a short hop)
    dropFindPin(at);
    map.stop();
    ++viewMove;
    map.panTo(centreInGap(at, map.getZoom()), {
      animate: true, easeLinearity: 0.3,
      duration: Math.min(PAN_MAX_SECONDS, 0.35 + screensAway(at) * PAN_SECONDS_PER_SCREEN)
    });
  } else {
    if (reveal === 'pin') dropFindPin(at);
    flyToView(at, flyZoom, { animate: true, duration: 0.8 });
  }
}

// How far `latlng` is from the middle of the gap between the panels, in
// screens (1 = a screen's width or height).
function screensAway(latlng) {
  const ins = mapInsets();
  const size = map.getSize();
  const mid = L.point((ins.left + size.x - ins.right) / 2, size.y / 2);
  const off = map.latLngToContainerPoint(latlng).subtract(mid);
  return Math.hypot(off.x / size.x, off.y / size.y);
}

// Zoomed in to pin level, and `latlng` no more than a screen and a half away -
// near enough to slide over at this zoom. Further off, the long way (out to the
// campus and in again) shows where it is better than a long blur of a pan.
const NEAR_SCREENS = 1.5;
function zoomedInNear(latlng) {
  return map.getZoom() >= PIN_ZOOM && screensAway(latlng) <= NEAR_SCREENS;
}

// Only one of the three left-panel views is visible at a time.
function showPanel(view) {
  [tutorialView, categoryView, detailView, addView].forEach(v => v.classList.toggle('hidden', v !== view));
  panelBody.scrollTop = 0;
}

function showTutorialView() {
  activeSelectedLocation = null;
  clearActiveRoute();
  clearBuildingPin();
  showPanel(activeCategory === 'ALL' ? tutorialView : categoryView);
}

// The left panel's listing for the current choice (activeCategory): its name,
// count and one row per place shown.
function fillCategoryView(shown) {
  // Within one building the building is a given, so each row names the floor
  // instead - the thing that differs between its rooms.
  const inBuilding = !!parseFilter(activeCategory);
  categoryViewTitle.textContent = filterName(activeCategory);
  categoryViewKind.textContent = inBuilding ? 'Building' : 'Category';
  categoryViewCount.textContent = shown.length === 1 ? '1 place' : shown.length + ' places';
  // a building with an entrance pin (or a place of its own name) can be walked to as a whole
  const bBtn = document.getElementById('building-directions-btn');
  const f = parseFilter(activeCategory);
  bBtn.targetPlace = (f && f.building !== CAMPUS_GROUNDS) ? buildingTarget(f.building) : null;
  bBtn.hidden = !bBtn.targetPlace;

  categoryResults.innerHTML = '';
  if (!shown.length) {
    const li = document.createElement('li');
    li.className = 'result-empty';
    li.textContent = 'Nothing is filed under this category yet.';
    categoryResults.appendChild(li);
  } else {
    // In a building: floor by floor (a heading for each), the kind of place
    // shown by its symbol. A category: A-Z, with the building named.
    const rows = shown.slice().sort((a, b) =>
      (inBuilding ? levelOfFloor(a.floor) - levelOfFloor(b.floor) : 0) || a.name.localeCompare(b.name));
    let floorShown = null;
    rows.forEach(loc => {
      if (inBuilding && loc.floor !== floorShown) {
        floorShown = loc.floor;
        const head = document.createElement('li');
        head.className = 'result-floor';
        head.textContent = loc.floor || 'Ground Floor';
        categoryResults.appendChild(head);
      }
      const li = document.createElement('li');
      li.className = 'result-item';
      li.tabIndex = 0;

      let mark;
      if (inBuilding) {
        mark = document.createElement('span');
        mark.className = 'result-icon';
        mark.innerHTML = quickIcon(pinIconFor(loc), primaryCategory(loc));
      } else {
        mark = document.createElement('span');
        mark.className = 'result-swatch';
        mark.style.background = locationColor(loc);
      }

      const text = document.createElement('span');
      text.className = 'result-text';
      const name = document.createElement('strong');
      name.textContent = loc.name;
      const sub = document.createElement('small');
      const where = inBuilding
        ? (loc.categories && loc.categories.length ? getCategoryName(primaryCategory(loc)) : '')
        : buildingText(loc);
      sub.textContent = loc.acronym && !loc.name.includes(loc.acronym)
        ? loc.acronym + (where ? ' · ' + where : '')
        : where;
      text.append(name, sub);

      li.append(mark, text);
      li.addEventListener('click', () => showLocationDetails(loc, undefined, true));
      li.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showLocationDetails(loc, undefined, true); }
      });
      categoryResults.appendChild(li);
    });
  }
}

function selectCategory(id) {
  // Tapping the choice already made undoes it - every building's places come
  // back - but the map stays where it is rather than pulling out to the whole
  // campus.
  const stayPut = id === activeCategory && id !== 'ALL';
  const before = parseFilter(activeCategory);
  clearBuildingPin();
  activeCategory = stayPut ? 'ALL' : id;
  // "All Buildings" (or Back) puts away whichever building was open.
  if (id === 'ALL' && openBuilding !== null) { openBuilding = null; showOpenBuilding(); }
  paintCategoryButtons();

  activeSelectedLocation = null;
  clearActiveRoute();
  searchInput.value = '';
  closeSuggestions();

  const shown = renderMarkers(activeCategory, '');

  if (activeCategory === 'ALL') {
    showPanel(tutorialView);
    if (!stayPut) autoCenterCampus(true);
    return;
  }

  fillCategoryView(shown);
  showPanel(categoryView);

  // Frame the pins that are left, so the category is visible at a glance.
  // A building newly chosen is shown the way a map app finds a place: out to
  // the whole campus, a red pin dropped on the building, then in to it.
  if (shown.length) {
    const fitBounds = L.latLngBounds(shown.map(l => toLeafletCoords(l.coords)));
    const fitOpts = { padding: [80, 80], maxZoom: ROUTE_MAX_ZOOM };
    const now = parseFilter(activeCategory);
    if (now && now.building !== CAMPUS_GROUNDS && (!before || before.building !== now.building)) {
      revealBuilding(now.building, fitBounds, fitOpts);
    } else {
      fitView(fitBounds, fitOpts);
    }
  }
}

// ---- finding a building: zoom out, drop a pin, zoom in ----
const REVEAL_OUT_SECONDS = 1.8;    // out to the campus
const REVEAL_PAUSE_MS = 650;       // the pin drops (style.css .find-pin)
const REVEAL_IN_SECONDS = 2.8;     // in to the building, slowly
let buildingPin = null;

function clearBuildingPin() {
  if (buildingPin) { map.removeLayer(buildingPin); buildingPin = null; }
}

// Where the pin goes: the building's name on the map (building-labels.js),
// or the middle of its places when it has no name drawn.
function buildingPoint(building, fallbackBounds) {
  const want = building.trim().toLowerCase();
  const label = (typeof BUILDING_LABELS !== 'undefined' ? BUILDING_LABELS : [])
    .find(l => !l.gate && l.text.trim().toLowerCase() === want);
  return label ? toLeafletCoords(label.at) : fallbackBounds.getCenter();
}

// The red map pin, as map apps mark a place found (map-marks.js: the phone
// marks its destination with the same pin).
const FIND_PIN_SVG = MapMarks.FIND_PIN_SVG;

// A building chosen while the map is zoomed in near it is not taken out to the
// campus and back - that trip is for showing where something far off is:
//   already all on screen (between the panels) -> the map stays put, the pin drops;
//   partly on screen or just past the edge     -> one short move, zooming out only
//                                                 as far as needed to fit it, never in;
//   far off, or the map out at the campus      -> the usual reveal.
function revealBuilding(building, bounds, fitOpts) {
  findPinLevel = null;
  const pinAt = buildingPoint(building, bounds);
  const whole = L.latLngBounds([bounds.getSouthWest(), bounds.getNorthEast(), pinAt]);
  const zoomedIn = map.getZoom() > overviewZoom() + 0.5;
  if (zoomedIn && boundsInGap(whole)) {
    map.stop();
    ++viewMove;                        // cancels any camera move still running
    dropFindPin(pinAt);
    return;
  }
  if (zoomedIn && screensAway(whole.getCenter()) <= NEAR_SCREENS) {
    dropFindPin(pinAt);
    fitView(whole, Object.assign({}, fitOpts, { maxZoom: Math.min(map.getZoom(), fitOpts.maxZoom || map.getZoom()) }));
    return;
  }
  revealAt(pinAt, bounds.getCenter(), fitZoom(bounds, fitOpts));
}

// Is all of `bounds` on screen in the gap between the panels, clear of the map
// controls along the top?
function boundsInGap(bounds) {
  const ins = mapInsets();
  const size = map.getSize();
  const a = map.latLngToContainerPoint(bounds.getNorthWest());
  const b = map.latLngToContainerPoint(bounds.getSouthEast());
  const m = 24;
  return Math.min(a.x, b.x) >= ins.left + m && Math.max(a.x, b.x) <= size.x - ins.right - m &&
         Math.min(a.y, b.y) >= 90 && Math.max(a.y, b.y) <= size.y - m;
}

// The way the map finds something chosen from a list - a building, a search
// result, a recent search, a place in a building's list: out to the campus,
// the red pin dropped on `target`, then slowly in to `inCentre` at
// `inZoom`. A marker tapped on the map is already in view, so it gets the
// red pin and a zoom straight in (showLocationDetails, reveal 'pin').
// The floor of the place the red pin marks (null: a building, on every floor).
// While another floor is shown the pin fades and carries a tag ("2F") saying
// where the place is (style.css .find-pin-icon.other-floor).
let findPinLevel = null;
function dropFindPin(target) {
  clearBuildingPin();
  const tag = findPinLevel !== null ? '<span class="find-pin-floor">' + (FLOOR_SHORT[findPinLevel] || '') + '</span>' : '';
  buildingPin = L.marker(target, {
    icon: L.divIcon({
      className: 'find-pin-icon',
      html: '<span class="find-pin">' + FIND_PIN_SVG + '</span>' + tag,
      iconSize: [40, 54], iconAnchor: [20, 52]
    }),
    interactive: false, keyboard: false, zIndexOffset: 1000
  }).addTo(map);
  markFindPinFloor();
}
function markFindPinFloor() {
  const el = buildingPin && (buildingPin._icon || (buildingPin.getElement && buildingPin.getElement()));
  if (el) el.classList.toggle('other-floor', findPinLevel !== null && findPinLevel !== activeLevel);
}

function revealAt(target, inCentre, inZoom) {
  map.stop();
  const move = ++viewMove;               // any other camera move cancels this one
  const outZoom = Math.min(overviewZoom() + 0.25, inZoom);

  const dropPin = () => dropFindPin(target);
  const zoomIn = () => {
    if (move !== viewMove) return;
    map.flyTo(centreInGap(inCentre, inZoom), inZoom, { duration: REVEAL_IN_SECONDS });
  };
  const afterOut = () => {
    if (move !== viewMove) return;
    whenMapDrawn(() => {
      if (move !== viewMove) return;
      dropPin();
      setTimeout(zoomIn, REVEAL_PAUSE_MS);
    });
  };

  // Already out at the campus view: just drop the pin and go in.
  if (map.getZoom() <= outZoom + 0.15) { afterOut(); return; }
  map.once('moveend', afterOut);
  map.flyTo(centreInGap(CAMPUS_CENTER, outZoom), outZoom, { duration: REVEAL_OUT_SECONDS });
}

// ==========================================
// 10. SEARCH WITH LIVE SUGGESTIONS
// ==========================================

const MAX_SUGGESTIONS = 8;

// Text as search compares it: lower case, dashes and dots as spaces, single
// spaces ("AS-101" -> "as 101"), and a compact form with only letters and
// digits ("as101") so room codes match however they are typed.
const normText = s => String(s || '').toLowerCase().replace(/[-_./,()']+/g, ' ').replace(/\s+/g, ' ').trim();
const compactText = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// The everyday words and building short forms of search-words.js, normalised
// once. A query that IS one of the words (or the start of one, from 3 letters)
// points at a category, a name or a building.
const SEARCH_ALIASES = (function () {
  const list = [];
  const add = (word, target) => list.push({ n: normText(word), c: compactText(word), target });
  if (typeof SEARCH_WORDS !== 'undefined') {
    for (const e of SEARCH_WORDS) for (const w of e.words) add(w, e.category ? { category: e.category } : { name: normText(e.name) });
  }
  if (typeof SEARCH_BUILDING_NAMES !== 'undefined') {
    for (const b of Object.keys(SEARCH_BUILDING_NAMES)) for (const w of SEARCH_BUILDING_NAMES[b]) add(w, { building: b });
  }
  return list;
})();

// Up to `max` letters wrong, missing, extra or swapped? (Damerau-Levenshtein,
// cut short once it cannot come in under max.)
function closeSpelling(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev2 = null, prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return false;
    prev2 = prev; prev = cur;
  }
  return prev[b.length] <= max;
}
const typoAllowance = w => (w.length >= 8 ? 2 : w.length >= 5 ? 1 : 0);

// Every word typed (5+ letters may be a letter off) finds a word of the name,
// or the start of one: "registar" -> Registrar, "comp lab" -> Computer Laboratory.
function typoMatch(nameWords, qWords) {
  return qWords.every(t => nameWords.some(w =>
    w === t || (t.length >= 3 && w.startsWith(t)) ||
    (typoAllowance(t) > 0 && closeSpelling(t, w, typoAllowance(t)))));
}

// Does this everyday word / short form point at loc? Its rank if so, else null.
function aliasScore(loc, name, a, exact) {
  const t = a.target;
  if (t.category) return loc.categories && loc.categories.indexOf(t.category) !== -1 ? (exact ? -1 : 4.5) : null;
  if (t.name) return (' ' + name + ' ').includes(' ' + t.name + ' ') ? (exact ? -1 : 4.5) : null;
  if (buildingsOf(loc).indexOf(t.building) === -1) return null;
  return normText(t.building) === name ? (exact ? -2 : 4.4)        // the building itself first
                                       : (exact ? -0.5 : 6.5);     // then the places in it
}

// The everyday words a misspelt query is close to ("restrom" -> "restroom"),
// worked out once per query rather than once per place.
// "EB 101" -> { buildings: ['Engineering Building'], num: '101' }: a building
// short form (search-words.js) followed by a room number, or null. Worked out
// once per query.
let roomQueryCache = { q: null, value: null };
function roomQuery(query) {
  if (roomQueryCache.q === query) return roomQueryCache.value;
  const buildingsFor = pre => SEARCH_ALIASES.filter(a => a.target.building && a.c === pre).map(a => a.target.building);
  let value = null;
  // typed with a space before the number ("ITB1 101", "EB 2"): split there
  const spaced = normText(query).match(/^(.+) (\d{1,4}[a-z]?)$/);
  if (spaced && buildingsFor(compactText(spaced[1])).length) {
    value = { buildings: buildingsFor(compactText(spaced[1])), num: spaced[2] };
  } else {
    // run together ("eb101"): the shortest short form that leaves a number
    const qc = compactText(query);
    for (let i = 1; i < qc.length && !value; i++) {
      const pre = qc.slice(0, i), num = qc.slice(i);
      if (/^[a-z]/.test(pre) && /^\d{1,4}[a-z]?$/.test(num) && buildingsFor(pre).length) value = { buildings: buildingsFor(pre), num };
    }
  }
  roomQueryCache = { q: query, value };
  return value;
}

let typoAliasCache = { q: null, list: [] };
function aliasesNear(q) {
  if (typoAliasCache.q !== q) {
    const max = typoAllowance(q);
    typoAliasCache = { q, list: max ? SEARCH_ALIASES.filter(a => closeSpelling(q, a.n, max)) : [] };
  }
  return typoAliasCache.list;
}

// Rank: lower is better, null = no match. Roughly: an everyday word or short
// form typed in full, then the acronym or name typed in full or begun, then a
// word of the name begun, then a match inside a word or in the building, then
// a near spelling.
function scoreMatch(loc, query) {
  const q = normText(query);
  if (!q) return null;
  const qc = compactText(query);
  const name = normText(loc.name);
  const acr = normText(loc.acronym);
  const bld = normText(loc.building);
  let best = null;
  const take = s => { if (s !== null && (best === null || s < best)) best = s; };

  for (const a of SEARCH_ALIASES) {
    const exact = a.n === q || (qc.length >= 2 && a.c === qc);
    if (exact || (q.length >= 3 && a.n.startsWith(q))) take(aliasScore(loc, name, a, exact));
    // and of those, the ones whose own name has the word come first:
    // "library" -> the Library before the rest of its category
    if (exact && best !== null && (' ' + name).includes(' ' + q)) take(name === q ? -2.5 : -1.5);
  }

  if (acr && acr === q) take(0);
  if (name === q) take(1);
  // room codes typed without the dash or with a space: "as101", "as 101", and
  // the code without the words before it: "e101" finds "Room E-101"
  if (/\d/.test(qc) && qc.length >= 3) {
    if (compactText(loc.name) === qc || compactText(loc.acronym) === qc) take(1.5);
    else if (compactText(loc.name).startsWith(qc)) take(3.5);
    const words = name.split(' ');
    for (let i = 1; i < words.length; i++) {
      const tail = compactText(words.slice(i).join(''));
      if (tail === qc) take(1.5);
      else if (/^[a-z]/.test(tail) && tail.startsWith(qc)) take(3.5);
    }
  }
  // a building's short form and a room number: "EB 101", "EB-101", "eb101"
  // find Room E-101 in the Engineering Building, "IAS 101" finds AS-101
  // (a number still being typed - "EB 2" - lists the E-2.. rooms)
  const room = roomQuery(query);
  if (room && room.buildings.some(b => buildingsOf(loc).indexOf(b) !== -1)) {
    for (const w of name.split(' ')) {
      const digits = (compactText(w).match(/^[a-z]*(\d+[a-z]?)$/) || [])[1];
      if (!digits) continue;
      if (digits === room.num) take(-1.5);
      else if (digits.startsWith(room.num)) take(-1);
    }
  }
  if (acr && acr.startsWith(q)) take(2);
  if (name.startsWith(q)) take(3);
  // start of any word in the name, e.g. "reg" matching "Office of the Registrar"
  if ((' ' + name).includes(' ' + q)) take(4);
  // inside a word only from 3 letters on: "id" must not find guIDance and presIDent
  if (q.length >= 3 && name.includes(q)) take(5);
  if (bld.startsWith(q)) take(6);
  if (q.length >= 3 && bld.includes(q)) take(7);
  if (q.length >= 3 && acr && acr.includes(q)) take(8);
  if (best === null && q.length >= 4) {
    const qWords = q.split(' ');
    if (typoMatch(name.split(' '), qWords)) take(9);
    else for (const a of aliasesNear(q)) { const s = aliasScore(loc, name, a, false); if (s !== null) take(9.5); }
  }
  return best;
}

function searchLocations(query, category = 'ALL', limit = Infinity) {
  if (!normText(query)) return [];
  const scored = [];
  for (const loc of PLACES) {
    if (!inCategory(loc, category)) continue;
    const s = scoreMatch(loc, query);
    if (s !== null) scored.push({ loc, s });
  }
  scored.sort((a, b) => a.s - b.s || a.loc.name.localeCompare(b.loc.name) ||
                        buildingText(a.loc).localeCompare(buildingText(b.loc)));
  return scored.slice(0, limit).map(r => r.loc);
}

let suggestions = [];
let activeSuggestion = -1;

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Wrap the matched run of characters so the user can see why a row matched.
function highlight(text, q) {
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return escapeHtml(text);
  return escapeHtml(text.slice(0, i)) +
         '<mark>' + escapeHtml(text.slice(i, i + q.length)) + '</mark>' +
         escapeHtml(text.slice(i + q.length));
}

// Buildings are searched too: by name ("administration", "student center") or
// short form (search-words.js: "admin", "HTM", "EB"). At most two, on top of
// the suggestions; a building row opens the building the way its row in the
// list on the right does. Not for a room code ("EB 101" wants the room).
function buildingMatches(query) {
  const q = normText(query), qc = compactText(query);
  if (!q || roomQuery(query)) return [];
  const out = [];
  buildingsInOrder().forEach(b => {
    if (b === CAMPUS_GROUNDS) return;
    const label = normText(buildingLabel(b));
    let best = null;
    const take = v => { if (best === null || v < best) best = v; };
    if (label === q) take(0);
    else if (q.length >= 3 && label.startsWith(q)) take(1);
    else if (q.length >= 3 && (' ' + label).includes(' ' + q)) take(2);
    for (const a of SEARCH_ALIASES) {
      if (a.target.building !== b) continue;
      if (a.n === q || (qc.length >= 2 && a.c === qc)) take(0.5);
      else if (q.length >= 3 && a.n.startsWith(q)) take(1.5);
    }
    if (best !== null) out.push({ b, best });
  });
  out.sort((x, y) => x.best - y.best || buildingLabel(x.b).localeCompare(buildingLabel(y.b)));
  return out.slice(0, 2).map(x => x.b);
}

const BUILDING_ROW_ICON = '<span class="suggestion-bldg-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none">' +
  '<path d="M4 21V5.5A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5V21M15 9.5h3.5A1.5 1.5 0 0 1 20 11v10M2.5 21h19M7.5 8h4M7.5 11.5h4M7.5 15h4" ' +
  'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';

function renderSuggestions(query) {
  const q = query.trim().toLowerCase();
  const bRows = q ? buildingMatches(query) : [];
  let places = q ? searchLocations(query, activeCategory, MAX_SUGGESTIONS) : [];
  // a building with a place of its own name is listed once, as the building
  places = places.filter(l => !bRows.some(b => normText(l.name) === normText(b)));
  suggestions = bRows.map(b => ({ isBuilding: true, building: b, id: 'building:' + b, name: buildingLabel(b) }))
    .concat(places).slice(0, MAX_SUGGESTIONS);
  activeSuggestion = -1;

  if (!suggestions.length) {
    if (q) {
      showingHistory = false;
      // not a dead end: what else can be typed, and the list on the right
      suggestionList.innerHTML = '<li class="suggestion-empty">No match for “' + escapeHtml(query.trim()) + '”' +
        '<small>Try a building name, a room code like EB 101, or pick a building on the right.</small></li>';
      suggestionList.classList.remove('hidden');
      searchInput.setAttribute('aria-expanded', 'true');
    } else {
      renderHistory();
    }
    return;
  }

  showingHistory = false;
  // Rows with the same name (the comfort rooms, the faculty rooms) also say
  // which floor, so they can be told apart.
  const nameCount = {};
  suggestions.forEach(loc => { nameCount[loc.name] = (nameCount[loc.name] || 0) + 1; });
  suggestionList.innerHTML = suggestions.map((loc, i) => {
    if (loc.isBuilding) {
      const n = (buildingCounts[loc.building] || {})['*'] || 0;
      return '<li class="suggestion suggestion-bldg" role="option" id="sug-' + i + '" data-index="' + i + '">' +
               BUILDING_ROW_ICON +
               '<span class="suggestion-text">' +
                 '<strong>' + highlight(loc.name, q) + '</strong>' +
                 '<small>Building · ' + n + (n === 1 ? ' place' : ' places') + '</small>' +
               '</span>' +
             '</li>';
    }
    const color = locationColor(loc);
    let sub = loc.acronym && !loc.name.includes(loc.acronym)
      ? highlight(loc.acronym, q) + ' · ' + escapeHtml(buildingText(loc))
      : escapeHtml(buildingText(loc));
    if (nameCount[loc.name] > 1 && loc.floor) sub += ' · ' + escapeHtml(loc.floor);
    return '<li class="suggestion" role="option" id="sug-' + i + '" data-index="' + i + '">' +
             '<span class="suggestion-swatch" style="background:' + color + '"></span>' +
             '<span class="suggestion-text">' +
               '<strong>' + highlight(loc.name, q) + '</strong>' +
               '<small>' + sub + '</small>' +
             '</span>' +
           '</li>';
  }).join('');
  suggestionList.classList.remove('hidden');
  searchInput.setAttribute('aria-expanded', 'true');
}

function closeSuggestions() {
  showingHistory = false;
  suggestionList.classList.add('hidden');
  suggestionList.innerHTML = '';
  suggestions = [];
  activeSuggestion = -1;
  searchInput.setAttribute('aria-expanded', 'false');
}

function highlightSuggestion(index) {
  const items = suggestionList.querySelectorAll('.suggestion');
  items.forEach(el => el.classList.remove('active'));
  if (index < 0 || index >= items.length) { activeSuggestion = -1; return; }
  activeSuggestion = index;
  items[index].classList.add('active');
  items[index].scrollIntoView({ block: 'nearest' });
}

function chooseSuggestion(index) {
  const loc = suggestions[index];
  if (!loc) return;
  if (loc.isBuilding) { rememberSearch(loc); openBuildingFromSearch(loc.building); return; }
  rememberSearch(loc);
  searchInput.value = loc.name;
  closeSuggestions();
  selectBuildingOf(loc);
  showLocationDetails(loc, undefined, true);
}

// A building chosen in the search: opened as if tapped in the list on the right
// (the map finds it, its places listed on the left floor by floor).
function openBuildingFromSearch(b) {
  searchInput.value = '';
  closeSuggestions();
  searchInput.blur();
  hideKeyboard();
  if (openBuilding !== b) toggleBuilding(b);
  else if (activeCategory !== filterId(b, '*')) selectCategory(filterId(b, '*'));
  else showPanel(categoryView);
}

// Where "Ask for Directions to this building" leads: its entrance pin (a place
// in it whose name says "Entrance"), else a place named after the building
// itself, else the building's name on the map (building-labels.js
// buildingDestination); none of these - no button.
function buildingTarget(b) {
  const inB = PLACES.filter(l => buildingsOf(l).indexOf(b) !== -1);
  return inB.find(isEntrance) || inB.find(l => normText(l.name) === normText(b)) ||
         (typeof buildingDestination === 'function' ? buildingDestination(b) : null);
}

// A place found by search shows its building chosen in the right panel, just
// as if it had been picked there - dropdown open, row pressed, the building's
// places on the map and "Back" leading to its listing - but without the
// camera move a building pick makes: the map is about to find the place.
// A place shared by two buildings is filed under the first.
function selectBuildingOf(loc) {
  const b = buildingsOf(loc)[0];
  if (!b || !buildingCounts[b]) { renderMarkers(activeCategory, ''); return; }
  clearBuildingPin();
  activeCategory = filterId(b, '*');
  openBuilding = b;
  showOpenBuilding();
  paintCategoryButtons();
  fillCategoryView(renderMarkers(activeCategory, ''));
  const group = [...categoryListEl.querySelectorAll('.bldg-group')]
    .find(g => g.dataset.building === b);
  if (group) group.scrollIntoView({ block: 'nearest' });
}

// ---- recent searches ----
// Like a map app's search box: tapped while empty, it lists the places found
// by search lately, newest first, each with an x to forget it. Kept in this
// page only, not on the server, and cleared when the kiosk resets after two
// idle minutes (screensaver.js), so the next visitor does not see the last
// one's searches.
const SEARCH_HISTORY_MAX = 6;
let searchHistory = [];          // place ids, newest first
let showingHistory = false;

const HISTORY_ICON = '<svg class="history-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
  '<circle cx="12" cy="12" r="9.25" stroke="currentColor" stroke-width="1.6"/>' +
  '<path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const REMOVE_ICON = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
  '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

function rememberSearch(loc) {
  searchHistory = [loc.id].concat(searchHistory.filter(id => id !== loc.id)).slice(0, SEARCH_HISTORY_MAX);
}

function forgetSearch(id) {
  searchHistory = searchHistory.filter(h => h !== id);
  renderHistory();
}

function clearSearchHistory() {
  searchHistory = [];
  if (showingHistory) closeSuggestions();
}

function renderHistory() {
  // a building searched is kept as 'building:<name>', a place by its id
  const locs = searchHistory.map(id => {
    if (String(id).startsWith('building:')) {
      const b = id.slice('building:'.length);
      return buildingCounts[b] ? { isBuilding: true, building: b, id: id, name: buildingLabel(b) } : null;
    }
    return PLACES.find(l => l.id === id);
  }).filter(Boolean);
  if (!locs.length) { closeSuggestions(); return; }
  suggestions = locs;
  activeSuggestion = -1;
  showingHistory = true;
  suggestionList.innerHTML = '<li class="history-head" aria-hidden="true">Recent searches</li>' +
    locs.map((loc, i) =>
      '<li class="suggestion history-row" role="option" id="sug-' + i + '" data-index="' + i + '">' +
        HISTORY_ICON +
        '<span class="suggestion-text">' +
          '<strong>' + escapeHtml(loc.name) + '</strong>' +
          '<small>' + (loc.isBuilding ? 'Building' : escapeHtml(buildingText(loc))) + '</small>' +
        '</span>' +
        '<button type="button" class="history-remove" data-id="' + escapeHtml(loc.id) + '"' +
          ' aria-label="Remove ' + escapeHtml(loc.name) + ' from recent searches">' + REMOVE_ICON + '</button>' +
      '</li>').join('');
  suggestionList.classList.remove('hidden');
  searchInput.setAttribute('aria-expanded', 'true');
}

// ==========================================
// 11. ROUTING
// ==========================================

function clearActiveRoute() {
  activeRouteLayers.forEach(l => map.removeLayer(l));
  activeRouteLayers = [];
  if (sendToPhoneBtn) sendToPhoneBtn.hidden = true;
  const summary = document.getElementById('route-summary');
  if (summary) summary.hidden = true;
  applyRouteFocus();
}

// ---- the route on its own ----
// "Ask for Directions" sends both side panels aside so the map shows only the
// route; the bar at the bottom (index.html #route-bar) carries the walking
// time, the phone hand-off and a red x. The x clears the route and the panels
// come back. Anything else that ends the route (another place, a building,
// the idle reset) brings them back too, since the panels follow whether a
// route is on the map. var and lookups inside: clearActiveRoute runs while
// the page is still loading.
var routeFocus = false;
const PANEL_SLIDE_MS = 300;   // style.css .panel transition (0.25 s), and a frame

function applyRouteFocus() {
  const bar = document.getElementById('route-bar');
  const on = routeFocus && activeRouteLayers.length > 0;
  document.querySelector('.kiosk-app').classList.toggle('route-focus', on);
  if (!bar) return;
  bar.hidden = !on;
  const phone = document.getElementById('route-bar-phone');
  if (phone) phone.hidden = !sendToPhoneBtn || sendToPhoneBtn.hidden;
}

function routeLengthUnits(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  return total;
}

// The walking network, from js/walkpaths.js: the black lines drawn on the map.
// Everything off those lines is a barrier, so a route travels along them and
// only steps off at the very start and the very end.
const NET = (() => {
  const nodes = WALK_PATHS.nodes;
  const adj = nodes.map(() => []);
  WALK_PATHS.edges.forEach(([a, b]) => {
    const w = Math.hypot(nodes[a][0] - nodes[b][0], nodes[a][1] - nodes[b][1]);
    adj[a].push({ n: b, w });
    adj[b].push({ n: a, w });
  });
  // Stairs and ramps are the ONLY way to change level. Their cost is not the
  // plan distance - climbing a storey takes longer than the couple of metres it
  // covers on the map - so the generator writes a fixed cost with each link.
  // Each link also carries the stairs' own line, foot to head. It is not part
  // of the graph - a link stays one edge with one cost - but it is what the
  // route is drawn along, so the line climbs the steps rather than jumping
  // from the bottom one to the top.
  const along = new Map();
  (WALK_PATHS.links || []).forEach(([a, b, kind, cost, run]) => {
    adj[a].push({ n: b, w: cost, kind: kind });
    adj[b].push({ n: a, w: cost, kind: kind });
    if (run && run.length) {
      along.set(a + ':' + b, run);
      along.set(b + ':' + a, run.slice().reverse());
    }
  });
  return { nodes: nodes, edges: WALK_PATHS.edges, adj: adj, links: WALK_PATHS.links || [],
           along: along };
})();

const LEVELS = WALK_PATHS.levels || ['Ground Floor'];
const levelOf = node => (node[2] === undefined ? 0 : node[2]);

// The floor dropdowns once offered "2nd Floor" while the network calls it
// "Second Floor", so records saved before that was fixed still carry the old
// wording. Anything unrecognised reads as ground rather than vanishing.
const FLOOR_ALIASES = {
  'ground floor': 0, 'gf': 0, 'g/f': 0, '1st floor': 0, 'first floor': 0,
  'second floor': 1, '2nd floor': 1, '2f': 1,
  'third floor': 2, '3rd floor': 2, '3f': 2
};

/** Which level a location sits on, from its floor name. */
function levelOfFloor(floorName) {
  const i = LEVELS.indexOf(floorName);
  if (i !== -1) return i;
  const alias = FLOOR_ALIASES[String(floorName || '').trim().toLowerCase()];
  return (alias !== undefined && alias < LEVELS.length) ? alias : 0;
}

// Closest point on the network *on one level* to an arbitrary map position,
// together with the edge it landed on so the router can splice into it.
// Restricting by level is what stops a route stepping between floors anywhere
// the two plans happen to overlap.
function projectOntoNetwork(pt, level = 0) {
  let best = null;
  for (let e = 0; e < NET.edges.length; e++) {
    const a = NET.edges[e][0], b = NET.edges[e][1];
    if (levelOf(NET.nodes[a]) !== level) continue;
    const x1 = NET.nodes[a][0], y1 = NET.nodes[a][1];
    const x2 = NET.nodes[b][0], y2 = NET.nodes[b][1];
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((pt[0] - x1) * dx + (pt[1] - y1) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const cx = x1 + t * dx, cy = y1 + t * dy;
    const d = Math.hypot(pt[0] - cx, pt[1] - cy);
    if (!best || d < best.d) best = { d: d, e: e, a: a, b: b, p: [cx, cy, level] };
  }
  return best;
}

const dist2d = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);

/**
 * Waypoints from one map position to another, following the drawn paths.
 * The two endpoints are not included - drawRoute() adds them - but the points
 * where the route joins and leaves the network are.
 */
function findWalkingPath(fromCoords, toCoords, fromLevel = 0, toLevel = 0) {
  const s = projectOntoNetwork(fromCoords, fromLevel);
  const g = projectOntoNetwork(toCoords, toLevel);
  if (!s || !g) return [];
  // Same segment is only a shortcut when it is also the same floor.
  if (s.e === g.e && fromLevel === toLevel) return [s.p, g.p];

  // Splice the two projections in as temporary nodes so the search can start
  // and finish partway along a segment rather than only at a drawn corner.
  const N = NET.nodes.length, S = N, G = N + 1;
  const adj = NET.adj.map(list => list.slice());
  adj.push([], []);
  const pos = i => (i === S ? s.p : i === G ? g.p : NET.nodes[i]);
  const link = (i, j) => {
    const w = dist2d(pos(i), pos(j));
    adj[i].push({ n: j, w: w });
    adj[j].push({ n: i, w: w });
  };
  link(S, s.a); link(S, s.b);
  link(G, g.a); link(G, g.b);

  // A* over a few hundred nodes, so a linear scan for the next node is faster
  // than maintaining a heap and much easier to read.
  const total = N + 2;
  const gScore = new Float64Array(total).fill(Infinity);
  const fScore = new Float64Array(total).fill(Infinity);
  const from = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const open = new Set([S]);

  gScore[S] = 0;
  fScore[S] = dist2d(s.p, g.p);

  while (open.size) {
    let cur = -1, bestF = Infinity;
    for (const n of open) if (fScore[n] < bestF) { bestF = fScore[n]; cur = n; }
    if (cur === G) break;
    open.delete(cur);
    closed[cur] = 1;
    for (const nb of adj[cur]) {
      if (closed[nb.n]) continue;
      const tentative = gScore[cur] + nb.w;
      if (tentative < gScore[nb.n]) {
        from[nb.n] = cur;
        gScore[nb.n] = tentative;
        fScore[nb.n] = tentative + dist2d(pos(nb.n), g.p);
        open.add(nb.n);
      }
    }
  }

  if (from[G] === -1) return [];
  const ids = [];
  for (let c = G; c !== -1; c = from[c]) ids.push(c);
  ids.reverse();

  // Where two consecutive nodes are the foot and head of a stair, the stairs'
  // own line goes in between them - once on the floor it leaves and once on the
  // floor it reaches, so the route traces the steps whichever floor is on
  // screen. Those points are marked, and drawRoute leaves them out of the
  // metres: a stair is a step in the directions, not distance walked in plan.
  const out = [];
  ids.forEach((cur, i) => {
    if (i > 0) {
      const run = NET.along.get(ids[i - 1] + ':' + cur);
      if (run) {
        const lo = pos(ids[i - 1])[2], hi = pos(cur)[2];
        run.forEach(q => out.push([q[0], q[1], lo, 'stair']));
        run.forEach(q => out.push([q[0], q[1], hi, 'stair']));
      }
    }
    out.push(pos(cur));
  });
  return out;
}

/** Break a route into runs of consecutive points on the same level. */
function splitByLevel(points) {
  const runs = [];
  let cur = null;
  points.forEach(p => {
    const lv = p[2] === undefined ? 0 : p[2];
    if (!cur || cur.level !== lv) { cur = { level: lv, pts: [] }; runs.push(cur); }
    cur.pts.push(p);
  });
  return runs;
}

// How strongly each leg of a cross-floor route is drawn. The floor on screen is
// the one being explained, so its leg is solid and every other leg fades with
// the number of storeys between them, in either direction.
//
// Asking for directions moves to the floor the room is on, so a fresh route to
// a third-floor room reads 12% / 30% / 100% from the ground up: the two floors
// already behind you are dimmer than the one you are heading for. Switching
// floors while those directions are up moves the solid leg to the floor picked,
// so the part of the walk being shown is always the strongest line on the map
// even when it is a floor below the room.
//
// The legs off the selected floor are context, not the answer, and they are
// drawn faint - over no plan at all unless SHOW_INACTIVE_FLOORS is on - so they
// sit well below the selected leg rather than competing with it for attention.
const ROUTE_RUN_OPACITY = [1, 0.3, 0.12];
const ROUTE_RUN_OPACITY_FLOOR = 0.12;

function routeRunOpacity(runLevel, focusLevel) {
  const away = Math.abs(focusLevel - runLevel);
  return ROUTE_RUN_OPACITY[away] !== undefined
    ? ROUTE_RUN_OPACITY[away]
    : ROUTE_RUN_OPACITY_FLOOR;
}

// refit frames the map around the whole route. That belongs to the moment the
// route is asked for, not to every redraw: switching floors redraws to move
// the emphasis, and re-framing there fights the user - each tap starts a
// one-second animation over the last, so a fast run along GF/2F/3F leaves the
// map somewhere none of the taps asked for.
function drawRoute(destination, followDestination = false, refit = true) {
  clearActiveRoute();

  const destLevel = levelOfFloor(destination.floor);
  // Asking for directions shows the floor the walk starts on - the kiosk's -
  // because that is the part to follow first; the card then says which floor
  // button shows the rest, as a map app gives directions step by step. (The
  // red pin still marks the room, on whatever floor is showing.) Redraws that
  // were triggered by the user picking a floor pass false, so their choice
  // stands. Passing false to setActiveLevel stops it from calling straight
  // back into drawRoute.
  if (followDestination && kioskLevel !== activeLevel) {
    setActiveLevel(kioskLevel, false);
  }
  const path = findWalkingPath(kioskCoords, destination.coords, kioskLevel, destLevel);

  if (!path.length) {
    inspector.innerText = destination.name + ' — no drawn path reaches it';
    return;
  }

  // A route across floors is two separate walks joined by a stair. The run on
  // the floor on screen is drawn the way a map app draws a route - a solid
  // blue line on a white edge, so it stands out over the dark roads and the
  // pale floors alike - and the other floors' runs thin, dashed and faint, so
  // the floor on screen is always the one being explained.
  const runs = splitByLevel(path);
  runs.forEach(run => {
    if (run.pts.length < 2) return;
    const arrival = run.level === activeLevel;   // the one to follow now
    const opacity = routeRunOpacity(run.level, activeLevel);
    const pts = run.pts.map(toLeafletCoords);
    if (arrival) {
      activeRouteLayers.push(L.polyline(pts, {
        weight: 10, opacity: opacity, interactive: false,
        className: 'route-casing', lineCap: 'round', lineJoin: 'round'
      }).addTo(map));
    }
    activeRouteLayers.push(L.polyline(pts, {
      weight: arrival ? 6 : 3,
      opacity: opacity, interactive: false,
      className: arrival ? 'route-line route-main' : 'route-line route-other',
      lineCap: 'round', lineJoin: 'round'
    }).addTo(map));
  });

  const startGap = dist2d(kioskCoords, path[0]);
  const endGap = dist2d(path[path.length - 1], destination.coords);

  // The hops on and off the network belong to a floor as much as the walk does,
  // so they fade with it - otherwise the stub at the kiosk stays bright over a
  // ground-floor leg that has been dimmed down to a third of it.
  [[kioskCoords, path[0], startGap, kioskLevel],
   [path[path.length - 1], destination.coords, endGap, destLevel]].forEach(hop => {
    if (hop[2] > 0.4 && hop[2] <= OFFPATH_LIMIT) {
      activeRouteLayers.push(L.polyline([hop[0], hop[1]].map(toLeafletCoords), {
        weight: 4, opacity: 0.9 * routeRunOpacity(hop[3], activeLevel),
        className: 'route-connector', lineCap: 'round'
      }).addTo(map));
    }
  });

  const walked = [];
  if (startGap <= OFFPATH_LIMIT) walked.push([kioskCoords[0], kioskCoords[1], kioskLevel]);
  path.filter(p => p[3] !== 'stair').forEach(p => walked.push(p));
  if (endGap <= OFFPATH_LIMIT) walked.push([destination.coords[0], destination.coords[1], destLevel]);

  // Only horizontal travel is reported as distance. The stair is a step in the
  // directions, not metres walked across the map.
  let metres = 0;
  splitByLevel(walked).forEach(run => {
    if (run.pts.length > 1) metres += routeLengthUnits(run.pts);
  });
  metres = Math.round(metres * GEOREF.metresPerUnit);

  const storeys = routeStoreys(runs);
  const minutes = walkMinutes(metres, storeys);
  showRouteSummary(destination, runs, metres, minutes, endGap);
  addEtaBubble(runs, activeLevel, minutes, metres);

  const changes = runs.length - 1;
  let note = destination.name + ' — about ' + metres + ' m on foot';
  if (changes > 0) {
    const last = runs[runs.length - 1];
    const dir = last.level > runs[0].level ? 'up' : 'down';
    note += ', then take the stairs ' + dir + ' to ' + (LEVELS[last.level] || 'the next floor');
    if (destLevel !== activeLevel) {
      note += ' — showing ' + (LEVELS[activeLevel] || '') + ', tap ' +
              (LEVELS[destLevel] || 'the other floor') + ' to see the rest';
    }
  }
  if (endGap > OFFPATH_LIMIT) {
    note += ', ending ' + Math.round(endGap * GEOREF.metresPerUnit) + ' m away at the nearest walkway';
  }
  if (startGap > OFFPATH_LIMIT) {
    note += ' (kiosk is ' + Math.round(startGap * GEOREF.metresPerUnit) + ' m off the walkways)';
  }
  inspector.innerText = note;

  const b = L.featureGroup(activeRouteLayers).getBounds()
    .extend(toLeafletCoords(kioskCoords))
    .extend(toLeafletCoords(destination.coords));
  if (refit) {
    // 'after-panels' (Ask for Directions): let the side panels finish sliding
    // away before the map moves, so the Pi is not doing both at once.
    const frame = () => fitView(b, { padding: [70, 70], maxZoom: ROUTE_MAX_ZOOM, minSeconds: ROUTE_FRAME_SECONDS });
    if (refit === 'after-panels') setTimeout(frame, PANEL_SLIDE_MS);
    else frame();
  }

  // A route is now on screen — offer to take it to a phone.
  if (sendToPhoneBtn) sendToPhoneBtn.hidden = false;
  applyRouteFocus();
}

// ---- Walking time, as a map app shows it ----
// 80 m a minute is about 4.8 km/h, the usual walking pace map apps assume,
// and each storey of stairs adds a quarter of a minute. mobile.js uses the
// same two numbers, so the kiosk and the phone give the same time.
const WALK_M_PER_MIN = 80;
const STAIR_MIN_PER_STOREY = 0.25;

function routeStoreys(runs) {
  let n = 0;
  for (let i = 1; i < runs.length; i++) n += Math.abs(runs[i].level - runs[i - 1].level);
  return n;
}

function walkMinutes(metres, storeys) {
  return Math.max(1, Math.round(metres / WALK_M_PER_MIN + storeys * STAIR_MIN_PER_STOREY));
}

const routeSummary = document.getElementById('route-summary');

function showRouteSummary(destination, runs, metres, minutes, endGap) {
  if (!routeSummary) return;
  document.getElementById('route-min').textContent = minutes + ' min';
  document.getElementById('route-dist').textContent = '(' + metres + ' m)';
  let via = 'Walking from the kiosk';
  if (runs.length > 1) {
    const last = runs[runs.length - 1];
    via += ', stairs ' + (last.level > runs[0].level ? 'up' : 'down') + ' to the ' +
           (LEVELS[last.level] || 'next floor');
    // which floor button to press next: the room's, unless it is the one shown
    const next = activeLevel !== last.level ? last.level : runs[0].level;
    via += '. Tap ' + (FLOOR_BUTTON_LABELS[next] || LEVELS[next]) + ' to see ' +
           (next === last.level ? 'the rest' : 'the start');
  }
  if (endGap > OFFPATH_LIMIT) {
    via += '. The drawn path ends ' + Math.round(endGap * GEOREF.metresPerUnit) + ' m from it';
  }
  document.getElementById('route-via').textContent = via;
  routeSummary.hidden = false;
  // the same, in the bar shown while the panels are aside
  document.getElementById('route-bar-min').textContent = minutes + ' min';
  document.getElementById('route-bar-dist').textContent = '(' + metres + ' m)';
  document.getElementById('route-bar-via').textContent = via;
}

// The floor buttons' own labels (index.html), for "Tap 3F to see the rest".
const FLOOR_BUTTON_LABELS = ['GF', '2F', '3F'];

// The "3 min · 220 m" label on the route itself, halfway along the run on the
// floor on screen.
// One small element, placed once per drawing; it moves with the map.
const WALK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M13.5 5.5c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zM9.8 8.9L7 23h2.1l1.8-8 2.1 2v6h2v-7.5l-2.1-2 .6-3C14.8 12 16.8 13 19 13v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1L6 8.3V13h2V9.6l1.8-.7"/></svg>';

function addEtaBubble(runs, destLevel, minutes, metres) {
  const run = runs.filter(r => r.level === destLevel && r.pts.length > 1)
                  .sort((a, b) => routeLengthUnits(b.pts) - routeLengthUnits(a.pts))[0];
  if (!run) return;
  // The point halfway along the leg, by distance rather than by vertex count.
  const half = routeLengthUnits(run.pts) / 2;
  let at = run.pts[0], done = 0;
  for (let i = 1; i < run.pts.length; i++) {
    const a = run.pts[i - 1], b = run.pts[i];
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (done + seg >= half) {
      const t = seg ? (half - done) / seg : 0;
      at = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      break;
    }
    done += seg;
  }
  activeRouteLayers.push(L.marker(toLeafletCoords(at), {
    interactive: false, keyboard: false,
    opacity: routeRunOpacity(destLevel, activeLevel),
    icon: L.divIcon({
      className: 'route-eta',
      html: '<span class="route-eta-chip">' + WALK_ICON + minutes + ' min · ' + metres + ' m</span>',
      iconSize: null
    })
  }).addTo(map));
}

// ==========================================
// 12. EVENT LISTENERS
// ==========================================

backToTutorialBtn.addEventListener('click', showTutorialView);
backFromCategoryBtn.addEventListener('click', () => selectCategory('ALL'));

// Straight to the route to the building's entrance, its card underneath for
// when the route's x brings the panels back.
document.getElementById('building-directions-btn').addEventListener('click', e => {
  const target = e.currentTarget.targetPlace;
  if (!target) return;
  showLocationDetails(target, undefined, 'none');
  routeFocus = true;
  drawRoute(target, true, 'after-panels');
  if (typeof KioskLog !== 'undefined') KioskLog.event('ui', { what: 'building-directions', id: target.id });
});

getDirectionsBtn.addEventListener('click', () => {
  if (!activeSelectedLocation) return;
  routeFocus = true;
  drawRoute(activeSelectedLocation, true, 'after-panels');
});

// The red x: the route goes, the panels come back, the place stays chosen.
document.getElementById('route-bar-close').addEventListener('click', () => {
  routeFocus = false;
  clearActiveRoute();
});
// The bar's phone button is the panel's, pressed from here (handoff.js).
document.getElementById('route-bar-phone').addEventListener('click', () => {
  if (sendToPhoneBtn) sendToPhoneBtn.click();
});

setKioskBtn.addEventListener('click', () => {
  isSettingKioskLocation = !isSettingKioskLocation;
  if (isSettingKioskLocation) {
    setKioskBtn.classList.add('active-placement');
    inspector.innerText = 'Click anywhere on the map to set the new Kiosk position.';
  } else {
    setKioskBtn.classList.remove('active-placement');
    inspector.innerText = 'Click map to log coordinates';
  }
});

map.on('click', (e) => {
  // One decimal place: the map is only 320 units wide, so whole numbers are too
  // coarse to place a pin accurately.
  const [rawX, rawY] = fromLeafletCoords(e.latlng);
  const x = Math.round(rawX * 10) / 10;
  const y = Math.round(rawY * 10) / 10;

  if (isSettingKioskLocation) {
    kioskCoords = [x, y];
    // The floor on screen is the floor the kiosk is being placed on.
    kioskLevel = activeLevel;
    localStorage.setItem('kiosk_coords', JSON.stringify(kioskCoords));
    localStorage.setItem('kiosk_level', String(kioskLevel));
    renderKioskMarker();
    isSettingKioskLocation = false;
    setKioskBtn.classList.remove('active-placement');
    const where = `[${x}, ${y}] on ${LEVELS[kioskLevel] || 'this floor'}`;
    inspector.innerText = `Kiosk position updated to: ${where} - saving...`;
    // Saved on the server with the code the panel was unlocked with, so the
    // position outlives this browser (loadOverrides reads it back).
    adminFetch('PUT', API.kioskPosition, sessionAdminCode, { coords: kioskCoords, level: kioskLevel })
      .then(() => { inspector.innerText = `Kiosk position saved: ${where}`; })
      .catch(err => { inspector.innerText = `Kiosk position NOT saved (${err.message}) - set it again`; });
    if (activeRouteLayers.length && activeSelectedLocation) drawRoute(activeSelectedLocation);
    return;
  }

  if (isMovingSpot) {
    pendingMove = [x, y];
    isMovingSpot = false;
    moveLocationBtn.classList.remove('active-placement');
    moveAuth.classList.remove('hidden');
    moveCode.value = '';
    moveCode.focus();
    const mll = svgToLatLng(pendingMove);
    say(moveMsg, 'New spot ' + mll[0].toFixed(6) + ', ' + mll[1].toFixed(6) +
                 ' - enter the code to save it.');
    inspector.innerText = `New position picked: [${x}, ${y}]`;
    return;
  }

  if (isPickingSpot) {
    pendingSpot = [x, y];
    isPickingSpot = false;
    pickSpotBtn.classList.remove('active-placement');
    addLocationBtn.classList.remove('active-placement');
    showPendingSpot();
    inspector.innerText = `New location spot set to: [${x}, ${y}]`;
    return;
  }

  closeSuggestions();
  inspector.innerText = `coords: [${x}, ${y}]`;
});

// --- search ---
// Typing searches every place, and clearing the box starts over: either way
// whatever building or category was chosen is let go (the map stays where it
// is), so a match is never hidden by it.
function releaseFilterForSearch() {
  if (activeCategory === 'ALL' && openBuilding === null) return;
  activeCategory = 'ALL';
  openBuilding = null;
  showOpenBuilding();
  paintCategoryButtons();
  clearBuildingPin();
  backToTutorialBtn.textContent = '← Back';
  if (!categoryView.classList.contains('hidden')) showPanel(tutorialView);
}

searchInput.addEventListener('input', (e) => {
  releaseFilterForSearch();
  renderSuggestions(e.target.value);
  renderMarkers(activeCategory, e.target.value);
});

searchInput.addEventListener('focus', () => {
  if (searchInput.value.trim()) renderSuggestions(searchInput.value);
  else renderHistory();
});

searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' && suggestions.length) {
    e.preventDefault();
    highlightSuggestion((activeSuggestion + 1) % suggestions.length);
  } else if (e.key === 'ArrowUp' && suggestions.length) {
    e.preventDefault();
    highlightSuggestion((activeSuggestion - 1 + suggestions.length) % suggestions.length);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (activeSuggestion >= 0) chooseSuggestion(activeSuggestion);
    else if (suggestions.length) chooseSuggestion(0);
  } else if (e.key === 'Escape') {
    closeSuggestions();
  }
});

suggestionList.addEventListener('mousedown', (e) => {
  // the x on a recent search forgets it and leaves the list open
  const rm = e.target.closest('.history-remove');
  if (rm) {
    e.preventDefault();
    e.stopPropagation();
    forgetSearch(rm.dataset.id);
    return;
  }
  const li = e.target.closest('.suggestion');
  if (!li) return;
  e.preventDefault();                       // keep focus, avoid the blur race
  chooseSuggestion(Number(li.dataset.index));
});

document.addEventListener('click', (e) => {
  if (e.target.isConnected && !e.target.closest('.search-box')) closeSuggestions();
});

clearSearchBtn.addEventListener('click', () => {
  searchInput.value = '';
  releaseFilterForSearch();
  closeSuggestions();
  renderMarkers(activeCategory, '');
  searchInput.focus();
  renderHistory();
});

// Map Controls
// Zoom about the middle of the gap between the panels, not the middle of the
// screen, so what is in view stays in view.
function zoomInGap(by) {
  const size = map.getSize();
  const ins = mapInsets();
  const mid = L.point((ins.left + size.x - ins.right) / 2, size.y / 2);
  map.setZoomAround(mid, map.getZoom() + by);
}
document.getElementById('zoom-in').addEventListener('click', () => { panelsAsideForButton(); zoomInGap(map.options.zoomDelta); });
document.getElementById('zoom-out').addEventListener('click', () => { panelsAsideForButton(); zoomInGap(-map.options.zoomDelta); });
// Home: back to the start - the whole campus, and the left panel's start view
// (search, building, place and route let go, the search panel unfolded).
document.getElementById('filter-chip-clear').addEventListener('click', showAllPlaces);
document.getElementById('recenter-map-btn').addEventListener('click', () => {
  if (typeof foldSearch === 'function') foldSearch(false);
  selectCategory('ALL');        // start view + the whole campus (autoCenterCampus)
});

// ==========================================
// FLOOR SWITCHING
// ==========================================

/** Show a level: bring its drawing forward, refilter the pins, redraw the route. */
function setActiveLevel(level, redrawRoute = true) {
  setTimeout(markFindPinFloor, 0);   // after the floor below has changed
  if (!(level >= 0 && level < LEVELS.length)) return;
  if (level === activeLevel) return;
  activeLevel = level;
  applyFloorOpacity();
  document.querySelectorAll('.floor-btn').forEach(b => {
    b.classList.toggle('active', (parseInt(b.dataset.floor, 10) - 1) === level);
  });
  renderMarkers(activeCategory, markerQuery);
  renderKioskMarker();
  // The route spans floors, so which part is drawn solid depends on this. The
  // map is left where it is: the floor changed, not the route.
  if (redrawRoute && activeRouteLayers.length && activeSelectedLocation) {
    drawRoute(activeSelectedLocation, false, false);
  }
}

document.querySelectorAll('.floor-btn').forEach(btn => {
  const level = parseInt(btn.dataset.floor, 10) - 1;
  // A button with no drawing behind it would just blank the map.
  if (!(level >= 0 && level < LEVELS.length && FLOOR_ASSETS[level])) {
    btn.disabled = true;
    btn.title = 'No drawing for this floor yet';
    return;
  }
  btn.title = LEVELS[level];
  btn.addEventListener('click', () => setActiveLevel(level));
});

// ==========================================
// 13. BOOT
// ==========================================

renderMarkers();
paintCategoryButtons();
console.log('SLSU kiosk ready:', PLACES.length, 'locations,',
            WALK_PATHS.nodes.length, 'network nodes across', LEVELS.length, 'floor(s),',
            (WALK_PATHS.links || []).length, 'stair links.');

// ==========================================
// 14. ADD AND REMOVE PINNED LOCATIONS
// ==========================================

const addView = document.getElementById('add-view');
const addLocationBtn = document.getElementById('add-location-btn');
const addName = document.getElementById('add-name');
const addAcronym = document.getElementById('add-acronym');
const addFloor = document.getElementById('add-floor');
const addBuilding = document.getElementById('add-building');
const addCategories = document.getElementById('add-categories');
const buildingOptions = document.getElementById('building-options');
const pickSpotBtn = document.getElementById('pick-spot-btn');
const addCoordsEl = document.getElementById('add-coords');
const addSubmitBtn = document.getElementById('add-submit-btn');
const addAuth = document.getElementById('add-auth');
const addCode = document.getElementById('add-code');
const addConfirmBtn = document.getElementById('add-confirm-btn');
const addCancelBtn = document.getElementById('add-cancel-btn');
const addMsg = document.getElementById('add-msg');

const removeLocationBtn = document.getElementById('remove-location-btn');
const removeAuth = document.getElementById('remove-auth');
const removeCode = document.getElementById('remove-code');
const removeConfirmBtn = document.getElementById('remove-confirm-btn');
const removeCancelBtn = document.getElementById('remove-cancel-btn');
const removeMsg = document.getElementById('remove-msg');

let isPickingSpot = false;
let pendingSpot = null;

function say(el, text, kind) {
  el.textContent = text;
  el.className = 'form-msg' + (kind ? ' ' + kind : '');
}

// A place added, moved to another building or removed can add or empty a
// building or a category, so the list is rebuilt rather than recounted.
function refreshCategoryCounts() {
  recountCategories();
  buildBuildingList();
}

// Offered in the building list even when no location uses them yet, so the
// first pin in a building does not have to be typed from memory.
const EXTRA_BUILDINGS = [
  'Student Center',
  'Information Technology Building'
];

function refreshBuildingOptions() {
  const names = [...new Set(
    PLACES.reduce((all, l) => all.concat(l.building ? buildingsOf(l) : []), []).concat(EXTRA_BUILDINGS)
  )].sort();
  buildingOptions.innerHTML = '';
  names.forEach(n => {
    const o = document.createElement('option');
    o.value = n;
    buildingOptions.appendChild(o);
  });
}
refreshBuildingOptions();

function showPendingSpot() {
  if (!pendingSpot) {
    addCoordsEl.textContent = 'No spot chosen yet';
    addCoordsEl.className = 'form-hint';
    return;
  }
  const ll = svgToLatLng(pendingSpot);
  addCoordsEl.textContent = 'Chosen: ' + ll[0].toFixed(6) + ', ' + ll[1].toFixed(6);
  addCoordsEl.className = 'form-hint set';
}

function stopPicking() {
  isPickingSpot = false;
  pickSpotBtn.classList.remove('active-placement');
  addLocationBtn.classList.remove('active-placement');
}

/** Build the floor dropdowns from WALK_PATHS.levels, so a floor can only be
 *  chosen if there is a drawing and a walk network behind it. */
function populateFloorSelects() {
  [addFloor, editFloor].forEach(sel => {
    if (!sel) return;
    const keep = sel.value;
    sel.innerHTML = '';
    LEVELS.forEach(name => {
      const o = document.createElement('option');
      o.value = name;
      o.textContent = name;
      sel.appendChild(o);
    });
    if (keep && LEVELS.indexOf(keep) !== -1) sel.value = keep;
  });
}

function resetAddForm() {
  addName.value = '';
  addAcronym.value = '';
  // Default to the floor on screen: a pin dropped while viewing 2F belongs to 2F.
  addFloor.value = LEVELS[activeLevel] || LEVELS[0];
  addBuilding.value = '';
  catBoxes(addCategories).forEach(box => { box.checked = false; });
  addName.classList.remove('invalid');
  pendingSpot = null;
  showPendingSpot();
  addAuth.classList.add('hidden');
  addCode.value = '';
  say(addMsg, '');
  stopPicking();
}

function resetRemovePrompt() {
  if (!removeAuth) return;
  removeAuth.classList.add('hidden');
  removeCode.value = '';
  say(removeMsg, '');
}

// Placing a pin needs the map, so arming the picker also opens the form view.
addLocationBtn.addEventListener('click', () => {
  if (addView.classList.contains('hidden')) {
    resetAddForm();
    refreshBuildingOptions();
    showPanel(addView);
    addName.focus();
  } else {
    showTutorialView();
  }
});

pickSpotBtn.addEventListener('click', () => {
  isPickingSpot = !isPickingSpot;
  if (isSettingKioskLocation) {
    isSettingKioskLocation = false;
    setKioskBtn.classList.remove('active-placement');
  }
  if (isMovingSpot) { isMovingSpot = false; moveLocationBtn.classList.remove('active-placement'); }
  pickSpotBtn.classList.toggle('active-placement', isPickingSpot);
  addLocationBtn.classList.toggle('active-placement', isPickingSpot);
  inspector.innerText = isPickingSpot
    ? 'Click anywhere on the map to place the new location.'
    : 'Click map to log coordinates';
});

function slugFor(name) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'location';
  let slug = base, n = 2;
  const taken = new Set(PLACES.map(l => l.id));
  while (taken.has(slug)) slug = base + '-' + n++;
  return slug;
}

function validateAdd() {
  const name = addName.value.trim();
  addName.classList.toggle('invalid', !name);
  if (!name) { say(addMsg, 'Give the location a name.', 'err'); addName.focus(); return null; }
  if (!pendingSpot) { say(addMsg, 'Pick the spot on the map first.', 'err'); return null; }
  return {
    id: slugFor(name),
    name: name,
    acronym: addAcronym.value.trim(),
    building: addBuilding.value.trim() || 'SLSU Main Campus',
    categories: readCategories([], addCategories),
    floor: addFloor.value,
    hours: '',
    coords: pendingSpot.slice(),
    description: '',
    custom: true
  };
}

addSubmitBtn.addEventListener('click', () => {
  if (!validateAdd()) return;
  say(addMsg, '');
  addAuth.classList.remove('hidden');
  addCode.value = '';
  addCode.focus();
});

addCancelBtn.addEventListener('click', () => {
  addAuth.classList.add('hidden');
  addCode.value = '';
  say(addMsg, '');
});

addConfirmBtn.addEventListener('click', async () => {
  const place = validateAdd();
  if (!place) { addAuth.classList.add('hidden'); return; }

  addConfirmBtn.disabled = true;
  try {
    await adminFetch('POST', API.locations, addCode.value, place);
  } catch (err) {
    say(addMsg, err.message, 'err');
    addCode.value = '';
    addCode.focus();
    return;
  } finally {
    addConfirmBtn.disabled = false;
  }

  await syncWithServer();
  resetAddForm();
  const saved = PLACES.find(p => p.id === place.id);
  if (saved) showLocationDetails(saved);
  inspector.innerText = 'Added "' + place.name + '"';
  returnToAdminPanel();
});

addCode.addEventListener('keydown', e => { if (e.key === 'Enter') addConfirmBtn.click(); });

removeLocationBtn.addEventListener('click', () => {
  if (!activeSelectedLocation) return;
  removeAuth.classList.remove('hidden');
  removeCode.value = '';
  removeCode.focus();
  say(removeMsg, 'Removing "' + activeSelectedLocation.name + '".');
});

removeCancelBtn.addEventListener('click', resetRemovePrompt);

removeConfirmBtn.addEventListener('click', async () => {
  const loc = activeSelectedLocation;
  if (!loc) return;

  removeConfirmBtn.disabled = true;
  try {
    await adminFetch('DELETE', API.locations + '/' + encodeURIComponent(loc.id), removeCode.value);
  } catch (err) {
    say(removeMsg, err.message, 'err');
    removeCode.value = '';
    removeCode.focus();
    return;
  } finally {
    removeConfirmBtn.disabled = false;
  }

  await syncWithServer();
  resetRemovePrompt();
  showTutorialView();
  inspector.innerText = 'Removed "' + loc.name + '"';
});

removeCode.addEventListener('keydown', e => { if (e.key === 'Enter') removeConfirmBtn.click(); });

// ==========================================
// 15. MOVE A PINNED LOCATION
// ==========================================

const moveLocationBtn = document.getElementById('move-location-btn');
const moveAuth = document.getElementById('move-auth');
const moveCode = document.getElementById('move-code');
const moveConfirmBtn = document.getElementById('move-confirm-btn');
const moveCancelBtn = document.getElementById('move-cancel-btn');
const moveMsg = document.getElementById('move-msg');

let isMovingSpot = false;
let pendingMove = null;

function resetMovePrompt() {
  if (!moveAuth) return;
  isMovingSpot = false;
  pendingMove = null;
  moveAuth.classList.add('hidden');
  moveCode.value = '';
  moveLocationBtn.classList.remove('active-placement');
  say(moveMsg, '');
}

moveLocationBtn.addEventListener('click', () => {
  if (!activeSelectedLocation) return;
  if (isMovingSpot) { resetMovePrompt(); inspector.innerText = 'Click map to log coordinates'; return; }

  if (isSettingKioskLocation) {
    isSettingKioskLocation = false;
    setKioskBtn.classList.remove('active-placement');
  }
  stopPicking();

  isMovingSpot = true;
  pendingMove = null;
  moveAuth.classList.add('hidden');
  moveLocationBtn.classList.add('active-placement');
  say(moveMsg, 'Click the map to place "' + activeSelectedLocation.name + '".');
  inspector.innerText = 'Click anywhere on the map to move "' + activeSelectedLocation.name + '".';
});

moveCancelBtn.addEventListener('click', () => {
  resetMovePrompt();
  inspector.innerText = 'Click map to log coordinates';
});

moveConfirmBtn.addEventListener('click', async () => {
  const loc = activeSelectedLocation;
  if (!loc || !pendingMove) return;

  const xy = pendingMove.slice();
  moveConfirmBtn.disabled = true;
  try {
    await adminFetch('PATCH', API.locations + '/' + encodeURIComponent(loc.id),
                     moveCode.value, { coords: xy });
  } catch (err) {
    say(moveMsg, err.message, 'err');
    moveCode.value = '';
    moveCode.focus();
    return;
  } finally {
    moveConfirmBtn.disabled = false;
  }

  await syncWithServer();
  const current = PLACES.find(p => p.id === loc.id) || loc;
  resetMovePrompt();
  showLocationDetails(current, map.getZoom());
  if (activeRouteLayers.length) drawRoute(current);
  inspector.innerText = 'Moved "' + loc.name + '" to [' + xy[0] + ', ' + xy[1] + ']';
});

moveCode.addEventListener('keydown', e => { if (e.key === 'Enter') moveConfirmBtn.click(); });

// ==========================================
// 16. EDIT A PINNED LOCATION
// ==========================================

const editMenuBtn = document.getElementById('edit-menu-btn');
const editMenu = document.getElementById('edit-menu');
const editLocationBtn = document.getElementById('edit-location-btn');
const editPanel = document.getElementById('edit-panel');
const editName = document.getElementById('edit-name');
const editAcronym = document.getElementById('edit-acronym');
const editFloor = document.getElementById('edit-floor');
const editBuilding = document.getElementById('edit-building');
const editCategories = document.getElementById('edit-categories');
const editLat = document.getElementById('edit-lat');
const editLng = document.getElementById('edit-lng');
const editSubmitBtn = document.getElementById('edit-submit-btn');
const editAuth = document.getElementById('edit-auth');
const editCode = document.getElementById('edit-code');
const editConfirmBtn = document.getElementById('edit-confirm-btn');
const editCancelBtn = document.getElementById('edit-cancel-btn');
const editMsg = document.getElementById('edit-msg');

function resetEditPanel() {
  if (!editPanel) return;
  editPanel.classList.add('hidden');
  editAuth.classList.add('hidden');
  editCode.value = '';
  editName.classList.remove('invalid');
  editLat.classList.remove('invalid');
  editLng.classList.remove('invalid');
  say(editMsg, '');
}

// A floor recorded in the data that is not one of the three presets would be
// silently rewritten by the select, so it is added as an option instead.
function fillEditForm(loc) {
  editName.value = loc.name || '';
  editAcronym.value = loc.acronym || '';
  editBuilding.value = loc.building || '';

  const floors = [].slice.call(editFloor.options).map(o => o.value);
  if (loc.floor && floors.indexOf(loc.floor) === -1) {
    const o = document.createElement('option');
    o.value = o.textContent = loc.floor;
    editFloor.appendChild(o);
  }
  editFloor.value = loc.floor || 'Ground Floor';

  const ll = svgToLatLng(loc.coords);
  editLat.value = ll[0].toFixed(6);
  editLng.value = ll[1].toFixed(6);

  const on = new Set(loc.categories || []);
  editCatBoxes().forEach(box => { box.checked = on.has(box.value); });
}

// Every category except the ALL pseudo-entry, built once and reused. The add
// and the edit form show the same list, so they share one builder rather than
// drifting apart as categories are added.
function buildCategoryChecklist(host) {
  if (!host) return;
  host.innerHTML = '';
  CATEGORIES.filter(c => c.id !== 'ALL').forEach(cat => {
    const label = document.createElement('label');
    label.className = 'cat-check';

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = cat.id;

    const swatch = document.createElement('span');
    swatch.className = 'cat-swatch';
    swatch.style.background = getCategoryColor(cat.id);

    const text = document.createElement('span');
    text.textContent = cat.name;

    label.append(box, swatch, text);
    host.appendChild(label);
  });
}

function catBoxes(host) {
  return host ? [].slice.call(host.querySelectorAll('input[type="checkbox"]')) : [];
}

function editCatBoxes() {
  return catBoxes(editCategories);
}

// The first category decides the pin colour, so the existing order is kept and
// anything newly ticked is appended rather than reshuffling the whole list. A
// new location has no previous order, so there it is simply what was ticked.
function readCategories(previous, host) {
  const boxes = catBoxes(host || editCategories);
  const ticked = new Set(boxes.filter(b => b.checked).map(b => b.value));
  const kept = (previous || []).filter(id => ticked.has(id));
  const added = boxes
    .filter(b => b.checked && kept.indexOf(b.value) === -1)
    .map(b => b.value);
  return kept.concat(added);
}

function closeEditMenu() {
  if (!editMenu) return;
  editMenu.classList.add('hidden');
  editMenuBtn.classList.remove('open');
  editMenuBtn.setAttribute('aria-expanded', 'false');
}

// One button in front of the three admin actions. Closing it also puts away
// whichever of the three was open, so reopening starts from the menu again.
editMenuBtn.addEventListener('click', () => {
  const opening = editMenu.classList.contains('hidden');
  if (!opening) {
    resetEditPanel();
    resetMovePrompt();
    resetRemovePrompt();
    closeEditMenu();
    return;
  }
  editMenu.classList.remove('hidden');
  editMenuBtn.classList.add('open');
  editMenuBtn.setAttribute('aria-expanded', 'true');
});

editLocationBtn.addEventListener('click', () => {
  if (!activeSelectedLocation) return;
  if (!editPanel.classList.contains('hidden')) { resetEditPanel(); return; }
  resetEditPanel();
  refreshBuildingOptions();
  fillEditForm(activeSelectedLocation);
  editPanel.classList.remove('hidden');
  editName.focus();
});

function readEditForm() {
  const name = editName.value.trim();
  const lat = parseFloat(editLat.value);
  const lng = parseFloat(editLng.value);
  editName.classList.toggle('invalid', !name);
  editLat.classList.toggle('invalid', !isFinite(lat));
  editLng.classList.toggle('invalid', !isFinite(lng));

  if (!name) { say(editMsg, 'The name cannot be empty.', 'err'); editName.focus(); return null; }
  if (!isFinite(lat) || !isFinite(lng)) {
    say(editMsg, 'Latitude and longitude must both be numbers.', 'err');
    return null;
  }

  const xy = latLngToSvg(L.latLng(lat, lng));
  const x = Math.round(xy[0] * 10) / 10;
  const y = Math.round(xy[1] * 10) / 10;
  if (x < 0 || x > MAP_WIDTH || y < 0 || y > MAP_HEIGHT) {
    say(editMsg, 'Those coordinates fall outside the campus map.', 'err');
    return null;
  }

  return {
    name: name,
    acronym: editAcronym.value.trim(),
    floor: editFloor.value,
    building: editBuilding.value.trim() || 'SLSU Main Campus',
    categories: readCategories(activeSelectedLocation && activeSelectedLocation.categories),
    coords: [x, y]
  };
}

editSubmitBtn.addEventListener('click', () => {
  if (!readEditForm()) return;
  say(editMsg, '');
  editAuth.classList.remove('hidden');
  editCode.value = '';
  editCode.focus();
});

editCancelBtn.addEventListener('click', () => {
  editAuth.classList.add('hidden');
  editCode.value = '';
  say(editMsg, '');
});

editConfirmBtn.addEventListener('click', async () => {
  const loc = activeSelectedLocation;
  if (!loc) return;
  const next = readEditForm();
  if (!next) { editAuth.classList.add('hidden'); return; }

  editConfirmBtn.disabled = true;
  try {
    await adminFetch('PATCH', API.locations + '/' + encodeURIComponent(loc.id),
                     editCode.value, next);
  } catch (err) {
    say(editMsg, err.message, 'err');
    editCode.value = '';
    editCode.focus();
    return;
  } finally {
    editConfirmBtn.disabled = false;
  }

  await syncWithServer();
  const current = PLACES.find(p => p.id === loc.id) || loc;
  resetEditPanel();
  showLocationDetails(current, map.getZoom());
  if (activeRouteLayers.length) drawRoute(current);
  inspector.innerText = 'Updated "' + current.name + '"';
  returnToAdminPanel();
});

editCode.addEventListener('keydown', e => { if (e.key === 'Enter') editConfirmBtn.click(); });

buildCategoryChecklist(editCategories);
buildCategoryChecklist(addCategories);
populateFloorSelects();

// The map draws from campus-data.js first so it is on screen immediately, then
// the server's changes are layered on. If the server is unreachable the kiosk
// still works; it just shows the published map and refuses admin actions.
syncWithServer().then(ok => {
  if (!ok) console.warn('Kiosk: no server overrides loaded; showing the published map only.');
});

// ==========================================
// ADMINISTRATOR PANEL
// ==========================================
//
// No maintenance control appears on the kiosk surface, before or after anyone
// signs in. All three - add a location, set the kiosk position, edit a pinned
// location - exist only inside this dialog, so the information card stays a
// read-only card for every visitor, the administrator included.
//
// The Edit group used to take its target from whichever pin was open in the
// information card, which is why it had to live there. It takes it from the
// picker below instead, so the whole group could move in here with it.
//
// The code is never checked in this file. POST /api/admin/verify does it on
// the server, where the value lives, the comparison is constant-time and
// guessing is throttled.

const adminTrigger   = document.getElementById('admin-trigger');
const adminOverlay   = document.getElementById('admin-overlay');
const adminCloseBtn  = document.getElementById('admin-close-btn');
const adminGate      = document.getElementById('admin-gate');
const adminTools     = document.getElementById('admin-tools');
const adminCodeInput = document.getElementById('admin-code');
const adminUnlockBtn = document.getElementById('admin-unlock-btn');
const adminTarget    = document.getElementById('admin-target');
const adminMsg       = document.getElementById('admin-msg');
const adminSubtitle  = document.getElementById('admin-subtitle');

// Locked, the panel says nothing: the field label and its placeholder already
// ask for the code, so a third line of the same instruction only crowds it.
const LOCKED_SUBTITLE = '';
const AUTH_INPUTS = [addCode, editCode, moveCode, removeCode];

// Held for the session so the confirmations inside the Edit group can be
// filled in, rather than asking for the same code again at every action.
let sessionAdminCode = '';

// Placing a pin needs the map, so the dialog steps aside and comes back once
// the click has landed.
let reopenAfterPlacement = false;

// Every admin change ends here: back at the panel, so it can be locked and
// closed deliberately rather than left open behind the map. Leaving the kiosk
// unlocked is the thing worth avoiding, and that is easiest when the way out is
// already on screen.
//
// Nothing happens if the session was locked while the form was open - that is a
// deliberate exit, and reopening would undo it.
function returnToAdminPanel() {
  reopenAfterPlacement = false;
  if (!sessionAdminCode) return;
  openAdminPanel();
}

// "Cancel changes": abandon whatever admin task is in progress, lock, and
// come back to the panel at its gate. lockAdmin already does every bit of the
// disarming - placement off, the edit, move and remove flows cleared, the add
// form put away, the code fields emptied - and ends the session with it, so
// cancelling is also the end of being signed in: the next thing needs the
// code again. Nothing is saved by it, so it is safe at any point in any flow.
const adminCancelFloat = document.getElementById('admin-cancel-float');
const editCancelChangesBtn = document.getElementById('edit-cancel-changes-btn');

function cancelAdminChanges() {
  lockAdmin();
  openAdminPanel();
}

adminCancelFloat.addEventListener('click', cancelAdminChanges);
editCancelChangesBtn.addEventListener('click', cancelAdminChanges);

function setAdminMsg(text, kind) {
  adminMsg.textContent = text || '';
  adminMsg.className = 'form-msg' + (kind ? ' ' + kind : '');
}

function clearEditFlows() {
  resetEditPanel();
  resetMovePrompt();
  resetRemovePrompt();
  closeEditMenu();
}

// Rebuilt rather than patched: names, buildings and the roster itself all
// change under admin edits, and the list is small enough that it does not
// matter.
function populateAdminTargets() {
  if (!adminTarget) return;
  const keep = adminTarget.value ||
               (activeSelectedLocation ? activeSelectedLocation.id : '');

  adminTarget.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = 'Select a location...';
  adminTarget.appendChild(none);

  PLACES.slice()
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .forEach(place => {
      const opt = document.createElement('option');
      opt.value = place.id;
      opt.textContent = place.building && place.building !== place.name
        ? place.name + ' - ' + place.building
        : place.name;
      adminTarget.appendChild(opt);
    });

  adminTarget.value = PLACES.some(p => p.id === keep) ? keep : '';
  syncEditAvailability();
}

// Nothing in the Edit group means anything without a target.
function syncEditAvailability() {
  const chosen = !!(adminTarget && adminTarget.value);
  editMenuBtn.disabled = !chosen;
  if (!chosen) clearEditFlows();
}

function openAdminPanel() {
  adminOverlay.classList.remove('hidden');
  setAdminMsg('');
  if (sessionAdminCode) { populateAdminTargets(); return; }
  adminCodeInput.value = '';
  adminCodeInput.focus();
}

function closeAdminPanel() {
  adminOverlay.classList.add('hidden');
  adminCodeInput.value = '';
  setAdminMsg('');
}

function showAdminTools() {
  adminGate.classList.add('hidden');
  adminTools.classList.remove('hidden');
  adminSubtitle.textContent = 'Unlocked. These controls exist only in this panel.';
  populateAdminTargets();
}

async function unlockAdmin() {
  const code = adminCodeInput.value;
  if (!code) { setAdminMsg('Enter the authorization code.', 'err'); return; }

  adminUnlockBtn.disabled = true;
  setAdminMsg('Checking...');
  try {
    await adminFetch('POST', 'api/admin/verify', code);
    sessionAdminCode = code;
    AUTH_INPUTS.forEach(input => { if (input) input.value = code; });
    adminCodeInput.value = '';
    setAdminMsg('');
    showAdminTools();
    // Signed in: the code field is gone, so is the keyboard it called up. A
    // wrong code leaves both for another try.
    adminCodeInput.blur();
    hideKeyboard();
  } catch (err) {
    setAdminMsg(err.message, 'err');
    adminCodeInput.select();
  } finally {
    adminUnlockBtn.disabled = false;
  }
}

// Locking has to undo everything the code opened up, including a placement
// mode or a half-filled form left behind, or the kiosk sits there unlocked in
// all but name.
function lockAdmin() {
  sessionAdminCode = '';
  reopenAfterPlacement = false;
  adminTools.classList.add('hidden');
  adminGate.classList.remove('hidden');
  adminSubtitle.textContent = LOCKED_SUBTITLE;

  stopPicking();
  if (isSettingKioskLocation) {
    isSettingKioskLocation = false;
    setKioskBtn.classList.remove('active-placement');
    inspector.innerText = 'Click map to log coordinates';
  }
  clearEditFlows();
  AUTH_INPUTS.forEach(input => { if (input) input.value = ''; });
  if (adminTarget) adminTarget.value = '';
  if (!addView.classList.contains('hidden')) showTutorialView();
  setAdminMsg('');
}

adminTrigger.addEventListener('click', openAdminPanel);
adminUnlockBtn.addEventListener('click', unlockAdmin);

// Leaving the panel and locking it are the same act: there is no way to shut
// this dialog and still be signed in, so the kiosk cannot be walked away from
// in an unlocked state. The placement handoff below is the one exception - it
// calls closeAdminPanel directly, because the session has to survive the trip
// to the map and back.
function dismissAdminPanel() {
  lockAdmin();
  closeAdminPanel();
}

adminCloseBtn.addEventListener('click', dismissAdminPanel);

adminCodeInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); unlockAdmin(); }
});

// Choosing a target drives the map and the information card, exactly as
// clicking a pin used to - but the card gains no controls from it.
adminTarget.addEventListener('change', () => {
  clearEditFlows();
  const loc = PLACES.find(p => p.id === adminTarget.value);
  if (loc) showLocationDetails(loc);
  else activeSelectedLocation = null;
  syncEditAvailability();
});

// --- placement handoff -------------------------------------------------
// These run after the handlers that own each button, so the mode flags they
// read already hold the state the click produced.

addLocationBtn.addEventListener('click', () => {
  // The add form needs the map for its spot and fills the side panel, so the
  // dialog stays shut for the whole of it - not just for one click - and the
  // save at the end brings it back rather than the map click.
  reopenAfterPlacement = false;
  closeAdminPanel();
});

setKioskBtn.addEventListener('click', () => {
  reopenAfterPlacement = isSettingKioskLocation;
  closeAdminPanel();
});

moveLocationBtn.addEventListener('click', () => {
  if (!isMovingSpot) return;          // it was a cancel, or there is no target
  reopenAfterPlacement = true;
  closeAdminPanel();
});

// Setting the kiosk position and moving a pin both hand the map over for one
// click. This runs after the handlers that own that click, so the flags they
// clear already read false by the time it looks at them.
map.on('click', () => {
  if (!reopenAfterPlacement) return;
  if (isSettingKioskLocation || isMovingSpot) return;   // still armed
  returnToAdminPanel();
});

// Every admin write refreshes the roster, so the picker follows it.
const syncWithServerBase = syncWithServer;
syncWithServer = async function () {
  const result = await syncWithServerBase.apply(this, arguments);
  populateAdminTargets();
  return result;
};

// Dismissing: the close button, and nothing else. A stray tap on the dimmed
// area used to shut the panel and lock the session with it, which on a touch
// screen happens by accident more often than on purpose - mid-form, with the
// authorization code thrown away. Leaving is now always a deliberate act.
// Escape is gone for the same reason: a kiosk has no keyboard to press it on,
// but the phone hand-off and the on-screen one both do.

// ==========================================
// ON-SCREEN KEYBOARD
// ==========================================
// The kiosk is a touch screen with no physical keys. This keyboard appears when
// any text field is tapped - the search bar, or a field in the admin panel and
// its add and edit forms - and types into whichever one was tapped last. It
// goes on a tap anywhere outside it, and on its own when the typing is done.
//
// Laid out like a phone's: a letters layer with shift, and a symbols layer
// behind a ?123 key, each with comma, full stop, space and enter along the
// bottom. Shift is one-shot - the next letter is capitalised and it drops -
// and a second tap while it is up locks it, as on a phone.
//
// It types by dispatching the same input and keydown events a real keyboard
// would, so the suggestion list, the Enter-to-confirm handlers on the code
// fields, and everything else already listening on those inputs is reused
// rather than repeated.

const kioskKeyboard = document.getElementById('kiosk-keyboard');
const keyboardRows = document.getElementById('keyboard-rows');

// Which field the keys go to. Set on every tap of an eligible input.
let keyboardTarget = null;
let keyboardLayer = 'letters';       // 'letters' | 'symbols'
let keyboardShift = 'off';           // 'off' | 'once' | 'lock'

const KEYBOARD_TYPES = new Set(['text', 'password', 'number', 'search']);
function keyboardEligible(el) {
  return !!el && el.tagName === 'INPUT' && KEYBOARD_TYPES.has(el.type) && !el.disabled && !el.readOnly;
}

// A key is a character, or one of the named keys. w is its width in key
// units; every row totals ten, so the columns line up between rows.
const K = (k, w, label) => ({ k: k, w: w || 1, label: label });
const KEYBOARD_LAYERS = {
  letters: [
    '1234567890'.split('').map(c => K(c)),
    'qwertyuiop'.split('').map(c => K(c)),
    'asdfghjkl'.split('').map(c => K(c)),
    [K('shift', 1.5, '\u21E7')].concat('zxcvbnm'.split('').map(c => K(c)), [K('backspace', 1.5, '\u232B')]),
    [K('symbols', 2, '?123'), K(','), K('space', 4, 'space'), K('.'), K('enter', 2, 'enter')]
  ],
  symbols: [
    '1234567890'.split('').map(c => K(c)),
    '@#$_&-+()/'.split('').map(c => K(c)),
    '~^|\\[]{}<>'.split('').map(c => K(c)),
    [K('=')].concat('*"\':;!?'.split('').map(c => K(c)), [K('backspace', 2, '\u232B')]),
    [K('letters', 2, 'ABC'), K(','), K('space', 4, 'space'), K('.'), K('enter', 2, 'enter')]
  ]
};
// The nine-key letter row is inset half a key each side so it stays aligned.
// Both layers have five rows, so switching between them does not change the
// height of the keys.
const KEYBOARD_INSET = { letters: { 2: 'inset-half' }, symbols: {} };

// A number field has no caret to speak of - selectionStart is null on it - so
// text goes on the end. Everything else is edited at the caret, as typing would.
function keyboardType(text) {
  const t = keyboardTarget;
  if (!t) return;
  // a field's maxlength (the search box: 60) holds for these keys too - a
  // script setting .value is not stopped by it the way real typing is
  if (t.maxLength > 0 && t.value.length - ((t.selectionEnd || 0) - (t.selectionStart || 0)) + text.length > t.maxLength) return;
  if (t.selectionStart === null || t.selectionStart === undefined) {
    t.value = t.value + text;
  } else {
    const start = t.selectionStart, end = t.selectionEnd;
    const v = t.value;
    t.value = v.slice(0, start) + text + v.slice(end);
    const caret = start + text.length;
    t.setSelectionRange(caret, caret);
  }
  t.dispatchEvent(new Event('input', { bubbles: true }));
}

function keyboardBackspace() {
  const t = keyboardTarget;
  if (!t) return;
  if (t.selectionStart === null || t.selectionStart === undefined) {
    t.value = t.value.slice(0, -1);
  } else {
    const start = t.selectionStart, end = t.selectionEnd;
    const v = t.value;
    if (start === end && start === 0) return;
    const from = start === end ? start - 1 : start;
    t.value = v.slice(0, from) + v.slice(end);
    t.setSelectionRange(from, from);
  }
  t.dispatchEvent(new Event('input', { bubbles: true }));
}

function renderKeyboard() {
  keyboardRows.innerHTML = '';
  const insets = KEYBOARD_INSET[keyboardLayer] || {};
  KEYBOARD_LAYERS[keyboardLayer].forEach((row, r) => {
    const rowEl = document.createElement('div');
    rowEl.className = 'keyboard-row' + (insets[r] ? ' ' + insets[r] : '');
    row.forEach(key => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'keyboard-key';
      btn.dataset.key = key.k;
      btn.style.flex = key.w + ' 1 0';
      const named = key.label !== undefined;
      if (named) {
        btn.textContent = key.label;
        btn.classList.add('key-named', 'key-' + key.k);
        if (key.k === 'shift' && keyboardShift !== 'off') btn.classList.add('on');
        if (key.k === 'shift' && keyboardShift === 'lock') btn.classList.add('locked');
        if (key.k === 'backspace') btn.setAttribute('aria-label', 'Backspace');
      } else {
        const upper = keyboardShift !== 'off' && /^[a-z]$/.test(key.k);
        btn.textContent = upper ? key.k.toUpperCase() : key.k;
      }
      rowEl.appendChild(btn);
    });
    keyboardRows.appendChild(rowEl);
  });
}

// At the bottom of the map card, whichever field it serves. When the field is
// in the admin dialog the dialog moves to the top, out of the keyboard's way.
// A field with a dropdown behind it (a <datalist>) and the keyboard take
// turns on top, decided by what was tapped last. The browser draws the
// dropdown above everything, so "keyboard on top" means the dropdown shut:
// tapping a key sets the field's list attribute aside, which closes the
// dropdown and keeps it closed while the keys are in use. Tapping the field
// gives the list back, and the same tap opens the dropdown over the keyboard
// as it always did. Putting the keyboard away gives the list back too.
function holdBackList(input) {
  if (input && input.hasAttribute('list')) {
    input.dataset.keyboardList = input.getAttribute('list');
    input.removeAttribute('list');
  }
}
function giveBackList(input) {
  if (input && input.dataset.keyboardList) {
    input.setAttribute('list', input.dataset.keyboardList);
    delete input.dataset.keyboardList;
  }
}

function showKeyboardFor(input) {
  if (keyboardTarget && keyboardTarget !== input) giveBackList(keyboardTarget);
  keyboardTarget = input;
  const inDialog = !!input.closest('#admin-overlay');
  // For a field in the admin dialog the keyboard is shorter, and the dialog
  // stays where it is unless the keys would cover it. Only then does it rise,
  // just far enough to sit above them, scrolling inside itself if it is too
  // tall for that room - and the field just tapped is scrolled into view.
  // (It used to jump to the top of the screen every time, even when the keys
  // were nowhere near it.)
  kioskKeyboard.classList.toggle('for-dialog', inDialog);
  kioskKeyboard.hidden = false;
  renderKeyboard();
  adminOverlay.classList.remove('keyboard-open');
  if (inDialog) {
    const keysTop = kioskKeyboard.getBoundingClientRect().top;
    adminOverlay.style.setProperty('--keyboard-room', (window.innerHeight - keysTop + 16) + 'px');
    const card = adminOverlay.querySelector('.admin-card');
    if (card.getBoundingClientRect().bottom > keysTop - 16) {
      adminOverlay.classList.add('keyboard-open');
    }
    input.scrollIntoView({ block: 'nearest' });
  }
}

function hideKeyboard() {
  giveBackList(keyboardTarget);
  kioskKeyboard.hidden = true;
  kioskKeyboard.classList.remove('for-dialog');
  adminOverlay.classList.remove('keyboard-open');
  adminOverlay.style.removeProperty('--keyboard-room');
  keyboardTarget = null;
  // Next time it opens it starts fresh, as a phone's does.
  keyboardLayer = 'letters';
  keyboardShift = 'off';
  renderKeyboard();
}

renderKeyboard();

// Keys must not take focus from the field, or the suggestion list closes under
// the finger - the same guard the suggestion list itself uses above. Done on
// pointerdown, which covers a finger and a mouse alike and stops the focus
// change without stopping the click that follows. (Cancelling touchstart, as
// this once did, cancels that click as well - on the touch screen itself the
// keys would never have registered.)
kioskKeyboard.addEventListener('pointerdown', e => {
  e.preventDefault();
  // The keyboard was tapped, so it goes on top: the field's dropdown, if it
  // has one and it is open, is shut by setting the list aside, and a blur and
  // refocus closes a popup that was already showing. Refocusing by script
  // does not reopen it - only a tap on the field does.
  const t = keyboardTarget;
  if (t && t.hasAttribute('list')) {
    holdBackList(t);
    t.blur();
    t.focus();
  }
});

// A tap on the keyboard is not a tap outside the search box.
kioskKeyboard.addEventListener('click', e => e.stopPropagation());

// Keys act on the finger lifting, not on click. A finger held on the glass is a
// long press to the browser, and a long press never becomes a click - a key
// held a moment typed nothing. Lifting on the key pressed types it however
// long it was held; sliding off before lifting cancels it, as on a phone.
// Backspace acts as it goes down and repeats while held.
const BACKSPACE_REPEAT_DELAY = 450;   // ms before a held backspace repeats
const BACKSPACE_REPEAT_EVERY = 70;    // ms between repeats
let pressedKey = null;
let backspaceTimer = null;

function stopBackspaceRepeat() {
  clearTimeout(backspaceTimer);
  clearInterval(backspaceTimer);
  backspaceTimer = null;
}

keyboardRows.addEventListener('pointerdown', e => {
  const btn = e.target.closest('.keyboard-key');
  if (!btn) return;
  pressedKey = btn;
  if (btn.dataset.key === 'backspace') {
    pressKey(btn);
    stopBackspaceRepeat();
    backspaceTimer = setTimeout(() => {
      backspaceTimer = setInterval(() => pressKey(btn), BACKSPACE_REPEAT_EVERY);
    }, BACKSPACE_REPEAT_DELAY);
  }
});

keyboardRows.addEventListener('pointerup', e => {
  const btn = pressedKey;
  pressedKey = null;
  stopBackspaceRepeat();
  if (!btn || btn.dataset.key === 'backspace') return;
  // Only if lifted on the key it went down on. Pointer capture is off, so
  // the target here is whatever is under the finger now.
  const under = document.elementFromPoint(e.clientX, e.clientY);
  if (under && under.closest('.keyboard-key') === btn) pressKey(btn);
});

['pointercancel', 'pointerleave'].forEach(type => keyboardRows.addEventListener(type, () => {
  pressedKey = null;
  stopBackspaceRepeat();
}));

function pressKey(btn) {
  // The field may have gone - a form reset, a panel closed - since it was tapped.
  if (!keyboardTarget || !keyboardTarget.isConnected || keyboardTarget.offsetParent === null) {
    stopBackspaceRepeat();
    hideKeyboard();
    return;
  }
  const key = btn.dataset.key;
  keyboardTarget.focus();

  if (key === 'shift') {
    // off -> once -> lock -> off
    keyboardShift = keyboardShift === 'off' ? 'once' : keyboardShift === 'once' ? 'lock' : 'off';
    renderKeyboard();
    return;
  }
  if (key === 'symbols' || key === 'letters') {
    keyboardLayer = key;
    keyboardShift = 'off';
    renderKeyboard();
    return;
  }
  if (key === 'backspace') { keyboardBackspace(); return; }
  if (key === 'enter') {
    // Enter is what a real keyboard would send - the search box picks its
    // result on it, the code fields confirm on it - and it is also the end of
    // using the keyboard for that field, so the keyboard goes.
    keyboardTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    hideKeyboard();
    return;
  }

  let text = key === 'space' ? ' ' : key;
  if (keyboardShift !== 'off' && /^[a-z]$/.test(text)) text = text.toUpperCase();
  keyboardType(text);
  if (keyboardShift === 'once') { keyboardShift = 'off'; renderKeyboard(); }
}

// Shown on a tap of any eligible field - a tap, not any focus, so a button that
// refocuses a field (the search bar's clear button, say) does not summon it.
// A tap anywhere else puts it away. Taps on the keyboard itself never reach
// here - it stops them above - so pressing a key is not a tap elsewhere, and a
// tap on the field being typed into keeps it, since that tap shows it again.
// The field was tapped, so its dropdown goes on top: the list is given back
// at pointerdown, ahead of the tap opening it, and it opens over the keyboard
// as it always did. A tap on a key hands the top back to the keyboard.
document.addEventListener('pointerdown', e => {
  const input = e.target.closest('input');
  if (keyboardEligible(input)) giveBackList(input);
  // A dropdown - a floor picker, the location picker - opens its own list on
  // the tap, and that list is drawn over everything, keyboard included. The
  // keyboard goes first, so the choices are what is on screen. Done at
  // pointerdown, ahead of the popup, the same as the datalist above.
  if (e.target.closest('select')) hideKeyboard();
}, true);

document.addEventListener('click', e => {
  let input = e.target.closest('input');
  // A tap on the search box around the text - its magnifier or padding - counts
  // as a tap on the field (the x inside it is a button of its own).
  const searchWrap = !input && !e.target.closest('button') && e.target.closest('.search-input-wrapper');
  if (searchWrap) {
    input = searchWrap.querySelector('input');
    if (input) input.focus();
  }
  if (keyboardEligible(input)) showKeyboardFor(input);
  else if (!kioskKeyboard.hidden) hideKeyboard();
});

// So is any button that submits what was typed, or abandons it: unlock, the
// confirm and cancel on each authorization step, the two cancel-changes
// buttons. Tapping one of those is being done with the keyboard. The buttons
// that lead on to the code field - Save changes, Add New Location - are not
// here: the next thing after them is more typing.
[
  'admin-unlock-btn',
  'add-confirm-btn', 'add-cancel-btn',
  'edit-confirm-btn', 'edit-cancel-btn',
  'move-confirm-btn', 'move-cancel-btn',
  'remove-confirm-btn', 'remove-cancel-btn',
  'edit-cancel-changes-btn', 'admin-cancel-float'
].forEach(id => {
  const btn = document.getElementById(id);
  if (btn) btn.addEventListener('click', hideKeyboard);
});

// Picking from a field's dropdown is the end of using the keyboard for it, so
// the keyboard goes. The pick reaches us as a change event on the field; the
// keyboard's own typing does not fire one, so this does not trip mid-word.
document.addEventListener('change', e => {
  const t = keyboardTarget;
  if (!t || e.target !== t) return;
  if (t.hasAttribute('list') || t.dataset.keyboardList) hideKeyboard();
});

// Choosing a result is the end of the search, so the keyboard goes with it.
const chooseSuggestionBase = chooseSuggestion;
chooseSuggestion = function () {
  chooseSuggestionBase.apply(this, arguments);
  hideKeyboard();
};

// Closing the admin panel takes its fields with it, and the keyboard too.
// If it closed while still unlocked, it stepped aside for a task, so the
// floating "Cancel changes" comes up to offer a way back.
const closeAdminPanelBase = closeAdminPanel;
closeAdminPanel = function () {
  closeAdminPanelBase.apply(this, arguments);
  hideKeyboard();
  adminCancelFloat.hidden = !sessionAdminCode;
};

// And it goes when the panel comes back, or locks.
const openAdminPanelBase = openAdminPanel;
openAdminPanel = function () {
  adminCancelFloat.hidden = true;
  openAdminPanelBase.apply(this, arguments);
};
const lockAdminBase = lockAdmin;
lockAdmin = function () {
  adminCancelFloat.hidden = true;
  lockAdminBase.apply(this, arguments);
};

// ==========================================
// KIOSK LOCK-DOWN
// ==========================================
// A long press on the touch screen opens the browser's own menu - Back, Save
// as, Print, Inspect - and every one of those leads out of the kiosk. Nothing
// in the app uses that menu, so it never opens.
document.addEventListener('contextmenu', e => e.preventDefault());

// ==========================================
// PANELS STEP ASIDE WHILE THE MAP MOVES - switched off
// ==========================================
// While a finger dragged or pinched the map, the mouse wheel turned, or the zoom
// buttons were pressed, both side panels used to slide out of the way and come
// back once the map had been still for a moment. Off since the expert review
// (PANELS_STEP_ASIDE): panels that move by themselves surprised first-time
// visitors and could not be tapped for a moment after; both panels now fold
// to a tab instead, by choice. The route view still clears them (routeFocus).
// Moves the app makes by itself (flying to a chosen place, framing a route)
// leave the panels where they are - the panel is showing what was chosen.
// The map behind does not change size (the panels float over it, style.css
// .panel), so nothing is laid out again: the panels move as pictures.
const PANELS_STEP_ASIDE = false;
const PANELS_BACK_MS = 700;
const kioskAppEl = document.querySelector('.kiosk-app');
const mapPointers = new Set();
let mapGestureUntil = 0;
let panelsBackTimer = 0;

function userMovingMap() {
  return mapPointers.size > 0 || Date.now() < mapGestureUntil;
}

function setPanelsAside(aside) {
  clearTimeout(panelsBackTimer);
  // Not while the on-screen keyboard is up: its field is in the left panel.
  if (aside && !kioskKeyboard.hidden) return;
  if (aside && !PANELS_STEP_ASIDE) return;
  kioskAppEl.classList.toggle('panels-aside', aside);
}

function panelsBackSoon() {
  clearTimeout(panelsBackTimer);
  if (!kioskAppEl.classList.contains('panels-aside')) return;
  panelsBackTimer = setTimeout(() => {
    // still a finger on the map, holding it mid-drag: wait for it to lift
    if (mapPointers.size > 0) { panelsBackSoon(); return; }
    kioskAppEl.classList.remove('panels-aside');
  }, PANELS_BACK_MS);
}

function panelsAsideForButton() {
  mapGestureUntil = Date.now() + 400;
  setPanelsAside(true);
}

const mapEl = map.getContainer();
mapEl.addEventListener('pointerdown', e => mapPointers.add(e.pointerId), true);
['pointerup', 'pointercancel'].forEach(type =>
  window.addEventListener(type, e => {
    if (!mapPointers.delete(e.pointerId)) return;
    // a drag that never moved the map, or one that has already settled
    if (mapPointers.size === 0) panelsBackSoon();
  }, true));
mapEl.addEventListener('wheel', () => { mapGestureUntil = Date.now() + 400; }, { capture: true, passive: true });

map.on('movestart zoomstart', () => { if (userMovingMap()) setPanelsAside(true); });
map.on('moveend zoomend', panelsBackSoon);

// ==========================================
// QUICK FIND, MAP KEY, ADMIN-ONLY COORDINATES
// ==========================================
// The start view's tiles: what visitors look for most, one tap each. A
// category shows all of its places, as if picked from a list; a single place
// is found on the map the way a search result is (out, red pin, in). Each
// tile wears the symbol its pins carry (MapMarks.ICONS), in the category's
// colour, so the tiles also teach what the pins mean.
const QUICK_FIND = [
  { label: 'Comfort Rooms',   category: 'comfort-rooms' },
  { label: 'Canteens & Food', category: 'food-commercial' },
  { label: 'Registrar',       place: 'registrar',             icon: 'admin-offices' },
  { label: 'Library',         place: 'library',               icon: 'libraries' },
  { label: 'Clinic',          place: 'medical-dental-clinic', icon: 'health-services' },
  { label: 'Parking',         category: 'parking-waiting',    icon: 'parking-waiting' }
];

function quickIcon(cat, colourCat) {
  const bg = (cat === 'entrance' && !colourCat) ? ENTRANCE_COLOR : getCategoryColor(colourCat || cat);
  return '<span class="quick-icon" style="background:' + bg + '">' +
         MapMarks.iconSvg(cat) + '</span>';
}

function buildQuickFind() {
  const grid = document.getElementById('quick-grid');
  if (!grid) return;
  grid.innerHTML = '';
  QUICK_FIND.forEach(q => {
    const icon = q.icon || q.category;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quick-tile';
    btn.innerHTML = quickIcon(icon) + '<span>' + escapeHtml(q.label) + '</span>';
    btn.addEventListener('click', () => {
      if (q.category) { selectCategory(q.category); return; }
      const loc = PLACES.find(p => p.id === q.place);
      if (!loc) return;
      searchInput.value = '';
      closeSuggestions();
      selectBuildingOf(loc);
      showLocationDetails(loc, undefined, true);
    });
    grid.appendChild(btn);
  });
}
buildQuickFind();

// The map key: what each pin symbol means. Folded to a button until tapped.
const MAP_KEY = [
  ['comfort-rooms', 'Comfort rooms'],
  ['food-commercial', 'Canteens & food'],
  ['health-services', 'Clinic & health'],
  ['admin-offices', 'Offices'],
  ['classrooms', 'Classrooms'],
  ['laboratories', 'Laboratories'],
  ['libraries', 'Libraries'],
  ['lodging', 'Dormitories & lodging'],
  ['parking-waiting', 'Parking'],
  ['waiting', 'Waiting areas', 'parking-waiting'],
  ['entrance', 'Building entrances']
];
const mapKeyBtn = document.getElementById('map-key-btn');
const mapKeyCard = document.getElementById('map-key-card');
document.getElementById('map-key-list').innerHTML =
  MAP_KEY.map(([icon, label, colourCat]) => '<li>' + quickIcon(icon, colourCat) + escapeHtml(label) + '</li>').join('') +
  '<li><span class="quick-icon key-dot"></span>Everything else, in its category\u2019s colour</li>';

function closeMapKey() {
  mapKeyCard.hidden = true;
  mapKeyBtn.setAttribute('aria-expanded', 'false');
}
mapKeyBtn.addEventListener('click', () => {
  const open = mapKeyCard.hidden;
  mapKeyCard.hidden = !open;
  mapKeyBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
});
// A tap on the map puts it away again.
map.on('click', closeMapKey);

// The coordinate readout under the map is an admin tool: shown only while the
// admin panel is unlocked (style.css .admin-on), never to visitors.
const showAdminToolsKeyBase = showAdminTools;
showAdminTools = function () {
  showAdminToolsKeyBase.apply(this, arguments);
  kioskAppEl.classList.add('admin-on');
};
const lockAdminKeyBase = lockAdmin;
lockAdmin = function () {
  lockAdminKeyBase.apply(this, arguments);
  kioskAppEl.classList.remove('admin-on');
};

// The right panel folds to a slim "Buildings" tab, giving the map its width;
// a tap on the tab's button brings it back. The idle reset unfolds it.
const panelFoldBtn = document.getElementById('panel-fold');
function foldBuildings(fold) {
  kioskAppEl.classList.toggle('right-folded', fold);
  panelFoldBtn.textContent = fold ? '‹' : '›';
  panelFoldBtn.setAttribute('aria-expanded', fold ? 'false' : 'true');
  panelFoldBtn.setAttribute('aria-label', fold ? 'Show the building list' : 'Hide the building list');
}
panelFoldBtn.addEventListener('click', () => foldBuildings(!kioskAppEl.classList.contains('right-folded')));

// The left panel folds the same way, to a slim "Search" tab. It opens again by
// itself when it has something to show - a place tapped on the map - and at
// the idle reset.
const panelFoldLeftBtn = document.getElementById('panel-fold-left');
function foldSearch(fold) {
  kioskAppEl.classList.toggle('left-folded', fold);
  panelFoldLeftBtn.textContent = fold ? '›' : '‹';
  panelFoldLeftBtn.setAttribute('aria-expanded', fold ? 'false' : 'true');
  panelFoldLeftBtn.setAttribute('aria-label', fold ? 'Show the search panel' : 'Hide the search panel');
  if (fold) { closeSuggestions(); searchInput.blur(); hideKeyboard(); }
}
panelFoldLeftBtn.addEventListener('click', () => foldSearch(!kioskAppEl.classList.contains('left-folded')));

// A folded tab is a thin target: a tap anywhere on it, not only on its round
// button, opens it.
document.querySelector('.panel-left').addEventListener('click', e => {
  if (kioskAppEl.classList.contains('left-folded') && !e.target.closest('.panel-fold')) foldSearch(false);
});
document.querySelector('.panel-right').addEventListener('click', e => {
  if (kioskAppEl.classList.contains('right-folded') && !e.target.closest('.panel-fold')) foldBuildings(false);
});

const showLocationDetailsFoldBase = showLocationDetails;
showLocationDetails = function () {
  if (kioskAppEl.classList.contains('left-folded')) foldSearch(false);
  return showLocationDetailsFoldBase.apply(this, arguments);
};

// ==========================================
// HELP FOR FIRST-TIME VISITORS (expert review)
// ==========================================
// Not a page to pass through - research on onboarding finds tutorials barely
// help and are mostly skipped (NN/g) - but help where it is needed:
//   - examples of what can be typed, to tap, on the start view;
//   - "Ask for Directions" pulses once the first time a place is opened;
//   - "Show me how" (start view) and the ? on the map: three steps over the
//     real screen, each part lit while the rest is dimmed, Skip any time.

// ---- search examples ----
const SEARCH_TIPS = ['CR', 'Registrar', 'EB 101'];
(function buildSearchTips() {
  const box = document.getElementById('search-tips');
  if (!box) return;
  SEARCH_TIPS.forEach(tip => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tip-chip';
    chip.textContent = tip;
    chip.addEventListener('click', () => {
      // after this tap's own "click elsewhere closes the list" has run
      setTimeout(() => {
        searchInput.value = tip;
        searchInput.dispatchEvent(new Event('input'));
        if (typeof KioskLog !== 'undefined') KioskLog.event('ui', { what: 'search-tip', tip: tip });
      }, 0);
    });
    box.appendChild(chip);
  });
})();

// ---- one pulse on "Ask for Directions", once per visitor ----
let directionsHinted = false;
function resetOneTimeHints() { directionsHinted = false; }
const showLocationDetailsHintBase = showLocationDetails;
showLocationDetails = function () {
  const out = showLocationDetailsHintBase.apply(this, arguments);
  if (!directionsHinted) {
    directionsHinted = true;
    getDirectionsBtn.classList.remove('hint-pulse');
    void getDirectionsBtn.offsetWidth;            // restart the animation
    getDirectionsBtn.classList.add('hint-pulse');
  }
  return out;
};
getDirectionsBtn.addEventListener('animationend', () => getDirectionsBtn.classList.remove('hint-pulse'));

// ---- "Show me how" ----
const GUIDE_STEPS = [
  { title: 'Search for a place',
    text: 'Type a room, an office or a code - "Registrar", "EB 101", or just "CR". Tap a result to see it on the map.',
    target: () => document.querySelector('.search-input-wrapper') },
  { title: 'Or pick a building',
    text: 'Every building is listed here. Tap one to see its rooms on the left, floor by floor.',
    target: () => document.querySelector('.panel-right') },
  { title: 'Get directions from here',
    text: 'This dot is you, at this kiosk. Open any place and tap "Ask for Directions" for the walking route - then take it on your phone with the QR code.',
    target: () => { const l = document.querySelector('.kiosk-label'); return l && l.closest('.leaflet-marker-icon'); },
    before: () => {
      // the "you are here" dot has to be on screen, between the panels
      const el = GUIDE_STEPS[2].target();
      const r = el && el.getBoundingClientRect();
      const ins = mapInsets();
      if (!r || r.left < ins.left || r.right > window.innerWidth - ins.right || r.top < 80 || r.bottom > window.innerHeight - 40) {
        autoCenterCampus(false);
      }
    } }
];
const guideOverlay = document.getElementById('guide-overlay');
const guideHole = document.getElementById('guide-hole');
const guideCard = document.getElementById('guide-card');
let guideStep = -1;

function openGuide(from) {
  closeSuggestions();
  searchInput.blur();
  hideKeyboard();
  if (typeof closeMapKey === 'function') closeMapKey();
  if (kioskAppEl.classList.contains('left-folded')) foldSearch(false);
  if (kioskAppEl.classList.contains('right-folded')) foldBuildings(false);
  if (typeof KioskLog !== 'undefined') KioskLog.event('ui', { what: 'guide-open', from: from });
  guideOverlay.hidden = false;
  showGuideStep(0);
}

function closeGuide(how) {
  if (guideOverlay.hidden) return;
  if (how && typeof KioskLog !== 'undefined') KioskLog.event('ui', { what: 'guide-' + how, step: guideStep + 1 });
  guideOverlay.hidden = true;
  guideStep = -1;
}

function showGuideStep(i) {
  guideStep = i;
  const step = GUIDE_STEPS[i];
  if (step.before) step.before();
  document.getElementById('guide-count').textContent = (i + 1) + ' of ' + GUIDE_STEPS.length;
  document.getElementById('guide-title').textContent = step.title;
  document.getElementById('guide-text').textContent = step.text;
  document.getElementById('guide-next').textContent = i === GUIDE_STEPS.length - 1 ? 'Done' : 'Next';
  // measured on the next frame, after any map move above has been laid out
  requestAnimationFrame(() => placeGuide(step.target()));
}

function placeGuide(el) {
  const pad = 10, gap = 18, W = window.innerWidth, H = window.innerHeight;
  const r = el && el.getBoundingClientRect();
  if (!r || !r.width) {
    guideHole.hidden = true;
    guideCard.style.left = (W - guideCard.offsetWidth) / 2 + 'px';
    guideCard.style.top = (H - guideCard.offsetHeight) / 2 + 'px';
    return;
  }
  guideHole.hidden = false;
  // a small target (the you-are-here dot) still gets a hole a finger can see
  const MIN = 90;
  const w = Math.max(r.width + 2 * pad, MIN), h = Math.max(r.height + 2 * pad, MIN);
  const hole = { left: r.left + r.width / 2 - w / 2, top: r.top + r.height / 2 - h / 2, width: w, height: h };
  Object.assign(guideHole.style, {
    left: hole.left + 'px', top: hole.top + 'px', width: hole.width + 'px', height: hole.height + 'px'
  });
  guideHole.classList.remove('lit');
  void guideHole.offsetWidth;
  guideHole.classList.add('lit');
  // the card beside the lit part, on the side with more room
  const cw = guideCard.offsetWidth, ch = guideCard.offsetHeight;
  let left = (hole.left + hole.width / 2 < W / 2) ? hole.left + hole.width + gap : hole.left - gap - cw;
  left = Math.max(16, Math.min(W - cw - 16, left));
  let top = Math.max(16, Math.min(H - ch - 16, hole.top + Math.min(hole.height, 200) / 2 - 40));
  guideCard.style.left = left + 'px';
  guideCard.style.top = top + 'px';
}

document.getElementById('guide-next').addEventListener('click', () => {
  if (guideStep >= GUIDE_STEPS.length - 1) closeGuide('done');
  else showGuideStep(guideStep + 1);
});
document.getElementById('guide-skip').addEventListener('click', () => closeGuide('skip'));
document.getElementById('guide-open-btn').addEventListener('click', () => openGuide('start'));
document.getElementById('help-btn').addEventListener('click', () => openGuide('map'));
