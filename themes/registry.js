// Open Compass — theme registry.
// Each theme restyles the same DOM from themes/<id>.css, with every rule scoped under
// html[data-theme="<id>"]. Only the chosen theme's file is fetched. "navigator" is the
// default look (styles.css) and has no file.
// swatch: [background, ink, accent], taken from each mock-up's palette (ideas/round2/<id>/meta.json).
// themeColor (optional): browser/status-bar colour when it differs from the swatch background.
window.OC_THEMES = [
  { id: 'navigator', name: 'Navigator',       file: null,                 swatch: ['#090b0f', '#f2e9d8', '#d9b56a'], scheme: 'dark' },
  { id: 'c04',       name: 'Nautical silver', file: './themes/c04.css',  swatch: ['#0a1d45', '#eef2f5', '#7fe0d6'], scheme: 'dark', themeColor: '#081a3e' },
  { id: 'c05',       name: 'Iridescent 3D',   file: './themes/c05.css',  swatch: ['#07070b', '#eef2ff', '#b69cff'], scheme: 'dark' },
  { id: 'c06',       name: 'Constellation',   file: './themes/c06.css',  swatch: ['#141a4a', '#f3f0ff', '#a99cf0'], scheme: 'dark', themeColor: '#0b0f2c' },
  { id: 'm02',       name: 'Pure night',      file: './themes/m02.css',  swatch: ['#000000', '#ffffff', '#8e8e93'], scheme: 'dark' },
  { id: 'm04',       name: 'Mint mono',       file: './themes/m04.css',  swatch: ['#b8f2d4', '#0b0d0c', '#8fddb6'], scheme: 'light' },
  { id: 'm05',       name: 'Type as pointer', file: './themes/m05.css',  swatch: ['#f3f1ec', '#111111', '#2335e0'], scheme: 'light' },
  { id: 'm06',       name: 'Horizon dot',     file: './themes/m06.css',  swatch: ['#e8ecef', '#1b2230', '#2e44d6'], scheme: 'light' },
  { id: 'm07',       name: 'Split field',     file: './themes/m07.css',  swatch: ['#ffffff', '#0b1026', '#1f3fd1'], scheme: 'light', themeColor: '#1f3fd1' },
  { id: 'm08',       name: 'Swiss grid',      file: './themes/m08.css',  swatch: ['#f2f1ec', '#111111', '#e2001a'], scheme: 'light' },
  { id: 'm09',       name: 'Frosted glass',   file: './themes/m09.css',  swatch: ['#e8ecf1', '#1b2430', '#2f6fd6'], scheme: 'light' },
  { id: 'm11',       name: 'E-ink',           file: './themes/m11.css',  swatch: ['#e8e6df', '#141414', '#4f4e4a'], scheme: 'light' },
  { id: 'm12',       name: 'Lilac light',     file: './themes/m12.css',  swatch: ['#fcfaff', '#2d2540', '#a68bd6'], scheme: 'light' },
  { id: 'c01',       name: 'Cyber HUD',       file: './themes/c01.css',  swatch: ['#04070d', '#ddfbff', '#ff2bd6'], scheme: 'dark' },
  { id: 'c07',       name: 'Pixel quest',     file: './themes/c07.css',  swatch: ['#1a1c2c', '#f4f4f4', '#a7f070'], scheme: 'dark' },
  { id: 'brass',     name: 'Brass instrument', file: './themes/brass.css', swatch: ['#0b0c10', '#f2e9d8', '#d9b56a'], scheme: 'dark' },
  { id: 'mono',      name: 'Monochrome',      file: './themes/mono.css', swatch: ['#111111', '#f5f5f5', '#4f86ff'], scheme: 'dark' },
  { id: 'type',      name: 'Typography',      file: './themes/type.css', swatch: ['#0a0a0b', '#f2f1ed', '#ff6b86'], scheme: 'dark' },
];
window.OC_THEME_DEFAULT = 'navigator';
