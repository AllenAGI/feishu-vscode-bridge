import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ApiResult {
  status?: number;
  body?: unknown;
  contentType?: string;
}

export interface ApiServerOptions {
  port: number;
  token: string;
  log: (line: string) => void;
  handle: (method: string, pathname: string, body: any) => Promise<ApiResult>;
}

export interface ApiServer {
  port: number;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1024 * 1024;

function send(res: http.ServerResponse, status: number, payload: unknown, contentType: string): void {
  const text = contentType === 'application/json' ? JSON.stringify(payload ?? {}) : String(payload ?? '');
  res.writeHead(status, {
    'Content-Type': contentType === 'application/json' ? 'application/json; charset=utf-8' : contentType,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

export function startApiServer(opts: ApiServerOptions): Promise<ApiServer> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void (async () => {
        try {
          const method = (req.method ?? 'GET').toUpperCase();
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          // Reject DNS-rebinding / non-loopback Host headers even though we bind 127.0.0.1.
          const rawHost = String(req.headers.host ?? '').trim().toLowerCase();
          if (rawHost) {
            const hostname = rawHost.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
            if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
              send(res, 403, { ok: false, error: '只允许本机（127.0.0.1/localhost）访问' }, 'application/json');
              return;
            }
          }
          const auth = req.headers.authorization ?? '';
          if (auth !== `Bearer ${opts.token}`) {
            send(res, 401, { ok: false, error: '未授权：缺少或错误的 API token（请使用 feishu-bridge CLI 调用）' }, 'application/json');
            return;
          }
          let raw = '';
          if (method !== 'GET' && method !== 'HEAD') {
            let size = 0;
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              size += buf.length;
              if (size > MAX_BODY_BYTES) {
                send(res, 413, { ok: false, error: '请求体过大' }, 'application/json');
                return;
              }
              chunks.push(buf);
            }
            raw = Buffer.concat(chunks).toString('utf8');
          }
          let body: any = undefined;
          if (raw.trim()) {
            try {
              body = JSON.parse(raw);
            } catch {
              send(res, 400, { ok: false, error: '请求体不是合法 JSON' }, 'application/json');
              return;
            }
          }
          const result = await opts.handle(method, url.pathname, body);
          const status = result.status ?? 200;
          const contentType = result.contentType ?? 'application/json';
          send(res, status, result.body ?? {}, contentType);
        } catch (error: any) {
          const status = typeof error?.status === 'number' ? error.status : 500;
          const message = error instanceof Error ? error.message : String(error);
          opts.log(`API 请求出错：${message}`);
          send(res, status, { ok: false, error: message }, 'application/json');
        }
      })();
    });
    const onError = (error: Error) => {
      reject(error);
    };
    server.once('error', onError);
    server.listen(opts.port, '127.0.0.1', () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo | null;
      const port = addr && typeof addr === 'object' ? addr.port : opts.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            try {
              server.close(() => done());
              server.closeAllConnections?.();
            } catch {
              done();
            }
          }),
      });
    });
  });
}
