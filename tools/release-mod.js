// Release Lumen for Spotify (the desktop mod):  node tools/release-mod.js 2.0.1 "What changed"
//   1. puts the current runtime (mod/runtime/lumen.js + lumen.css) inside the launcher as its built-in copy
//   2. builds the launcher for Windows, macOS (Apple Silicon + Intel) and Linux into mod/dist/
//   3. writes mod/runtime/version.json with a SHA-256 for every file (installs refuse anything that doesn't match)
// Remote switches: edit "kill" in mod/runtime/version.json (e.g. {"nowplaying": true}) and push; no rebuild needed.
// Pass --runtime-only to publish a runtime update without rebuilding the launchers.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const [version, notes = ''] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const runtimeOnly = process.argv.includes('--runtime-only');
if (!/^\d+\.\d+\.\d+$/.test(version || '')) { console.error('usage: node tools/release-mod.js X.Y.Z "notes" [--runtime-only]'); process.exit(1); }
const MOD = path.join(__dirname, '..', 'mod');
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const manifestPath = path.join(MOD, 'runtime', 'version.json');
const old = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};

const files = {};
for (const f of ['lumen.js', 'lumen.css']) files[f] = sha(path.join(MOD, 'runtime', f));

let launcher = old.launcher || { version: '', files: {} };
if (!runtimeOnly) {
  const emb = path.join(MOD, 'launcher', 'embedded');
  fs.mkdirSync(emb, { recursive: true });
  for (const f of ['lumen.js', 'lumen.css']) fs.copyFileSync(path.join(MOD, 'runtime', f), path.join(emb, f));
  fs.writeFileSync(path.join(emb, 'version.json'), JSON.stringify({ version }) + '\n');
  fs.mkdirSync(path.join(MOD, 'dist'), { recursive: true });
  launcher = { version, files: {} };
  for (const [os, arch] of [['windows', 'amd64'], ['darwin', 'arm64'], ['darwin', 'amd64'], ['linux', 'amd64']]) {
    const name = `lumen-${os}-${arch}${os === 'windows' ? '.exe' : ''}`;
    const out = path.join(MOD, 'dist', name);
    const ldflags = `-s -w -X main.version=${version}` + (os === 'windows' ? ' -H windowsgui' : '');
    execFileSync('go', ['build', '-trimpath', '-ldflags', ldflags, '-o', out, '.'], { cwd: path.join(MOD, 'launcher'), env: { ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: '0' }, stdio: 'inherit' });
    launcher.files[`${os}-${arch}`] = { path: `mod/dist/${name}`, sha256: sha(out) };
    console.log('built', name, (fs.statSync(out).size / 1e6).toFixed(1) + ' MB');
  }
}
const manifest = { version, notes, released: new Date().toISOString(), files, kill: old.kill || {}, launcher };
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Lumen for Spotify ${version}: runtime + ${Object.keys(launcher.files).length} launchers fingerprinted.`);
