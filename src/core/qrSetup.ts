import * as lark from '@larksuiteoapi/node-sdk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { verifyCredentials } from './feishuTransport.ts';
import { ensureDirSync, writeFileAtomicSync } from './util.ts';

/** Scopes / events / callbacks pre-filled into Feishu's app-creation confirm page. */
export const BRIDGE_APP_ADDONS = {
  preset: false,
  scopes: {
    tenant: [
      'im:message',
      'im:message:send_as_bot',
      'im:message:update',
      'im:message.p2p_msg:readonly',
      'im:message.group_at_msg:readonly',
      'application:application:self_manage',
    ],
  },
  events: {
    items: {
      tenant: ['im.message.receive_v1'],
    },
  },
  callbacks: {
    items: ['card.action.trigger'],
  },
};

export interface QrSetupOptions {
  /** The bridge home directory; credentials.json is written there. */
  homeDir: string;
  appName?: string;
  appDesc?: string;
  brand?: 'feishu' | 'lark';
  source?: string;
  signal?: AbortSignal;
  onQRCodeReady: (info: { url: string; expireIn: number }) => void;
  onStatusChange?: (info: { status?: string; interval?: number }) => void;
  log?: (line: string) => void;
}

export interface QrSetupResult {
  ok: boolean;
  appId?: string;
  appSecret?: string;
  botName?: string;
  allowedOpenIds?: string[];
  /** What the post-creation check found. */
  warnings?: string[];
  error?: string;
}

interface AppInfoResponse {
  online_version_id?: string;
  event?: { subscription_type?: string; subscribed_events?: string[] };
  callback?: { callback_type?: string; subscribed_callbacks?: string[] };
  callback_info?: { callback_type?: string; subscribed_callbacks?: string[] };
}

