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
    return { host, ports };
  } catch {
    return { host: '', ports: {} };
  }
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
