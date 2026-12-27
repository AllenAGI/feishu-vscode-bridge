import * as path from 'node:path';
import * as os from 'node:os';

/**
 * Phone-friendly links: task results often contain dev-server URLs such as
 * http://127.0.0.1:3978/ or http://localhost:8080/. On a phone those point to
 * the phone itself. When the user has exposed a local port on the LAN (via
 * data/mobile-lan.json: { host, ports: { "3978": 13978 } }), rewrite those
 * URLs in cards to the LAN host + mapped port.
 *
 * Local video/image deliverables (`file:///home/.../film.mp4`) are rewritten to
 * the mobile file gateway served by scripts/mobile-lan-proxy.mjs:
 *   files: { enabled, externalPort: 18793, prefix: "/_files/", roots: ["~/videos"] }
 */
export interface MobileLanFileConfig {
  enabled?: boolean;
  /** Existing mapped external LAN port whose proxy also serves the file gateway. */
  externalPort?: number;
  /** URL path prefix, default `/_files/`. */
  prefix?: string;
  /** Directories allowed to be served (supports `~`). */
  roots?: string[];
}

export interface MobileLanConfig {
  host?: string;
  /** internal port string -> external LAN port */
  ports?: Record<string, number>;
  files?: MobileLanFileConfig;
  updatedAt?: number;
}

function expandHome(dir: string): string {
  const raw = String(dir ?? '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

function mediaUrlForPath(absPath: string, config: MobileLanConfig): string | undefined {
  const files = config.files;
  if (!files || files.enabled === false || !config.host || !files.externalPort) return undefined;
  const externalPort = Number(files.externalPort);
  if (!Number.isInteger(externalPort) || externalPort <= 0 || externalPort > 65535) return undefined;
  const roots = (Array.isArray(files.roots) && files.roots.length ? files.roots : ['~/videos'])
    .map(expandHome)
    .filter(Boolean);
  const resolved = path.resolve(absPath);
  for (const root of roots) {
    if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) {
      const rel = path.relative(root, resolved);
      if (!rel || rel.startsWith('..')) continue;
      const encoded = rel.split(path.sep).map((seg) => encodeURIComponent(seg)).join('/');
      const rawPrefix = String(files.prefix ?? '/_files/').trim() || '/_files/';
      const prefix = `/${rawPrefix.replace(/^\/+|\/+$/g, '')}/`;
      return `http://${String(config.host).trim()}:${externalPort}${prefix}${encoded}`;
    }
  }
  return undefined;
}

function rewriteFileUrls(text: string, config: MobileLanConfig): string {
  if (!config.host || !config.files || config.files.enabled === false || !config.files.externalPort) return text;
  const fileUrl = (rawPath: string): string | undefined => {
    let decoded = rawPath;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      /* keep raw */
    }
    return mediaUrlForPath(decoded, config);
  };
  // Markdown links may contain literal spaces in the file URL: [name](file:///dir a/f.mp4)
  let out = text.replace(
    /(\]\(\s*)(file:\/\/(?:localhost)?[^)]+?)(\s*\))/gi,
    (match, lead: string, url: string, tail: string) => {
      const rawPath = url.replace(/^file:\/\/(?:localhost)?/i, '');
      const rewritten = fileUrl(rawPath);
      return rewritten ? `${lead}${rewritten}${tail}` : match;
    },
  );
  out = out.replace(
    /file:\/\/(?:localhost)?([^\s()<>"'`\]，。；;]+)/gi,
    (match, rawPath: string) => fileUrl(rawPath) ?? match,
  );
  // Also support markdown links pointing directly at an allowed absolute path:
  // [film.mp4](/home/me/videos/a.mp4) or [film.mp4](~/videos/a.mp4)
  out = out.replace(/(\]\(\s*)((?:~\/|\/)[^)\s]+)(\s*\))/g, (match, lead: string, rawPath: string, tail: string) => {
    const abs = expandHome(rawPath);
    const url = abs ? mediaUrlForPath(abs, config) : undefined;
    return url ? `${lead}${url}${tail}` : match;
  });
  return out;
}

const LOOPBACK_URL =
  /(https?):\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::(\d+))?((?:\/[^\s()*"'`<>，。；;]*)?)/gi;

export function rewriteLoopbackUrls(text: string, config: MobileLanConfig | null | undefined): string {
  if (!text || !config || !config.host) return text;
  const host = String(config.host).trim();
  if (!host) return text;
  let out = text;
  if (config.ports) {
    out = out.replace(LOOPBACK_URL, (match, scheme: string, portStr: string | undefined, rest: string) => {
      const internalPort = portStr ? String(Number(portStr)) : scheme.toLowerCase() === 'https' ? '443' : '80';
      const mapped = config.ports?.[internalPort];
      const externalPort = typeof mapped === 'number' ? mapped : Number(mapped);
      if (!Number.isInteger(externalPort) || externalPort <= 0 || externalPort > 65535) return match;
      return `${scheme}://${host}:${externalPort}${rest || '/'}`;
    });
  }
  return rewriteFileUrls(out, config);
}
