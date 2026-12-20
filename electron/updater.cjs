const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const VALID_GITHUB_REPO = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const VALID_SHA256 = /^[a-f0-9]{64}$/i;
const MAX_BUNDLE_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 60 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 600;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function getManifestSigningPayload(manifest) {
  return JSON.stringify({
    version: String(manifest?.version || ''),
    minShellVersion: String(manifest?.minShellVersion || '1.0.0'),
    bundleFile: String(manifest?.bundleFile || ''),
    bundleSha256: String(manifest?.bundleSha256 || '').toLowerCase(),
    bundleSize: Number(manifest?.bundleSize || 0),
    publishedAt: String(manifest?.publishedAt || ''),
  });
}

function verifyManifestSignature(manifest, publicKeyPem) {
  const keyPem = String(publicKeyPem || process.env.SYNCBEAT_MANIFEST_PUBLIC_KEY_PEM || '').trim();
  if (!keyPem) {
    return { ok: true, skipped: true };
  }
  if (!manifest || manifest.signatureAlg !== 'ed25519' || typeof manifest.signature !== 'string' || !manifest.signature.trim()) {
    return { ok: false, error: '热更新清单缺少必需的 Ed25519 数字签名，已中止更新' };
  }
  try {
    const payload = Buffer.from(getManifestSigningPayload(manifest), 'utf8');
    const sigBuf = Buffer.from(manifest.signature.trim(), 'base64');
    const verified = crypto.verify(null, payload, keyPem, sigBuf);
    if (!verified) {
      return { ok: false, error: '热更新清单 Ed25519 签名校验失败，清单可能已被篡改' };
    }
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, error: '热更新清单 Ed25519 签名校验异常，已中止更新' };
  }
}

function parseSemver(ver) {
  const clean = String(ver || '0.0.0').trim().replace(/^v/i, '').split('-')[0];
  const parts = clean.split('.').map((n) => Math.max(0, parseInt(n, 10) || 0));
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function isBlockedPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('[') || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

function sanitizeMirrorPrefix(rawPrefix) {
  const trimmed = String(rawPrefix || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || isBlockedPrivateHost(parsed.hostname)) {
      return '';
    }
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  } catch {
    return '';
  }
}

