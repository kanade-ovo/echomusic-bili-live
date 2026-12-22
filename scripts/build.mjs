import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const ASSETS = path.join(ROOT, 'assets');
const LICENSES = path.join(ROOT, 'licenses');
const DIST = path.join(ROOT, 'dist', 'plugin');
const RELEASE = path.join(ROOT, 'release');

const args = new Set(process.argv.slice(2));
const withHelper = args.has('--with-helper');
const doPackage = args.has('--package');
const doVerify = args.has('--verify');

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function stripRelativeImports(code) {
  return code.replace(/^import\s[\s\S]*?from\s+['"]\.\/[^'"]+['"];\n?/gm, '').trim();
}

function stripExports(code) {
  return code.replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '');
}

function assemblePluginEntry() {
  const consoleCss = readText(path.join(SRC, 'console.css'));
  const timingRaw = readText(path.join(SRC, 'timing.mjs'));
  const timingClient = stripExports(timingRaw);

  const overlayClient = stripRelativeImports(readText(path.join(SRC, 'overlay-client.js')));
  const overlayTemplate = readText(path.join(SRC, 'overlay.html'))
    .replace('__OVERLAY_CLIENT__', () => `${timingClient}\n${overlayClient}`);

  const songClient = stripRelativeImports(readText(path.join(SRC, 'song-client.js')));
  const songTemplate = readText(path.join(SRC, 'song.html'))
    .replace('__SONG_CLIENT__', () => `${timingClient}\n${songClient}`);

  const parts = [
    `export const consoleCss = ${JSON.stringify(consoleCss)};`,
    stripRelativeImports(timingRaw),
    stripRelativeImports(readText(path.join(SRC, 'bv-source.mjs'))),
    stripRelativeImports(readText(path.join(SRC, 'core.mjs'))),
    stripRelativeImports(readText(path.join(SRC, 'handoff.mjs'))),
    stripRelativeImports(readText(path.join(SRC, 'loudness.mjs'))),
    `export function overlayHtml(lyricsOnly = false) { return ${JSON.stringify(overlayTemplate)}.replace('__OVERLAY_MODE__', lyricsOnly ? 'lyrics-only' : ''); }`,
    `export function songHtml() { return ${JSON.stringify(songTemplate)}; }`,
    stripRelativeImports(readText(path.join(SRC, 'plugin.mjs'))),
  ];

  return parts.join('\n\n') + '\n';
}

function findGoToolchain() {
  if (process.env.GO_BIN && fs.existsSync(process.env.GO_BIN)) {
    return {goBin: process.env.GO_BIN, extraEnv: {}};
  }
  try {
    execFileSync('go', ['version'], {stdio: 'ignore'});
    return {goBin: 'go', extraEnv: {}};
  } catch {}
  const portableTools = 'D:\\bilibili cover extract\\echomusic-integration\\tools';
  const portableGo = path.join(portableTools, 'go', 'bin', 'go.exe');
  if (fs.existsSync(portableGo)) {
    return {
      goBin: portableGo,
      extraEnv: {
        GOPATH: path.join(portableTools, 'gopath'),
        GOCACHE: path.join(portableTools, 'gocache'),
        GOTOOLCHAIN: 'local',
      },
    };
  }
  throw new Error('Go toolchain not found. Install Go 1.23+ or set GO_BIN.');
}

function buildHelper() {
  const {goBin, extraEnv} = findGoToolchain();
  const outBin = path.join(DIST, 'bin', 'echo-live-helper.exe');
  fs.mkdirSync(path.dirname(outBin), {recursive: true});
  const env = {
    ...process.env,
    ...extraEnv,
    CGO_ENABLED: '0',
    GOOS: 'windows',
    GOARCH: 'amd64',
  };
  execFileSync(
    goBin,
    ['build', '-buildvcs=false', '-mod=mod', '-trimpath', '-ldflags', '-H=windowsgui -s -w', '-o', outBin, '.'],
    {cwd: path.join(ROOT, 'helper'), env, stdio: 'inherit'}
  );
  return outBin;
}

// Pure-Node ZIP archive writer (UTF-8 filenames, deflate level 9)
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(baseDir, relPrefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(baseDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(baseDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectFiles(abs, rel));
    } else {
      results.push({abs, rel});
    }
  }
  return results;
}

function writeZip(sourceDir, outZipPath) {
  const files = collectFiles(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const raw = fs.readFileSync(file.abs);
    const compressed = zlib.deflateRawSync(raw, {level: 9});
    const useDeflate = compressed.length < raw.length;
    const data = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);
    const nameBuf = Buffer.from(file.rel, 'utf8');
    const flags = 0x0800; // UTF-8 filename

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(outZipPath), {recursive: true});
  const finalBuf = Buffer.concat([...localParts, centralBuf, eocd]);
  fs.writeFileSync(outZipPath, finalBuf);
  return finalBuf;
}

