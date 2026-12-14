// Geodesy helpers. All angles in degrees, distances in metres.

export const EARTH_R = 6371008.8; // mean Earth radius (m)
const R = EARTH_R;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

/** Great-circle distance in metres. */
export function haversine(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial bearing from point 1 to point 2, degrees clockwise from true north, 0..360. */
export function bearing(lat1, lon1, lat2, lon2) {
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** "350 m" | "1.2 km" | "12 km" */
export function formatDistance(m) {
  if (!Number.isFinite(m)) return '';
  if (m < 995) return `${Math.max(0, Math.round(m / 10) * 10)} m`;
  const km = m / 1000;
  if (km < 9.95) return `${km.toFixed(1)} km`;
  return `${Math.round(km)} km`;
}

/** Ray-casting point-in-polygon test. `poly` is an array of [lon, lat] pairs. */
export function pointInPolygon(lat, lon, poly) {
  let inside = false;
  // Indexed access, no destructuring: this runs per place on every search (countryOf).
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i];
    const pj = poly[j];
    const xi = pi[0], yi = pi[1], xj = pj[0], yj = pj[1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