function isAllowedUpdateUrl(urlStr, mirrorPrefix) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:' || isBlockedPrivateHost(parsed.hostname)) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host.endsWith('.githubusercontent.com')
    ) {
      return true;
    }
    if (mirrorPrefix) {
      const mirrorHost = new URL(mirrorPrefix).hostname.toLowerCase();
      if (host === mirrorHost) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function fetchSafeWithRedirects(startUrl, mirrorPrefix, timeoutMs, onProgress) {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 6; hop++) {
    if (!isAllowedUpdateUrl(currentUrl, mirrorPrefix)) {
      throw new Error(`更新下载地址不在允许范围内：${currentUrl}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('连接更新服务器超时')), timeoutMs);
    let res;
    try {
      res = await fetch(currentUrl, {
        headers: {
          'User-Agent': 'SyncBeatLive-Desktop-Updater/1.0',
          Accept: '*/*',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      void res.body?.cancel().catch(() => {});
      if (!location) throw new Error('更新服务器重定向缺少目标地址');
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`服务器返回 HTTP ${res.status}`);
    }

    if (!res.body) {
      return Buffer.alloc(0);
    }

    const totalLen = Number(res.headers.get('content-length') || 0);
    if (totalLen > MAX_BUNDLE_DOWNLOAD_BYTES) {
      void res.body.cancel().catch(() => {});
      throw new Error('更新包体积超过 30MB 安全限制');
    }

    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        if (received > MAX_BUNDLE_DOWNLOAD_BYTES) {
          void reader.cancel().catch(() => {});
          throw new Error('更新包下载体积超过 30MB 安全限制');
        }
        chunks.push(Buffer.from(value));
        if (typeof onProgress === 'function') {
          const percent = totalLen > 0 ? Math.min(99, Math.round((received / totalLen) * 100)) : 0;
          onProgress(percent, received, totalLen);
        }
      }
    }

    return Buffer.concat(chunks);
  }
  throw new Error('更新服务器重定向次数过多');
}

function sanitizeZipEntryPath(rawName) {
  if (!rawName || rawName.includes('\0')) return null;
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return null;
  const parts = normalized.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === '.' || part === '..' || part.includes(':')) return null;
  }
  return parts.join('/') + (normalized.endsWith('/') ? '/' : '');
}

function extractZipToDirectory(zipBuffer, targetDir) {
  if (zipBuffer.length < 22) {
    throw new Error('热更新压缩包无效');
  }
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('热更新压缩包缺少中央目录');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error('热更新压缩包文件数超出限制');
  }
  if (cdOffset + cdSize > zipBuffer.length) {
    throw new Error('热更新压缩包已损坏');
  }

  const resolvedRoot = path.resolve(targetDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });

  let cursor = cdOffset;
  let totalDecoded = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('热更新压缩包目录条目损坏');
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);
    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const safeName = sanitizeZipEntryPath(rawName);
    if (!safeName) {
      throw new Error(`检测到不安全的更新包路径：${rawName}`);
    }

    const destPath = path.resolve(resolvedRoot, safeName);
    if (!destPath.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`检测到越界写入路径：${safeName}`);
    }

    if (safeName.endsWith('/')) {
      fs.mkdirSync(destPath, { recursive: true });
      continue;
    }

    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== LFH_SIG
    ) {
      throw new Error(`热更新文件头损坏：${safeName}`);
    }

    const lfhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`热更新文件数据被截断：${safeName}`);
    }

    const slice = zipBuffer.subarray(dataStart, dataEnd);
    let decoded;
    if (method === 0) {
      decoded = Buffer.from(slice);
    } else if (method === 8) {
      decoded = zlib.inflateRawSync(slice, { maxOutputLength: 32 * 1024 * 1024 });
    } else {
      throw new Error(`不支持的压缩方式：${method}`);
    }

    totalDecoded += decoded.length;
    if (totalDecoded > MAX_EXTRACTED_BYTES) {
      throw new Error('热更新解压总体积超出安全上限');
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, decoded);
  }
}

function getBundleDirs(dataDir) {
  return {
    currentDir: path.join(dataDir, 'app-current'),
    pendingDir: path.join(dataDir, 'app-pending'),
    stagingDir: path.join(dataDir, 'app-staging'),
    backupDir: path.join(dataDir, 'app-backup'),
  };
}

function readLocalManifest(dir) {
  try {
    const p = path.join(dir, 'hot-update-manifest.json');
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed.version !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function isValidRuntimeDir(dir) {
  return (
    fs.existsSync(path.join(dir, 'dist', 'index.html')) &&
    fs.existsSync(path.join(dir, 'dist-server', 'server.cjs'))
  );
}

function removeDirSafe(dir) {
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // non-fatal
  }
}

/**
 * Promote any staged update in app-pending/ into app-current/ at boot time.
 */
function promotePendingUpdate(dataDir) {
  const { currentDir, pendingDir, backupDir } = getBundleDirs(dataDir);
  if (!fs.existsSync(pendingDir)) return false;

  if (!isValidRuntimeDir(pendingDir) || !readLocalManifest(pendingDir)) {
    removeDirSafe(pendingDir);
    return false;
  }

  try {
    removeDirSafe(backupDir);
    if (fs.existsSync(currentDir)) {
      fs.renameSync(currentDir, backupDir);
    }
    fs.renameSync(pendingDir, currentDir);
    return true;
  } catch {
    // Restore backup if promotion failed halfway
    if (!fs.existsSync(currentDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, currentDir);
      } catch {
        // ignore
      }
    }
    return false;
  }
}

/**
 * Resolve whether to boot from hot-updated app-current/ or bundled shell files.
 */
function resolveRuntimeBundle(shellRootDir, dataDir, shellVersion) {
  promotePendingUpdate(dataDir);

  const { currentDir } = getBundleDirs(dataDir);
  const currentManifest = readLocalManifest(currentDir);

  if (currentManifest && isValidRuntimeDir(currentDir)) {
    if (compareSemver(currentManifest.version, shellVersion) > 0) {
      const skinDir = path.join(currentDir, 'skin-mods');
      return {
        mode: 'hot-updated',
        appVersion: currentManifest.version,
        shellVersion,
        serverEntry: path.join(currentDir, 'dist-server', 'server.cjs'),
        distDir: path.join(currentDir, 'dist'),
        builtinSkinModsDir: fs.existsSync(skinDir)
          ? skinDir
          : path.join(shellRootDir, 'skin-mods'),
      };
    }
    // User installed a newer full installer whose shellVersion >= hot-updated version; prune old bundle
    removeDirSafe(currentDir);
  }

  return {
    mode: 'bundled',
    appVersion: shellVersion,
    shellVersion,
    serverEntry: path.join(shellRootDir, 'dist-server', 'server.cjs'),
    distDir: path.join(shellRootDir, 'dist'),
    builtinSkinModsDir: path.join(shellRootDir, 'skin-mods'),
  };
}

function rollbackHotUpdate(dataDir) {
  const { currentDir, backupDir } = getBundleDirs(dataDir);
  removeDirSafe(currentDir);
  if (fs.existsSync(backupDir) && isValidRuntimeDir(backupDir)) {
    try {
      fs.renameSync(backupDir, currentDir);
      return true;
    } catch {
      removeDirSafe(backupDir);
    }
  }
  return false;
}

async function fetchManifestWithFallback(githubRepo, mirrorPrefix) {
  const rawManifestUrl = `https://github.com/${githubRepo}/releases/latest/download/hot-update-manifest.json`;
  const candidates = [];
  const safeMirror = sanitizeMirrorPrefix(mirrorPrefix);
  if (safeMirror) {
    candidates.push(`${safeMirror}${rawManifestUrl}`);
  }
  candidates.push(rawManifestUrl);

  let lastError = null;
  for (const url of candidates) {
    try {
      const buf = await fetchSafeWithRedirects(url, safeMirror, 12000);
      const parsed = JSON.parse(buf.toString('utf8'));
      if (!parsed || typeof parsed.version !== 'string' || typeof parsed.bundleFile !== 'string') {
        throw new Error('热更新清单格式无效');
      }
      return { manifest: parsed, usedMirror: url.startsWith(safeMirror) && Boolean(safeMirror) };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('无法获取最新版本信息');
}

async function checkForHotUpdate({
  githubRepo,
  mirrorPrefix,
  currentAppVersion,
  shellVersion,
  manifestPublicKeyPem,
}) {
  const repo = String(githubRepo || '').trim();
  if (!VALID_GITHUB_REPO.test(repo)) {
    throw new Error('请先填写有效的 GitHub 仓库路径（格式：用户名/仓库名）');
  }

  const { manifest, usedMirror } = await fetchManifestWithFallback(repo, mirrorPrefix);
  const sigCheck = verifyManifestSignature(manifest, manifestPublicKeyPem);
  if (!sigCheck.ok) {
    throw new Error(sigCheck.error || '热更新清单签名校验失败');
  }
  const latestVersion = String(manifest.version).trim().replace(/^v/i, '');
  const minShellVersion = String(manifest.minShellVersion || '1.0.0').trim().replace(/^v/i, '');
  const releasePageUrl = `https://github.com/${repo}/releases/latest`;

  if (compareSemver(latestVersion, currentAppVersion) <= 0) {
    return {
      status: 'up-to-date',
      latestVersion,
      currentAppVersion,
      shellVersion,
      releaseNotes: String(manifest.releaseNotes || ''),
      releasePageUrl,
      usedMirror,
      manifest,
    };
  }

  if (compareSemver(shellVersion, minShellVersion) < 0) {
    return {
      status: 'shell-update-required',
      latestVersion,
      minShellVersion,
      currentAppVersion,
      shellVersion,
      releaseNotes: String(manifest.releaseNotes || ''),
      releasePageUrl,
      usedMirror,
      manifest,
    };
  }

  return {
    status: 'available',
    latestVersion,
    minShellVersion,
    currentAppVersion,
    shellVersion,
    bundleSize: Number(manifest.bundleSize || 0),
    releaseNotes: String(manifest.releaseNotes || ''),
    releasePageUrl,
    usedMirror,
    manifest,
  };
}

async function downloadAndStageHotUpdate({
  githubRepo,
  mirrorPrefix,
  manifest,
  dataDir,
  onProgress,
  manifestPublicKeyPem,
}) {
  const repo = String(githubRepo || '').trim();
  if (!VALID_GITHUB_REPO.test(repo)) {
    throw new Error('GitHub 仓库路径无效');
  }
  if (!manifest || typeof manifest.bundleFile !== 'string' || !VALID_SHA256.test(manifest.bundleSha256 || '')) {
    throw new Error('热更新清单缺少有效的校验摘要');
  }
  const sigCheck = verifyManifestSignature(manifest, manifestPublicKeyPem);
  if (!sigCheck.ok) {
    throw new Error(sigCheck.error || '热更新清单签名校验失败');
  }
  const safeFileName = path.posix.basename(manifest.bundleFile);
  if (!/^[a-zA-Z0-9._-]+\.zip$/.test(safeFileName)) {
    throw new Error('热更新包文件名不合法');
  }

  const rawZipUrl = `https://github.com/${repo}/releases/latest/download/${safeFileName}`;
  const safeMirror = sanitizeMirrorPrefix(mirrorPrefix);
  const candidates = safeMirror ? [`${safeMirror}${rawZipUrl}`, rawZipUrl] : [rawZipUrl];

  let zipBuf = null;
  let lastError = null;
  for (const url of candidates) {
    try {
      zipBuf = await fetchSafeWithRedirects(url, safeMirror, 20000, onProgress);
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!zipBuf) {
    throw lastError || new Error('下载热更新包失败');
  }

  if (Number(manifest.bundleSize || 0) > 0 && zipBuf.length !== Number(manifest.bundleSize)) {
    throw new Error('热更新包文件大小与清单不一致，已中止安装');
  }

  // Verify exact SHA-256 checksum before extracting anything
  const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  if (actualSha.toLowerCase() !== String(manifest.bundleSha256).toLowerCase()) {
    throw new Error('热更新包 SHA-256 校验未通过，已中止安装');
  }

  const { stagingDir, pendingDir } = getBundleDirs(dataDir);
  removeDirSafe(stagingDir);
  extractZipToDirectory(zipBuf, stagingDir);

  if (!isValidRuntimeDir(stagingDir)) {
    removeDirSafe(stagingDir);
    throw new Error('热更新包内容不完整（缺少前端资源或内置服务端）');
  }

  fs.writeFileSync(
    path.join(stagingDir, 'hot-update-manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf8',
  );

  removeDirSafe(pendingDir);
  fs.renameSync(stagingDir, pendingDir);

  if (typeof onProgress === 'function') {
    onProgress(100, zipBuf.length, zipBuf.length);
  }

  return {
    version: String(manifest.version),
    bundleSize: zipBuf.length,
  };
}

module.exports = {
  VALID_GITHUB_REPO,
  compareSemver,
  sanitizeMirrorPrefix,
  getManifestSigningPayload,
  verifyManifestSignature,
  resolveRuntimeBundle,
  rollbackHotUpdate,
  checkForHotUpdate,
  downloadAndStageHotUpdate,
};
