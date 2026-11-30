/* Go Easy client — passenger + driver */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = (n) => '₹' + Math.round(Number(n || 0)).toLocaleString('en-IN');
const DEFAULT_CENTER = [12.9716, 77.5946]; // Bengaluru
const ROOT = $('#root');
// Whenever a screen is replaced, move the (single) map element to safe storage first so it is never destroyed.
{
  const d = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  Object.defineProperty(ROOT, 'innerHTML', { get() { return d.get.call(this); }, set(v) { const m = document.getElementById('map'); if (m && this.contains(m)) document.getElementById('mapHolder').appendChild(m); d.set.call(this, v); } });
}

// ?demo=passenger|driver -> auto sign-in with a demo account (kept in memory so two iframes never share a session)
const DEMO = new URLSearchParams(location.search).get('demo');
const LS = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }, del: (k) => { try { localStorage.removeItem(k); } catch {} } };
const store = DEMO ? { m: null, get() { return this.m; }, set(v) { this.m = v; }, del() { this.m = null; } } : { get: () => LS.get('ge_token'), set: (v) => LS.set('ge_token', v), del: () => LS.del('ge_token') };
if (LS.get('ge_rm')) document.documentElement.setAttribute('data-rm', '');
let token = store.get(), me = null, VEH = {}, socket = null, ride = null;
let map = null, L_ = { route: null, markers: {}, drivers: {} };

