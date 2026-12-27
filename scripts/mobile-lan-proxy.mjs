#!/usr/bin/env node
/**
 * Mobile LAN reverse proxy for local web workbenches (e.g. Allen Studio).
 *
 * Local-only servers bind 127.0.0.1 and reject non-localhost Host / Origin
 * headers. Windows `netsh interface portproxy` exposes an external LAN port,
 * but forwards the phone's Host header unchanged, so those servers answer 403,
 * and their frontend's hardcoded http://127.0.0.1:<port> API URLs do not work
 * on a phone.
 *
 * This proxy runs in WSL on 127.0.0.1:(externalPort + 30000), receives the
 * portproxy connection, rewrites Host/Origin to the local target, forwards the
 * request, rewrites Access-Control-Allow-Origin back to the phone's origin, and
 * rewrites http://127.0.0.1:<internal> URLs in HTML/JSON responses to
 * http://<mobile-lan host>:<external>.
 *
 * Config: ~/.feishu-vscode-bridge/data/mobile-lan.json
 *   { "host": "192.168.1.5", "ports": { "3978": 13978 } }
 *
 * For each mapping: Windows portproxy listens 0.0.0.0:<external> and connects
 * to 127.0.0.1:<external + 30000> (which WSL localhost forwarding brings here).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PROXY_PORT_OFFSET = 30000;
const MAX_REWRITE_BYTES = 16 * 1024 * 1024;
const MP4_EXTENSIONS = new Set(['.mp4', '.m4v']);
const PHONE_SAFE_AUDIO_CODECS = new Set(['aac']);
const pendingMediaPreparations = new Map();
const mediaDecisions = new Map();

function mediaCacheDir() {
  return process.env.FEISHU_BRIDGE_MEDIA_CACHE || path.join(os.homedir(), '.cache', 'feishu-bridge', 'media');
}

function runCommand(command, args, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish({ code: -2, stdout, stderr: `${stderr}\ntimeout after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish({ code: -1, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code) => finish({ code: code ?? -1, stdout, stderr }));
  });
}

async function probeAudioCodecs(filePath) {
  const result = await runCommand(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', filePath],
    15_000,
  );
  if (result.code !== 0) return null;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
}

async function transcodeAudioToAac(inputPath, outputPath) {
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  const result = await runCommand(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-nostdin',
      '-i',
      inputPath,
      '-map',
      '0:v:0?',
      '-map',
      '0:a:0?',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ac',
      '2',
      '-ar',
      '44100',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      tmpPath,
    ],
    5 * 60_000,
  );
  if (result.code !== 0) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw new Error((result.stderr || `ffmpeg exited with ${result.code}`).trim().slice(0, 500));
  }
  fs.renameSync(tmpPath, outputPath);
}

/**
 * Phones (especially iOS / Feishu's native player) often play an MP4's H.264
 * video but stay silent when the audio track is MP3/PCM (common when desktop
 * ffmpeg encodes MP3-in-MP4). Remux such files once into a cached AAC copy
 * (video stream copied, no re-encode) so the served link is universally playable.
 */
