/* Go Easy — backend: auth, live tracking, fare engine, dispatch/matching, trip lifecycle */
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'data.json');
const OFFER_SECONDS = 20;
const ROUNDS = [{ maxKm: 2 }, { maxKm: 8 }]; // 20s to drivers within 2 km, then 20s to drivers within 8 km

let db = { users: {}, rides: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (_) {}
let saveTimer = null;
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 200); };
const sessions = new Map();      // token -> userId
const driverState = new Map();   // driverId -> {online, lat, lng, heading, ts}
const dispatches = new Map();    // rideId -> {round, timer, offered:Set, rejected:Set, expiresAt}

// A server restart loses in-flight dispatches: close any ride that was still searching.
for (const r of Object.values(db.rides)) if (r.status === 'requested') r.status = 'no_drivers';

/* ---------- helpers ---------- */
const id = () => crypto.randomBytes(8).toString('hex');
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
const checkPw = (pw, stored) => { const [s, h] = stored.split(':'); return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(hashPw(pw, s).split(':')[1], 'hex')); };
const avgRating = (u) => (u.ratings && u.ratings.length ? +(u.ratings.reduce((a, b) => a + b, 0) / u.ratings.length).toFixed(1) : null);
const completedBy = (uid, key) => Object.values(db.rides).filter((r) => r[key] === uid && r.status === 'completed');
const tripCount = (u) => (u.baseTrips || 0) + completedBy(u.id, u.role === 'driver' ? 'driverId' : 'passengerId').length;
const pub = (u) => ({
  id: u.id, name: u.name, role: u.role, phone: u.phone, email: u.email, vehicle: u.vehicle, rating: avgRating(u),
  gender: u.gender || null, avatar: u.avatar || null,
  joinedAt: u.createdAt, trips: tripCount(u),
  ...(u.role === 'passenger' ? { otp: u.otp, home: u.home || null, trusted: u.trusted || null } : {}),
  ...(u.role === 'driver' ? { pos: (({ lat, lng }) => (lat != null ? { lat, lng } : null))(driverState.get(u.id) || {}) } : {}),
});
const haversine = (a, b) => {
  const R = 6371, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const validPt = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const cleanPt = (p) => ({ lat: +p.lat, lng: +p.lng, label: String(p.label || 'Selected location').slice(0, 140) });
const startOfDay = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

/* ---------- vehicles & fare engine ---------- */
const VEHICLES = {
  bike:       { label: 'Bike',           icon: '🏍️', seats: 1, base: 15, perKm: 5,    perMin: 0.5, min: 25,  eta: 'Fastest' },
  scooty:     { label: 'Scooty',         icon: '🛵', seats: 1, base: 15, perKm: 5.5,  perMin: 0.5, min: 25,  eta: 'Affordable' },
  auto:       { label: 'Auto',           icon: '🛺', seats: 3, base: 30, perKm: 12,   perMin: 1,   min: 40,  eta: 'Open air' },
  auto_women: { label: 'Auto for Women', icon: '🛺', seats: 3, base: 32, perKm: 12.5, perMin: 1,   min: 42,  eta: 'Women drivers' },
  car_nonac:  { label: 'Car Non-AC',     icon: '🚗', seats: 4, base: 40, perKm: 11,   perMin: 1.2, min: 70,  eta: 'Economy' },
  car_ac:     { label: 'Car AC',         icon: '🚙', seats: 4, base: 50, perKm: 14,   perMin: 1.5, min: 90,  eta: 'Comfort' },
  cab_xl:     { label: 'Cab XL',         icon: '🚐', seats: 6, base: 70, perKm: 19,   perMin: 2,   min: 150, eta: 'Groups' },
};
// Stylised benchmark of competitor pricing relative to our reference rate card.
const BENCH = { Uber: 1.08, Ola: 1.0, Rapido: 0.92 };
const canServe = (driverType, rideType) => driverType === rideType || (driverType === 'car_ac' && rideType === 'car_nonac');

async function route(points) {
  try {
    const coords = points.map((p) => `${p.lng},${p.lat}`).join(';');
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(4500) });
    const j = await r.json();
    if (j.routes && j.routes[0]) {
      const rt = j.routes[0];
      return { km: rt.distance / 1000, min: rt.duration / 60, geometry: rt.geometry.coordinates.map(([lng, lat]) => [lat, lng]), source: 'road' };
    }
  } catch (_) {}
  let km = 0; for (let i = 1; i < points.length; i++) km += haversine(points[i - 1], points[i]) * 1.3;
  return { km, min: (km / 25) * 60, geometry: points.map((p) => [p.lat, p.lng]), source: 'estimate' };
}
const istHour = () => Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false })) % 24;
// Realistic average door-to-door speed in Indian city traffic (slower in rush hour; two-wheelers filter through faster).
function cityKmh(type) {
  const h = istHour(), peak = (h >= 8 && h < 11) || (h >= 17 && h < 21), night = h >= 23 || h < 5;
  const base = peak ? 12 : night ? 22 : 18;
  return +(base * ({ bike: 1.25, scooty: 1.2, cab_xl: 0.95 }[type] || 1)).toFixed(1);
}
function surgeFactor() {
  const open = Object.values(db.rides).filter((r) => r.status === 'requested').length;
  const online = [...driverState.values()].filter((d) => d.online).length;
  const hour = istHour();
  const peak = (hour >= 8 && hour <= 10) || (hour >= 17 && hour <= 20) ? 0.1 : 0;
  const demand = Math.max(0, open / Math.max(1, online) - 1) * 0.25;
  return +Math.min(2.5, 1 + peak + demand).toFixed(2);
}
function quoteFor(type, km, _min, surge) {
  const v = VEHICLES[type], min = (km / cityKmh(type)) * 60;
  const ref = v.base + v.perKm * km + v.perMin * min;
  const bench = {}; let sum = 0;
  for (const [n, m] of Object.entries(BENCH)) { bench[n] = Math.round(ref * m * surge); sum += ref * m; }
  const fare = Math.max(v.min, Math.round((sum / 3) * surge));
  return { fare, bench };
}

