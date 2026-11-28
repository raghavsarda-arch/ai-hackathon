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
  ...(u.role === 'passenger' ? { otp: u.otp, home: u.home || null } : {}),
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
    Object.assign(u, { seedKey: s.key, gender: s.g, avatar: s.g === 'female' ? '👩' : '👨', baseTrips: s.trips, baseEarnings: s.trips * 160 });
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
  Object.assign(u, { name: s.name, phone: s.phone, otp: s.otp, seedKey: s.key, gender: s.g, avatar: s.g === 'female' ? '👩' : '🧑', baseTrips: s.trips, home: s.home });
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
// One-tap guest passenger for people who open the link: no sign-up form, their own profile and ride OTP.
const GUEST_NAMES = ['Aarav', 'Diya', 'Vihaan', 'Ananya', 'Rohit', 'Ishita', 'Karan', 'Nisha', 'Arjun', 'Pooja', 'Sameer', 'Tanvi', 'Kunal', 'Riya', 'Dev', 'Meghna'];
app.post('/api/guest', (req, res) => {
  const gid = id(), n = GUEST_NAMES[crypto.randomInt(GUEST_NAMES.length)];
  const u = { id: gid, name: n, email: `guest.${gid}@goeasy.guest`, pw: hashPw(id()), role: 'passenger', phone: '9' + String(crypto.randomInt(100000000, 1000000000)),
    ratings: [], feedback: [], createdAt: Date.now(), otp: String(crypto.randomInt(1000, 10000)), avatar: '🙂', guest: true };
  db.users[gid] = u; save();
  const token = id() + id(); sessions.set(token, gid);
  res.json({ token, user: pub(u) });
});
app.get('/api/me', auth, (req, res) => res.json({ user: pub(req.user), vehicles: VEHICLES }));
app.put('/api/me', auth, (req, res) => {
  const b = req.body || {}, u = req.user;
  if (b.name) u.name = String(b.name).slice(0, 60);
  if (b.phone) u.phone = String(b.phone).slice(0, 20);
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

app.post('/api/fare', auth, async (req, res) => {
  const pts = ((req.body || {}).points || []);
  if (pts.length < 2 || pts.length > 6 || !pts.every(validPt)) return res.status(400).json({ error: 'Pickup and drop locations are required' });
  placeFleet(pts[0]);
  const r = await route(pts);
  const surge = surgeFactor(), fares = {};
  for (const t in VEHICLES) { const q = quoteFor(t, r.km, r.min, surge); fares[t] = { ...VEHICLES[t], fare: q.fare }; }
  res.json({ km: +r.km.toFixed(1), min: Math.round((r.km / cityKmh('car_nonac')) * 60), geometry: r.geometry, surge, fares, source: r.source });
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
  if (forRole === 'driver') delete v.otp;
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
    distToPickup: ds && ds.lat != null ? +haversine(ds, r.stops[0]).toFixed(1) : null, expiresAt: disp.expiresAt, passengerName: db.users[r.passengerId].name };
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
  const pick = Object.values(db.users).filter((u) => u.seedKey && u.role === 'driver' && canServe(u.vehicle.type, r.vehicleType) && !driverBusy(u.id) && !(r.excluded || []).includes(u.id))
    .map((u) => { const s = driverState.get(u.id); return { u, km: s && s.lat != null ? haversine(s, r.stops[0]) : 99 }; }).sort((a, b) => a.km - b.km)[0];
  if (!pick) return false;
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
      const a = pts[i], n = pts[Math.min(i + 1, pts.length - 1)], heading = Math.atan2(n.lng - a.lng, n.lat - a.lat) * 180 / Math.PI;
      const st = driverState.get(c0.driverId) || {}; Object.assign(st, { lat: a.lat, lng: a.lng, heading, speed: kmh, ts: Date.now(), online: true }); driverState.set(c0.driverId, st);
      const msg = { rideId, lat: a.lat, lng: a.lng, heading, speed: kmh, ts: st.ts };
      io.to('u:' + c.passengerId).emit('driver:location', msg); io.to('u:' + c0.driverId).emit('driver:location', msg);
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
  if (Object.values(db.rides).some((r) => r.passengerId === req.user.id && ACTIVE.includes(r.status))) return res.status(409).json({ error: 'You already have an active ride' });
  const pts = stops.map(cleanPt), rt = await route(pts), surge = surgeFactor();
  const ride = {
    id: id(), passengerId: req.user.id, driverId: null, status: 'requested', stops: pts, vehicleType,
    km: +rt.km.toFixed(1), kmh: cityKmh(vehicleType), min: Math.round((rt.km / cityKmh(vehicleType)) * 60), geometry: rt.geometry, surge, fare: quoteFor(vehicleType, rt.km, rt.min, surge).fare,
    payment: payment === 'online' ? 'online' : 'cash', otp: req.user.otp, createdAt: Date.now(), paid: false,
  };
  db.rides[ride.id] = ride; save();
  placeFleet(pts[0]);
  startDispatch(ride);
  res.json({ ride: rideView(ride, 'passenger') });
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
  });
  socket.on('disconnect', () => {
    if (u.role === 'driver') { const st = driverState.get(u.id); if (st && !driverBusy(u.id)) { st.online = false; broadcastDrivers(); } }
  });
});
setInterval(broadcastDrivers, 5000);

if (require.main === module) server.listen(PORT, () => console.log(`Go Easy running at http://localhost:${PORT}`));
module.exports = app; // lets serverless hosts (Vercel) import the Express app