async function ensureWebsocketConfig(
  appId: string,
  appSecret: string,
  brand: 'feishu' | 'lark',
  log: (line: string) => void,
): Promise<{ online?: boolean; websocket?: boolean }> {
  const base = brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  try {
    const tokenResp = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(15000),
    });
    const tokenJson = (await tokenResp.json()) as any;
    if (tokenJson?.code !== 0 || !tokenJson?.tenant_access_token) return {};
    const token = tokenJson.tenant_access_token as string;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const readInfo = async (): Promise<AppInfoResponse | undefined> => {
      const resp = await fetch(
        `${base}/open-apis/application/v6/applications/${encodeURIComponent(appId)}?lang=zh_cn`,
        { headers, signal: AbortSignal.timeout(15000) },
      );
      const json = (await resp.json()) as any;
      return json?.code === 0 ? (json.data?.app as AppInfoResponse | undefined) : undefined;
    };
    let info = await readInfo();
    if (!info) return {};
    const callback = info.callback_info ?? info.callback;
    const needsSocket =
      info.event?.subscription_type !== 'websocket' || callback?.callback_type !== 'websocket';
    if (needsSocket) {
      const patch = await fetch(
        `${base}/open-apis/application/v7/applications/${encodeURIComponent(appId)}/config`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            event: { subscription_type: 'websocket' },
            callback: { callback_type: 'websocket' },
          }),
          signal: AbortSignal.timeout(15000),
        },
      );
      const patchJson = (await patch.json()) as any;
      if (patchJson?.code !== 0) {
        log(`设置长连接订阅方式失败（code ${patchJson?.code}）：${patchJson?.msg ?? ''}`);
      } else {
        info = (await readInfo()) ?? info;
      }
    }
    const finalCallback = info.callback_info ?? info.callback;
    return {
      online: !!info.online_version_id,
      websocket:
        info.event?.subscription_type === 'websocket' && finalCallback?.callback_type === 'websocket',
    };
  } catch (error) {
    log(`检查应用配置失败：${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

/**
 * One-step Feishu app creation: shows a QR/URL, waits for the user to confirm
 * in Feishu, then saves credentials.json (with the scanner as the allowed user).
 */
export async function setupAppViaQr(opts: QrSetupOptions): Promise<QrSetupResult> {
  const log = opts.log ?? (() => undefined);
  const brand = opts.brand ?? 'feishu';
  try {
    const result = await lark.registerApp({
      domain: brand === 'lark' ? 'accounts.larksuite.com' : 'accounts.feishu.cn',
      larkDomain: brand === 'lark' ? 'accounts.larksuite.com' : undefined,
      source: opts.source ?? 'agent-feishu-bridge',
      createOnly: true,
      addons: BRIDGE_APP_ADDONS as any,
      appPreset: {
        name: opts.appName ?? '{user} 的 Agent 飞书桥',
        desc: opts.appDesc ?? '通过飞书把 Agent 任务派发到 VS Code 工作区，并实时回传进度与结果',
      },
      onQRCodeReady: (info) => opts.onQRCodeReady(info),
      onStatusChange: (info) => opts.onStatusChange?.(info),
      signal: opts.signal,
    });
    const appId = result.client_id;
    const appSecret = result.client_secret;
    if (!appId || !appSecret) {
      return { ok: false, error: '飞书没有返回应用凭证' };
    }
    const warnings: string[] = [];
    const verify = await verifyCredentials({ appId, appSecret, domain: brand });
    if (!verify.ok) warnings.push(`凭证验证失败：${verify.error}`);
    let allowedOpenIds: string[] = [];
    const scannerOpenId = result.user_info?.open_id;
    if (typeof scannerOpenId === 'string' && scannerOpenId.startsWith('ou_')) {
      allowedOpenIds = [scannerOpenId];
    } else if (verify.ok) {
      // Fallback: the app's visibility scope contains the owner.
      try {
        const tokenResp = await fetch(
          `${brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'}/open-apis/auth/v3/tenant_access_token/internal`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
            signal: AbortSignal.timeout(15000),
          },
        );
        const tokenJson = (await tokenResp.json()) as any;
        if (tokenJson?.tenant_access_token) {
          const scopesResp = await fetch(
            `${brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'}/open-apis/contact/v3/scopes`,
            {
              headers: { Authorization: `Bearer ${tokenJson.tenant_access_token}` },
              signal: AbortSignal.timeout(15000),
            },
          );
          const scopeJson = (await scopesResp.json()) as any;
          const ids = scopeJson?.data?.user_ids;
          if (Array.isArray(ids)) allowedOpenIds = ids.filter((x: unknown): x is string => typeof x === 'string');
        }
      } catch {
        /* ignore */
      }
    }
    if (!allowedOpenIds.length) warnings.push('没有拿到你的 open_id：首次给机器人发消息会回复你的 open_id，请加入 allowedOpenIds');

    const check = await ensureWebsocketConfig(appId, appSecret, brand, log);
    if (check.websocket === false) warnings.push('事件/回调的长连接订阅方式未能自动确认，请在开发者后台「事件与回调」确认');
    if (check.online === false) warnings.push('新应用可能尚未发布版本：如收不到消息，请在开发者后台「版本管理与发布」创建并发布版本');

    ensureDirSync(opts.homeDir);
    const credPath = path.join(opts.homeDir, 'credentials.json');
    writeFileAtomicSync(
      credPath,
      JSON.stringify({ appId, appSecret, allowedOpenIds, brand }, null, 2),
    );
    try {
      fs.chmodSync(credPath, 0o600);
    } catch {
      /* ignore */
    }
    log(
      `扫码创建应用成功：${appId}${verify.botName ? `（${verify.botName}）` : ''}，凭证已写入 ${credPath}`,
    );
    return {
      ok: true,
      appId,
      appSecret,
      botName: verify.botName,
      allowedOpenIds,
      warnings: warnings.length ? warnings : undefined,
    };
  } catch (error: any) {
    const code = String(error?.code ?? error?.name ?? '');
    const message =
      code === 'expired_token'
        ? '二维码/确认链接已过期，请重试'
        : code === 'access_denied'
          ? '你在浏览器中拒绝了授权'
          : error instanceof Error
            ? error.message
            : String(error);
    return { ok: false, error: message };
  }
}
