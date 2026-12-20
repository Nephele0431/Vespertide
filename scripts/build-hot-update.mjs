import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT_DIR = path.resolve(process.cwd());
const OUT_DIR = path.join(ROOT_DIR, 'release-hot-update');
const BUNDLE_FILE = 'syncbeat-app-bundle.zip';
const MANIFEST_FILE = 'hot-update-manifest.json';

// Standard IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(absDir, relPrefix, outList) {
  if (!fs.existsSync(absDir)) return;
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(absDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectFiles(absPath, relPath, outList);
    } else if (entry.isFile()) {
      outList.push({ absPath, relPath: relPath.replace(/\\/g, '/') });
    }
  }
}

/**
 * Pure-Node ZIP archive builder (Store/Deflate) with zero external CLI dependencies.
 */
function buildZipBuffer(fileList) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of fileList) {
    const raw = fs.readFileSync(item.absPath);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);
    const nameBuf = Buffer.from(item.relPath, 'utf8');

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(fileList.length, 8);
  eocd.writeUInt16LE(fileList.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function main() {
  const distDir = path.join(ROOT_DIR, 'dist');
  const distServerEntry = path.join(ROOT_DIR, 'dist-server', 'server.cjs');
  const skinModsDir = path.join(ROOT_DIR, 'skin-mods');

  if (!fs.existsSync(path.join(distDir, 'index.html')) || !fs.existsSync(distServerEntry)) {
    throw new Error('请先运行 npm run build 编译 dist/ 与 dist-server/server.cjs');
  }

  const localPkgPath = path.join(ROOT_DIR, 'package.local.json');
  const localPkg = JSON.parse(fs.readFileSync(localPkgPath, 'utf8'));

  const rawEnvVer = (process.env.SYNCBEAT_RELEASE_VERSION || '').trim().replace(/^v/i, '');
  const version = /^\d+\.\d+\.\d+/.test(rawEnvVer) ? rawEnvVer : String(localPkg.version || '1.0.0');
  const minShellVersion = String(localPkg.syncbeatUpdater?.minShellVersion || '1.0.0');
  const releaseNotes =
    (process.env.SYNCBEAT_RELEASE_NOTES || '').trim() ||
    `Vespertide v${version} 轻量热更新包（含最新播控界面、内置服务与皮肤模板）`;

  const files = [];
  collectFiles(distDir, 'dist', files);
  files.push({ absPath: distServerEntry, relPath: 'dist-server/server.cjs' });
  collectFiles(skinModsDir, 'skin-mods', files);

  const zipBuf = buildZipBuffer(files);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const zipPath = path.join(OUT_DIR, BUNDLE_FILE);
  fs.writeFileSync(zipPath, zipBuf);

  const manifest = {
    version,
    minShellVersion,
    bundleFile: BUNDLE_FILE,
    bundleSha256: sha256,
    bundleSize: zipBuf.length,
    publishedAt: new Date().toISOString(),
    releaseNotes,
  };

  let privateKeyPem = (process.env.SYNCBEAT_MANIFEST_PRIVATE_KEY_PEM || '').trim();
  const privateKeyFile = (process.env.SYNCBEAT_MANIFEST_PRIVATE_KEY_FILE || '').trim();
  if (!privateKeyPem && privateKeyFile && fs.existsSync(privateKeyFile)) {
    privateKeyPem = fs.readFileSync(privateKeyFile, 'utf8').trim();
  }
  if (privateKeyPem) {
    const signingPayload = JSON.stringify({
      version: manifest.version,
      minShellVersion: manifest.minShellVersion,
      bundleFile: manifest.bundleFile,
      bundleSha256: manifest.bundleSha256.toLowerCase(),
      bundleSize: manifest.bundleSize,
      publishedAt: manifest.publishedAt,
    });
    manifest.signatureAlg = 'ed25519';
    manifest.signature = crypto
      .sign(null, Buffer.from(signingPayload, 'utf8'), privateKeyPem)
      .toString('base64');
  }

  fs.writeFileSync(path.join(OUT_DIR, MANIFEST_FILE), JSON.stringify(manifest, null, 2), 'utf8');

  console.log(
    `[hot-update] Built ${BUNDLE_FILE} (${(zipBuf.length / 1024 / 1024).toFixed(2)} MB, ${files.length} files, v${version}${manifest.signature ? ', signed: ed25519' : ''})`,
  );
  console.log(`[hot-update] SHA-256: ${sha256}`);
}

main();
