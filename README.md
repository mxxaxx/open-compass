# Open Compass

A tiny web app that turns your phone into a compass pointing at the **nearest shop that's open right now**:

- **Alcohol** mode: nearest open supermarket, off-licence, slijterij, wine shop, etc. (Netherlands & UK)
- **Cannabis** mode: nearest open coffeeshop (Netherlands only)

Live at **https://mxxaxx.github.io/open-compass/**. Plain HTML/CSS/ES modules, no build step.

## Install on iPhone

1. Open the link above in **Safari**.
2. Tap **Share** → **Add to Home Screen**.
3. Launch it from the home screen and tap **Start**, then allow Location and Motion & Orientation access.

On desktop it still works; the arrow points relative to north because there is no compass sensor.

## Data & caveats

- Shop locations and opening hours come from [OpenStreetMap](https://www.openstreetmap.org/copyright) (© OpenStreetMap contributors) via the Overpass API.
- Opening hours are community-maintained and may be missing, out of date, or wrong (holidays, special closures). Places without parseable hours are hidden. Always double-check before you walk across town.
- Your location is only used in your browser to query OpenStreetMap; nothing is stored on a server.
- 18+ only. Please drink and consume responsibly and follow local laws.

## License

MIT, see [LICENSE](LICENSE).
