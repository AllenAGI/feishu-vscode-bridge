/**
 * Phone-friendly links: task results often contain dev-server URLs such as
 * http://127.0.0.1:3978/ or http://localhost:8080/. On a phone those point to
 * the phone itself. When the user has exposed a local port on the LAN (via
 * data/mobile-lan.json: { host, ports: { "3978": 13978 } }), rewrite those
 * URLs in cards to the LAN host + mapped port.
 */
export interface MobileLanConfig {
  host?: string;
  /** internal port string -> external LAN port */
  ports?: Record<string, number>;
  updatedAt?: number;
}

const LOOPBACK_URL =
  /(https?):\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::(\d+))?((?:\/[^\s()*"'`<>，。；;]*)?)/gi;

export function rewriteLoopbackUrls(text: string, config: MobileLanConfig | null | undefined): string {
  if (!text || !config || !config.host || !config.ports) return text;
  const host = String(config.host).trim();
  if (!host) return text;
  return text.replace(LOOPBACK_URL, (match, scheme: string, portStr: string | undefined, rest: string) => {
    const internalPort = portStr ? String(Number(portStr)) : scheme.toLowerCase() === 'https' ? '443' : '80';
    const mapped = config.ports?.[internalPort];
    const externalPort = typeof mapped === 'number' ? mapped : Number(mapped);
    if (!Number.isInteger(externalPort) || externalPort <= 0 || externalPort > 65535) return match;
    return `${scheme}://${host}:${externalPort}${rest || '/'}`;
  });
}