function toast(m) { const d = document.createElement('div'); d.textContent = m; $('#toast').appendChild(d); setTimeout(() => d.remove(), 3800); }
async function api(path, method = 'GET', body) {
  const r = await fetch('/api' + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (r.status === 401 && token) { store.del(); location.reload(); } throw new Error(j.error || 'Something went wrong'); }
  return j;
}
const haversine = (a, b) => { const R = 6371, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r; const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
const etaMin = (a, b) => Math.max(1, Math.round((haversine(a, b) * 1.3 / 25) * 60));
const mapsLink = (dest, origin, waypoints) => 'https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=' + dest.lat + ',' + dest.lng + (origin ? '&origin=' + origin.lat + ',' + origin.lng : '') + (waypoints && waypoints.length ? '&waypoints=' + waypoints.map((w) => w.lat + ',' + w.lng).join('%7C') : '');
const reverse = async (lat, lng) => { try { const j = await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`)).json(); return (j.display_name || '').split(',').slice(0, 3).join(',') || `${lat.toFixed(4)}, ${lng.toFixed(4)}`; } catch { return `${lat.toFixed(4)}, ${lng.toFixed(4)}`; } };
// India-only search, biased toward the user's own city and sorted nearest-first
// Type-ahead place search (Photon/OpenStreetMap, built for autocomplete), India only, ranked around `ref`
// (the pickup point, or the user's own location) like Google Maps / Uber.
const dedupe = (a) => a.filter((x, i) => x && a.indexOf(x) === i);
// City name of a point (cached), so searches can also be tried as "<place> <city>".
const cityCache = {};
async function cityFor(ref) {
  if (!ref) return '';
  if (ref.city) return ref.city;
  const k = ref.lat.toFixed(1) + ',' + ref.lng.toFixed(1);
  if (cityCache[k] === undefined) {
    cityCache[k] = '';
    try { const j = await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=10&addressdetails=1&lat=${ref.lat}&lon=${ref.lng}`)).json(); const a = j.address || {}; cityCache[k] = a.city || a.town || a.state_district || a.county || ''; } catch {}
  }
  return cityCache[k];
}
const toPlace = (p, lat, lng) => {
  const street = p.street ? (p.housenumber ? p.housenumber + ' ' : '') + p.street : null;
  const head = p.name || street || p.district || p.city;
  const parts = dedupe([head, p.name && street ? street : null, p.district || p.locality, p.city || p.county, p.state]);
  return { label: parts.slice(0, 3).join(', '), full: dedupe([...parts, p.postcode]).join(', '), lat, lng };
};
async function geocode(q, ref) {
  ref = ref || (typeof P !== 'undefined' && (P.stops[0].lat != null ? P.stops[0] : P.cur)) || { lat: DEFAULT_CENTER[0], lng: DEFAULT_CENTER[1] };
  const city = await cityFor(ref), bias = ref ? `&lat=${ref.lat}&lon=${ref.lng}&location_bias_scale=0.5` : '';
  const photon = async (qq) => { try { const j = await (await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(qq)}&limit=15&lang=en&bbox=68,6,98,36${bias}`, { signal: AbortSignal.timeout(4500) })).json(); return (j.features || []).filter((f) => !f.properties.countrycode || f.properties.countrycode === 'IN').map((f) => toPlace(f.properties, f.geometry.coordinates[1], f.geometry.coordinates[0])); } catch { return []; } };
  const nominatim = async (qq) => { try { const vb = ref ? `&viewbox=${ref.lng - 0.5},${ref.lat + 0.5},${ref.lng + 0.5},${ref.lat - 0.5}` : ''; const j = await (await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=10&countrycodes=in&addressdetails=1' + vb + '&q=' + encodeURIComponent(qq), { signal: AbortSignal.timeout(9000) })).json(); return j.map((x) => ({ label: x.display_name.split(',').slice(0, 3).join(','), full: x.display_name, lat: +x.lat, lng: +x.lon })); } catch { return []; } };
  const withCity = city && !q.toLowerCase().includes(city.toLowerCase()) ? q + ' ' + city : null;
  // Try the text as typed AND "<text> <city>" so local places in the user's city come first, like Uber/Rapido.
  let out = (await Promise.all([photon(q), withCity ? photon(withCity) : []])).flat();
  if (out.length < 4) out = out.concat(await nominatim(withCity || q)); // sparse results: also ask Nominatim
  if (out.length < 2) { const w = q.trim().split(/\s+/); if (w.length > 1) out = out.concat(await photon(w.slice(0, -1).join(' ') + (city ? ' ' + city : ''))); } // loosen: drop the last word
  if (ref) { out.forEach((o) => { o.km = haversine(ref, o); }); out.sort((a, b) => a.km - b.km); }
  const seen = new Set();
  return out.filter((o) => { const k = o.label + o.lat.toFixed(3); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
}
// Live location: ask the phone/browser GPS, then use that spot for the chosen field.
async function useLive(i) {
  toast('📍 Detecting your live location…');
  const c = await new Promise((res) => (navigator.geolocation ? navigator.geolocation.getCurrentPosition((x) => res(x.coords), () => res(null), { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }) : res(null)));
  if (!c) return locationHelp();
  const pt = { lat: c.latitude, lng: c.longitude, label: await reverse(c.latitude, c.longitude) };
  P.cur = { ...pt }; P.stops[i] = { ...pt }; passengerWhere();
}
// Explains the real reason location failed and how to fix it (never silently swaps in a fake location).
async function locationHelp() {
  let state = ''; try { state = (await navigator.permissions.query({ name: 'geolocation' })).state; } catch {}
  const why = !navigator.geolocation ? 'This browser does not support location.'
    : state === 'denied' ? 'Location is blocked for this site in your browser.'
    : 'Your device could not find its location (is GPS / Location turned on?).';
  overlay(`<h2>📍 Can't read your location</h2><p>${why}</p>
    ${state === 'denied' ? `<p class="small"><b>To fix:</b> tap the 🔒 / ⓘ icon next to the address bar → <b>Site settings</b> → set <b>Location</b> to <b>Allow</b>, then reload this page. On a phone also make sure Location is on in the phone's settings.</p>` : `<p class="small">Turn on Location in your device settings and try again.</p>`}
    ${inIframe ? '<p class="small muted">Tip: if you opened this inside another page or app preview, open the link directly in Chrome/Safari.</p>' : ''}
    <p class="small muted">You can always use <b>Choose on map</b> to mark your exact spot instead.</p><button class="btn" onclick="closeOverlay()">OK</button>`);
}
const inIframe = window.self !== window.top;
// Drop-a-pin: lets the user mark any spot (their own building/house) exactly, even when no map database lists it.
function pickOnMap(i) {
  const ref = P.stops[i].lat != null ? P.stops[i] : i === 0 ? P.cur : (P.stops[0].lat != null ? P.stops[0] : P.cur);
  const c = ref ? [ref.lat, ref.lng] : DEFAULT_CENTER;
  ROOT.innerHTML = `<div class="top"><div class="row"><button id="bk" style="background:none;border:0;color:#fff;font-size:22px;padding:0">←</button><div class="logo" style="font-size:18px">Choose on map</div><span></span></div></div>
    <div class="mapbox" id="mb" style="height:58vh"><div class="mappin">📍</div></div>
    <div class="sheet"><p class="small muted" style="margin:0 0 4px">Move the map so the pin is exactly on your ${i === 0 ? 'pickup' : 'drop'} spot, then name it.</p>
    <input id="pl" placeholder="Name this place (e.g. LV Twins Apartments)"><button class="btn light" id="jm">📍 Jump to my live location</button><button class="btn" id="cf">Confirm location</button></div>`;
  placeMap($('#mb')); clearMap(); map.setView(c, 17);
  let t; const upd = async () => { const p = map.getCenter(); const lb = await reverse(p.lat, p.lng); if (!$('#pl').dataset.edited) $('#pl').value = lb; };
  const h = () => { clearTimeout(t); t = setTimeout(upd, 500); };
  $('#pl').oninput = () => { $('#pl').dataset.edited = '1'; };
  map.on('moveend', h); h();
  $('#bk').onclick = () => { map.off('moveend', h); passengerWhere(); };
  $('#jm').onclick = () => { toast('📍 Detecting your live location…'); (navigator.geolocation || { getCurrentPosition: (a, b) => b() }).getCurrentPosition((x) => { map.setView([x.coords.latitude, x.coords.longitude], 18); }, () => locationHelp(), { enableHighAccuracy: true, timeout: 12000 }); };
  $('#cf').onclick = () => { map.off('moveend', h); const p = map.getCenter(); P.stops[i] = { label: ($('#pl').value || 'Selected location').trim(), lat: p.lat, lng: p.lng }; passengerWhere(); };
}

/* ---------- map (single instance moved between screens) ---------- */
function ensureMap() {
  if (map) return;
  map = L.map('map', { zoomControl: false }).setView(DEFAULT_CENTER, 13);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
}
function placeMap(container) {
  ensureMap(); container.appendChild($('#map')); setTimeout(() => map.invalidateSize(), 50);
}
function parkMap() { if (map) { $('#mapHolder').appendChild($('#map')); } }
const dot = (c) => L.divIcon({ html: `<div class="pin" style="background:${c}"></div>`, className: '', iconSize: [18, 18], iconAnchor: [9, 14] });
const emoji = (e) => L.divIcon({ html: `<div class="car-icon">${e}</div>`, className: 'veh', iconSize: [40, 40], iconAnchor: [20, 20] }); // .veh glides between GPS fixes
function mark(key, pt, icn) { if (L_.markers[key]) L_.markers[key].setLatLng([pt.lat, pt.lng]); else L_.markers[key] = L.marker([pt.lat, pt.lng], { icon: icn }).addTo(map); }
function unmark(key) { if (L_.markers[key]) { map.removeLayer(L_.markers[key]); delete L_.markers[key]; } }
function clearMap() { ['pickup', 'drop', 'driver', 'me'].forEach(unmark); Object.keys(L_.markers).filter((k) => k.startsWith('stop')).forEach(unmark); if (L_.route) { map.removeLayer(L_.route); L_.route = null; } if (L_.casing) { map.removeLayer(L_.casing); L_.casing = null; } if (L_.heat) { map.removeLayer(L_.heat); L_.heat = null; } }
function drawRoute(geo, fit = true) { ensureMap(); if (L_.route) map.removeLayer(L_.route); if (L_.casing) map.removeLayer(L_.casing); L_.casing = L.polyline(geo, { color: '#17122E', weight: 11, opacity: .9, lineCap: 'round' }).addTo(map); L_.route = L.polyline(geo, { color: '#FF4D9D', weight: 5, opacity: 1, className: 'route-line' }).addTo(map); if (fit) map.fitBounds(L_.route.getBounds(), { padding: [40, 40] }); }
function drawStops(stops) {
  stops.forEach((s, i) => mark(i === 0 ? 'pickup' : i === stops.length - 1 ? 'drop' : 'stop' + i, s, dot(i === 0 ? '#C6FF3D' : i === stops.length - 1 ? '#FF4D9D' : '#FFD23F')));
}

/* ---------- overlay ---------- */
function overlay(html) { const o = $('#overlay'); o.innerHTML = `<div class="box">${html}</div>`; o.hidden = false; }
function closeOverlay() { $('#overlay').hidden = true; $('#overlay').innerHTML = ''; }

/* ================= AUTH ================= */
function authScreen(mode = 'login', role = 'passenger') {
  parkMap();
  const reg = mode === 'reg';
  ROOT.innerHTML = `<div class="auth"><div class="logo">🚖 Go Easy</div><p class="muted" style="text-align:center">Login to book rides and manage trips</p>
    <div class="seg"><button class="${!reg ? 'on' : ''}" id="tl">Login</button><button class="${reg ? 'on' : ''}" id="tr">Sign up</button></div>
    <form id="af">
      ${reg ? `<div class="seg"><button type="button" data-r="passenger" class="${role === 'passenger' ? 'on' : ''}">Passenger</button><button type="button" data-r="driver" class="${role === 'driver' ? 'on' : ''}">Driver</button></div>
        <input id="n" placeholder="Full name" required><input id="ph" placeholder="10-digit mobile number" inputmode="numeric" maxlength="10" pattern="[6-9][0-9]{9}" title="Enter a valid 10-digit Indian mobile number" required>` : ''}
      <input id="em" type="email" placeholder="Email" required><input id="pw" type="password" placeholder="Password (6+ characters)" required>
      ${reg && role === 'driver' ? `<select id="vt">${Object.entries({ bike: 'Bike', scooty: 'Scooty', auto: 'Auto', auto_women: 'Auto for Women', car_nonac: 'Car Non-AC', car_ac: 'Car AC', cab_xl: 'Cab XL' }).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
        <input id="vm" placeholder="Vehicle model"><input id="vp" placeholder="Vehicle number plate"><label class="small muted">Vehicle picture</label><input id="vf" type="file" accept="image/*">` : ''}
      <div class="err" id="ae"></div><button class="btn">${reg ? 'Create account' : 'Login'}</button></form>
      ${DEMO ? '' : '<button class="btn light" id="bw" type="button">← Back</button>'}</div>`;
  if (!DEMO) $('#bw').onclick = welcomeScreen;
  $('#tl').onclick = () => authScreen('login'); $('#tr').onclick = () => authScreen('reg', role);
  ROOT.querySelectorAll('[data-r]').forEach((b) => b.onclick = () => authScreen('reg', b.dataset.r));
  $('#af').onsubmit = async (e) => {
    e.preventDefault(); $('#ae').textContent = '';
    try {
      const body = { email: $('#em').value, password: $('#pw').value };
      if (reg) {
        Object.assign(body, { name: $('#n').value, phone: $('#ph').value, role });
        if (role === 'driver') body.vehicle = { type: $('#vt').value, model: $('#vm').value, plate: $('#vp').value, photo: $('#vf').files[0] ? await shrink($('#vf').files[0]) : null };
      }
      const r = await api(reg ? '/register' : '/login', 'POST', body);
      token = r.token; store.set(token); boot();
    } catch (er) { $('#ae').textContent = er.message; }
  };
}
function shrink(file) {
  return new Promise((res) => {
    const img = new Image(), fr = new FileReader();
    fr.onload = () => { img.onload = () => { const s = Math.min(1, 360 / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = img.width * s; c.height = img.height * s; c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); res(c.toDataURL('image/jpeg', 0.72)); }; img.onerror = () => res(null); img.src = fr.result; };
    fr.readAsDataURL(file);
  });
}

/* ================= BOOT ================= */
async function boot() {
  if (DEMO && !token) { try { const r = await api('/demo', 'POST', { role: DEMO, driver: new URLSearchParams(location.search).get('driver'), passenger: new URLSearchParams(location.search).get('passenger') }); token = r.token; store.set(token); } catch (e) { toast(e.message); } }
  if (!token) return DEMO ? authScreen() : LS.get('ge_onb') ? welcomeScreen() : onboarding(); // first-time visitors get the 3-card intro; booking needs a real account
  try { const r = await api('/me'); me = r.user; VEH = r.vehicles; } catch { return authScreen(); }
  socket = io({ auth: { token } });
  socket.on('connect_error', () => toast('Connection issue — retrying…'));
  socket.on('ride:update', onRideUpdate);
  if (me.role === 'passenger') {
    socket.on('driver:location', (d) => { if (ride && d.rideId === ride.id) { ride.driver = { ...(ride.driver || {}), lat: d.lat, lng: d.lng }; observeSpeed(d, ride.id + ride.status); mark('driver', d, emoji(VEH[ride.driver.vehicle.type].icon)); updatePassengerEta(); } });
    socket.on('drivers:nearby', showNearby);
    socket.on('safety:alert', showSafetyAlert);
    const a = await api('/rides/active'); ride = a.ride;
    ride ? passengerRide() : passengerHome();
  } else {
    socket.on('ride:offer', (o) => { D.offers = D.offers.filter((x) => x.id !== o.id).concat(o); showOffer(); });
    socket.on('ride:offer_closed', (id) => { D.offers = D.offers.filter((x) => x.id !== id); showOffer(); });
    socket.on('driver:location', (d) => { // autopilot rides: the server drives, this screen just follows along
      if (!ride || !ride.bot || d.rideId !== ride.id) return;
      D.pos = { lat: d.lat, lng: d.lng, heading: d.heading, speed: d.speed }; observeSpeed(D.pos, ride.id + ride.status); applyLive(ride, D.pos);
      if (map) mark('me', D.pos, emoji(VEH[me.vehicle.type].icon));
    });
    socket.on('driver:relocate', (p) => { D.pos = { lat: p.lat, lng: p.lng, heading: 0 }; if (map && L_.markers.me && !ride) { mark('me', D.pos, emoji(VEH[me.vehicle.type].icon)); map.setView([p.lat, p.lng], 14); } });
    if (me.pos) D.pos = { lat: me.pos.lat, lng: me.pos.lng, heading: 0 };
    try { D.offers = (await api('/driver/offers')).offers; } catch {}
    const a = await api('/rides/active'); ride = a.ride;
    ride ? driverTrip() : driverHome();
  }
}
function onRideUpdate(r) {
  const prev = ride;
  if (me.role === 'passenger' && r.passengerId !== me.id) return;
  if (['cancelled', 'no_drivers', 'completed'].includes(r.status)) {
    stopSim(); ride = null; clearMap();
    if (P.hub) { P.hub.destroy(); P.hub = null; } P.hubPhase = ''; GE.vibe('off');
    if (me.role === 'passenger') {
      if (r.status === 'completed') return passengerReview(r);
      toast(r.status === 'no_drivers' ? 'No drivers available nearby right now' : 'Ride cancelled');
      return r.status === 'no_drivers' ? noDrivers() : passengerHome();
    }
    toast(r.status === 'completed' ? '✅ Ride completed' : 'Ride cancelled'); closeOverlay(); D.offers = []; return driverHome();
  }
  ride = r;
  if (me.role === 'passenger' && r.safety && r.safety.contactsNotified && !(prev && prev.safety && prev.safety.contactsNotified)) {
    if ($('#overlay').dataset.safety) { closeOverlay(); delete $('#overlay').dataset.safety; }
    const ce = r.safety.events.filter((x) => x.type === 'contacts').pop(); if (ce) toast('🛡️ ' + ce.msg);
  }
  if (prev && prev.status !== r.status && me.role === 'passenger') toast({ matched: '🎉 Driver found!', arriving: 'Driver is on the way', arrived: 'Your driver has arrived — share the OTP', in_trip: 'Trip started', payment: 'Trip ended — time to pay' }[r.status] || '');
  me.role === 'passenger' ? passengerRide() : driverTrip();
}
const logout = () => { store.del(); location.reload(); };
// Logged-out home: looks like the passenger app, but booking asks the person to log in with a real profile.
function onboarding() {
  parkMap();
  const C = [['🛺', 'Faster. Cheaper. Zero rage.', 'Book in two taps. Your fare is shown upfront, with no surprise fees.'], ['🎮', 'Waiting is now a game.', 'Play quick games while your driver arrives. Earn XP, streaks and ride perks.'], ['🛡️', 'Safety is one tap away.', 'Share your trip, hit SOS, and let our AI guardian watch your route.']];
  ROOT.innerHTML = `<div class="onb"><div class="cards" id="oc">${C.map(([a, t, p]) => `<div class="oc"><div class="art">${a}</div><h1>${t}</h1><p>${p}</p></div>`).join('')}</div><div class="dots" id="od">${C.map((_, i) => `<i class="${i ? '' : 'on'}"></i>`).join('')}</div><div class="acts"><button class="btn" id="on">Next</button><button class="btn light" id="os">Skip</button></div></div>`;
  const oc = $('#oc'), done = () => { LS.set('ge_onb', '1'); welcomeScreen(); }; let idx = 0;
  oc.onscroll = () => { idx = Math.round(oc.scrollLeft / oc.clientWidth); ROOT.querySelectorAll('#od i').forEach((d, i) => d.classList.toggle('on', i === idx)); $('#on').textContent = idx === C.length - 1 ? "Let's go" : 'Next'; };
  $('#on').onclick = () => { if (idx >= C.length - 1) return done(); oc.scrollTo({ left: oc.clientWidth * (idx + 1), behavior: GE.reduced() ? 'auto' : 'smooth' }); };
  $('#os').onclick = done;
}
function welcomeScreen() {
  parkMap();
  ROOT.innerHTML = `<div class="top"><div class="logo">🚖 Go Easy</div><h1 class="greet">Where to, legend?</h1><span class="promise">Faster. Cheaper. Zero rage.</span></div>
    <div class="content"><div class="where" id="wh">🔍 Where to?</div>
    <p class="muted" style="margin:18px 0 6px">Log in to book. We use your name and mobile number so your driver knows who they're picking up.</p>
    <button class="btn" id="li">Log in to book a ride</button><button class="btn light" id="su">Create a free account</button></div>`;
  $('#wh').onclick = $('#li').onclick = () => authScreen('login');
  $('#su').onclick = () => authScreen('reg', 'passenger');
}
const navBar = (items, cur) => `<div class="nav">${items.map(([k, i, l]) => `<button data-n="${k}" class="${cur === k ? 'on' : ''}"><span>${i}</span>${l}</button>`).join('')}</div>`;

/* ================= PASSENGER ================= */
const P = { stops: [{ label: '', lat: null, lng: null }, { label: '', lat: null, lng: null }], quote: null, vtype: 'auto', payment: 'cash', cur: null, active: 1, recents: [] };
const pNav = (cur) => navBar([['home', '🏠', 'Home'], ['act', '📋', 'Rides'], ['card', '🃏', 'Rewards'], ['set', '⚙️', 'Settings']], cur);
function bindPNav() { ROOT.querySelectorAll('[data-n]').forEach((b) => b.onclick = () => ({ home: passengerHome, act: passengerActivities, card: passengerProfile, set: passengerSettings }[b.dataset.n]())); }
let nearby = {}, lastNearby = [];
function showNearby(list) {
  lastNearby = list || [];
  const ref = P.cur || me.home; // live ETA on the ride-type tiles: nearest online driver of each type
  if (ref && $('.rtc')) { const best = {}; lastNearby.forEach((d) => { const km = haversine(ref, d), t = d.type === 'car_ac' ? 'car_nonac' : d.type; if (!(t in best) || km < best[t]) best[t] = km; }); ['bike', 'auto', 'car_nonac', 'auto_women'].forEach((k) => { const e = $('#e_' + k); if (e) e.textContent = k in best ? Math.max(1, Math.round(best[k] * 1.3 / 20 * 60)) + ' min away' : 'tap to ride'; }); }
  if (!map || ride) { Object.values(nearby).forEach((m) => map && map.removeLayer(m)); nearby = {}; return; }
  const seen = new Set();
  list.forEach((d) => { seen.add(d.id); if (nearby[d.id]) nearby[d.id].setLatLng([d.lat, d.lng]); else nearby[d.id] = L.marker([d.lat, d.lng], { icon: emoji(VEH[d.type]?.icon || '🚗') }).addTo(map); });
  Object.keys(nearby).forEach((k) => { if (!seen.has(k)) { map.removeLayer(nearby[k]); delete nearby[k]; } });
}
async function locate() {
  if (DEMO) return DEMO === 'driver' ? { lat: 12.9765, lng: 77.6075, label: 'MG Road, Bengaluru' } : { ...(me.home || { lat: 12.9756, lng: 77.6066, label: 'MG Road, Bengaluru' }) };
  return new Promise((res) => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(async (p) => res({ lat: p.coords.latitude, lng: p.coords.longitude, label: await reverse(p.coords.latitude, p.coords.longitude) }), () => res(null), { timeout: 7000 });
  });
}
async function passengerHome() {
  parkMap();
  try { P.recents = (await api('/places')).places; } catch {}
  let sched = []; try { sched = (await api('/rides/scheduled')).rides; } catch {}
  const hr = new Date().getHours(), hello = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening', first = esc((me.name || '').split(' ')[0]);
  ROOT.innerHTML = `<div class="top"><div class="row"><div class="logo">🚖 Go Easy</div><span class="chip-user">${me.avatar || '👤'} ${esc(me.name)}</span></div><h1 class="greet">${hello}, ${first}</h1><div class="sub">📍 <span id="loc">${esc(P.cur ? P.cur.label : 'Locating you…')}</span></div></div>
    <div class="content"><div class="where" id="wh">🔍 Where to?</div>
    <div class="rtc">${[['bike', '🏍️', 'Bike'], ['auto', '🛺', 'Auto'], ['car_nonac', '🚗', 'Cab'], ['auto_women', '👩', 'Women']].map(([k, i, l]) => `<button data-q="${k}"><span>${i}</span>${l}<small id="e_${k}">nearby…</small></button>`).join('')}</div>
    <div class="mapcap" id="mc"></div>
    <div class="aicard" id="ai"><span class="aiic">✨</span><div><b>Ask Go Easy AI</b><div class="small">Say or type where you want to go: English, हिन्दी, ಕನ್ನಡ</div></div><span class="aimic">🎤</span></div>
    ${sched.length ? `<h3 class="sect">📅 Scheduled rides</h3>${sched.map((s) => `<div class="card"><div class="row"><div><b>${esc(fmtAt(s.scheduledAt))}</b><div class="small muted">${esc(s.stops[0].label.split(',')[0])} → ${esc(s.stops[s.stops.length - 1].label.split(',')[0])}</div><div class="small muted">${(VEH[s.vehicleType] || {}).icon || ''} ${esc((VEH[s.vehicleType] || {}).label || s.vehicleType)} · about ${inr(s.fare)} · driver is assigned about 5 min before</div></div><button class="schx" data-id="${s.id}" style="width:auto">Cancel</button></div></div>`).join('')}` : ''}
    <h3 class="sect">${P.recents.length ? 'Recent & saved places' : 'No saved places yet'}</h3>
    ${P.recents.map((p, i) => `<div class="place" data-i="${i}"><div class="pi">🕘</div><div><b>${esc(p.label.split(',')[0])}</b><div class="small muted">${esc(p.label)}</div></div></div>`).join('')}
    <p class="small muted" style="margin-top:14px">Your trips will appear here after you ride.</p></div>${pNav('home')}`;
  bindPNav();
  $('#wh').onclick = () => passengerWhere();
  $('#ai').onclick = () => openAssistant();
  ROOT.querySelectorAll('.rtc button').forEach((b) => b.onclick = () => { P.vtype = b.dataset.q; passengerWhere(); });
  placeMap($('#mc')); clearMap(); { const c = P.cur || me.home || { lat: DEFAULT_CENTER[0], lng: DEFAULT_CENTER[1] }; map.setView([c.lat, c.lng], 14); if (P.cur) mark('me', P.cur, L.divIcon({ html: '<div class="pin" style="background:#3DD6FF"></div>', className: '', iconSize: [18, 18], iconAnchor: [9, 14] })); showNearby(lastNearby); if (c.lat != null) api('/nearby', 'POST', { lat: c.lat, lng: c.lng }).catch(() => {}); }
  ROOT.querySelectorAll('.schx').forEach((b) => b.onclick = async () => { try { await api('/rides/' + b.dataset.id + '/cancel', 'POST'); toast('Scheduled ride cancelled'); } catch (e) { toast(e.message); } passengerHome(); });
  ROOT.querySelectorAll('.place').forEach((el) => el.onclick = () => { const p = P.recents[+el.dataset.i]; P.stops[P.stops.length - 1] = { ...p }; passengerWhere(); });
  if (!P.cur) { P.cur = await locate(); const l = $('#loc'); if (l) l.textContent = P.cur ? P.cur.label : 'Location unavailable — set pickup manually'; }
}
function passengerWhere() {
  parkMap();
  if (!P.stops[0].lat && P.cur) P.stops[0] = { ...P.cur };
  const n = P.stops.length;
  ROOT.innerHTML = `<div class="top"><div class="row"><button id="bk" style="background:none;border:0;color:#fff;font-size:22px;padding:0">←</button><div class="logo" style="font-size:18px">Plan your ride</div><span></span></div></div>
    <div class="content">
    ${P.stops.map((s, i) => `<div class="stoprow"><span class="dot" style="background:${i === 0 ? '#16a34a' : i === n - 1 ? '#dc2626' : '#f59e0b'}"></span>
      <input data-i="${i}" placeholder="${i === 0 ? 'Pickup location' : i === n - 1 ? 'Drop location' : 'Stop ' + i}" value="${esc(s.label)}" autocomplete="off">
      ${i === n - 1 && n < 5 ? '<button class="iconbtn" id="addStop" title="Add stop">+</button>' : i > 0 && i < n - 1 ? `<button class="iconbtn" data-rm="${i}">✕</button>` : '<span style="width:42px"></span>'}</div>`).join('')}
    <button class="btn light" id="live" style="margin:2px 0 6px">📍 Use my live location</button>
    <div id="sug" class="suggest"></div>
    <button class="btn" id="go" ${P.stops.every((s) => s.lat != null) ? '' : 'disabled'}>See vehicles & fares</button></div>`;
  $('#bk').onclick = passengerHome;
  const ab = $('#addStop'); if (ab) ab.onclick = () => { P.stops.splice(P.stops.length - 1, 0, { label: '', lat: null, lng: null }); passengerWhere(); };
  ROOT.querySelectorAll('[data-rm]').forEach((b) => b.onclick = () => { P.stops.splice(+b.dataset.rm, 1); passengerWhere(); });
  const sug = $('#sug'); let t;
  const pickFor = (i, p) => { P.stops[i] = { label: p.label, lat: p.lat, lng: p.lng }; passengerWhere(); };
  const showDefaults = (i) => {
    sug.innerHTML = '';
    const items = [...(i === 0 && P.cur ? [{ ...P.cur, label: P.cur.label, tag: '📍 Current location' }] : []), ...P.recents.map((r) => ({ ...r, tag: '🕘 Recent' }))];
    addLiveItem(i);
    items.forEach((p) => addItem(i, p, p.tag));
    addMapItem(i);
  };
  const addLiveItem = (i) => { const d = document.createElement('div'); d.className = 'place'; d.innerHTML = `<div class="pi">📍</div><div><b>Use my live location</b><div class="small muted">Detect where you are right now</div></div>`; d.onclick = () => useLive(i); sug.appendChild(d); };
  const addMapItem = (i) => { const d = document.createElement('div'); d.className = 'place'; d.innerHTML = `<div class="pi">🗺️</div><div><b>Choose on map</b><div class="small muted">Can't find your building? Drop a pin on the exact spot</div></div>`; d.onclick = () => pickOnMap(i); sug.appendChild(d); };
  const addItem = (i, p, tag) => { const d = document.createElement('div'); d.className = 'place'; d.innerHTML = `<div class="pi">${tag ? tag.split(' ')[0] : '📍'}${p.km != null ? `<div style="font-size:10px;margin-top:2px" class="muted">${p.km < 10 ? p.km.toFixed(1) : Math.round(p.km)} km</div>` : ''}</div><div><b>${esc(p.label.split(',')[0])}</b><div class="small muted">${esc((p.full || p.label).split(',').slice(1).join(',').trim() || p.label)}</div></div>`; d.onclick = () => pickFor(i, p); sug.appendChild(d); };
  ROOT.querySelectorAll('input[data-i]').forEach((inp) => {
    const i = +inp.dataset.i;
    inp.onfocus = () => { P.active = i; $('#live').textContent = `📍 Use my live location as ${i === 0 ? 'pickup' : 'drop'}`; if (!inp.value) showDefaults(i); };
    inp.oninput = () => {
      P.stops[i] = { label: inp.value, lat: null, lng: null }; $('#go').disabled = true; clearTimeout(t);
      if (inp.value.trim().length < 2) return showDefaults(i);
      t = setTimeout(async () => { try { const q = inp.value, res = await geocode(q, i === 0 ? P.cur : (P.stops[0].lat != null ? P.stops[0] : P.cur)); if (q !== inp.value) return; sug.innerHTML = ''; if (!res.length) sug.innerHTML = '<p class="muted small">No matching places found. Use your live location or mark it on the map:</p>'; res.forEach((p) => addItem(i, p)); addLiveItem(i); addMapItem(i); } catch { sug.innerHTML = '<p class="muted small">Search unavailable — try again</p>'; } }, 250);
    };
  });
  const emptyIdx = P.stops.findIndex((s) => s.lat == null); const f = ROOT.querySelector(`input[data-i="${emptyIdx < 0 ? 0 : emptyIdx}"]`); if (f && emptyIdx >= 0) f.focus();
  $('#go').onclick = passengerVehicles;
  $('#live').onclick = () => useLive(P.active === 0 || P.stops[0].lat == null ? 0 : Math.min(P.active, P.stops.length - 1));
}
async function passengerVehicles() {
  ROOT.innerHTML = `<div class="top"><div class="row"><button id="bk" style="background:none;border:0;color:#fff;font-size:22px;padding:0">←</button><div class="logo" style="font-size:18px">Choose a ride</div><span></span></div></div><div class="mapbox" id="mb"></div><div class="sheet"><div class="spin"></div><p class="muted" style="text-align:center">Calculating fares…</p></div>`;
  $('#bk').onclick = passengerWhere; placeMap($('#mb')); clearMap(); drawStops(P.stops);
  try { P.quote = await api('/fare', 'POST', { points: P.stops.map((s) => ({ lat: s.lat, lng: s.lng })) }); } catch (e) { toast(e.message); return passengerWhere(); }
  drawRoute(P.quote.geometry); renderVehicles(); loadPickupSuggestion();
}
// AI smart pickup: look for a nearby main road where the driver can reach the passenger faster than in a narrow lane
async function loadPickupSuggestion() {
  const s = P.stops[0], key = s.lat.toFixed(4) + ',' + s.lng.toFixed(4);
  if (P.suggKey === key) return; P.suggKey = key; P.sugg = null;
  try {
    const r = await api(`/pickup/suggest?lat=${s.lat}&lng=${s.lng}`);
    if (P.suggKey === key && r.suggest && $('.sheet') && P.quote) { P.sugg = r.suggest; renderVehicles(); }
  } catch {}
}
function renderVehicles() {
  const q = P.quote, sel = q.fares[P.vtype], pd = P.pool && q.pool ? q.pool.discountPct : 0, fareOf = (v) => Math.round(v.fare * (1 - pd / 100));
  const sg = P.sugg;
  ROOT.querySelector('.sheet').innerHTML = `<div class="row"><b>${q.km} km · ~${q.min} min</b>${q.surge > 1 ? `<span class="tag" style="background:#fef0c7">⚡ ${q.surge}× demand</span>` : ''}</div>
    ${sg ? `<div class="card ai-sugg"><b>🧠 Smarter pickup spot</b><div class="small" style="margin:4px 0 8px">Meet at <b>${esc(sg.label)}</b>, a ${sg.walkMin}-min walk (${sg.walkM} m). ${sg.onLane ? 'Your pin is on a narrow lane, so drivers usually lose time finding you. ' : ''}AI estimates your pickup will be ~${sg.saveMin} min faster.</div><div class="row" style="gap:8px"><button class="btn" id="sgu" style="margin:0">Use this spot</button><button class="btn light" id="sgk" style="margin:0">Keep mine</button></div></div>` : ''}
    ${Object.entries(q.fares).map(([k, v]) => `<div class="vopt ${P.vtype === k ? 'sel' : ''}" data-v="${k}"><span class="ic">${v.icon}</span><div class="g"><b>${v.label}</b><div class="small muted">${v.seats} seat${v.seats > 1 ? 's' : ''} · ${v.eta}</div>${v.typical > fareOf(v) ? `<span class="save">you save ~${inr(v.typical - fareOf(v))}</span>` : ''}</div><span class="price">${pd ? `<s class="muted small">${inr(v.fare)}</s> ` : ''}${inr(fareOf(v))}</span></div>`).join('')}
    ${q.pool ? `<div class="vopt ${P.pool ? 'sel' : ''}" id="pool"><span class="ic">👥</span><div class="g"><b>Go Easy Pool · save ${q.pool.discountPct}%</b><div class="small muted">Share with ${esc(q.pool.rider.name)} ${q.pool.rider.avatar} · ${q.pool.overlapPct}% same route (demo co-rider) · ${inr(Math.round(sel.fare * (1 - q.pool.discountPct / 100)))} instead of ${inr(sel.fare)} for ${esc(sel.label)}</div></div><span class="price">${P.pool ? '✔ On' : 'Tap'}</span></div>` : `<div class="vopt" style="opacity:.6;cursor:default"><span class="ic">👥</span><div class="g"><b>Go Easy Pool</b><div class="small muted">Not available for this short trip. Pooling needs a route of 1 km or more.</div></div></div>`}
    ${sel.parts ? `<details class="card fine"><summary>🧾 Fare breakdown · ${esc(sel.label)}</summary><div class="kv"><span>Base fare</span><b>${inr(sel.parts.base)}</b><span>Distance (${q.km} km)</span><b>${inr(sel.parts.distance)}</b><span>Time</span><b>${inr(sel.parts.time)}</b>${sel.parts.other ? `<span>${sel.parts.other > 0 ? (q.surge > 1 ? 'Demand (shown upfront)' : 'Minimum fare top-up') : 'Rounding'}</span><b>${sel.parts.other > 0 ? '' : '−'}${inr(Math.abs(sel.parts.other))}</b>` : ''}${pd ? `<span>Pool discount</span><b>−${inr(sel.fare - fareOf(sel))}</b>` : ''}<span>Total</span><b>${inr(fareOf(sel))}</b></div><p class="small muted">Locked when you book. No surprise fees or cancellation traps. Typical app fare for this trip (estimate): ${inr(sel.typical)}.</p></details>` : ''}
    <div class="seg"><button data-p="cash" class="${P.payment === 'cash' ? 'on' : ''}">💵 Cash</button><button data-p="online" class="${P.payment === 'online' ? 'on' : ''}">📱 Online (QR)</button></div>
    <button class="btn" id="book">${P.sched ? 'Schedule' : 'Book'} ${esc(sel.label)} · ${inr(fareOf(sel))}${pd ? ' (pool)' : ''}${P.sched ? ' · ' + esc(fmtAt(P.sched)) : ''}</button>${q.source === 'estimate' ? '<p class="small muted">Road routing unavailable — distance estimated.</p>' : ''}`;
  ROOT.querySelectorAll('.vopt[data-v]').forEach((v) => v.onclick = () => { P.vtype = v.dataset.v; renderVehicles(); });
  ROOT.querySelectorAll('[data-p]').forEach((b) => b.onclick = () => { P.payment = b.dataset.p; renderVehicles(); });
  const pl = $('#pool'); if (pl) pl.onclick = () => { P.pool = !P.pool; renderVehicles(); };
  const sgu = $('#sgu'); if (sgu) { sgu.onclick = () => { P.stops[0] = { label: sg.label + ' (suggested pickup)', lat: sg.lat, lng: sg.lng }; P.suggKey = sg.lat.toFixed(4) + ',' + sg.lng.toFixed(4); P.sugg = null; passengerVehicles(); }; $('#sgk').onclick = () => { P.sugg = null; renderVehicles(); }; }
  $('#book').onclick = async () => {
    $('#book').disabled = true;
    try {
      const nr = (await api('/rides', 'POST', { stops: P.stops, vehicleType: P.vtype, payment: P.payment, pool: !!(P.pool && q.pool && !P.sched), scheduledAt: P.sched || undefined })).ride, sch = nr.status === 'scheduled';
      P.pool = false; P.suggKey = null; P.sched = null; P.stops = [{ label: '', lat: null, lng: null }, { label: '', lat: null, lng: null }]; P.cur && (P.stops[0] = { ...P.cur });
      if (sch) { toast('📅 Scheduled for ' + fmtAt(nr.scheduledAt)); return passengerHome(); }
      ride = nr; passengerRide();
    }
    catch (e) { toast(e.message); $('#book').disabled = false; }
  };
}
const STEPS = ['requested', 'matched', 'arriving', 'arrived', 'in_trip', 'payment', 'completed'];
const stepBar = (s) => { const i = Math.min(STEPS.indexOf(s), 4); return `<div class="steps">${[0, 1, 2, 3, 4].map((k) => `<i class="${i >= k ? 'on' : ''}"></i>`).join('')}</div>`; };
function passengerRide() {
  const r = ride, d = r.driver;
  if (!$('#sh')) { ROOT.innerHTML = `<div class="top"><div class="logo">Go Easy</div><div class="sub">${esc(r.stops[0].label.split(',')[0])} → ${esc(r.stops[r.stops.length - 1].label.split(',')[0])}</div></div><div class="mapbox" id="mb"></div><div class="sheet" id="sh"></div>`; placeMap($('#mb')); clearMap(); drawStops(r.stops); drawRoute(r.geometry); if (P.hub) { P.hub.destroy(); P.hub = null; } P.hubPaused = false; P.hubPhase = ''; }
  const waiting = !!d && ['matched', 'arriving', 'arrived'].includes(r.status);
  let top = stepBar(r.status), body = '';
  const FINDING = ['Scanning for your chariot…', 'Waking up nearby drivers…', 'Negotiating with traffic…', 'Almost there, hold tight…'];
  if (r.status === 'requested') top += `<div class="finding"><div class="radar"><i></i><i></i><i></i><b>🛺</b><em>🏍️</em><em>🚗</em><em>🛵</em></div><h3 id="fmsg">${FINDING[0]}</h3><p class="muted small">Searching within ${r.searchRadius || 2} km (round ${r.round || 1} of 2)</p></div>`;
  else if (d) {
    const head = { matched: 'Driver confirmed', arriving: 'Driver is on the way', arrived: 'Driver has arrived', in_trip: 'On your trip', payment: 'Trip ended' }[r.status];
    if (waiting) {
      top += `<div class="strip ${r.status === 'arrived' ? 'go' : ''}" id="pstrip"><div style="font-size:30px">${VEH[d.vehicle.type].icon}</div><div class="who"><b>${esc(d.name)}</b><small>${esc(d.vehicle.model)} · ${esc(d.vehicle.plate)}</small><small id="eta" style="display:block">${r.status === 'arrived' ? 'Your ride is here. Go vibe.' : '…'}</small></div><div class="mini"><small>OTP</small><span>${esc(r.otp)}</span></div><div class="mini"><small>ETA</small><span id="etaM">${r.status === 'arrived' ? 'now' : '…'}</span></div></div><p class="small muted" style="margin:-6px 2px 10px">${r.status === 'arrived' ? 'Tell your driver the OTP to start.' : 'Your ride’s on its way. Give the OTP to your driver at pickup.'}</p>`;
    } else {
      body += `<h3 id="eh">${head}</h3>`;
      if (r.status === 'in_trip') body += `<div class="small muted">Arriving at destination in</div><div class="big-eta" id="eta">…</div>`;
    }
    if (r.status === 'payment') body += `<div class="card" style="margin-top:8px"><div class="row"><b>Amount to pay</b><span class="price">${inr(r.fare)}</span></div><p class="small muted">${r.payment === 'online' ? 'Scan the QR code shown on your driver’s phone to pay online.' : 'Please pay your driver in cash.'}</p></div>`;
    body += `<div class="card row" style="margin-top:8px"><div><b>${d.avatar ? d.avatar + ' ' : ''}${esc(d.name)}</b> ${d.rating ? '★ ' + d.rating : ''}${d.gender === 'female' ? ' <span class="tag ok">Women driver</span>' : ''}<div class="small">📞 <a href="tel:${esc(d.phone)}">${esc(d.phone)}</a></div><div class="small muted">${esc(d.vehicle.model)} · ${esc(d.vehicle.plate)}${d.trips ? ' · ' + d.trips + ' trips' : ''}</div></div>${d.vehicle.photo ? `<img class="vphoto" src="${d.vehicle.photo}">` : `<div class="vphoto">${VEH[d.vehicle.type].icon}</div>`}</div>`;
  }
  if (d && r.match && ['matched', 'arriving', 'arrived', 'in_trip'].includes(r.status)) {
    const MAXP = { proximity: 40, rating: 25, acceptance: 15, experience: 10, fit: 10 }, NAMEP = { proximity: 'Closeness', rating: 'Rating', acceptance: 'Reliability', experience: 'Experience', fit: 'Vehicle fit' };
    body += `<details class="card why" ${P.whyOpen ? 'open' : ''}><summary>🧠 Why this driver? <b>${r.match.score}/100</b></summary>
      <ul class="why-list">${r.match.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      ${Object.entries(r.match.parts).map(([k, v]) => `<div class="wbar"><span>${NAMEP[k]}</span><i><b style="width:${Math.round(v / MAXP[k] * 100)}%"></b></i><em>${v}/${MAXP[k]}</em></div>`).join('')}
      <div class="small muted" style="margin-top:6px">AI compared ${r.match.total} nearby driver${r.match.total === 1 ? '' : 's'}: ${r.match.considered.map((c) => `${esc(c.name.split(' ')[0])} ${c.score}${c.chosen ? ' ✔' : ''}`).join(' · ')}</div></details>`;
  }
  if (r.isPool && r.pool) body += `<div class="card pool on"><b>👥 Sharing with ${esc(r.pool.rider.name)} ${r.pool.rider.avatar}</b><div class="small muted">${r.pool.overlapPct}% of your route is the same · you save ${inr((r.fareSolo || r.fare) - r.fare)} (demo co-rider)</div></div>`;
  if (['matched', 'arriving', 'arrived', 'in_trip'].includes(r.status)) {
    const sf = r.safety, ev = sf ? sf.events.slice(-2) : [], tc = me.trusted;
    body += `<div class="card safe"><div class="row"><div><b>🛡️ Safety Guardian ${sf && sf.level !== 'ok' ? `<span class="tag bad">${sf.level}</span>` : '<span class="tag ok">watching</span>'}</b><div class="small muted">AI monitors your route and stops. ${tc ? 'Trusted contact: ' + esc(tc.name) : 'Add a trusted contact in Settings.'}</div></div></div>
      ${ev.map((e) => `<div class="small" style="margin-top:4px">• ${esc(e.msg)}</div>`).join('')}
      <div class="row" style="gap:8px;margin-top:8px"><button class="btn light" id="shr" style="margin:0">🔗 Share trip</button><button class="btn red" id="sos" style="margin:0">🆘 SOS</button></div></div>`;
  }
  body += `<div class="kv small" style="margin-top:6px"><span>Fare</span><b>${inr(r.fare)} · ${r.payment}</b><span>Distance</span><span>${r.km} km</span></div>`;
  if (['requested', 'matched', 'arriving', 'arrived'].includes(r.status)) body += `<button class="btn red" id="cx">Cancel ride</button>`;
  const sh = $('#sh'); if (!$('#rp', sh)) sh.innerHTML = '<div id="rp"></div><div id="hubw"></div><div id="rd"></div>';
  $('#rp').innerHTML = top; $('#rd').innerHTML = body;
  // game hub: waiting for pickup = full arcade; in trip = calm mode (puzzle/memory + vibe music); nothing otherwise
  const phase = waiting ? 'wait' : r.status === 'in_trip' ? 'trip' : '';
  if (P.hubPhase !== phase) {
    if (P.hub) { P.hub.destroy(); P.hub = null; } if (phase !== 'trip') GE.vibe('off'); P.hubPhase = phase; P.hubPaused = false;
    if (phase === 'wait') P.hub = GE.hub($('#hubw'), { mode: 'rider', eta: () => (P.etaMin == null ? null : P.etaMin), rideId: () => ride && ride.id, extra: { trips: me.trips } });
    if (phase === 'trip') { P.hub = GE.hub($('#hubw'), { mode: 'rider', only: ['puzzle', 'memory'], heading: 'Calm mode', rideId: () => ride && ride.id, extra: { trips: me.trips } }); $('#hubw').insertAdjacentHTML('afterbegin', `<div class="card"><b>🎧 Pick a vibe</b><div class="chips" id="vibes">${[['chill', '🌊 Chill'], ['lofi', '☕ Lo-fi'], ['hype', '⚡ Hype'], ['off', '🔇 Off']].map(([k, l]) => `<button data-v="${k}" class="${GE.vibeNow() === k ? 'on' : ''}">${l}</button>`).join('')}</div><div class="small muted">Generated in your browser. Volume is up to your phone.</div></div>`); ROOT.querySelectorAll('#vibes button').forEach((b) => b.onclick = () => { GE.vibe(b.dataset.v); ROOT.querySelectorAll('#vibes button').forEach((x) => x.classList.toggle('on', x === b)); }); }
  }
  if (r.status === 'arrived' && P.hub && !P.hubPaused) { P.hubPaused = true; P.hub.pause('🚗 Your driver is here. Game paused, go vibe!'); GE.beep([880, 1175]); GE.resolve(r.id); }
  const fm = $('#fmsg'); if (fm && !P.fmT) P.fmT = setInterval(() => { const e = $('#fmsg'); if (!e) { clearInterval(P.fmT); P.fmT = null; return; } e.textContent = FINDING[(FINDING.indexOf(e.textContent) + 1) % FINDING.length]; }, 2200);
  const wy = $('.why'); if (wy) wy.ontoggle = () => { P.whyOpen = wy.open; };
  const shr = $('#shr'); if (shr) shr.onclick = async () => { const url = `${location.origin}/track.html?ride=${r.id}&key=${r.shareKey}`; try { if (navigator.share) await navigator.share({ title: 'Follow my Go Easy trip', url }); else { await navigator.clipboard.writeText(url); toast('Tracking link copied. Send it to someone you trust.'); } } catch { prompt('Copy this tracking link:', url); } };
  const sos = $('#sos'); if (sos) sos.onclick = async () => { if (confirm('Send an SOS alert with your live location to your trusted contact?')) try { await api(`/rides/${r.id}/safety`, 'POST', { action: 'sos' }); toast('🆘 SOS sent'); } catch (e) { toast(e.message); } };
  const c = $('#cx'); if (c) c.onclick = async () => { if (confirm('Cancel this ride?')) try { await api(`/rides/${r.id}/cancel`, 'POST'); } catch (e) { toast(e.message); } };
  if (d && d.lat != null) { mark('driver', d, emoji(VEH[d.vehicle.type].icon)); updatePassengerEta(); }
}
/* ---- live tracking: speed observed from GPS pings; ETA = remaining distance / speed ---- */
const trk = { hist: [], speed: null, key: '' };
// Speed = distance moved over a sliding ~12 s window of *distinct* positions (repeated heartbeat positions are ignored,
// so the estimate is steady and the ETA counts down smoothly instead of jumping).
function observeSpeed(p, key) {
  if (trk.key !== key) { trk.key = key; trk.hist = []; trk.speed = null; }
  if (p.speed > 0) { trk.speed = p.speed; return; } // the driver app reports its own steady speed: use it, like a navigation app would
  const ts = p.ts || Date.now(), h = trk.hist;
  if (h.length && haversine(h[h.length - 1], p) < 0.002) return; // same spot: not a new GPS fix
  h.push({ lat: p.lat, lng: p.lng, ts });
  while (h.length > 2 && ts - h[0].ts > 12000) h.shift();
  if (h.length >= 3) { const a = h[0], dt = (ts - a.ts) / 3.6e6, v = haversine(a, p) / dt; if (dt > 0 && v > 0.5 && v < 600) trk.speed = v; }
}
// Remaining route distance: project the vehicle onto the nearest route *segment* (not just the nearest vertex).
function remainingAlong(geo, pos) {
  const lat0 = pos.lat * Math.PI / 180, kx = 111.32 * Math.cos(lat0), ky = 110.57;
  let bi = 0, bd = Infinity, bt = 0;
  for (let i = 0; i < geo.length - 1; i++) {
    const ax = (geo[i][1] - pos.lng) * kx, ay = (geo[i][0] - pos.lat) * ky, bx = (geo[i + 1][1] - pos.lng) * kx, by = (geo[i + 1][0] - pos.lat) * ky;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < bd) { bd = d; bi = i; bt = t; }
  }
  if (geo.length < 2) return { km: bd === Infinity ? 0 : bd, bi: 0 };
  const a = geo[bi], b = geo[bi + 1], px = { lat: a[0] + (b[0] - a[0]) * bt, lng: a[1] + (b[1] - a[1]) * bt };
  let km = haversine(px, { lat: b[0], lng: b[1] });
  for (let i = bi + 1; i < geo.length - 1; i++) km += haversine({ lat: geo[i][0], lng: geo[i][1] }, { lat: geo[i + 1][0], lng: geo[i + 1][1] });
  return { km, bi };
}
// Updates the ETA text, trims the travelled part of the route and keeps the vehicle in view.
function applyLive(r, pos) {
  if (!r || !pos || pos.lat == null) return;
  const inTrip = r.status === 'in_trip';
  let km, bi = 0;
  if (inTrip) ({ km, bi } = remainingAlong(r.geometry, pos));
  else if (r.pickupGeometry && r.pickupGeometry.length > 1 && ['matched', 'arriving'].includes(r.status)) ({ km, bi } = remainingAlong(r.pickupGeometry, pos));
  else km = haversine(pos, r.stops[0]) * 1.3;
  const sec = Math.round((km / Math.max(trk.speed || r.kmh || 18, 5)) * 3600), min = Math.max(1, Math.ceil(sec / 60));
  const dist = km < 1 ? Math.max(10, Math.round(km * 100) * 10) + ' m' : km.toFixed(1) + ' km';
  const at = new Date(Date.now() + sec * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const el = $('#eta'); if (el) el.textContent = (km < 0.03 ? 'Arriving now' : `${min} min · ${dist} · ${at}`);
  if (me.role === 'passenger' && !inTrip) { P.etaMin = km < 0.03 ? 0 : min; const em = $('#etaM'); if (em) em.textContent = km < 0.03 ? 'now' : min + ' min'; if (P.hub && !P.hubPaused && km < 0.15) { P.hubPaused = true; P.hub.pause('🚗 Your driver is almost here. Game paused!'); $('#pstrip') && $('#pstrip').classList.add('go'); GE.beep([880, 1175]); } }
  if (inTrip && L_.route) { const rest = [[pos.lat, pos.lng], ...r.geometry.slice(bi + 1)]; L_.route.setLatLngs(rest); if (L_.casing) L_.casing.setLatLngs(rest); }
  if (map && !map.getBounds().pad(-0.15).contains([pos.lat, pos.lng])) map.panTo([pos.lat, pos.lng]);
}
function updatePassengerEta() { if (ride && ride.driver && ride.driver.lat != null) applyLive(ride, ride.driver); }
function noDrivers() {
  ROOT.innerHTML = `<div class="top"><div class="logo">Go Easy</div></div><div class="content" style="text-align:center;padding-top:50px"><div style="font-size:60px">😕</div><h2>No drivers available</h2><p class="muted">We searched within 8 km but nobody accepted. Please try again in a moment or choose another vehicle.</p><button class="btn" id="rt">Try again</button><button class="btn light" id="hm">Back home</button></div>`;
  $('#rt').onclick = () => passengerVehicles(); $('#hm').onclick = passengerHome;
}
function passengerReview(r) {
  parkMap();
  let stars = 0, problem = '';
  const probs = ['Driver was late', 'Rude behaviour', 'Unsafe driving', 'Wrong route', 'Vehicle condition', 'Payment issue'];
  if (P.awarded !== r.id) { P.awarded = r.id; P.lastXp = GE.award(40 + Math.round((r.km || 0) * 2), 'Ride complete'); }
  const pf = GE.profile({ trips: me.trips });
  ROOT.innerHTML = `<div class="top"><div class="logo">Ride done 🎉</div><h1 class="greet">You made it. Zero rage.</h1><span class="promise">${inr(r.fare)} · ${r.km} km</span></div><div class="content">
    <div class="card" style="text-align:center"><div class="small muted">You paid</div><div class="big-num" style="font-size:54px;line-height:1.1">${inr(r.fare)}</div><div class="small muted">${r.payment === 'online' ? 'Online (QR)' : 'Cash'} · ${esc(r.driver ? r.driver.name : 'your driver')}</div>
      <div style="margin:12px 0 4px"><span class="xpgain">+${P.lastXp || 0} XP</span></div><div class="small muted">Level ${pf.lvl} · ${esc(pf.title)} · 🔥 ${pf.streak}-day streak</div></div>
    <div class="card"><h3>How was ${esc(r.driver ? r.driver.name.split(' ')[0] : 'your driver')}?</h3><div class="emo" id="em">${['😡', '😕', '😐', '🙂', '🤩'].map((e, i) => `<button data-v="${i + 1}" aria-label="${i + 1} star">${e}</button>`).join('')}</div></div>
    <div class="card"><h3>Tip your driver <span class="small muted">(demo, not charged)</span></h3><div class="tips" id="tp">${[0, 10, 20, 50].map((t) => `<button data-t="${t}">${t ? '₹' + t : 'No tip'}</button>`).join('')}</div></div>
    <div class="card" id="pcard" hidden><h3>What went wrong?</h3><div class="chips" id="pc">${probs.map((p) => `<button data-p="${p}">${p}</button>`).join('')}</div><textarea id="cm" rows="2" placeholder="Anything else? (optional)"></textarea></div>
    <button class="btn" id="sub" disabled>Send &amp; finish</button><button class="btn light" id="skip">Skip, book another ride</button></div>`;
  GE.confetti(); GE.haptic(80);
  ROOT.querySelectorAll('#em button').forEach((b) => b.onclick = () => { stars = +b.dataset.v; ROOT.querySelectorAll('#em button').forEach((x) => x.classList.toggle('on', x === b)); $('#sub').disabled = false; $('#pcard').hidden = stars > 3; GE.haptic(20); });
  ROOT.querySelectorAll('#tp button').forEach((b) => b.onclick = () => { ROOT.querySelectorAll('#tp button').forEach((x) => x.classList.toggle('on', x === b)); if (+b.dataset.t) toast('💚 Thanks! Tips are a demo for now, so nothing is charged.'); });
  ROOT.querySelectorAll('#pc button').forEach((b) => b.onclick = () => { problem = b.dataset.p; ROOT.querySelectorAll('#pc button').forEach((x) => x.classList.toggle('on', x === b)); });
  $('#sub').onclick = async () => { try { await api(`/rides/${r.id}/rate`, 'POST', { stars, problem, comment: $('#cm').value }); toast('Thanks for the feedback!'); } catch (e) { toast(e.message); } passengerHome(); };
  $('#skip').onclick = passengerHome;
}async function passengerActivities() {
  parkMap(); ROOT.innerHTML = `<div class="top"><div class="logo">Activities</div><div class="sub">Your trips & payments</div></div><div class="content" id="ct"><div class="spin"></div></div>${pNav('act')}`; bindPNav();
  const { rides } = await api('/rides/history');
  const spent = rides.filter((r) => r.status === 'completed').reduce((a, r) => a + r.fare, 0);
  $('#ct').innerHTML = `<div class="card row"><span class="muted">Total spent on ${rides.filter((r) => r.status === 'completed').length} trips</span><b class="price">${inr(spent)}</b></div>` + (rides.map((r) => `<div class="hist" data-id="${r.id}"><div class="row"><b>${new Date(r.createdAt).toLocaleString()}</b><span class="tag ${r.status === 'completed' ? 'ok' : 'bad'}">${r.status.replace('_', ' ')}</span></div><div class="small">${esc(r.stops[0].label.split(',')[0])} → ${esc(r.stops[r.stops.length - 1].label.split(',')[0])}</div><div class="row small"><span class="muted">${VEH[r.vehicleType]?.label} · ${r.km} km</span><b>${r.status === 'completed' ? inr(r.fare) : '—'}</b></div></div>`).join('') || '<p class="muted">No trips yet. Book your first ride!</p>');
  ROOT.querySelectorAll('.hist').forEach((h) => h.onclick = () => { const r = rides.find((x) => x.id === h.dataset.id); tripDetail(r); });
}
const RARITY = ['Common', 'Rare', 'Epic', 'Legendary', 'Mythic'];
function collCard(name, avatar, pf, sub) {
  return `<div class="coll"><div class="holo"><div class="face">${avatar || '🙂'}</div><div><h2>${esc(name)}</h2><div class="small" style="font-weight:700">${esc(sub || pf.title)}</div><span class="rar">${RARITY[Math.min(4, pf.lvl - 1)]} card</span></div></div>
    <div class="kpis"><div><b>${pf.lvl}</b>Level</div><div><b>${pf.streak}🔥</b>Streak</div><div><b>${pf.coins}</b>Coins</div></div></div>
    <div class="hub" style="margin:0 0 14px"><div class="xp"><span class="lvl">LVL ${pf.lvl}</span><i><b style="width:${pf.pct}%"></b></i><span>${pf.xp} XP</span></div></div>`;
}
const badgeGrid = (pf) => `<div class="badges">${pf.badges.map((b) => `<div class="badge ${b.ok ? '' : 'lock'}"><span>${b.i}</span>${esc(b.n)}</div>`).join('')}</div>`;
async function passengerProfile() {
  parkMap(); ROOT.innerHTML = `<div class="top"><div class="logo">Your cards</div><h1 class="greet">Collect them all</h1></div><div class="content" id="ct"><div class="spin"></div></div>${pNav('card')}`; bindPNav();
  let rides = []; try { rides = (await api('/rides/history')).rides; } catch {}
  const pf = GE.profile({ trips: me.trips }), done = rides.filter((r) => r.status === 'completed').slice(0, 6);
  if (!$('#ct')) return;
  $('#ct').innerHTML = collCard(me.name, me.avatar, pf, 'Rider') +
    `<div class="card"><div class="row"><div><b>🪙 Wallet</b><div class="small muted">${pf.coins} coins · 100 coins = ₹10 off a future ride (demo promo code)</div></div><button id="rd" ${pf.coins < 100 ? 'disabled' : ''}>Redeem</button></div></div>
    <h3 class="sect">Badges</h3>${badgeGrid(pf)}
    <h3 class="sect">Saved places</h3>${P.recents.length ? `<div class="chips">${P.recents.map((p) => `<button class="sp">📍 ${esc(p.label.split(',')[0])}</button>`).join('')}</div>` : '<p class="muted small">Places you ride to show up here.</p>'}
    <h3 class="sect">Ride collection</h3>${done.map((r) => `<div class="hist" data-id="${r.id}"><div class="row"><b>${esc(r.stops[r.stops.length - 1].label.split(',')[0])}</b><b>${inr(r.fare)}</b></div><div class="small muted">${new Date(r.createdAt).toLocaleDateString()} · ${r.km} km · ${esc((VEH[r.vehicleType] || {}).label || '')}</div></div>`).join('') || '<p class="muted small">Finish a ride to add your first card.</p>'}`;
  const rd = $('#rd'); if (rd) rd.onclick = () => { if (GE.spend(100)) { toast('🎟️ Code GE-' + Math.random().toString(36).slice(2, 7).toUpperCase() + ' (demo: codes are not applied to fares yet)'); passengerProfile(); } };
  ROOT.querySelectorAll('.hist').forEach((h) => h.onclick = () => tripDetail(rides.find((x) => x.id === h.dataset.id)));
}
function tripDetail(r) {
  overlay(`<h2>Trip details</h2><div class="kv"><span>Date</span><span>${new Date(r.createdAt).toLocaleString()}</span><span>Status</span><span>${r.status.replace('_', ' ')}</span>
    ${r.stops.map((s, i) => `<span>${i === 0 ? 'Pickup' : i === r.stops.length - 1 ? 'Drop' : 'Stop ' + i}</span><span>${esc(s.label)}</span>`).join('')}
    <span>Vehicle</span><span>${VEH[r.vehicleType]?.label}</span><span>Distance</span><span>${r.km} km</span>
    ${r.driver ? `<span>Driver</span><span>${esc(r.driver.name)} · ${esc(r.driver.phone)}</span><span>Vehicle no.</span><span>${esc(r.driver.vehicle.plate)}</span>` : ''}
    <span>Payment</span><span>${r.payment}${r.paid ? ' · paid ✔' : ''}</span><span>Fare</span><b>${r.status === 'completed' ? inr(r.fare) : '—'}</b>
    ${r.ratedDriver ? `<span>Your rating</span><span>${'★'.repeat(r.ratedDriver)}</span>` : ''}${r.problem ? `<span>Issue reported</span><span>${esc(r.problem)}</span>` : ''}</div><button class="btn light" onclick="closeOverlay()">Close</button>`);
}
function passengerSettings() {
  parkMap(); ROOT.innerHTML = `<div class="top"><div class="logo">Settings</div></div><div class="content">
    <div class="card"><h3>${esc(me.name)}</h3><div class="kv"><span>Phone</span><span>${esc(me.phone)}</span><span>Email</span><span>${esc(me.email)}</span><span>Rating</span><span>${me.rating ? '★ ' + me.rating : 'New'}</span><span>Trips</span><span>${me.trips}</span><span>Ride OTP</span><b>${esc(me.otp)}</b></div><p class="small muted">Your OTP stays the same for every ride.</p></div>
    <div class="card"><h3>Edit profile</h3><input id="en" value="${esc(me.name)}"><input id="ep" value="${esc(me.phone)}"><button class="btn" id="sv">Save changes</button></div>
    <div class="card"><h3>🛡️ Trusted contact</h3><p class="small muted">If the Safety Guardian flags your trip and you don't respond, or you press SOS, this person gets a live tracking link.</p><input id="tn" placeholder="Name (e.g. Mom)" value="${esc(me.trusted ? me.trusted.name : '')}"><input id="tp" placeholder="10-digit mobile number" inputmode="numeric" maxlength="10" value="${esc(me.trusted ? me.trusted.phone : '')}"><button class="btn" id="tsv">Save trusted contact</button></div>
    <div class="card"><h3>♿ Accessibility</h3><label class="small" style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="rm" style="width:auto;margin:0" ${LS.get('ge_rm') ? 'checked' : ''}> Reduce motion (no wobbles, confetti or animations)</label></div>
    <div class="card"><h3>Help & support</h3><p class="small muted">Payment problem, lost item or safety concern? Email support@goeasy.example or call 1800-000-000 (demo).</p></div>
    <button class="btn red" id="lo">Log out</button></div>${pNav('set')}`;
  bindPNav(); $('#lo').onclick = logout; $('#rm').onchange = (e) => { e.target.checked ? LS.set('ge_rm', '1') : LS.del('ge_rm'); document.documentElement.toggleAttribute('data-rm', e.target.checked); };
  $('#sv').onclick = async () => { try { me = (await api('/me', 'PUT', { name: $('#en').value, phone: $('#ep').value })).user; toast('Profile updated'); } catch (e) { toast(e.message); } };
  $('#tsv').onclick = async () => { try { me = (await api('/me', 'PUT', { trusted: { name: $('#tn').value, phone: $('#tp').value } })).user; toast(me.trusted ? 'Trusted contact saved' : 'Enter a name and a valid 10-digit mobile number'); } catch (e) { toast(e.message); } };
}

/* ---------- AI Safety Guardian: the server flags route deviation / long stops; the passenger confirms or escalates ---------- */
function showSafetyAlert(a) {
  if (!ride || a.rideId !== ride.id) return;
  const total = Math.max(1000, a.expiresAt - Date.now());
  overlay(`<h2>🛡️ Safety check</h2><p style="font-size:16px">${esc(a.message)}</p><p><b>Are you okay?</b></p><div class="timer"><i id="sbar" style="width:100%"></i></div>
    <p class="small muted">If you don't respond, we automatically alert your trusted contact with a live tracking link.</p>
    <div class="row" style="gap:10px"><button class="btn red" id="s2">🆘 I need help</button><button class="btn" id="s1">I'm safe</button></div>`);
  $('#overlay').dataset.safety = '1';
  const h = setInterval(() => { const b = $('#sbar'); if (!b) return clearInterval(h); b.style.width = Math.max(0, (a.expiresAt - Date.now()) / total * 100) + '%'; }, 250);
  const send = async (action) => { clearInterval(h); closeOverlay(); try { await api(`/rides/${a.rideId}/safety`, 'POST', { action }); toast(action === 'safe' ? 'Glad you are safe. Monitoring continues.' : '🆘 Alert sent to your trusted contact'); } catch (e) { toast(e.message); } };
  $('#s1').onclick = () => send('safe'); $('#s2').onclick = () => send('sos');
}

/* ---------- AI ride assistant: type or speak a booking in English / Hindi / Kannada ---------- */
const AI = { lang: 'en' };
const AI_EX = { en: ['Auto for women to Indiranagar', 'Book a cab from MG Road to the airport', 'Bike to Koramangala'], hi: ['इंदिरानगर तक ऑटो चाहिए', 'एमजी रोड से कोरमंगला तक कैब'], kn: ['ಇಂದಿರಾನಗರಕ್ಕೆ ಆಟೋ ಬೇಕು', 'ಕೋರಮಂಗಲಕ್ಕೆ ಬೈಕ್'] };
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
function openAssistant() {
  overlay(`<div class="row"><h2 style="margin:0">✨ Go Easy AI</h2><button class="iconbtn" id="acl">✕</button></div>
    <p class="small muted" style="margin:4px 0 8px">Tell me where you want to go and which vehicle. I'll set up the booking.</p>
    <div class="seg" id="al">${[['en', 'English'], ['hi', 'हिन्दी'], ['kn', 'ಕನ್ನಡ']].map(([k, l]) => `<button data-l="${k}" class="${AI.lang === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div id="achat" class="achat"><div class="abub ai">Hi ${esc(me ? me.name : '')}! Where would you like to go?</div></div>
    <div class="chips" id="aex">${AI_EX[AI.lang].map((t) => `<button>${esc(t)}</button>`).join('')}</div>
    <div class="row" style="gap:8px"><input id="atx" placeholder="Type here…" style="flex:1;margin:0"><button class="iconbtn" id="amic" title="Speak">🎤</button><button class="iconbtn" id="asend">➤</button></div>`);
  $('#acl').onclick = closeOverlay;
  $('#al').querySelectorAll('button').forEach((b) => b.onclick = () => { AI.lang = b.dataset.l; openAssistant(); });
  $('#aex').querySelectorAll('button').forEach((b) => b.onclick = () => aiSend(b.textContent));
  $('#asend').onclick = () => aiSend($('#atx').value);
  $('#atx').onkeydown = (e) => { if (e.key === 'Enter') aiSend($('#atx').value); };
  $('#amic').onclick = () => {
    if (!SpeechRec) return toast('Voice input needs Chrome, Edge or Safari. Please type instead.');
    if (AI.rec) { try { AI.rec.stop(); } catch {} return; }
    const rec = AI.rec = new SpeechRec(); let heard = '', failed = false;
    rec.lang = { en: 'en-IN', hi: 'hi-IN', kn: 'kn-IN' }[AI.lang]; rec.interimResults = true; rec.continuous = false;
    rec.onstart = () => { const m = $('#amic'); if (m) m.textContent = '🔴'; const x = $('#atx'); if (x) x.placeholder = 'Listening… speak now'; };
    rec.onresult = (e) => { let t = ''; for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript; heard = t; const x = $('#atx'); if (x) x.value = t; };
    rec.onerror = (e) => { failed = true; toast(voiceHelp(e.error)); };
    rec.onend = () => { AI.rec = null; const m = $('#amic'), x = $('#atx'); if (m) m.textContent = '🎤'; if (x) x.placeholder = 'Type here…'; if (heard.trim() && !failed) aiSend(heard, true); else if (!failed) toast("I didn't hear anything. Tap the mic and try again."); };
    try { rec.start(); } catch (e) { AI.rec = null; toast('Could not start the microphone: ' + e.message); }
  };
}
function voiceHelp(code) {
  return { 'not-allowed': 'The microphone is blocked. Allow it for this site (lock icon in the address bar) and try again.', 'service-not-allowed': 'The microphone is blocked. Allow it for this site (lock icon in the address bar) and try again.',
    'no-speech': "I didn't hear anything. Tap the mic and try again.", 'audio-capture': 'No microphone was found on this device.', network: 'Voice needs an internet connection to the speech service. Check your connection or type instead.', aborted: 'Listening stopped.' }[code] || 'Voice input failed (' + code + '). Please type instead.';
}
const fmtAt = (ts) => new Date(ts).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
function aiBubble(cls, html) { const c = $('#achat'); if (!c) return null; const d = document.createElement('div'); d.className = 'abub ' + cls; d.innerHTML = html; c.appendChild(d); c.scrollTop = c.scrollHeight; return d; }
async function aiSend(text, spoken) {
  text = (text || '').trim(); if (!text) return;
  $('#atx').value = ''; aiBubble('me', esc(text)); const wait = aiBubble('ai', '<span class="muted">Thinking…</span>');
  try {
    const r = await api('/ai/assist', 'POST', { text, lang: AI.lang, city: (P.cur && P.cur.label) || '' });
    wait.innerHTML = esc(r.reply || 'Okay.') + (r.source === 'claude' ? '' : '');
    if (spoken && 'speechSynthesis' in window) { const u = new SpeechSynthesisUtterance(r.reply || ''); u.lang = { en: 'en-IN', hi: 'hi-IN', kn: 'kn-IN' }[AI.lang]; speechSynthesis.speak(u); }
    if (r.intent === 'book' && r.drop) {
      const w2 = aiBubble('ai', '<span class="muted">Finding the places…</span>');
      const ref = P.cur || { lat: DEFAULT_CENTER[0], lng: DEFAULT_CENTER[1] };
      const named = r.pickup && r.pickup !== 'current';
      const [pk, dr] = await Promise.all([named ? geocode(r.pickup, ref) : null, geocode(r.drop, ref)]);
      let pick = named ? pk[0] : (P.cur ? { ...P.cur } : null);
      if (!pick && P.cur) pick = { ...P.cur };
      let drop = dr[0];
      if (pick && dr.length) drop = dr.slice().sort((a, b) => haversine(pick, a) - haversine(pick, b))[0]; // nearest match to the pickup
      if (!pick) { w2.textContent = 'I need your pickup spot. Turn on live location or tell me where to start.'; return; }
      if (!drop) { w2.textContent = `I couldn't find “${r.drop}”. Try a nearby landmark, or use Where to? and Choose on map.`; return; }
      if (r.when && !r.at) { w2.textContent = `I couldn't understand the time “${r.when}”. Try “6 pm” or “tomorrow 7 am”.`; return; }
      const stops = [{ label: pick.label, lat: pick.lat, lng: pick.lng }, { label: drop.label, lat: drop.lat, lng: drop.lng }];
      const resetStops = () => { P.pool = false; P.suggKey = null; P.sched = null; P.stops = [{ label: '', lat: null, lng: null }, { label: '', lat: null, lng: null }]; P.cur && (P.stops[0] = { ...P.cur }); };
      if (!r.vehicle) { // no vehicle named: go straight to the vehicle list (no extra button)
        P.stops = stops; P.sched = r.at || null; w2.textContent = 'Which vehicle would you like? Opening the list…'; closeOverlay(); return passengerVehicles();
      }
      const vt = r.vehicle, vl = (VEH[vt] || {}).label || vt;
      w2.innerHTML = `Booking <b>${esc(vl)}</b>${r.at ? ' for <b>' + esc(fmtAt(r.at)) + '</b>' : ''}…<br><span class="small muted">📍 ${esc(pick.label)}<br>🏁 ${esc(drop.label)}</span>`;
      try {
        const res = await api('/rides', 'POST', { stops, vehicleType: vt, payment: P.payment || 'cash', scheduledAt: r.at || undefined });
        closeOverlay(); resetStops();
        if (res.ride.status === 'scheduled') { toast('📅 ' + vl + ' scheduled for ' + fmtAt(res.ride.scheduledAt)); passengerHome(); } else { ride = res.ride; passengerRide(); }
      } catch (e) { w2.textContent = e.message; }
    }
  } catch (e) { wait.textContent = e.message; }
}

/* ================= DRIVER ================= */
const D = { online: false, pos: null, offers: [], watch: null, hb: null, sim: null, simOn: true, tick: null, speed: 1 };
const dNav = (cur) => navBar([['home', '🏠', 'Home'], ['earn', '💰', 'Earn'], ['card', '🃏', 'Card'], ['fb', '💬', 'Feedback'], ['set', '⚙️', 'Settings']], cur);
function bindDNav() { ROOT.querySelectorAll('[data-n]').forEach((b) => b.onclick = () => ({ home: driverHome, earn: driverEarnings, card: driverCard, fb: driverFeedback, set: driverSettings }[b.dataset.n]())); }
const tenure = (t) => { const d = Math.floor((Date.now() - t) / 864e5); return d >= 365 ? Math.floor(d / 365) + (d >= 730 ? ' years' : ' year') : d >= 30 ? Math.floor(d / 30) + ' mo' : d + (d === 1 ? ' day' : ' days'); };
const vimg = (v, big) => v.photo ? `<img class="vphoto" src="${v.photo}">` : `<div class="vphoto">${VEH[v.type].icon}</div>`;

const countUp = (el, v, fmt = inr) => { if (!el) return; if (GE.reduced()) { el.textContent = fmt(v); return; } const t0 = performance.now(); (function f(t) { const k = Math.min(1, (t - t0) / 800); el.textContent = fmt(v * (1 - Math.pow(1 - k, 3))); if (k < 1 && document.body.contains(el)) requestAnimationFrame(f); })(t0); };
function wellText() {
  const m = D.onlineSince ? Math.floor((Date.now() - D.onlineSince) / 60000) : 0;
  if (m >= 600) return '🛑 You have been online 10+ hours. Please take a proper break. Your earnings will still be here.';
  if (m >= 90) return `☕ ${Math.floor(m / 60)}h ${m % 60}m online. Time for a 10-minute break and some chai?`;
  if (m >= 45) return '💧 Sip some water and stretch your shoulders. Quick one.';
  return ['😎 Quiet right now. Play a quick game or check the hot zones.', '🧘 Roll your shoulders. Unclench your jaw. Zero rage.', '🫖 Tea stall nearby? Good time for a sip while requests warm up.'][Math.floor(Date.now() / 60000) % 3];
}
function drawHeat() {
  if (!map || !D.pos || !$('#hz')) return;
  if (L_.heat) map.removeLayer(L_.heat);
  const g = L.layerGroup(), bucket = Math.floor(Date.now() / 6e5), rnd = (i) => { const x = Math.sin(bucket * 9301 + i * 49297) * 233280; return x - Math.floor(x); }, zones = [];
  for (let i = 0; i < 6; i++) {
    const ang = rnd(i) * 6.283, km = 0.5 + rnd(i + 11) * 2.6, k = 0.3 + rnd(i + 23) * 0.7;
    const lat = D.pos.lat + Math.sin(ang) * km / 111, lng = D.pos.lng + Math.cos(ang) * km / (111 * Math.cos(D.pos.lat * Math.PI / 180));
    zones.push({ lat, lng, k, km, ang });
    L.circle([lat, lng], { radius: 260 + k * 220, color: '#FF4D9D', weight: 2, fillColor: '#FF4D9D', fillOpacity: 0.12 + k * 0.3, className: 'heat' }).addTo(g);
    L.marker([lat, lng], { icon: L.divIcon({ html: `<div class="tag bad">🔥${Math.round(k * 9)}</div>`, className: '', iconSize: [40, 20], iconAnchor: [20, 10] }) }).addTo(g);
  }
  g.addTo(map); L_.heat = g;
  const top = zones.sort((a, b) => b.k - a.k)[0], dir = ['E', 'NE', 'N', 'NW', 'W', 'SW', 'S', 'SE'][Math.round(top.ang / (Math.PI / 4)) % 8];
  $('#hz').innerHTML = `<div class="nudge"><span style="font-size:26px">🔥</span><div style="flex:1">Requests are rising ${top.km.toFixed(1)} km ${dir}. Move there for more rides.<div class="small" style="font-weight:600">Demand zones are simulated for this demo.</div></div><button id="gz">Go</button></div>`;
  $('#gz').onclick = () => { sendLoc(top.lat, top.lng); map.setView([top.lat, top.lng], 14); toast('📍 Moved to the hot zone'); };
}
async function driverHome() {
  parkMap(); clearMap(); if (D.hub) { D.hub.destroy(); D.hub = null; } clearInterval(D.wt);
  const st = await api('/driver/stats').catch(() => ({ trips: 0, rating: null, joinedAt: me.joinedAt, today: { trips: 0, amount: 0 }, lifetime: 0, daily: [] }));
  const goal = +(LS.get('ge_goal') || 1000), earned = st.today.amount, pct = Math.min(100, Math.round((earned / goal) * 100)), first = esc((me.name || '').split(' ')[0]);
  const quests = [['Complete 3 rides today', st.today.trips, 3, '₹50 bonus (demo)'], ['Earn ' + inr(goal) + ' today', earned, goal, 'Fuel voucher (demo)']];
  ROOT.innerHTML = `<div class="top"><div class="row"><div class="logo">🚖 Go Easy Driver</div><span class="chip-user">${D.online ? '● Online' : '○ Offline'}</span></div><h1 class="greet">${D.online ? 'You’re live, ' : 'Ready, '}${first}?</h1><span class="promise">Fair pay. Clear earnings. No wasted waiting.</span></div>
    <div class="content">
    <div class="card"><div class="row" style="align-items:center;gap:12px"><div style="min-width:0"><div class="small muted">Today, after our 20% fee</div><div class="big-num" id="earn" style="font-size:46px;line-height:1.05">₹0</div><div class="small muted">${st.today.trips} trips · goal ${inr(goal)}</div></div><div class="ring" style="--p:${pct}"><div><span><b>${pct}%</b>of goal</span></div></div></div></div>
    <div id="slw"></div>
    ${D.online ? `<div class="nudge" id="wn" style="margin-top:14px"></div><div class="mapcap" id="mc"></div><div id="hz"></div>
      <div class="card"><h3 style="font-size:16px">🎯 Quests</h3>${quests.map(([t, c, n, rw]) => `<div class="chal ${c >= n ? 'done' : ''}"><span class="ck">${c >= n ? '✓' : ''}</span><div style="flex:1">${esc(t)}<div class="xp" style="margin:4px 0 0"><i><b style="width:${Math.min(100, Math.round((c / n) * 100))}%"></b></i></div></div><span class="rw">${esc(rw)}</span></div>`).join('')}<p class="small muted" style="margin:8px 0 0">Rewards never pressure you to overwork. Break reminders are on.</p></div>
      <div id="hubw"></div>`
      : `<div class="card row" style="gap:14px;margin-top:14px">${vimg(me.vehicle)}<div style="flex:1"><h3 style="margin:0">${me.avatar ? me.avatar + ' ' : ''}${esc(me.name)}</h3>${me.gender === 'female' ? '<span class="tag ok">Women driver · verified</span>' : ''}<div class="small muted">${VEH[me.vehicle.type].label} · ${esc(me.vehicle.model)} · ${esc(me.vehicle.plate)}</div></div></div>
      <div class="stats"><div class="stat"><b>${st.trips}</b><span class="small muted">Trips</span></div><div class="stat"><b>${st.rating ? '★ ' + st.rating : '—'}</b><span class="small muted">Rating</span></div><div class="stat"><b>${tenure(st.joinedAt)}</b><span class="small muted">With us</span></div></div>
      <p class="small muted">Slide to go online. Games, hot zones and quests unlock while you wait, and lock the moment a trip starts.</p>`}
    </div>${dNav('home')}`;
  bindDNav(); countUp($('#earn'), earned);
  GE.slider($('#slw'), { label: D.online ? 'Slide to go offline' : 'Slide to go online', icon: D.online ? '■' : '▶', off: D.online, onDone: toggleOnline });
  if (D.online) {
    placeMap($('#mc')); if (D.pos) { mark('me', D.pos, emoji(VEH[me.vehicle.type].icon)); map.setView([D.pos.lat, D.pos.lng], 14); } map.off('click'); map.on('click', (e) => { if (!ride) { sendLoc(e.latlng.lat, e.latlng.lng); drawHeat(); } });
    drawHeat(); const wn = () => { const e = $('#wn'); if (e) e.textContent = wellText(); }; wn(); D.wt = setInterval(wn, 30000);
    D.hub = GE.hub($('#hubw'), { mode: 'driver', heading: 'Quiet right now? Make it count.', extra: { trips: st.trips } });
    showOffer();
  } else if (DEMO) showOffer();
}
function sendLoc(lat, lng, heading = 0, speed = 0) {
  D.pos = { lat, lng, heading, speed }; socket.emit('driver:location', D.pos);
  if (ride) { observeSpeed(D.pos, ride.id + ride.status); applyLive(ride, D.pos); }
  if (map) { mark('me', D.pos, emoji(VEH[me.vehicle.type].icon)); }
}
function startGps() {
  if (navigator.geolocation && D.watch == null) D.watch = navigator.geolocation.watchPosition((p) => { if (!D.sim) { D.pos = { lat: p.coords.latitude, lng: p.coords.longitude, heading: p.coords.heading || 0 }; } }, () => toast('GPS unavailable — tap the map to set your position'), { enableHighAccuracy: true });
  if (!D.hb) D.hb = setInterval(() => { if (D.online && D.pos && !D.sim) { socket.emit('driver:location', D.pos); if (map && L_.markers.me) L_.markers.me.setLatLng([D.pos.lat, D.pos.lng]); } }, 3000); // GPS ping every 3 s
}
async function toggleOnline() {
  const next = !D.online;
  try {
    if (next && !D.pos) { const p = await locate(); D.pos = p ? { lat: p.lat, lng: p.lng, heading: 0 } : { lat: DEFAULT_CENTER[0], lng: DEFAULT_CENTER[1], heading: 0 }; if (!p) toast('GPS not available — using a demo location. Tap the map to move.'); }
    await api('/driver/status', 'POST', { online: next, lat: D.pos && D.pos.lat, lng: D.pos && D.pos.lng });
    D.online = next; D.onlineSince = next ? Date.now() : null; if (next) { startGps(); socket.emit('driver:location', D.pos); const { offers } = await api('/driver/offers'); D.offers = offers; } else D.offers = [];
    driverHome();
  } catch (e) { toast(e.message); }
}
function showOffer() {
  clearInterval(D.tick);
  D.offers = D.offers.filter((o) => o.expiresAt > Date.now());
  if ((!D.online && !DEMO) || ride || !D.offers.length) { if ($('#overlay').dataset.offer) { closeOverlay(); delete $('#overlay').dataset.offer; } if (D.hub) D.hub.resume(); return; }
  const o = D.offers[0], tot = 20000, fee = Math.round(o.fare * 0.2), net = o.fare - fee;
  if (D.hub) D.hub.pause('🔔 Ride request! Games are paused.');
  if (D.lastOffer !== o.id) { D.lastOffer = o.id; GE.beep([660, 880, 1100]); GE.haptic(120); try { if ('speechSynthesis' in window && !GE.reduced()) speechSynthesis.speak(new SpeechSynthesisUtterance('New ride request')); } catch {} }
  overlay(`<div class="offer"><div class="row"><h2 style="margin:0">🔔 New ride</h2><span class="tag">${VEH[o.vehicleType].icon} ${VEH[o.vehicleType].label}${o.pool ? ' · 👥 Pool' : ''}</span></div>
    <div class="timer"><i id="tbar" style="width:100%"></i></div>
    <div style="text-align:center"><div class="small muted">You earn</div><div class="money">${inr(net)}</div><div class="fee">${inr(o.fare)} fare − ${inr(fee)} platform fee (20%). Shown in full, nothing hidden.</div></div>
    <div class="legs"><div><b>${o.distToPickup != null ? o.distToPickup + ' km' : '—'}</b>to pickup</div><div><b>${o.km} km</b>trip distance</div></div>
    <div class="kv" style="margin:6px 0"><span>Pickup</span><b>${esc(o.stops[0].label)}</b>${o.stops.slice(1, -1).map((s, i) => `<span>Stop ${i + 1}</span><span>${esc(s.label)}</span>`).join('')}<span>Drop</span><b>${esc(o.stops[o.stops.length - 1].label)}</b><span>Payment</span><span>${o.payment}</span></div>
    <div id="sl"></div><button class="btn light" id="rj">Not now (no penalty)</button></div>`);
  $('#overlay').dataset.offer = '1';
  const bar = () => { const left = o.expiresAt - Date.now(); const b = $('#tbar'); if (b) b.style.width = Math.max(0, left / tot * 100) + '%'; if (left <= 0) { clearInterval(D.tick); D.offers = D.offers.filter((x) => x.id !== o.id); showOffer(); } };
  D.tick = setInterval(bar, 250);
  $('#rj').onclick = async () => { D.offers = D.offers.filter((x) => x.id !== o.id); api(`/rides/${o.id}/reject`, 'POST').catch(() => {}); showOffer(); };
  GE.slider($('#sl'), { label: 'Swipe to accept', icon: '➜', onDone: async () => { try { ride = (await api(`/rides/${o.id}/accept`, 'POST')).ride; D.offers = []; closeOverlay(); delete $('#overlay').dataset.offer; if (D.hub) { D.hub.destroy(); D.hub = null; } clearInterval(D.wt); driverTrip(); } catch (e) { toast(e.message); D.offers = D.offers.filter((x) => x.id !== o.id); showOffer(); } } });
}function driverTrip() {
  const r = ride, last = r.stops[r.stops.length - 1];
  if (r.status === 'payment') return driverPayment();
  if (!$('#sh')) { ROOT.innerHTML = `<div class="top"><div class="logo">Go Easy</div><div class="sub" id="ts"></div></div><div class="mapbox" id="mb"></div><div class="sheet" id="sh"></div>`; placeMap($('#mb')); clearMap(); drawStops(r.stops); drawRoute(r.geometry, false); map.off('click'); const g = D.pos || r.stops[0]; map.setView([g.lat, g.lng], 14); mark('me', g, emoji(VEH[me.vehicle.type].icon)); }
  $('#ts').textContent = { matched: 'Ride accepted', arriving: 'Heading to pickup', arrived: 'Waiting for passenger', in_trip: 'Trip in progress' }[r.status];
  const p = r.passenger, toPickup = ['matched', 'arriving', 'arrived'].includes(r.status);
  const wps = r.stops.slice(1, -1);
  const link = toPickup ? mapsLink(r.stops[0], D.pos) : mapsLink(last, r.stops[0], wps);
  let b = stepBar(r.status) + `<div class="card"><div class="row"><div><b>${esc(p.name)}</b> ${p.rating ? '★ ' + p.rating : ''}<div class="small">📞 <a href="tel:${esc(p.phone)}">${esc(p.phone)}</a></div></div><span class="price">${inr(r.fare)}</span></div>
    <div class="kv small" style="margin-top:8px"><span>Pickup</span><span>${esc(r.stops[0].label)}</span>${wps.map((s, i) => `<span>Stop ${i + 1}</span><span>${esc(s.label)}</span>`).join('')}<span>Drop</span><span>${esc(last.label)}</span><span>Payment</span><span>${r.payment}</span>${r.isPool && r.pool ? `<span>Pool</span><span>👥 ${esc(r.pool.rider.name)} joins ~${r.pool.boardsAfterM} m into the trip</span>` : ''}${r.match ? `<span>AI match</span><span>${r.match.score}/100 (${r.match.km} km away)</span>` : ''}<span>ETA</span><b id="eta">…</b></div></div>`;
  if (['matched', 'arriving', 'in_trip'].includes(r.status)) b += `<a class="btn" id="gm" href="${link}" target="_blank" rel="noopener">🧭 Continue with Google Maps</a>`;
  if (['matched', 'arriving'].includes(r.status)) b += `<button class="btn light" id="ar">I've arrived at pickup</button>`;
  if (r.status === 'arrived') b += `<input id="otp" inputmode="numeric" maxlength="4" placeholder="Enter passenger's 4-digit OTP"><button class="btn" id="st">Start ride</button>`;
  if (r.status === 'in_trip') b += `<button class="btn red" id="en">End trip</button>`;
  b += `<label class="small" style="display:flex;gap:8px;align-items:center;margin-top:12px"><input type="checkbox" id="sm" style="width:auto;margin:0" ${D.simOn ? 'checked' : ''}> Simulate driving along the route (demo mode)</label>
    <div class="row small" style="margin-top:6px"><span class="muted">Demo speed</span><select id="spd" style="width:auto;margin:0">${[1, 3, 5, 10].map((s) => `<option value="${s}" ${D.speed === s ? 'selected' : ''}>${s}× ${s === 1 ? '(real city traffic speed)' : 'fast-forward (ETA shortens too)'}</option>`).join('')}</select></div>`;
  if (['matched', 'arriving', 'arrived'].includes(r.status)) b += `<button class="btn light" id="cx">Cancel & release ride</button>`;
  $('#sh').innerHTML = b;
  const act = async (a, body) => { try { stopSim(); ride = (await api(`/rides/${r.id}/${a}`, 'POST', body)).ride; driverTrip(); } catch (e) { toast(e.message); startSim(); } };
  const gm = $('#gm'); if (gm) gm.onclick = () => { if (r.status === 'matched') api(`/rides/${r.id}/navigate`, 'POST').catch(() => {}); };
  const ar = $('#ar'); if (ar) ar.onclick = () => act('arrived');
  const st = $('#st'); if (st) st.onclick = () => act('start', { otp: $('#otp').value });
  const en = $('#en'); if (en) en.onclick = () => act('end');
  const cx = $('#cx'); if (cx) cx.onclick = async () => { if (confirm('Release this ride? It will be offered to other drivers.')) { stopSim(); try { await api(`/rides/${r.id}/cancel`, 'POST'); } catch (e) { toast(e.message); } } };
  if (r.bot) { // demo autopilot is driving: no manual controls
    stopSim();
    ['#gm', '#ar', '#st', '#otp', '#en', '#cx'].forEach((s) => { const e = $(s); if (e) e.remove(); });
    ['#sm', '#spd'].forEach((s) => { const e = $(s); if (e) (e.closest('label') || e.closest('.row') || e).remove(); });
    $('#sh').insertAdjacentHTML('beforeend', '<p class="small muted" style="margin-top:10px">🤖 Demo autopilot is driving this ride, so you don’t need to tap anything.</p>');
    return;
  }
  $('#sm').onchange = (e) => { D.simOn = e.target.checked; D.simOn ? startSim() : stopSim(); };
  $('#spd').onchange = (e) => { D.speed = +e.target.value; if (D.simOn) startSim(); };
  startSim();
}
function driverPayment() {
  const r = ride; stopSim(); parkMap();
  ROOT.innerHTML = `<div class="top"><div class="logo">Collect payment</div><div class="sub">Trip ended</div></div><div class="content" style="text-align:center">
    <div class="card"><div class="muted">Amount due</div><div class="price" style="font-size:40px">${inr(r.fare)}</div><div class="small muted">${r.km} km · ${esc(r.passenger.name)}</div></div>
    ${r.payment === 'online' ? `<div class="card"><h3>Passenger pays online</h3><div class="qr" id="qr"></div><p class="small muted">Ask the passenger to scan this QR with any UPI app.</p></div>` : `<div class="card"><h3>💵 Collect cash</h3><p class="muted">Passenger chose to pay cash.</p></div>`}
    <button class="btn" id="pd">${r.payment === 'online' ? 'Payment received' : 'Cash collected'}</button></div>`;
  if (r.payment === 'online') new QRCode($('#qr'), { text: `upi://pay?pa=goeasy@upi&pn=Go%20Easy&am=${r.fare}&cu=INR&tn=Ride%20${r.id}`, width: 190, height: 190 });
  $('#pd').onclick = async () => { try { await api(`/rides/${r.id}/paid`, 'POST'); } catch (e) { toast(e.message); } };
}

/* driving simulator: streams GPS along the real route */
function stopSim() { if (D.sim) { clearInterval(D.sim); D.sim = null; } }
async function osrmPath(a, b) { try { const j = await (await fetch(`https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson`)).json(); return j.routes[0].geometry.coordinates.map(([lng, lat]) => ({ lat, lng })); } catch { return [a, b]; } }
function densify(path, step = 0.09) { const out = []; for (let i = 0; i < path.length - 1; i++) { const a = path[i], b = path[i + 1], n = Math.max(1, Math.ceil(haversine(a, b) / step)); for (let k = 0; k < n; k++) out.push({ lat: a.lat + (b.lat - a.lat) * k / n, lng: a.lng + (b.lng - a.lng) * k / n }); } out.push(path[path.length - 1]); return out; }
// Points spaced exactly stepKm apart along the polyline, so the vehicle moves at a constant real speed.
function resample(path, stepKm) {
  const out = [path[0]]; let carry = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1], seg = haversine(a, b); let d = stepKm - carry;
    while (d <= seg) { const t = d / seg; out.push({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t }); d += stepKm; }
    carry = seg - (d - stepKm);
  }
  out.push(path[path.length - 1]); return out;
}
async function startSim() {
  stopSim();
  const r = ride; if (!D.simOn || !r || !['matched', 'arriving', 'in_trip'].includes(r.status)) return;
  const from = D.pos || r.stops[0]; let path;
  if (r.status === 'in_trip') {
    let geo = r.geometry;
    if (D.pos) { const { bi } = remainingAlong(geo, D.pos); geo = geo.slice(bi); } // resume from where the vehicle is
    path = geo.map(([lat, lng]) => ({ lat, lng }));
    if (path.length < 2) path = [from, from];
  } else if (r.pickupGeometry && r.pickupGeometry.length > 1) {
    let geo = r.pickupGeometry;
    if (D.pos) { const { bi } = remainingAlong(geo, D.pos); geo = geo.slice(bi); }
    path = geo.map(([lat, lng]) => ({ lat, lng }));
    if (path.length < 2) path = [from, r.stops[0]];
  } else { path = await osrmPath(from, r.stops[0]); }
  if (!ride || ride.id !== r.id || ride.status !== r.status) return;
  if (map) { if (r.status === 'in_trip') drawRoute(r.geometry, true); else drawRoute(path.map((p) => [p.lat, p.lng]), true); }
  const kmh = (r.kmh || 18) * (D.speed || 1), pts = resample(path, kmh / 3600); let i = 0; // 25 km/h x chosen demo speed, one point per second
  if (D.sim) { clearInterval(D.sim); D.sim = null; } // another startSim may have finished its await first
  const h = D.sim = setInterval(() => {
    if (D.sim !== h) { clearInterval(h); return; } // superseded by a newer loop: stop quietly, never touch the new one
    if (i >= pts.length) { clearInterval(h); D.sim = null; toast(r.status === 'in_trip' ? 'Reached destination — tap End trip' : 'Reached pickup — tap “I’ve arrived”'); return; }
    const a = pts[i], n = pts[Math.min(i + 1, pts.length - 1)];
    sendLoc(a.lat, a.lng, Math.atan2(n.lng - a.lng, n.lat - a.lat) * 180 / Math.PI, kmh);
    i++;
  }, 1000); // GPS every second
}