export async function ensureMobileCompatibleMp4(filePath, stat) {
  const ext = path.extname(filePath).toLowerCase();
  if (!MP4_EXTENSIONS.has(ext)) return filePath;
  const resolved = path.resolve(filePath);
  const mtime = Math.round(stat.mtimeMs);
  const verdictKey = `${resolved}|${mtime}|${stat.size}`;
  const remember = (value) => {
    if (mediaDecisions.size >= 500) {
      const oldest = mediaDecisions.keys().next().value;
      if (oldest !== undefined) mediaDecisions.delete(oldest);
    }
    mediaDecisions.set(verdictKey, value);
    return value;
  };
  const previous = mediaDecisions.get(verdictKey);
  if (previous) {
    if (previous === resolved) return resolved;
    try {
      if (fs.statSync(previous).isFile()) return previous;
    } catch {
      /* cache file was removed; rebuild below */
    }
    mediaDecisions.delete(verdictKey);
  }
  const codecs = await probeAudioCodecs(resolved);
  if (!codecs || !codecs.length || codecs.every((codec) => PHONE_SAFE_AUDIO_CODECS.has(codec))) {
    return remember(resolved);
  }
  const hash = createHash('sha1').update(resolved).digest('hex').slice(0, 16);
  const target = path.join(mediaCacheDir(), `${hash}-${mtime}-${stat.size}.mp4`);
  try {
    const cached = fs.statSync(target);
    if (cached.isFile() && cached.size > 0) return remember(target);
  } catch {
    /* not cached yet */
  }
  let pending = pendingMediaPreparations.get(target);
  if (!pending) {
    pending = (async () => {
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await transcodeAudioToAac(resolved, target);
        console.log(
          `[mobile-lan-proxy] 已将 ${path.basename(resolved)} 的音频 ${codecs.join(',')} 转为 AAC 以兼容手机播放`,
        );
        return target;
      } catch (error) {
        console.error(
          `[mobile-lan-proxy] 转码音频失败，回退原文件 ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return resolved;
      } finally {
        pendingMediaPreparations.delete(target);
      }
    })();
    pendingMediaPreparations.set(target, pending);
  }
  const result = await pending;
  return remember(result);
}

function configFile() {
  const home = process.env.FEISHU_BRIDGE_HOME || path.join(os.homedir(), '.feishu-vscode-bridge');
  return path.join(home, 'data', 'mobile-lan.json');
}

function expandHome(dir) {
  const raw = String(dir || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

export function normalizeFilesConfig(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled === false) return null;
  const externalPort = Number(raw.externalPort);
  if (!Number.isInteger(externalPort) || externalPort <= 0 || externalPort > 65535) return null;
  const rawPrefix = String(raw.prefix || '/_files/').trim() || '/_files/';
  const prefix = `/${rawPrefix.replace(/^\/+|\/+$/g, '')}/`;
  const roots = (Array.isArray(raw.roots) && raw.roots.length ? raw.roots : ['~/videos'])
    .map(expandHome)
    .filter(Boolean);
  if (!roots.length) return null;
  return { externalPort, prefix, roots };
}

export function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    const host = String(raw?.host || '').trim();
    const ports = {};
    for (const [key, value] of Object.entries(raw?.ports || {})) {
      const internal = Number(key);
      const external = Number(value);
      if (
        !Number.isInteger(internal) ||
        internal <= 0 ||
        internal > 65535 ||
        !Number.isInteger(external) ||
        external <= 0 ||
        external > 65535
      ) {
        continue;
      }
      const listen = external + PROXY_PORT_OFFSET;
      if (listen > 65535) continue;
      ports[internal] = { internal, external, listen };
    }
    return { host, ports, files: normalizeFilesConfig(raw?.files) };
  } catch {
    return { host: '', ports: {}, files: null };
  }
}

const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

function mediaUrlForPath(absPath, config) {
  const files = config?.files;
  if (!files || !config?.host) return undefined;
  const resolved = path.resolve(absPath);
  for (const root of files.roots) {
    if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) {
      const rel = path.relative(root, resolved);
      if (!rel || rel.startsWith('..')) continue;
      const encoded = rel.split(path.sep).map((seg) => encodeURIComponent(seg)).join('/');
      return `http://${String(config.host).trim()}:${files.externalPort}${files.prefix}${encoded}`;
    }
  }
  return undefined;
}

function rewriteFileLinksInText(text, config) {
  if (!text || !config?.host || !config?.files) return text;
  let out = String(text).replace(/(file:\/\/(?:localhost)?)([^\s()<>"'`\]，。；;]+)/gi, (match, _prefix, rawPath) => {
    let decoded = rawPath;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      /* keep raw */
    }
    return mediaUrlForPath(decoded, config) ?? match;
  });
  out = out.replace(/(\]\(\s*)((?:~\/|\/)[^)\s]+)(\s*\))/g, (match, lead, rawPath, tail) => {
    const abs = expandHome(rawPath);
    const url = abs ? mediaUrlForPath(abs, config) : undefined;
    return url ? `${lead}${url}${tail}` : match;
  });
  return out;
}