/* ---------- app ---------- */
const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json({ limit: '600kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function auth(req, res, next) {
  const uid = sessions.get((req.headers.authorization || '').replace('Bearer ', ''));
  if (!uid || !db.users[uid]) return res.status(401).json({ error: 'Please log in first' });
  req.user = db.users[uid]; next();
}
const needRole = (role) => (req, res, next) => (req.user.role === role ? next() : res.status(403).json({ error: `${role}s only` }));
const photoOk = (p) => typeof p === 'string' && /^data:image\/(png|jpe?g|webp);base64,/.test(p) && p.length < 400000;

app.post('/api/register', (req, res) => {
  const { name, email, password, role, phone, vehicle } = req.body || {};
  if (!name || !email || !phone || !password || password.length < 6) return res.status(400).json({ error: 'Name, phone, email and a 6+ character password are required' });
  if (!['passenger', 'driver'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
  if (!/^[6-9]\d{9}$/.test(String(phone).replace(/\s/g, ''))) return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return res.status(400).json({ error: 'Enter a valid email address' });
  const em = String(email).toLowerCase().trim();
  if (Object.values(db.users).some((u) => u.email === em)) return res.status(409).json({ error: 'Email already registered' });
  const u = { id: id(), name: String(name).slice(0, 60), email: em, pw: hashPw(password), role, phone: String(phone).slice(0, 20), ratings: [], feedback: [], createdAt: Date.now() };
  if (role === 'passenger') u.otp = String(crypto.randomInt(1000, 10000)); // same OTP for every ride of this passenger
  else {
    const vt = vehicle && VEHICLES[vehicle.type] ? vehicle.type : 'car_nonac';
    u.vehicle = { type: vt, model: String((vehicle && vehicle.model) || 'Vehicle').slice(0, 40), plate: String((vehicle && vehicle.plate) || 'N/A').slice(0, 15).toUpperCase(), photo: vehicle && photoOk(vehicle.photo) ? vehicle.photo : null };
  }
  db.users[u.id] = u; save();
  const token = id() + id(); sessions.set(token, u.id);
  res.json({ token, user: pub(u) });
});
app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const u = Object.values(db.users).find((x) => x.email === String(email || '').toLowerCase().trim());
  if (!u || !checkPw(String(password || ''), u.pw)) return res.status(401).json({ error: 'Invalid email or password' });
  const token = id() + id(); sessions.set(token, u.id);
  res.json({ token, user: pub(u) });
});
/* ---------- demo fleet: ready-made driver profiles (see /demo.html) ---------- */
const FLEET_ON = process.env.FLEET !== 'off';
const SEED = [
  { key: 'ravi',     name: 'Ravi Kumar',      g: 'male',   phone: '9810012345', v: ['auto', 'Bajaj RE Auto', 'KA01AB4821'],            avg: 4.8, days: 420, trips: 312 },
  { key: 'lakshmi',  name: 'Lakshmi Devi',    g: 'female', phone: '9845011122', v: ['auto_women', 'Piaggio Ape Auto', 'KA03EF2231'],   avg: 4.9, days: 610, trips: 584 },
  { key: 'priya',    name: 'Priya Nair',      g: 'female', phone: '9742033344', v: ['auto_women', 'Bajaj RE Auto', 'KA05GH7719'],      avg: 4.8, days: 300, trips: 241 },
  { key: 'shabana',  name: 'Shabana Begum',   g: 'female', phone: '9900155566', v: ['auto_women', 'Mahindra Treo Auto', 'KA02JK5508'], avg: 4.7, days: 180, trips: 133 },
  { key: 'mohan',    name: 'Mohan Gowda',     g: 'male',   phone: '9886077788', v: ['auto', 'TVS King Auto', 'KA02MN1190'],            avg: 4.6, days: 900, trips: 1120 },
  { key: 'arjun',    name: 'Arjun Reddy',     g: 'male',   phone: '9731099900', v: ['bike', 'Honda Shine 125', 'KA04PQ8821'],          avg: 4.7, days: 240, trips: 402 },
  { key: 'divya',    name: 'Divya Shetty',    g: 'female', phone: '9611122233', v: ['scooty', 'Honda Activa 6G', 'KA53DV1204'],        avg: 4.9, days: 150, trips: 187 },
  { key: 'imran',    name: 'Imran Khan',      g: 'male',   phone: '9448144455', v: ['car_nonac', 'Maruti Swift Dzire', 'KA01RS3344'],  avg: 4.5, days: 520, trips: 760 },
  { key: 'neha',     name: 'Neha Iyer',       g: 'female', phone: '9632155566', v: ['car_ac', 'Hyundai i20 (AC)', 'KA51TU9921'],       avg: 4.9, days: 365, trips: 498 },
  { key: 'vikram',   name: 'Vikram Singh',    g: 'male',   phone: '9739166677', v: ['car_ac', 'Honda City (AC)', 'KA03VK6150'],        avg: 4.6, days: 700, trips: 905 },
  { key: 'suresh',   name: 'Suresh Babu',     g: 'male',   phone: '9880177788', v: ['cab_xl', 'Toyota Innova Crysta', 'KA03XY1007'],   avg: 4.8, days: 810, trips: 1342 },
];
const FEED = [[5, 'Very polite and smooth ride', 'Meera'], [5, 'Reached on time, drove safely', 'Rahul'], [4, 'Good ride, knew the shortcuts', 'Sneha'], [5, 'Felt very safe, thank you!', 'Anjali'], [4, 'Clean vehicle, comfortable seats', 'Kiran'], [5, 'Helpful with the luggage', 'Farhan']];
function seedFleet() {
  SEED.forEach((s, n) => {
    const email = s.key === 'ravi' ? 'demo.driver@goeasy.demo' : `drv.${s.key}@goeasy.demo`;
    let u = Object.values(db.users).find((x) => x.email === email);
    if (!u) {
      const four = Math.round((5 - s.avg) * 20);
      u = { id: id(), name: s.name, email, pw: hashPw(id()), role: 'driver', phone: s.phone, createdAt: Date.now() - s.days * 864e5,
        ratings: Array.from({ length: 20 }, (_, i) => (i < four ? 4 : 5)),
        feedback: [0, 1, 2].map((k) => { const f = FEED[(n + k) % FEED.length]; return { rideId: 'seed', stars: f[0], comment: f[1], problem: '', from: f[2], at: Date.now() - (k + 1) * 3 * 864e5 }; }) };
      db.users[u.id] = u;
    }
    Object.assign(u, { seedKey: s.key, gender: s.g, avatar: s.g === 'female' ? '👩' : '👨', baseTrips: s.trips, baseEarnings: s.trips * 160, acceptRate: +(0.8 + (s.avg - 4.4) * 0.35).toFixed(2) });
    if (!u.vehicle || u.seedKey !== s.key || u.vehicle.type !== s.v[0]) u.vehicle = { type: s.v[0], model: s.v[1], plate: s.v[2], photo: null };
  });
  save();
}
seedFleet();
// Demo passengers: each starts in a different Indian city, with their own fixed ride OTP.
const PSEED = [
  { key: 'anita',  name: 'Anita Sharma',  g: 'female', phone: '9899955555', otp: '4821', days: 400, trips: 86,  avg: 4.9, home: { lat: 12.9756, lng: 77.6066, label: 'MG Road, Bengaluru' } },
  { key: 'rohan',  name: 'Rohan Mehta',   g: 'male',   phone: '9820011223', otp: '1357', days: 260, trips: 42,  avg: 4.7, home: { lat: 19.0760, lng: 72.8777, label: 'Mumbai Central, Mumbai' } },
  { key: 'sneha',  name: 'Sneha Kulkarni', g: 'female', phone: '9822155667', otp: '2468', days: 500, trips: 131, avg: 4.8, home: { lat: 18.5204, lng: 73.8567, label: 'Shivajinagar, Pune' } },
  { key: 'farhan', name: 'Farhan Ali',    g: 'male',   phone: '9849022334', otp: '9021', days: 120, trips: 19,  avg: 4.6, home: { lat: 17.3850, lng: 78.4867, label: 'Charminar, Hyderabad' } },
  { key: 'meera',  name: 'Meera Pillai',  g: 'female', phone: '9840133445', otp: '7314', days: 340, trips: 64,  avg: 5.0, home: { lat: 13.0827, lng: 80.2707, label: 'Anna Nagar, Chennai' } },
  { key: 'kabir',  name: 'Kabir Malhotra', g: 'male',  phone: '9810244556', otp: '5530', days: 700, trips: 210, avg: 4.5, home: { lat: 28.6315, lng: 77.2167, label: 'Connaught Place, Delhi' } },
];
PSEED.forEach((s) => {
  const email = s.key === 'anita' ? 'demo.passenger@goeasy.demo' : `pax.${s.key}@goeasy.demo`;
  let u = Object.values(db.users).find((x) => x.email === email);
  if (!u) { const four = Math.round((5 - s.avg) * 20); u = { id: id(), email, pw: hashPw(id()), role: 'passenger', ratings: Array.from({ length: 20 }, (_, i) => (i < four ? 4 : 5)), feedback: [], createdAt: Date.now() - s.days * 864e5 }; db.users[u.id] = u; }
  Object.assign(u, { name: s.name, phone: s.phone, otp: s.otp, seedKey: s.key, gender: s.g, avatar: s.g === 'female' ? '👩' : '🧑', baseTrips: s.trips, home: s.home, trusted: u.trusted || { name: 'Mom', phone: '98111' + String(10000 + PSEED.indexOf(s) * 1111) } });
});
save();
// Put every idle fleet driver near the pickup so a ride can be booked from any location in India.
function placeFleet(pt) {
  if (!FLEET_ON) return;
  for (const u of Object.values(db.users)) {
    if (!u.seedKey || u.role !== 'driver' || driverBusy(u.id)) continue;
    const st = driverState.get(u.id) || {};
    if (!(st.lat != null && haversine(st, pt) <= 2.5)) {
      const ang = Math.random() * 2 * Math.PI, dist = 0.4 + Math.random() * 1.4;
      st.lat = pt.lat + (dist * Math.cos(ang)) / 111; st.lng = pt.lng + (dist * Math.sin(ang)) / (111 * Math.cos((pt.lat * Math.PI) / 180));
      io.to('u:' + u.id).emit('driver:relocate', { lat: st.lat, lng: st.lng });
    }
    st.online = true; st.ts = Date.now(); driverState.set(u.id, st);
  }
  broadcastDrivers();
}
app.get('/api/demo/drivers', (req, res) => {
  const offered = new Map();
  for (const [rid, disp] of dispatches) disp.roundDrivers.forEach((did) => offered.set(did, rid));
  const drivers = Object.values(db.users).filter((u) => u.seedKey && u.role === 'driver').map((u) => ({
    key: u.seedKey, name: u.name, gender: u.gender, avatar: u.avatar, phone: u.phone, vehicle: { type: u.vehicle.type, model: u.vehicle.model, plate: u.vehicle.plate },
    rating: avgRating(u), trips: tripCount(u), joinedAt: u.createdAt, busy: driverBusy(u.id), offerRide: offered.get(u.id) || null,
  }));
  res.json({ drivers, vehicles: VEHICLES });
});
app.get('/api/demo/passengers', (req, res) => {
  const passengers = Object.values(db.users).filter((u) => u.seedKey && u.role === 'passenger').map((u) => {
    const r = Object.values(db.rides).find((x) => x.passengerId === u.id && ACTIVE.includes(x.status));
    return { key: u.seedKey, name: u.name, gender: u.gender, avatar: u.avatar, phone: u.phone, otp: u.otp, rating: avgRating(u), trips: tripCount(u), joinedAt: u.createdAt, home: u.home.label, rideStatus: r ? r.status : null };
  });
  res.json({ passengers });
});
// Demo accounts so both sides can be viewed side by side (see /demo.html)
app.post('/api/demo', (req, res) => {
  const b = req.body || {}, role = b.role === 'driver' ? 'driver' : 'passenger';
  let u;
  const of = Object.values(db.users).filter((x) => x.role === role && x.seedKey);
  u = of.find((x) => x.seedKey === (role === 'driver' ? b.driver : b.passenger)) || of[0];
  const token = id() + id(); sessions.set(token, u.id);
  res.json({ token, user: pub(u) });
});
app.get('/api/me', auth, (req, res) => res.json({ user: pub(req.user), vehicles: VEHICLES }));
app.put('/api/me', auth, (req, res) => {
  const b = req.body || {}, u = req.user;
  if (b.name) u.name = String(b.name).slice(0, 60);
  if (b.phone) u.phone = String(b.phone).slice(0, 20);
  if (b.trusted !== undefined && u.role === 'passenger') { // emergency contact used by the Safety Guardian
    const t = b.trusted;
    u.trusted = t && t.name && /^[6-9]\d{9}$/.test(String(t.phone || '').replace(/\s/g, '')) ? { name: String(t.name).slice(0, 40), phone: String(t.phone).replace(/\s/g, '') } : null;
  }
  if (u.role === 'driver' && b.vehicle) {
    if (b.vehicle.model) u.vehicle.model = String(b.vehicle.model).slice(0, 40);
    if (b.vehicle.plate) u.vehicle.plate = String(b.vehicle.plate).slice(0, 15).toUpperCase();
    if (photoOk(b.vehicle.photo)) u.vehicle.photo = b.vehicle.photo;
  }
  save(); res.json({ user: pub(u) });
});

app.get('/api/places', auth, (req, res) => {
  const seen = new Set(), out = [];
  Object.values(db.rides).filter((r) => r.passengerId === req.user.id).sort((a, b) => b.createdAt - a.createdAt).forEach((r) => {
    const d = r.stops[r.stops.length - 1];
    if (!seen.has(d.label) && out.length < 5) { seen.add(d.label); out.push(d); }
  });
  res.json({ places: out });
});

app.post('/api/nearby', auth, needRole('passenger'), (req, res) => { // home screen: show drivers around the rider
  const p = req.body || {}; if (!validPt(p)) return res.status(400).json({ error: 'Invalid location' });
  placeFleet(cleanPt(p)); broadcastDrivers(); res.json({ ok: true });
});
app.post('/api/fare', auth, async (req, res) => {
  const pts = ((req.body || {}).points || []);
  if (pts.length < 2 || pts.length > 6 || !pts.every(validPt)) return res.status(400).json({ error: 'Pickup and drop locations are required' });
  placeFleet(pts[0]);
  const r = await route(pts);
  const surge = surgeFactor(), fares = {};
  for (const t in VEHICLES) {
    const q = quoteFor(t, r.km, r.min, surge), v = VEHICLES[t], mn = (r.km / cityKmh(t)) * 60;
    const parts = { base: Math.round(v.base), distance: Math.round(v.perKm * r.km), time: Math.round(v.perMin * mn) };
    parts.other = q.fare - parts.base - parts.distance - parts.time; // demand (shown upfront) or minimum-fare top-up
    fares[t] = { ...v, fare: q.fare, parts, typical: Math.max(...Object.values(q.bench)) };
  }
  res.json({ km: +r.km.toFixed(1), min: Math.round((r.km / cityKmh('car_nonac')) * 60), geometry: r.geometry, surge, fares, source: r.source, pool: poolOffer(r.geometry, r.km) });
});

/* ---------- trip lifecycle ----------
   requested -> matched -> arriving -> arrived -> in_trip -> payment -> completed
   (+ cancelled | no_drivers) */
const ACTIVE = ['requested', 'matched', 'arriving', 'arrived', 'in_trip', 'payment'];
const DRIVER_BUSY = ['matched', 'arriving', 'arrived', 'in_trip', 'payment'];
const driverBusy = (did) => Object.values(db.rides).some((r) => r.driverId === did && DRIVER_BUSY.includes(r.status));

function rideView(r, forRole) {
  const d = r.driverId ? db.users[r.driverId] : null, p = db.users[r.passengerId], ds = d && driverState.get(d.id);
  const v = { ...r, offer: undefined };
  if (forRole === 'driver') { delete v.otp; delete v.shareKey; }
  v.driver = d ? { id: d.id, name: d.name, phone: d.phone, rating: avgRating(d), vehicle: d.vehicle, gender: d.gender || null, avatar: d.avatar || null, trips: tripCount(d), joinedAt: d.createdAt, lat: ds && ds.lat, lng: ds && ds.lng } : null;
  v.passenger = p ? { id: p.id, name: p.name, phone: p.phone, rating: avgRating(p) } : null;
  return v;
}
function push(r) {
  io.to('u:' + r.passengerId).emit('ride:update', rideView(r, 'passenger'));
  if (r.driverId) io.to('u:' + r.driverId).emit('ride:update', rideView(r, 'driver'));
}
function driverOffer(r, did) {
  const ds = driverState.get(did), disp = dispatches.get(r.id);
  return { id: r.id, stops: r.stops, km: r.km, min: r.min, fare: r.fare, vehicleType: r.vehicleType, payment: r.payment, geometry: r.geometry,
    distToPickup: ds && ds.lat != null ? +haversine(ds, r.stops[0]).toFixed(1) : null, expiresAt: disp.expiresAt, passengerName: db.users[r.passengerId].name, pool: r.isPool ? r.pool : null };
}

/* Matching & dispatch engine */
function candidates(r, maxKm, disp) {
  const out = [];
  for (const [did, ds] of driverState) {
    const d = db.users[did];
    if (!d || !ds.online || ds.lat == null || disp.offered.has(did) || disp.rejected.has(did) || driverBusy(did)) continue;
    if (!canServe(d.vehicle.type, r.vehicleType)) continue;
    const km = haversine(ds, r.stops[0]);
    if (km <= maxKm) out.push({ did, km });
  }
  return out.sort((a, b) => a.km - b.km);
}
function startDispatch(r, excluded = []) {
  const disp = { round: -1, timer: null, auto: null, offered: new Set(), rejected: new Set(excluded), roundDrivers: new Set(), expiresAt: 0 };
  dispatches.set(r.id, disp);
  // Demo safety net: if no human driver accepts in time, a fleet driver is assigned automatically.
  if (FLEET_ON) disp.auto = setTimeout(() => autoAssign(r.id), AUTO_ASSIGN_SECONDS * 1000);
  nextRound(r.id);
}
function nextRound(rideId) {
  const r = db.rides[rideId], disp = dispatches.get(rideId);
  if (!r || !disp || r.status !== 'requested') return;
  clearTimeout(disp.timer);
  closeOffers(disp, rideId);
  disp.round++;
  if (disp.round >= ROUNDS.length) {
    clearTimeout(disp.auto);
    if (FLEET_ON) { autoAssign(rideId).then((ok) => { if (!ok && r.status === 'requested') { dispatches.delete(rideId); r.status = 'no_drivers'; save(); push(r); } }); return; }
    dispatches.delete(rideId); r.status = 'no_drivers'; save(); push(r); return;
  }
  const list = candidates(r, ROUNDS[disp.round].maxKm, disp);
  disp.roundDrivers = new Set(list.map((c) => c.did));
  disp.expiresAt = Date.now() + OFFER_SECONDS * 1000;
  r.searchRadius = ROUNDS[disp.round].maxKm; r.round = disp.round + 1;
  list.forEach((c) => { disp.offered.add(c.did); io.to('u:' + c.did).emit('ride:offer', driverOffer(r, c.did)); });
  push(r);
  // Nobody in range: skip waiting the full window for an empty round only if there is a next round to try.
  disp.timer = setTimeout(() => nextRound(rideId), (list.length ? OFFER_SECONDS : 3) * 1000);
}
function closeOffers(disp, rideId) { disp.roundDrivers.forEach((did) => io.to('u:' + did).emit('ride:offer_closed', rideId)); disp.roundDrivers = new Set(); }
function stopDispatch(rideId) { const d = dispatches.get(rideId); if (d) { clearTimeout(d.timer); clearTimeout(d.auto); closeOffers(d, rideId); dispatches.delete(rideId); } }

/* ---------- demo autopilot: a fleet driver is assigned and drives the whole ride when nobody accepts ---------- */
const AUTO_ASSIGN_SECONDS = Number(process.env.AUTO_ASSIGN_SECONDS) || 12;
const BOT_SPEED = Number(process.env.BOT_SPEED) || 1; // 1 = real city traffic speed
const pathPoints = (geo, stepKm) => { // points spaced stepKm apart along a [lat,lng] polyline
  const out = [{ lat: geo[0][0], lng: geo[0][1] }]; let carry = 0;
  for (let i = 0; i < geo.length - 1; i++) {
    const a = { lat: geo[i][0], lng: geo[i][1] }, b = { lat: geo[i + 1][0], lng: geo[i + 1][1] }, seg = haversine(a, b); let d = stepKm - carry;
    while (d <= seg) { const t = d / seg; out.push({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t }); d += stepKm; }
    carry = seg - (d - stepKm);
  }
  out.push({ lat: geo[geo.length - 1][0], lng: geo[geo.length - 1][1] }); return out;
};
async function autoAssign(rideId) {
  const r = db.rides[rideId]; if (!r || r.status !== 'requested' || !FLEET_ON) return false;
  const ranked = rankDrivers(r, true), top = ranked[0]; // best score wins, not just the nearest
  if (!top) return false;
  const pick = { u: top.u }; r.match = buildMatch(top, ranked);
  const u = pick.u; stopDispatch(rideId);
  Object.assign(r, { status: 'matched', driverId: u.id, matchedAt: Date.now(), bot: true });
  const ds = driverState.get(u.id) || {};
  try { const pr = await route([{ lat: ds.lat, lng: ds.lng }, r.stops[0]]); r.pickupGeometry = pr.geometry; r.pickupKm = +pr.km.toFixed(2); }
  catch (_) { r.pickupGeometry = [[ds.lat, ds.lng], [r.stops[0].lat, r.stops[0].lng]]; }
  save(); push(r); runBot(rideId); return true;
}
function runBot(rideId) {
  const kmhOf = () => (db.rides[rideId].kmh || 18) * BOT_SPEED;
  const live = (...st) => { const c = db.rides[rideId]; return c && c.bot && st.includes(c.status); };
  const set = (status, extra) => { const c = db.rides[rideId]; if (!c || !c.bot || ['cancelled', 'completed', 'no_drivers'].includes(c.status)) return false; Object.assign(c, { status }, extra || {}); save(); push(c); return true; };
  const drive = (geo, from, done) => {
    const c0 = db.rides[rideId], kmh = kmhOf(), pts = pathPoints(geo, kmh / 3600); let i = 0;
    const h = setInterval(() => {
      const c = db.rides[rideId];
      if (!live(from) && !live('arriving', 'matched', 'in_trip')) return clearInterval(h);
      if (i >= pts.length) { clearInterval(h); return done(); }
      let a = pts[i]; const n = pts[Math.min(i + 1, pts.length - 1)];
      if (c.forceDeviate > 0) { c.forceDeviate--; a = { lat: a.lat + 0.0045, lng: a.lng + 0.003 }; } // demo control: drive off the planned route
      const heading = Math.atan2(n.lng - a.lng, n.lat - a.lat) * 180 / Math.PI;
      const st = driverState.get(c0.driverId) || {}; Object.assign(st, { lat: a.lat, lng: a.lng, heading, speed: kmh, ts: Date.now(), online: true }); driverState.set(c0.driverId, st);
      const msg = { rideId, lat: a.lat, lng: a.lng, heading, speed: kmh, ts: st.ts };
      io.to('u:' + c.passengerId).emit('driver:location', msg); io.to('u:' + c0.driverId).emit('driver:location', msg);
      monitorSafety(c, a, kmh);
      i++;
    }, 1000);
  };
  setTimeout(() => {
    if (!set('arriving')) return;
    const r = db.rides[rideId];
    drive(r.pickupGeometry, 'arriving', () => {
      if (!set('arrived', { arrivedAt: Date.now() })) return;
      setTimeout(() => { // passenger "shares" the OTP; autopilot enters it
        if (!set('in_trip', { startedAt: Date.now() })) return;
        drive(db.rides[rideId].geometry, 'in_trip', () => {
          if (!set('payment', { endedAt: Date.now() })) return;
          setTimeout(() => set('completed', { paid: true, completedAt: Date.now() }), 6000);
        });
      }, 6000);
    });
  }, 2000);
}

app.post('/api/rides', auth, needRole('passenger'), async (req, res) => {
  const { stops, vehicleType, payment } = req.body || {};
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > 6 || !stops.every(validPt) || !VEHICLES[vehicleType]) return res.status(400).json({ error: 'Invalid ride request' });
  const schedAt = Number((req.body || {}).scheduledAt) || 0;
  if (schedAt) {
    if (schedAt < Date.now() + 2 * 60000) return res.status(400).json({ error: 'Pick a time at least 2 minutes from now' });
    if (schedAt > Date.now() + 7 * 864e5) return res.status(400).json({ error: 'You can schedule up to 7 days ahead' });
    if (Object.values(db.rides).filter((r) => r.passengerId === req.user.id && r.status === 'scheduled').length >= 5) return res.status(409).json({ error: 'You can have up to 5 scheduled rides' });
  } else if (Object.values(db.rides).some((r) => r.passengerId === req.user.id && ACTIVE.includes(r.status))) return res.status(409).json({ error: 'You already have an active ride' });
  const pts = stops.map(cleanPt), rt = await route(pts), surge = surgeFactor();
  const ride = {
    id: id(), passengerId: req.user.id, driverId: null, status: schedAt ? 'scheduled' : 'requested', scheduledAt: schedAt || undefined, stops: pts, vehicleType,
    km: +rt.km.toFixed(1), kmh: cityKmh(vehicleType), min: Math.round((rt.km / cityKmh(vehicleType)) * 60), geometry: rt.geometry, surge, fare: quoteFor(vehicleType, rt.km, rt.min, surge).fare,
    payment: payment === 'online' ? 'online' : 'cash', otp: req.user.otp, createdAt: Date.now(), paid: false, shareKey: id(),
  };
  ride.pool = poolOffer(rt.geometry, rt.km); // AI route-overlap match with a co-rider (simulated demo rider)
  if ((req.body || {}).pool && ride.pool && !schedAt) { ride.isPool = true; ride.fareSolo = ride.fare; ride.fare = Math.round(ride.fare * (1 - ride.pool.discountPct / 100)); }
  db.rides[ride.id] = ride; save();
  if (schedAt) { armScheduled(ride); return res.json({ ride: rideView(ride, 'passenger') }); }
  placeFleet(pts[0]);
  startDispatch(ride);
  res.json({ ride: rideView(ride, 'passenger') });
});