async function driverEarnings() {
  parkMap(); ROOT.innerHTML = `<div class="top"><div class="logo">Earnings</div><h1 class="greet">Every rupee, shown</h1><span class="promise">Fair pay. No hidden cuts.</span></div><div class="content" id="ct"><div class="spin"></div></div>${dNav('earn')}`; bindDNav();
  const s = await api('/driver/stats'), gross = (n) => Math.round(n / 0.8), week = s.daily.filter((d) => Date.now() - d.date < 7 * 864e5).reduce((a, d) => a + d.amount, 0);
  if (!$('#ct')) return;
  $('#ct').innerHTML = `<div class="stats" style="grid-template-columns:1fr 1fr"><div class="stat"><span class="small muted">Today</span><b>${inr(s.today.amount)}</b><span class="small muted">${s.today.trips} trips</span></div><div class="stat"><span class="small muted">Last 7 days</span><b>${inr(week)}</b><span class="small muted">after fee</span></div></div>
    <div class="card"><h3 style="font-size:16px">🧾 How today adds up</h3><div class="kv"><span>Passenger fares</span><b>${inr(gross(s.today.amount))}</b><span>Go Easy fee (20%)</span><b>−${inr(gross(s.today.amount) - s.today.amount)}</b><span>You keep</span><b>${inr(s.today.amount)}</b></div><p class="small muted" style="margin:8px 0 0">The fee is flat: 20% on every ride, no other deductions.</p></div>
    <button class="btn" id="co" ${s.today.amount ? '' : 'disabled'}>⚡ Cash out ${inr(s.today.amount)} now (demo)</button>
    <h3 class="sect">Trip by trip</h3><div id="th"><div class="spin"></div></div>
    <h3 class="sect">Daily totals</h3>${s.daily.map((d) => `<div class="hist row"><span>${new Date(d.date).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}<div class="small muted">${d.trips} trips</div></span><b>${inr(d.amount)}</b></div>`).join('') || '<p class="muted">Complete rides to see daily earnings.</p>'}
    <p class="small muted">Lifetime: ${inr(s.lifetime)} over ${s.trips} trips.</p>`;
  const co = $('#co'); if (co) co.onclick = () => { GE.confetti(1600); toast('💸 ' + inr(s.today.amount) + ' on its way to your UPI (demo, no real transfer)'); };
  api('/rides/history').then(({ rides }) => { const el = $('#th'); if (!el) return; el.innerHTML = rides.filter((r) => r.status === 'completed').slice(0, 8).map((r) => `<div class="hist"><div class="row"><b>${esc(r.stops[r.stops.length - 1].label.split(',')[0])}</b><b>${inr(r.fare * 0.8)}</b></div><div class="small muted">${new Date(r.completedAt || r.createdAt).toLocaleString()} · fare ${inr(r.fare)} − fee ${inr(r.fare * 0.2)}</div></div>`).join('') || '<p class="muted small">No completed trips yet.</p>'; }).catch(() => {});
}
async function driverCard() {
  parkMap(); ROOT.innerHTML = `<div class="top"><div class="logo">Your card</div><h1 class="greet">Player stats</h1></div><div class="content" id="ct"><div class="spin"></div></div>${dNav('card')}`; bindDNav();
  const s = await api('/driver/stats').catch(() => ({ trips: 0, rating: null })), pf = GE.profile({ trips: s.trips });
  if (!$('#ct')) return;
  const extra = [['⭐', '4.8+ rating', (s.rating || 0) >= 4.8], ['🏁', '100 trips', s.trips >= 100], ['🛡️', 'Docs verified', true]];
  $('#ct').innerHTML = collCard(me.name, me.avatar, pf, (s.rating ? '★ ' + s.rating + ' · ' : '') + s.trips + ' trips') +
    `<div class="card"><h3 style="font-size:16px">📄 Documents</h3><div class="kv"><span>Driving licence</span><b>✔ Verified</b><span>Vehicle RC</span><b>✔ Verified</b><span>Insurance</span><b>✔ Valid</b></div><p class="small muted" style="margin:6px 0 0">Demo data: documents are not checked in this prototype.</p></div>
    <h3 class="sect">Badges</h3>${badgeGrid({ badges: extra.map(([i, n, ok]) => ({ i, n, ok })).concat(pf.badges.slice(0, 5)) })}
    <h3 class="sect">Rewards this week</h3><div class="card"><div class="kv"><span>XP earned</span><b>${pf.week}</b><span>Day streak</span><b>${pf.streak} 🔥</b><span>Games played</span><b>${pf.plays}</b></div></div>`;
}async function driverFeedback() {
  parkMap(); ROOT.innerHTML = `<div class="top"><div class="logo">Passenger feedback</div></div><div class="content" id="ct"><div class="spin"></div></div>${dNav('fb')}`; bindDNav();
  const { feedback } = await api('/driver/feedback');
  $('#ct').innerHTML = feedback.map((f) => `<div class="card"><div class="row"><b>${esc(f.from)}</b><span>${'★'.repeat(f.stars)}${'☆'.repeat(5 - f.stars)}</span></div>${f.problem ? `<span class="tag bad">${esc(f.problem)}</span>` : ''}<p style="margin:6px 0">${esc(f.comment) || '<span class="muted">No comment</span>'}</p><div class="small muted">${new Date(f.at).toLocaleString()}</div></div>`).join('') || '<p class="muted">No feedback yet.</p>';
}
function driverSettings(tab = 'rides') {
  parkMap();
  ROOT.innerHTML = `<div class="top"><div class="logo">Settings</div></div><div class="content"><div class="seg" style="flex-wrap:wrap">${[['rides', 'Ride details'], ['profile', 'Profile'], ['help', 'Help'], ['more', 'More']].map(([k, l]) => `<button data-t="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div><div id="tc"></div></div>${dNav('set')}`;
  bindDNav(); ROOT.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => driverSettings(b.dataset.t));
  const tc = $('#tc');
  if (tab === 'rides') { tc.innerHTML = '<div class="spin"></div>'; api('/rides/history').then(({ rides }) => { tc.innerHTML = rides.map((r) => `<div class="hist" data-id="${r.id}"><div class="row"><b>${new Date(r.createdAt).toLocaleString()}</b><span class="tag ${r.status === 'completed' ? 'ok' : 'bad'}">${r.status}</span></div><div class="small">${esc(r.stops[0].label.split(',')[0])} → ${esc(r.stops[r.stops.length - 1].label.split(',')[0])}</div><div class="row small"><span class="muted">${r.km} km · ${r.payment}</span><b>${r.status === 'completed' ? inr(r.fare * 0.8) : '—'}</b></div></div>`).join('') || '<p class="muted">No rides yet.</p>'; tc.querySelectorAll('.hist').forEach((h) => h.onclick = () => tripDetail(rides.find((x) => x.id === h.dataset.id))); }); }
  if (tab === 'profile') {
    tc.innerHTML = `<div class="card"><div class="row" style="gap:12px">${vimg(me.vehicle)}<div style="flex:1"><label class="small muted">Change vehicle picture</label><input id="ph" type="file" accept="image/*"></div></div>
      <input id="en" value="${esc(me.name)}" placeholder="Name"><input id="ep" value="${esc(me.phone)}" placeholder="Phone"><input id="vm" value="${esc(me.vehicle.model)}" placeholder="Vehicle model"><input id="vp" value="${esc(me.vehicle.plate)}" placeholder="Plate"><button class="btn" id="sv">Save changes</button></div>`;
    $('#sv').onclick = async () => { try { const f = $('#ph').files[0]; me = (await api('/me', 'PUT', { name: $('#en').value, phone: $('#ep').value, vehicle: { model: $('#vm').value, plate: $('#vp').value, photo: f ? await shrink(f) : undefined } })).user; toast('Profile updated'); driverSettings('profile'); } catch (e) { toast(e.message); } };
  }
  if (tab === 'help') tc.innerHTML = `<div class="card"><h3>Help</h3><p><b>Not receiving rides?</b><br><span class="small muted">Make sure you tapped “Start accepting rides”, GPS is on, and you are within 8 km of passengers. Requests ring drivers within 2 km first.</span></p><p><b>Passenger OTP not working?</b><br><span class="small muted">Ask the passenger for the 4-digit OTP in their app. It is the same for all their rides.</span></p><p><b>Payment dispute</b><br><span class="small muted">Email drivers@goeasy.example or call 1800-000-000 (demo).</span></p></div>`;
  if (tab === 'more') tc.innerHTML = `<div class="card"><h3>More</h3><div class="kv"><span>Vehicle type</span><span>${VEH[me.vehicle.type].label}</span><span>Platform fee</span><span>20% per ride</span><span>Member since</span><span>${new Date(me.joinedAt).toLocaleDateString()}</span></div><p class="small muted">Safety tips, terms & conditions and privacy policy are available at goeasy.example (demo).</p></div><button class="btn red" id="lo">Log out</button>`, $('#lo') && ($('#lo').onclick = logout);
}

// Splash: show the Go Easy logo for ~1.6 s, then fade straight into the passenger home page.
{
  const sp = $('#splash');
  if (DEMO && sp) sp.remove();
  boot().catch(() => {}).then(() => { if (sp && !DEMO) setTimeout(() => { sp.classList.add('hide'); setTimeout(() => sp.remove(), 600); }, Math.max(0, 1600 - performance.now())); });
}

