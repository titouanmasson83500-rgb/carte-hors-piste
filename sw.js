/* Service worker : affichage instantané aux visites suivantes et usage hors réseau.
   - page et fichiers du site : réseau d'abord (courte attente), sinon cache
   - tuiles de carte : cache d'abord, rafraîchies en arrière-plan après 30 jours */
const V = "v7";
const SHELL = "shell-" + V, TILES = "tiles-v1"; /* tuiles gardées d'une version à l'autre */
const PRECACHE = ["./", "./index.html", "./dem-worker.js", "./lifts.json", "./offpiste.json", "./zones.json", "./vendor/leaflet/leaflet.js", "./vendor/leaflet/leaflet.css"];
const TILE_HOSTS = ["s3.amazonaws.com", "tiles.opensnowmap.org", "data.geopf.fr", "server.arcgisonline.com", "tile.opentopomap.org", "titiler.xyz"];
const MAX_TILES = 2500, MAX_AGE = 30 * 864e5;

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== TILES) await caches.delete(k);
    await self.clients.claim();
  })());
});

let puts = 0;
async function trim() {
  const c = await caches.open(TILES), keys = await c.keys();
  for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]);
}
async function fetchTile(req, c) {
  const r = await fetch(req);
  if (r.ok && r.type !== "opaque") {
    const h = new Headers(r.headers); h.set("sw-t", String(Date.now()));
    const body = await r.clone().blob();
    await c.put(req, new Response(body, { status: r.status, statusText: r.statusText, headers: h }));
    if (++puts % 100 === 0) trim();
  }
  return r;
}
async function tile(e) {
  const c = await caches.open(TILES);
  const hit = await c.match(e.request);
  if (hit) {
    const t = +hit.headers.get("sw-t") || 0;
    if (Date.now() - t > MAX_AGE) e.waitUntil(fetchTile(e.request, c).catch(() => {}));
    return hit;
  }
  return fetchTile(e.request, c);
}
async function shell(e) {
  const c = await caches.open(SHELL);
  const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; });
  const hit = await c.match(e.request, { ignoreSearch: e.request.mode === "navigate" });
  if (!hit) return net;
  /* réseau prioritaire, mais au-delà de 2,5 s on sert la version en cache */
  const timeout = new Promise(res => setTimeout(() => res(hit), 2500));
  e.waitUntil(net.catch(() => {}));
  return Promise.race([net.catch(() => hit), timeout]);
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin === location.origin) { e.respondWith(shell(e)); return; }
  if (!TILE_HOSTS.includes(u.hostname)) return;
  if (u.hostname === "s3.amazonaws.com" && !u.pathname.startsWith("/elevation-tiles-prod/")) return;
  e.respondWith(tile(e));
});