/* Scheduled rides: held until shortly before pickup time, then dispatched like a normal request */
const SCHED_LEAD = 5 * 60000, schedTimers = new Map();
function armScheduled(r) {
  clearTimeout(schedTimers.get(r.id));
  const wait = Math.min(Math.max(0, r.scheduledAt - SCHED_LEAD - Date.now()), 2 ** 31 - 1);
  schedTimers.set(r.id, setTimeout(() => releaseScheduled(r.id), wait));
}
function releaseScheduled(rid) {
  schedTimers.delete(rid);
  const r = db.rides[rid]; if (!r || r.status !== 'scheduled') return;
  if (r.scheduledAt - SCHED_LEAD - Date.now() > 1000) return armScheduled(r); // timer fired early (long delays)
  if (Object.values(db.rides).some((x) => x.passengerId === r.passengerId && ACTIVE.includes(x.status))) { r.status = 'cancelled'; r.cancelledBy = 'system'; save(); return; }
  r.status = 'requested'; r.createdAt = Date.now(); save();
  placeFleet(r.stops[0]); startDispatch(r); push(r);
}
app.get('/api/rides/scheduled', auth, needRole('passenger'), (req, res) => {
  const rides = Object.values(db.rides).filter((r) => r.passengerId === req.user.id && r.status === 'scheduled').sort((a, b) => a.scheduledAt - b.scheduledAt).map((r) => { const v = rideView(r, 'passenger'); delete v.geometry; return v; });
  res.json({ rides });
});

