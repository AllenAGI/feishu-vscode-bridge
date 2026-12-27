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
import { fileURLToPath } from 'node:url';

export const PROXY_PORT_OFFSET = 30000;
const MAX_REWRITE_BYTES = 16 * 1024 * 1024;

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

function serveLocalFile(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }
  const total = stat.size;
  const type = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const baseHeaders = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'no-cache',
    'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}`,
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
      const stream = fs.createReadStream(filePath, { start, end });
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
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  });
  stream.pipe(res);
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
        serveLocalFile(req, res, candidate);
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
