# Open Compass

A tiny web app that turns your phone into a compass pointing at the **nearest shop that's open right now**:

- **Liquor store** mode: nearest open supermarket, off-licence, slijterij, Späti, wine shop, etc. (Netherlands, UK & Germany)
- **Coffeeshop** mode: nearest open coffeeshop (Netherlands only)
- **Bar / pub** mode: nearest open bar, pub or beer garden (Netherlands, UK & Germany)
- **Club** mode: nearest open nightclub (Netherlands, UK & Germany)
- **Cigarettes** mode: nearest open place selling cigarettes. Netherlands: tabakszaken (tobacco shops, Primera, AKO) only, since Dutch supermarkets may no longer sell tobacco. UK: tobacconists, newsagents, corner shops, supermarkets, off-licences and petrol stations. Germany: the same plus cigarette vending machines (Zigarettenautomaten)

Live at **https://mxxaxx.github.io/open-compass/**. Plain HTML/CSS/ES modules, no build step.

## Features

- Five compasses, picked from a dropdown: 🥃 **Liquor store**, 🌿 **Coffeeshop** (NL only), 🍺 **Bar / pub**, 🪩 **Club** and 🚬 **Cigarettes**.
- **Hard-liquor toggle** (liquor-store mode): Dutch supermarkets don't sell spirits, so you can include or exclude slijterijen (liquor stores, NL only).
- **Open-now filter** using each place's OpenStreetMap `opening_hours` (including late-night ranges past midnight, e.g. `Fr-Sa 22:00-05:00`).
- Live **distance** to the target.
- One-tap **Apple Maps directions**.
- **Installable** (PWA, works offline for the app shell).

## Install on iPhone

1. Open the link above in **Safari**.
2. Tap **Share** → **Add to Home Screen**.
3. Launch it from the home screen and tap **Start**, then allow Location and Motion & Orientation access.

On desktop it still works; the arrow points relative to north because there is no compass sensor.

## Data & caveats

- Shop locations and opening hours come from [OpenStreetMap](https://www.openstreetmap.org/copyright) (© OpenStreetMap contributors), from prebuilt tiles or via the Overpass API.
- Some places © [Overture Maps Foundation](https://overturemaps.org) (CDLA-Permissive-2.0; includes Foursquare OS Places, Apache-2.0): extra locations only, never opening hours (`scripts/build_overture.py`, notice in `tiles/NOTICE-overture.txt`).
- Opening hours are community-maintained and may be missing, out of date, or wrong (holidays, special closures). Places whose hours are missing or unparseable are shown as **Hours unknown**, after the places known to be open (an unknown-hours place much closer than the nearest open one can show up as an alternative). Always double-check before you walk across town.
- Your location is only used in your browser to query OpenStreetMap; nothing is stored on a server.
- 18+ only. Please drink and consume responsibly and follow local laws.

## Hosting

It's a plain static site with **no build step**: serve the repo root as-is from any static host.

- **GitHub Pages**: Settings › Pages › *Deploy from a branch* › `main` / `(root)`. (`.nojekyll` is included.)
- **Cloudflare Pages** or **Vercel**: no build command, output directory = repo root.
- **Locally**: `python3 -m http.server 8000`, then open http://localhost:8000.

Notes:

- It **must be served over HTTPS**: geolocation, the compass (device orientation) and the service worker require a secure context (`localhost` is the only exception).
- All paths are relative, so hosting in a subfolder (e.g. `/open-compass/`) works.
- **Bump `VERSION` in `sw.js` on each release** so installed copies drop old caches.
- `vendor/opening_hours.mjs` is a committed, generated file: a minified bundle of npm `opening_hours` (pinned version) with holiday data only for NL/GB/DE (+ BE/IE for border areas; German holidays per state). To update it, run `node scripts/build_vendor.mjs` (needs npm and network), then bump `VENDOR_CACHE` in `sw.js`.
- Data comes from public **Overpass API** instances; respect their [fair-use policy](https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances) and don't hammer them (no tight polling loops, keep queries small). Apps hosted on Netlify have been reported as blocked by overpass-api.de, so prefer GitHub Pages or Cloudflare Pages.

## Tests

```sh
TZ=Europe/Amsterdam node tests/data.test.mjs
```

Runs automatically on every push via GitHub Actions (`.github/workflows/test.yml`).

## License

MIT, see [LICENSE](LICENSE).