app.get('/api/rides/active', auth, (req, res) => {
  const key = req.user.role === 'driver' ? 'driverId' : 'passengerId';
  const r = Object.values(db.rides).find((x) => x[key] === req.user.id && ACTIVE.includes(x.status) && !(req.user.role === 'driver' && x.status === 'requested'));
  res.json({ ride: r ? rideView(r, req.user.role) : null });
});
app.get('/api/rides/history', auth, (req, res) => {
  const key = req.user.role === 'driver' ? 'driverId' : 'passengerId';
  const rides = Object.values(db.rides).filter((r) => (key === 'passengerId' ? r.passengerId === req.user.id : r.driverId === req.user.id) && ['completed', 'cancelled', 'no_drivers'].includes(r.status))
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map((r) => { const v = rideView(r, req.user.role); delete v.geometry; return v; });
  res.json({ rides });
});

app.post('/api/driver/status', auth, needRole('driver'), (req, res) => {
  const { online, lat, lng } = req.body || {};
  const st = { ...(driverState.get(req.user.id) || {}), online: !!online, ts: Date.now() };
  if (validPt({ lat, lng })) { st.lat = lat; st.lng = lng; }
  driverState.set(req.user.id, st);
  broadcastDrivers();
  res.json({ online: st.online });
});
app.get('/api/driver/offers', auth, needRole('driver'), (req, res) => {
  const out = [];
  for (const [rid, disp] of dispatches) if (disp.roundDrivers.has(req.user.id) && db.rides[rid].status === 'requested') out.push(driverOffer(db.rides[rid], req.user.id));
  res.json({ offers: out });
});
app.get('/api/driver/stats', auth, needRole('driver'), (req, res) => {
  const done = completedBy(req.user.id, 'driverId'), share = (r) => Math.round(r.fare * 0.8), base = req.user.baseTrips || 0;
  const today = done.filter((r) => r.completedAt >= startOfDay()), days = {};
  done.forEach((r) => { const k = new Date(r.completedAt).toDateString(); (days[k] = days[k] || { date: r.completedAt, trips: 0, amount: 0 }); days[k].trips++; days[k].amount += share(r); });
  res.json({
    trips: base + done.length, rating: avgRating(req.user), joinedAt: req.user.createdAt,
    today: { trips: today.length, amount: today.reduce((a, r) => a + share(r), 0) },
    lifetime: (req.user.baseEarnings || 0) + done.reduce((a, r) => a + share(r), 0),
    daily: Object.values(days).sort((a, b) => b.date - a.date).slice(0, 30),
  });
});
app.get('/api/driver/feedback', auth, needRole('driver'), (req, res) => res.json({ feedback: (req.user.feedback || []).slice().reverse().slice(0, 50) }));