function copyStaticFiles() {
  fs.mkdirSync(DIST, {recursive: true});
  fs.copyFileSync(path.join(ASSETS, 'manifest.json'), path.join(DIST, 'manifest.json'));
  fs.copyFileSync(path.join(ASSETS, 'connection.default.json'), path.join(DIST, 'connection.json'));
  fs.copyFileSync(path.join(ASSETS, 'icon.svg'), path.join(DIST, 'icon.svg'));
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(DIST, 'LICENSE'));
  fs.copyFileSync(path.join(ROOT, 'NOTICE.md'), path.join(DIST, 'NOTICE.txt'));
  if (fs.existsSync(path.join(ROOT, 'README.md'))) {
    fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(DIST, 'README.md'));
  }

  const licOut = path.join(DIST, 'licenses');
  fs.mkdirSync(licOut, {recursive: true});
  for (const name of fs.readdirSync(LICENSES)) {
    fs.copyFileSync(path.join(LICENSES, name), path.join(licOut, name));
  }
}

async function verifyDist() {
  const pkg = JSON.parse(readText(path.join(ROOT, 'package.json')));
  const manifest = JSON.parse(readText(path.join(DIST, 'manifest.json')));
  if (manifest.id !== 'bili-live-requests') throw new Error(`Unexpected manifest.id: ${manifest.id}`);
  if (manifest.version !== pkg.version) throw new Error(`Version mismatch: manifest=${manifest.version}, package=${pkg.version}`);
  if (manifest.author !== 'kanade-ovo') throw new Error(`Unexpected author: ${manifest.author}`);

  const conn = JSON.parse(readText(path.join(DIST, 'connection.json')));
  if (conn.identity || conn.room) {
    throw new Error('Personal connection credentials must be blank in release connection.json');
  }

  const entryPath = path.join(DIST, 'index.js');
  const entry = readText(entryPath);
  if (!/^const BUILT_TOKEN = '__LIVE_TOKEN__';$/m.test(entry)) {
    throw new Error('Built plugin must keep placeholder BUILT_TOKEN');
  }
  if (/^import\s/m.test(entry)) {
    throw new Error('Built plugin contains unresolved import statement');
  }
  if (fs.existsSync(path.join(DIST, 'bin', 'ffmpeg.exe'))) {
    throw new Error('ffmpeg.exe must not be bundled in release');
  }

  // Verify assembled index.js parses and exports expected symbols cleanly in Node ESM.
  const mod = await import(pathToFileURL(entryPath).href + `?v=${Date.now()}`);
  for (const sym of ['activate', 'createPage', 'LiveController', 'parseBiliVideo', 'songWidgetTitle', 'overlayHtml', 'songHtml']) {
    if (typeof mod[sym] !== 'function') throw new Error(`Missing expected export ${sym} in dist/plugin/index.js`);
  }
  return {
    version: manifest.version,
    entryBytes: Buffer.byteLength(entry, 'utf8'),
    entrySha256: createHash('sha256').update(entry, 'utf8').digest('hex'),
  };
}

async function main() {
  copyStaticFiles();
  const entry = assemblePluginEntry();
  fs.writeFileSync(path.join(DIST, 'index.js'), entry, 'utf8');

  let helperSha = null;
  let helperBytes = 0;
  if (withHelper) {
    const outBin = buildHelper();
    const binBuf = fs.readFileSync(outBin);
    helperBytes = binBuf.length;
    helperSha = createHash('sha256').update(binBuf).digest('hex');
  }

  const summary = {built: true, dist: DIST};
  if (helperSha) {
    summary.helperBytes = helperBytes;
    summary.helperSha256 = helperSha;
  }

  if (doVerify) {
    Object.assign(summary, await verifyDist());
  }

  if (doPackage) {
    const manifest = JSON.parse(readText(path.join(DIST, 'manifest.json')));
    const helperBin = path.join(DIST, 'bin', 'echo-live-helper.exe');
    if (!fs.existsSync(helperBin)) {
      throw new Error('Cannot package release without bin/echo-live-helper.exe. Pass --with-helper.');
    }
    const zipName = `echomusic-bili-live-v${manifest.version}-win-x64.zip`;
    const zipPath = path.join(RELEASE, zipName);
    const zipBuf = writeZip(DIST, zipPath);
    const zipSha = createHash('sha256').update(zipBuf).digest('hex');
    fs.writeFileSync(path.join(RELEASE, `echomusic-bili-live-v${manifest.version}-win-x64.sha256.txt`), `${zipSha}  ${zipName}\n`, 'utf8');
    summary.zip = zipPath;
    summary.zipBytes = zipBuf.length;
    summary.zipSha256 = zipSha;
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