function sendText(res, status, text) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function serveLocalFile(req, res, filePath) {
  let stat;
  let resolved;
  try {
    resolved = path.resolve(filePath);
    const inputStat = fs.statSync(resolved);
    if (!inputStat.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }
    let servedPath = resolved;
    try {
      servedPath = await ensureMobileCompatibleMp4(resolved, inputStat);
      stat = servedPath === resolved ? inputStat : fs.statSync(servedPath);
    } catch (error) {
      console.error(
        `[mobile-lan-proxy] prepare media failed for ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
      );
      servedPath = resolved;
      stat = inputStat;
    }
    if (res.writableEnded || res.destroyed) return;
    const total = stat.size;
    const type = MIME_TYPES[path.extname(resolved).toLowerCase()] || 'application/octet-stream';
    const baseHeaders = {
      'content-type': type,
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(path.basename(resolved))}`,
      'x-content-type-options': 'nosniff',
    };
    const method = String(req.method || 'GET').toUpperCase();
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      if (match) {
        let start;
        let end;
        if (match[1] === '' && match[2] !== '') {
          const suffix = Number(match[2]);
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else {
          start = Number(match[1]);
          end = match[2] === '' ? total - 1 : Math.min(total - 1, Number(match[2]));
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
          res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${total}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          ...baseHeaders,
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(end - start + 1),
        });
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(servedPath, { start, end });
        stream.on('error', () => {
          try {
            res.destroy();
          } catch {
            /* ignore */
          }
        });
        stream.pipe(res);
        return;
      }
    }
    res.writeHead(200, { ...baseHeaders, 'content-length': String(total) });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(servedPath);
    stream.on('error', () => {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    });
    stream.pipe(res);
  } catch {
    if (!res.headersSent) sendText(res, 404, 'Not found');
    else {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}

export function tryHandleFileRequest(req, res, config, mapping) {
  const files = config?.files;
  if (!files || !config?.host || Number(mapping.external) !== files.externalPort) return false;
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return false;
  }
  if (!url.pathname.startsWith(files.prefix)) return false;
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    sendText(res, 405, 'Method Not Allowed');
    return true;
  }
  let rel;
  try {
    rel = decodeURIComponent(url.pathname.slice(files.prefix.length));
  } catch {
    sendText(res, 400, 'Bad path');
    return true;
  }
  if (!rel || rel.includes('\0') || rel.endsWith('/')) {
    sendText(res, 404, 'Not found');
    return true;
  }
  if (rel.split(/[\\/]+/).some((seg) => seg === '..')) {
    sendText(res, 403, 'Forbidden');
    return true;
  }
  for (const root of files.roots) {
    const candidate = path.resolve(root, rel.replace(/^\/+/, ''));
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) continue;
    try {
      if (fs.statSync(candidate).isFile()) {
        void serveLocalFile(req, res, candidate).catch((error) => {
          console.error(
            `[mobile-lan-proxy] serve ${candidate} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          if (!res.headersSent) sendText(res, 500, 'Internal error');
          else {
            try {
              res.destroy();
            } catch {
              /* ignore */
            }
          }
        });
        return true;
      }
    } catch {
      /* try next root */
    }
  }
  sendText(res, 404, 'Not found');
  return true;
}

export function rewriteText(text, config) {
  if (!text || !config?.host || !config.ports) return text;
  let out = String(text);
  const host = config.host;
  out = out.replace(
    /(https?):\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::(\d+))?/gi,
    (match, scheme, portStr) => {
      const internal = portStr ? Number(portStr) : scheme.toLowerCase() === 'https' ? 443 : 80;
      const mapped = config.ports[internal];
      if (!mapped) return match;
      return `${scheme}://${host}:${mapped.external}`;
    },
  );
  // Bare host:port occurrences (JS constants / placeholders without a scheme).
  out = out.replace(/\b(?:127\.0\.0\.1|localhost):(\d+)\b/g, (match, portStr) => {
    const mapped = config.ports[Number(portStr)];
    if (!mapped) return match;
    return `${host}:${mapped.external}`;
  });
  // Local file/media links (file:///home/... or markdown absolute paths) -> LAN file gateway.
  out = rewriteFileLinksInText(out, config);
  return out;
}

function rewriteLocation(location, config) {
  const value = String(location || '');
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(value)) return value;
  return rewriteText(value, config);
}

export function createProxyServer(mapping) {
  return http.createServer((req, res) => {
    const config = loadConfig();
    if (!config.host) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('mobile-lan.json is not configured');
      return;
    }
    if (tryHandleFileRequest(req, res, config, mapping)) return;
    const targetPort = mapping.internal;
    const originalOrigin = req.headers.origin;
    const headers = { ...req.headers };
    headers.host = `127.0.0.1:${targetPort}`;
    headers['accept-encoding'] = 'identity';
    if (headers.origin) headers.origin = `http://127.0.0.1:${targetPort}`;
    if (headers.referer) {
      try {
        const ref = new URL(String(headers.referer));
        if (ref.hostname === config.host || ref.hostname === '127.0.0.1' || ref.hostname === 'localhost') {
          headers.referer = `http://127.0.0.1:${targetPort}${ref.pathname}${ref.search}`;
        }
      } catch {
        /* keep original referer */
      }
    }
    const upstream = http.request(
      { host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers },
      (up) => {
        const status = up.statusCode || 502;
        const outHeaders = { ...up.headers };
        if (originalOrigin && outHeaders['access-control-allow-origin']) {
          outHeaders['access-control-allow-origin'] = originalOrigin;
        }
        if (outHeaders.location) outHeaders.location = rewriteLocation(outHeaders.location, config);
        const contentType = String(outHeaders['content-type'] || '').toLowerCase();
        const shouldRewrite =
          !outHeaders['content-encoding'] &&
          (contentType.includes('text/html') ||
            contentType.includes('application/json') ||
            contentType.includes('application/javascript') ||
            contentType.includes('text/javascript'));
        const isHead = req.method === 'HEAD';
        if (!shouldRewrite || isHead || status === 204 || status === 304) {
          res.writeHead(status, outHeaders);
          up.pipe(res);
          return;
        }
        const chunks = [];
        let size = 0;
        let tooLarge = false;
        up.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_REWRITE_BYTES) {
            tooLarge = true;
            return;
          }
          chunks.push(chunk);
        });
        up.on('end', () => {
          if (tooLarge) {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('upstream response too large to rewrite');
            return;
          }
          const body = Buffer.from(rewriteText(Buffer.concat(chunks).toString('utf8'), config), 'utf8');
          delete outHeaders['content-length'];
          delete outHeaders['transfer-encoding'];
          outHeaders['content-length'] = String(body.length);
          res.writeHead(status, outHeaders);
          res.end(body);
        });
        up.on('error', (error) => {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`upstream rewrite error: ${error.message}`);
        });
      },
    );
    upstream.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`upstream 127.0.0.1:${targetPort} unavailable: ${error.message}`);
    });
    req.pipe(upstream);
  });
}

export function startProxies() {
  const config = loadConfig();
  if (!config.host || !Object.keys(config.ports).length) {
    console.error(`[mobile-lan-proxy] no valid mappings in ${configFile()}`);
    process.exit(1);
  }
  if (config.files) {
    console.log(
      `[mobile-lan-proxy] files ${config.files.prefix} on :${config.files.externalPort} roots=${config.files.roots.join(',')}`,
    );
  }
  const servers = [];
  for (const mapping of Object.values(config.ports)) {
    const server = createProxyServer(mapping);
    server.on('error', (error) => {
      console.error(
        `[mobile-lan-proxy] listen 127.0.0.1:${mapping.listen} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    server.listen(mapping.listen, '127.0.0.1', () => {
      console.log(
        `[mobile-lan-proxy] 127.0.0.1:${mapping.listen} -> ${config.host}:${mapping.external} -> 127.0.0.1:${mapping.internal}`,
      );
    });
    servers.push(server);
  }
  const shutdown = () => {
    for (const server of servers) {
      try {
        server.close();
      } catch {
        /* ignore */
      }
    }
    setTimeout(() => process.exit(0), 200).unref?.();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return servers;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startProxies();
}