const getRide = (req, res) => { const r = db.rides[req.params.id]; if (!r) res.status(404).json({ error: 'Ride not found' }); return r; };
const ownDriver = (r, req, res, states) => { if (r.driverId !== req.user.id || !states.includes(r.status)) { res.status(409).json({ error: 'Action not allowed right now' }); return false; } return true; };
const reply = (res, r, role) => res.json({ ride: rideView(r, role) });

app.post('/api/rides/:id/accept', auth, needRole('driver'), async (req, res) => {
  const r = getRide(req, res); if (!r) return;
  const disp = dispatches.get(r.id), ds = driverState.get(req.user.id);
  if (!ds || !ds.online) return res.status(400).json({ error: 'Start accepting rides first' });
  if (driverBusy(req.user.id)) return res.status(409).json({ error: 'Finish your current ride first' });
  if (r.status !== 'requested' || !disp || !disp.roundDrivers.has(req.user.id)) return res.status(409).json({ error: 'This ride is no longer available' });
  stopDispatch(r.id);
  Object.assign(r, { status: 'matched', driverId: req.user.id, matchedAt: Date.now() });
  try { r.match = explainMatch(r, req.user.id); } catch (_) {}
  try { // real road route driver -> pickup, shared by both apps so distance/ETA follow the road, not a straight line
    const pr = await route([{ lat: ds.lat, lng: ds.lng }, r.stops[0]]);
    r.pickupGeometry = pr.geometry; r.pickupKm = +pr.km.toFixed(2);
  } catch (_) {}
  save(); push(r); reply(res, r, 'driver');
});
app.post('/api/rides/:id/reject', auth, needRole('driver'), (req, res) => {
  const r = getRide(req, res); if (!r) return;
  const disp = dispatches.get(r.id);
  if (disp && disp.roundDrivers.has(req.user.id)) {
    disp.rejected.add(req.user.id); disp.roundDrivers.delete(req.user.id);
    if (disp.roundDrivers.size === 0) nextRound(r.id); // everyone in this ring declined: widen search immediately
  }
  res.json({ ok: true });
});
app.post('/api/rides/:id/navigate', auth, needRole('driver'), (req, res) => { // driver opened Google Maps -> heading to pickup
  const r = getRide(req, res); if (!r || !ownDriver(r, req, res, ['matched'])) return;
  r.status = 'arriving'; save(); push(r); reply(res, r, 'driver');
});
app.post('/api/rides/:id/arrived', auth, needRole('driver'), (req, res) => {
  const r = getRide(req, res); if (!r || !ownDriver(r, req, res, ['matched', 'arriving'])) return;
  r.status = 'arrived'; r.arrivedAt = Date.now(); save(); push(r); reply(res, r, 'driver');
});
app.post('/api/rides/:id/start', auth, needRole('driver'), (req, res) => {
  const r = getRide(req, res); if (!r || !ownDriver(r, req, res, ['arrived'])) return;
  if (String((req.body || {}).otp) !== r.otp) return res.status(400).json({ error: 'Incorrect OTP' });
  r.status = 'in_trip'; r.startedAt = Date.now(); save(); push(r); reply(res, r, 'driver');
});
app.post('/api/rides/:id/end', auth, needRole('driver'), (req, res) => {
  const r = getRide(req, res); if (!r || !ownDriver(r, req, res, ['in_trip'])) return;
  r.status = 'payment'; r.endedAt = Date.now(); save(); push(r); reply(res, r, 'driver');
});
app.post('/api/rides/:id/paid', auth, needRole('driver'), (req, res) => {
  const r = getRide(req, res); if (!r || !ownDriver(r, req, res, ['payment'])) return;
  Object.assign(r, { status: 'completed', paid: true, completedAt: Date.now() }); save(); push(r); reply(res, r, 'driver');
});
app.post('/api/rides/:id/cancel', auth, (req, res) => {
  const r = getRide(req, res); if (!r) return;
  const isP = r.passengerId === req.user.id, isD = r.driverId === req.user.id;
  if (!isP && !isD) return res.status(403).json({ error: 'Not your ride' });
  if (r.status === 'scheduled' && isP) { clearTimeout(schedTimers.get(r.id)); schedTimers.delete(r.id); r.status = 'cancelled'; r.cancelledBy = 'passenger'; save(); return res.json({ ok: true }); }
  if (!['requested', 'matched', 'arriving', 'arrived'].includes(r.status)) return res.status(409).json({ error: 'Ride cannot be cancelled now' });
  if (isD) { // driver backs out: re-dispatch to other drivers
    const old = r.driverId; r.driverId = null; r.status = 'requested'; r.excluded = (r.excluded || []).concat(old); save();
    io.to('u:' + old).emit('ride:update', { ...rideView(r, 'driver'), status: 'cancelled', driver: null });
    startDispatch(r, r.excluded); push(r); return res.json({ ok: true });
  }
  stopDispatch(r.id);
  r.status = 'cancelled'; r.cancelledBy = 'passenger'; save(); push(r); res.json({ ok: true });
});
app.post('/api/rides/:id/rate', auth, (req, res) => {
  const r = getRide(req, res); if (!r) return;
  const b = req.body || {}, stars = Math.round(Number(b.stars));
  const isP = r.passengerId === req.user.id, isD = r.driverId === req.user.id;
  if (r.status !== 'completed' || (!isP && !isD)) return res.status(400).json({ error: 'Cannot rate this ride' });
  if (!(stars >= 1 && stars <= 5)) return res.status(400).json({ error: 'Pick 1–5 stars' });
  const flag = isP ? 'ratedDriver' : 'ratedPassenger';
  if (r[flag]) return res.status(409).json({ error: 'Already rated' });
  const target = db.users[isP ? r.driverId : r.passengerId];
  (target.ratings = target.ratings || []).push(stars); r[flag] = stars;
  if (isP) {
    const problem = String(b.problem || '').slice(0, 60), comment = String(b.comment || '').slice(0, 300);
    r.problem = problem || null;
    (target.feedback = target.feedback || []).push({ rideId: r.id, stars, comment, problem, from: req.user.name, at: Date.now() });
  }
  save(); res.json({ ok: true });
});

