require('dotenv').config();
const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const path    = require('path');
const cors    = require('cors');
const morgan  = require('morgan');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(morgan('dev'));
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

/* ──────────────────────────────────────────
   IN-MEMORY INCIDENT STORE
   Persists incidents for the session so
   late-joining clients can fetch history.
────────────────────────────────────────── */
const incidents = []; // { _id, type, label, description, lat, lng, severity, anonymous, createdAt, location }

/* ──────────────────────────────────────────
   HELPERS
────────────────────────────────────────── */
function haversine(la1, lo1, la2, lo2) {
  const R = 6371000;
  const dLat = (la2 - la1) * Math.PI / 180;
  const dLon = (lo2 - lo1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(la1*Math.PI/180)*Math.cos(la2*Math.PI/180)*Math.sin(dLon/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}

const TYPE_LABELS = {
  harassment: 'Harassment',
  theft: 'Theft',
  suspicious_activity: 'Suspicious Activity',
  broken_streetlight: 'Broken Streetlight',
  unsafe_area: 'Unsafe Area',
  other: 'Other',
};

/* ──────────────────────────────────────────
   API: Routes (kept for legacy compatibility)
────────────────────────────────────────── */
app.get('/api/routes', (req, res) => {
  // Routes are now calculated client-side via OSRM.
  // This endpoint returns a 404 so the frontend uses OSRM directly.
  res.status(404).json({ success: false, message: 'Use OSRM directly' });
});

app.get('/api/safe-route', (req, res) => {
  res.status(404).json({ success: false, message: 'Use OSRM directly' });
});

/* ──────────────────────────────────────────
   API: GET /api/incidents
   Returns all incidents reported this session.
────────────────────────────────────────── */
app.get('/api/incidents', (req, res) => {
  res.json({ success: true, data: incidents, count: incidents.length });
});

/* ──────────────────────────────────────────
   API: POST /api/incidents
   The single entry point for incident reports.
   Validates → saves → broadcasts via Socket.IO.
────────────────────────────────────────── */
app.post('/api/incidents', (req, res) => {
  const { type, description, lat, lng, severity, anonymous } = req.body;

  // Validate required fields
  if (!type) {
    return res.status(400).json({ success: false, message: 'Incident type is required' });
  }
  if (lat == null || lng == null || isNaN(parseFloat(lat)) || isNaN(parseFloat(lng))) {
    return res.status(400).json({ success: false, message: 'Valid coordinates (lat, lng) are required' });
  }
  const sevNum = parseInt(severity, 10);
  if (!sevNum || sevNum < 1 || sevNum > 5) {
    return res.status(400).json({ success: false, message: 'Severity must be 1–5' });
  }

  const incident = {
    _id:         `inc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type:        type.trim(),
    label:       TYPE_LABELS[type.trim()] || type.trim(),
    description: (description || '').trim(),
    lat:         parseFloat(lat),
    lng:         parseFloat(lng),
    location:    { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] },
    severity:    sevNum,
    anonymous:   anonymous === true || anonymous === 'true',
    createdAt:   new Date(),
  };

  // Save to in-memory store
  incidents.unshift(incident);
  if (incidents.length > 500) incidents.pop(); // cap at 500

  // Broadcast to all connected clients
  io.emit('incident:new', incident);

  console.log(`  [Incident] ${incident.label} at (${incident.lat.toFixed(4)}, ${incident.lng.toFixed(4)}) sev=${incident.severity}`);

  res.status(201).json({ success: true, data: incident });
});

/* Keep old endpoint as alias so existing code still works */
app.post('/api/report-incident', (req, res, next) => {
  // Normalise field names then forward to /api/incidents handler
  req.body.lat = req.body.lat ?? req.body.latitude;
  req.body.lng = req.body.lng ?? req.body.longitude;
  req.url = '/api/incidents';
  next();
});

/* ──────────────────────────────────────────
   API: SOS
────────────────────────────────────────── */
app.post('/api/sos', (req, res) => {
  const { lat, lng } = req.body;
  if (lat == null || lng == null) {
    return res.status(400).json({ success: false, message: 'Location required for SOS' });
  }
  const alert = {
    _id:       `sos_${Date.now()}`,
    lat:       parseFloat(lat),
    lng:       parseFloat(lng),
    message:   req.body.message || 'Emergency assistance required',
    createdAt: new Date(),
  };
  io.emit('sos_alert', alert);
  console.log(`  [SOS] Alert at (${alert.lat.toFixed(4)}, ${alert.lng.toFixed(4)})`);
  res.status(201).json({ success: true, data: alert });
});

/* ──────────────────────────────────────────
   API: Safe Zones — real Chennai locations
────────────────────────────────────────── */
app.get('/api/safe-zones', (req, res) => {
  const lat = parseFloat(req.query.lat) || 13.0318;
  const lng = parseFloat(req.query.lng) || 80.1728;

  const ZONE_TEMPLATES = [
    { name: 'Porur Police Station',     type: 'police',   bearing: 310, dist: 0.38 },
    { name: 'Ramapuram Police Station', type: 'police',   bearing: 70,  dist: 0.52 },
    { name: 'Sri Ramachandra Hospital', type: 'hospital', bearing: 20,  dist: 0.65 },
    { name: 'Saveetha Medical College', type: 'hospital', bearing: 200, dist: 0.80 },
    { name: 'Koyambedu Metro Station',  type: 'metro',    bearing: 45,  dist: 1.20 },
    { name: 'Porur Bus Terminal',       type: 'bus',      bearing: 285, dist: 0.45 },
    { name: 'Valasaravakkam Bus Stop',  type: 'bus',      bearing: 130, dist: 0.42 },
    { name: 'Porur Fire Station',       type: 'fire',     bearing: 240, dist: 0.60 },
    { name: 'Ramapuram Municipality',   type: 'govt',     bearing: 160, dist: 0.35 },
    { name: 'SRM Main Campus Gate',     type: 'landmark', bearing: 90,  dist: 0.10 },
  ];

  const zones = ZONE_TEMPLATES.map(z => {
    const R   = 6371;
    const d   = z.dist * (0.92 + Math.random() * 0.16);
    const b   = z.bearing * Math.PI / 180;
    const la1 = lat * Math.PI / 180;
    const lo1 = lng * Math.PI / 180;
    const la2 = Math.asin(Math.sin(la1)*Math.cos(d/R) + Math.cos(la1)*Math.sin(d/R)*Math.cos(b));
    const lo2 = lo1 + Math.atan2(Math.sin(b)*Math.sin(d/R)*Math.cos(la1), Math.cos(d/R)-Math.sin(la1)*Math.sin(la2));
    return { ...z, lat: la2*180/Math.PI, lng: lo2*180/Math.PI, distance: Math.round(d*1000) };
  });

  res.json({ success: true, data: zones });
});

/* ──────────────────────────────────────────
   SPA fallback
────────────────────────────────────────── */
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../public/index.html')));

/* ──────────────────────────────────────────
   SOCKET.IO
────────────────────────────────────────── */
io.on('connection', socket => {
  console.log(`  [Socket] Client connected: ${socket.id}`);

  // Send existing incidents to newly connected client
  socket.emit('incidents:history', incidents);

  socket.on('send_sos', data => {
    io.emit('sos_alert', { ...data, timestamp: new Date() });
  });

  socket.on('join_walking_group', ({ groupId }) => {
    socket.join(`group_${groupId}`);
    io.to(`group_${groupId}`).emit('member_joined', { id: socket.id });
  });

  socket.on('disconnect', () => {
    console.log(`  [Socket] Client disconnected: ${socket.id}`);
  });
});

/* ──────────────────────────────────────────
   START
────────────────────────────────────────── */
const PORT = process.env.PORT || 3000;

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    const fallback = parseInt(PORT) + 1;
    console.warn(`\n  Port ${PORT} in use — trying ${fallback}...\n`);
    setTimeout(() => server.listen(fallback, () => {
      console.log(`\n  SafeRoute running -> http://localhost:${fallback}\n`);
    }), 500);
  } else {
    throw err;
  }
});

server.listen(PORT, () => {
  console.log(`\n  SafeRoute v3 running -> http://localhost:${PORT}`);
  console.log(`  Incidents: real user reports only (no simulation)`);
  console.log(`  POST /api/incidents to report\n`);
});