/* ============ AI FEATURES ============ */

/* ---- 1. Explainable AI driver matching: every candidate gets a transparent score ---- */
const clamp01 = (x) => Math.max(0, Math.min(1, x));
function scoreDriver(u, r) {
  const s = driverState.get(u.id), km = s && s.lat != null ? haversine(s, r.stops[0]) : 9;
  const rating = avgRating(u) || 4.5, trips = tripCount(u), acc = u.acceptRate || 0.9, exact = u.vehicle.type === r.vehicleType;
  const parts = {
    proximity: +(clamp01(1 - km / 5) * 40).toFixed(1),
    rating: +(clamp01((rating - 3.5) / 1.5) * 25).toFixed(1),
    acceptance: +(clamp01(acc) * 15).toFixed(1),
    experience: +(clamp01(trips / 800) * 10).toFixed(1),
    fit: exact ? 10 : 6,
  };
  const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));
  const reasons = [`${km.toFixed(1)} km from your pickup`, `${rating}★ average rating`, `${Math.round(acc * 100)}% of ride requests accepted`, `${trips} trips completed`];
  if (r.vehicleType === 'auto_women' && u.gender === 'female') reasons.push('Women driver, matching your Auto for Women booking');
  else if (!exact) reasons.push('Higher vehicle category (free upgrade)');
  return { u, km: +km.toFixed(1), score, parts, reasons, rating, trips };
}
function rankDrivers(r, fleetOnly) {
  return Object.values(db.users).filter((u) => u.role === 'driver' && (!fleetOnly || u.seedKey) && canServe(u.vehicle.type, r.vehicleType) && !driverBusy(u.id) && !(r.excluded || []).includes(u.id)
    && (() => { const s = driverState.get(u.id); return s && s.lat != null && haversine(s, r.stops[0]) <= 8; })())
    .map((u) => scoreDriver(u, r)).sort((a, b) => b.score - a.score);
}
function buildMatch(top, ranked) {
  return { score: top.score, parts: top.parts, reasons: top.reasons, km: top.km,
    considered: ranked.slice(0, 4).map((x) => ({ name: x.u.name, score: x.score, km: x.km, chosen: x.u.id === top.u.id })), total: ranked.length };
}
function explainMatch(r, did) {
  const ranked = rankDrivers(r, false); let top = ranked.find((x) => x.u.id === did);
  if (!top) { top = scoreDriver(db.users[did], r); ranked.push(top); ranked.sort((a, b) => b.score - a.score); }
  return buildMatch(top, ranked);
}

/* ---- 2. AI Safety Guardian: watches live trips for route deviation / long stops, escalates to trusted contacts ---- */
const safetyState = new Map();
function distToRouteKm(geo, p) {
  const kx = 111.32 * Math.cos((p.lat * Math.PI) / 180), ky = 110.57; let best = Infinity;
  for (let i = 0; i < geo.length - 1; i++) {
    const ax = (geo[i][1] - p.lng) * kx, ay = (geo[i][0] - p.lat) * ky, bx = (geo[i + 1][1] - p.lng) * kx, by = (geo[i + 1][0] - p.lat) * ky;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
function safetyOf(r) { return (r.safety = r.safety || { level: 'ok', events: [] }); }
function notifyContacts(r, why) {
  const pax = db.users[r.passengerId], c = pax && pax.trusted, sf = safetyOf(r);
  const link = `/track.html?ride=${r.id}&key=${r.shareKey}`;
  if (c) console.log(`[SAFETY] (simulated SMS) to ${c.name} ${c.phone}: ${pax.name} - ${why}. Live trip: ${link}`);
  sf.events.push({ type: 'contacts', at: Date.now(), msg: c ? `Alert with live tracking link sent to ${c.name} (${c.phone.slice(0, 2)}******${c.phone.slice(-2)})` : 'No trusted contact saved. Add one in Settings.' });
  sf.contactsNotified = true; sf.trackLink = link;
}
function raiseAlert(r, type, msg) {
  const s = safetyState.get(r.id) || {}; s.last = s.last || {};
  if (Date.now() - (s.last[type] || 0) < 120000) return; s.last[type] = Date.now(); safetyState.set(r.id, s);
  const sf = safetyOf(r); sf.level = 'alert'; sf.events.push({ type, at: Date.now(), msg }); sf.pendingUntil = Date.now() + 25000;
  save(); push(r); io.to('u:' + r.passengerId).emit('safety:alert', { rideId: r.id, type, message: msg, expiresAt: sf.pendingUntil });
  setTimeout(() => { const c = db.rides[r.id]; if (c && c.safety && c.safety.level === 'alert') { c.safety.level = 'escalated'; notifyContacts(c, 'did not respond to a safety check'); save(); push(c); } }, 25000);
}
function monitorSafety(r, pos, speedKmh) {
  if (!r || r.status !== 'in_trip' || !r.geometry || !validPt(pos)) return;
  const s = safetyState.get(r.id) || { off: 0, still: 0, last: {} }; safetyState.set(r.id, s);
  const d = distToRouteKm(r.geometry, pos);
  s.off = d > 0.25 ? s.off + 1 : 0;
  if (s.off >= 4) raiseAlert(r, 'deviation', `The vehicle is ${Math.round(d * 1000)} m away from the planned route.`);
  s.still = (Number(speedKmh) || 0) < 1 ? s.still + 1 : 0;
  if (s.still >= 60) raiseAlert(r, 'stop', 'The vehicle has been stationary for over a minute during the trip.');
}
app.post('/api/rides/:id/safety', auth, needRole('passenger'), (req, res) => {
  const r = getRide(req, res); if (!r) return;
  if (r.passengerId !== req.user.id) return res.status(403).json({ error: 'Not your ride' });
  const sf = safetyOf(r), a = (req.body || {}).action;
  if (a === 'safe') { sf.level = 'ok'; sf.events.push({ type: 'safe', at: Date.now(), msg: 'Passenger confirmed they are safe' }); }
  else if (a === 'sos') { sf.level = 'sos'; sf.events.push({ type: 'sos', at: Date.now(), msg: 'SOS pressed by passenger' }); notifyContacts(r, 'pressed SOS'); }
  else return res.status(400).json({ error: 'Unknown action' });
  save(); push(r); reply(res, r, 'passenger');
});
// Public live-tracking page data for the trusted contact (needs the secret key from the shared link)
app.get('/api/track/:id', (req, res) => {
  const r = db.rides[req.params.id];
  if (!r || !r.shareKey || r.shareKey !== req.query.key) return res.status(404).json({ error: 'Link not valid' });
  const d = r.driverId ? db.users[r.driverId] : null, ds = d && driverState.get(d.id), p = db.users[r.passengerId];
  res.json({ status: r.status, rider: p && p.name, stops: r.stops, geometry: r.geometry, safety: r.safety || null,
    driver: d ? { name: d.name, plate: d.vehicle.plate, model: d.vehicle.model, lat: ds && ds.lat, lng: ds && ds.lng } : null });
});
// Presenter control for demo day: make the autopilot driver leave the planned route to trigger the Safety Guardian
app.post('/api/demo/deviate', (req, res) => {
  const r = Object.values(db.rides).find((x) => x.bot && x.status === 'in_trip');
  if (!r) return res.status(404).json({ error: 'No autopilot ride is in progress yet. Start the trip first.' });
  r.forceDeviate = 20; res.json({ ok: true, rideId: r.id });
});

/* ---- 3. AI ride assistant (Claude): natural-language / voice booking in English, Hindi, Kannada ---- */
const AI_KEY = process.env.ANTHROPIC_API_KEY, AI_MODEL = process.env.AI_MODEL || 'claude-haiku-5-5';
const AI_SYSTEM = `You are the booking assistant inside "Go Easy", an Indian ride-hailing app. The user speaks or types in English, Hindi, Kannada or a mix.
Reply with ONE JSON object only, no other text:
{"intent":"book"|"question"|"chat","pickup":string|"current"|null,"drop":string|null,"vehicle":"bike"|"scooty"|"auto"|"auto_women"|"car_nonac"|"car_ac"|"cab_xl"|null,"when":string|null,"reply":string}
Rules: keep place names exactly as the user said them (do not translate), and add the city only if the user said it. Use "current" for pickup when they say from here / my location or do not mention a pickup. Use vehicle "auto_women" when they ask for women drivers / ladies / safe auto for women. "when" is only the pickup time they mention, in simple form such as "6 pm", "tomorrow 7:30 am", "in 30 minutes" (never put the time inside pickup or drop), or null for right now. "reply" is one short friendly sentence in the user's own language confirming what you understood, or answering their question (fares are in rupees; fare = base + distance + time, higher with demand/surge). Never invent a place the user did not mention.`;
async function claudeJSON(system, user) {
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: AI_MODEL, max_tokens: 400, system, messages: [{ role: 'user', content: user }] }), signal: AbortSignal.timeout(12000) });
  const j = await r.json(); if (!r.ok) throw new Error((j.error && j.error.message) || 'AI error');
  const t = (j.content || []).map((c) => c.text || '').join(''), m = t.match(/\{[\s\S]*\}/); return JSON.parse(m[0]);
}
/* Turn "6 pm", "tomorrow 7:30 am", "in 30 minutes", "शाम 6 बजे" into a timestamp (India time) */
const WHEN_RE = /\b(?:(?:today|tomorrow|tonight)\s+)?(?:(?:at|by|around|for)\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b(?:at|by|around|for)\s+(?:tomorrow\s+)?\d{1,2}(?::\d{2})\b|\b(?:at|by|around|for)\s+\d{1,2}\b(?!\s*(?:km|rd|road|th|st|nd))|\bin\s+\d+\s*(?:min\w*|hours?|hrs?)\b|(?:शाम|सुबह|रात|दोपहर|कल)?\s*\d{1,2}\s*बजे|(?:ಸಂಜೆ|ಬೆಳಿಗ್ಗೆ|ರಾತ್ರಿ|ನಾಳೆ)\s*\d{1,2}(?::\d{2})?/i;
function parseWhen(s) {
  if (!s) return null;
  const low = String(s).toLowerCase(), IST = 19800000, now = Date.now();
  let m = low.match(/in\s+(\d+(?:\.\d+)?)\s*(min\w*|hours?|hrs?)/);
  if (m) return now + Math.round(+m[1] * (m[2][0] === 'h' ? 3600000 : 60000));
  m = low.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
  if (!m) return null;
  let h = +m[1], mi = +(m[2] || 0); const ap = m[3];
  if (h > 23 || mi > 59) return null;
  const eve = /शाम|रात|दोपहर|evening|night|tonight|afternoon|ಸಂಜೆ|ರಾತ್ರಿ/.test(low), morn = /सुबह|morning|ಬೆಳಿಗ್ಗೆ/.test(low);
  if (ap === 'pm' && h < 12) h += 12; else if (ap === 'am' && h === 12) h = 0; else if (!ap && eve && h < 12) h += 12;
  const b = new Date(now + IST);
  let t = Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate(), h, mi) - IST;
  if (/tomorrow|\bkal\b|कल|ನಾಳೆ/.test(low)) t += 864e5;
  else if (t <= now + 60000 && !ap && !eve && !morn && h < 12 && t + 12 * 3600000 > now + 60000) t += 12 * 3600000;
  if (t <= now + 60000) t += 864e5;
  return t;
}
function ruleParse(text, lang) { // offline fallback so the assistant still works without an API key
  const when = (text.match(WHEN_RE) || [null])[0];
  const t = (when ? text.replace(WHEN_RE, ' ') : text).replace(/\s+/g, ' ').trim(), low = t.toLowerCase();
  let vehicle = null;
  if (/women|ladies|lady|महिला|ಮಹಿಳ/.test(low)) vehicle = 'auto_women'; else if (/cab xl|\bxl\b|6 seater|innova|एक्सएल/.test(low)) vehicle = 'cab_xl';
  else if (/\bac\b|a\/c|एसी|ಎಸಿ/.test(low)) vehicle = 'car_ac'; else if (/bike|बाइक|ಬೈಕ್/.test(low)) vehicle = 'bike'; else if (/scooty|scooter|स्कूटी/.test(low)) vehicle = 'scooty';
  else if (/auto|ऑटो|ऑटोरिक्शा|ಆಟೋ/.test(low)) vehicle = 'auto'; else if (/\bcar\b|\bcab\b|taxi|कार|कैब|ಕಾರ್/.test(low)) vehicle = 'car_nonac';
  const strip = (s) => (s || '').replace(/\s+(?:at|by|around)\s+\d.*$/i, '').replace(/\s*(?:please|plz|चाहिए|चाहिये)\s*$/i, '').trim();
  let m = t.match(/from\s+(.+?)\s+to\s+(.+)$/i) || t.match(/(.+?)\s+से\s+(.+?)\s*(?:तक|जाना|जाने|के लिए|चाहिए|$)/);
  let pickup = 'current', drop = null;
  if (m) { pickup = strip(m[1]).replace(/^(?:book|get|need|want|an?|me|ek)\s+(?:an?\s+)?(?:auto|cab|car|bike|scooty|taxi)?\s*/i, '') || 'current'; drop = strip(m[2]); }
  else { const d = t.match(/\bto\s+(.+)$/i) || t.match(/(.+?)\s*(?:तक|जाना है|जाना|जाने|के लिए)(?:\s|$)/) || t.match(/(.+?)\s*(?:ಗೆ|ಕ್ಕೆ)(?:\s|$)/); if (d) drop = strip(d[1]).replace(/^(?:मुझे|मुझको|हमें|ಮುಂದೆ)\s+/, '').replace(/\s*(?:ऑटो|कार|कैब|बाइक|ಆಟೋ).*$/, '').trim() || null; }
  const vl = vehicle ? VEHICLES[vehicle].label : 'ride', to = drop || '…';
  const reply = lang === 'hi' ? `ठीक है! ${to} के लिए ${vl} बुक कर रहा हूँ।` : lang === 'kn' ? `ಸರಿ! ${to} ಗೆ ${vl} ಬುಕ್ ಮಾಡುತ್ತಿದ್ದೇನೆ.` : drop ? `Got it! ${vl} to ${to}.` : 'Tell me where you want to go, for example "Auto for women to Indiranagar".';
  return { intent: drop ? 'book' : 'chat', pickup, drop, vehicle, when: when ? when.trim() : null, reply };
}
app.post('/api/ai/assist', auth, async (req, res) => {
  const b = req.body || {}, text = String(b.text || '').slice(0, 300), lang = ['en', 'hi', 'kn'].includes(b.lang) ? b.lang : 'en';
  if (!text.trim()) return res.status(400).json({ error: 'Say or type something first' });
  let out, source = 'rules';
  if (AI_KEY) { try { out = await claudeJSON(AI_SYSTEM, `City context: ${String(b.city || 'unknown').slice(0, 40)}\nUser message: ${text}`); source = 'claude'; } catch (e) { console.log('AI error:', e.message); } }
  if (!out) out = ruleParse(text, lang);
  if (out.vehicle && !VEHICLES[out.vehicle]) out.vehicle = null;
  const at = parseWhen(out.when);
  res.json({ intent: out.intent || 'chat', pickup: out.pickup || 'current', drop: out.drop || null, vehicle: out.vehicle || null, when: out.when || null, at: at && at < Date.now() + 7 * 864e5 ? at : null, reply: String(out.reply || '').slice(0, 300), source });
});

/* ---- 4. Smart pickup spot: suggest a nearby main-road meeting point so the driver reaches you faster ---- */
const pickupCache = new Map();
app.get('/api/pickup/suggest', auth, async (req, res) => {
  const lat = +req.query.lat, lng = +req.query.lng; if (!validPt({ lat, lng })) return res.status(400).json({ error: 'Bad location' });
  const key = lat.toFixed(4) + ',' + lng.toFixed(4); if (pickupCache.has(key)) return res.json(pickupCache.get(key));
  const near = async (tag, radiusKm, limit) => { // OpenStreetMap road lookup around a point (Photon)
    try { const r = await fetch(`https://photon.komoot.io/reverse?lon=${lng}&lat=${lat}&radius=${radiusKm}&limit=${limit}&osm_tag=${encodeURIComponent(tag)}`, { headers: { 'User-Agent': 'GoEasyDemo/1.0' }, signal: AbortSignal.timeout(10000) }); const j = await r.json(); return (j.features || []).filter((f) => f.properties.name); }
    catch (_) { return null; }
  };
  const MAIN = ['highway:primary', 'highway:secondary', 'highway:tertiary'];
  const [lane, ...mains] = await Promise.all([near('highway:residential', 0.04, 3), ...MAIN.map((t) => near(t, 0.25, 12))]);
  let out;
  if (mains.every((m) => m === null)) return res.json({ suggest: null, why: 'service unavailable' });
  let best = null;
  for (const f of mains.flatMap((m) => m || [])) { const [ln, la] = f.geometry.coordinates, d = haversine({ lat, lng }, { lat: la, lng: ln }); if (!best || d < best.d) best = { d, lat: la, lng: ln, name: f.properties.name }; }
  const walkM = best ? Math.round(best.d * 1000) : 0, onLane = !!(lane && lane.length);
  // Only suggest a move when the pin is on a side lane and a main road is a short walk away
  if (!best || !onLane || walkM < 60 || walkM > 250) out = { suggest: null, why: onLane ? 'no main road within a short walk' : 'current spot is fine' };
  else {
    let sl = best.lat, sn = best.lng;
    try { const o = await (await fetch(`https://router.project-osrm.org/nearest/v1/driving/${sn},${sl}`, { signal: AbortSignal.timeout(4000) })).json(); if (o.waypoints && o.waypoints[0]) { sn = o.waypoints[0].location[0]; sl = o.waypoints[0].location[1]; } } catch (_) {}
    out = { suggest: { lat: sl, lng: sn, label: best.name, walkM, walkMin: Math.max(1, Math.round(walkM / 80)), saveMin: 3, onLane: true } };
  }  pickupCache.set(key, out); res.json(out);
});
/* ---- 5. Ride pooling: AI route-overlap matching with a co-rider (demo co-rider is simulated) ---- */
const POOL_RIDERS = [{ name: 'Rohan', avatar: '🧑' }, { name: 'Priya', avatar: '👩' }, { name: 'Arjun', avatar: '🧑' }, { name: 'Sneha', avatar: '👩' }, { name: 'Imran', avatar: '🧑' }, { name: 'Meera', avatar: '👩' }];
function poolOffer(geo, km) {
  if (!geo || geo.length < 3 || km < 1) return null;
  const cum = [0]; for (let i = 1; i < geo.length; i++) cum.push(cum[i - 1] + haversine({ lat: geo[i - 1][0], lng: geo[i - 1][1] }, { lat: geo[i][0], lng: geo[i][1] }));
  const total = cum[cum.length - 1]; if (total < 0.8) return null;
  const h = Math.abs(Math.round(geo[0][0] * 1e4 + geo[0][1] * 1e4)), at = (f) => Math.max(1, cum.findIndex((c) => c >= total * f));
  const bi = at(0.14 + (h % 9) / 100), di = at(0.84 + (h % 11) / 100), shared = Math.max(0, (cum[di] - cum[bi]) / total), rider = POOL_RIDERS[h % POOL_RIDERS.length];
  return { discountPct: Math.round(18 + shared * 14), overlapPct: Math.round(shared * 100), rider, boardsAfterM: Math.round(cum[bi] * 1000), leavesBeforeEndM: Math.round((total - cum[di]) * 1000), simulated: true };
}

/* ---------- realtime ---------- */
function broadcastDrivers() {
  const list = [...driverState].filter(([did, d]) => d.online && d.lat != null && !driverBusy(did)).map(([did, d]) => ({ id: did, lat: d.lat, lng: d.lng, type: db.users[did].vehicle.type }));
  io.to('passengers').emit('drivers:nearby', list);
}
io.use((socket, next) => {
  const uid = sessions.get(socket.handshake.auth && socket.handshake.auth.token);
  if (!uid) return next(new Error('unauthorized'));
  socket.user = db.users[uid]; next();
});
io.on('connection', (socket) => {
  const u = socket.user;
  socket.join('u:' + u.id); socket.join(u.role === 'driver' ? 'drivers' : 'passengers');
  if (u.role === 'passenger') broadcastDrivers();
  socket.on('driver:location', (p) => { // drivers stream GPS every 2–5 seconds
    if (u.role !== 'driver' || !validPt(p)) return;
    const st = driverState.get(u.id) || { online: false };
    Object.assign(st, { lat: p.lat, lng: p.lng, heading: Number(p.heading) || 0, speed: Number(p.speed) || 0, ts: Date.now() });
    driverState.set(u.id, st);
    const r = Object.values(db.rides).find((x) => x.driverId === u.id && DRIVER_BUSY.includes(x.status));
    if (r) io.to('u:' + r.passengerId).emit('driver:location', { rideId: r.id, lat: p.lat, lng: p.lng, heading: st.heading, speed: st.speed, ts: st.ts });
    if (r) monitorSafety(r, p, st.speed);
  });
  socket.on('disconnect', () => {
    if (u.role === 'driver') { const st = driverState.get(u.id); if (st && !driverBusy(u.id)) { st.online = false; broadcastDrivers(); } }
  });
});
setInterval(broadcastDrivers, 5000);

Object.values(db.rides).filter((r) => r.status === 'scheduled').forEach(armScheduled);
if (require.main === module) server.listen(PORT, () => console.log(`Go Easy running at http://localhost:${PORT}`));
module.exports = app; // lets serverless hosts (Vercel) import the Express app
