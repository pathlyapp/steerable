/**
 * Cloudflare Worker entry for steerableframework.com API endpoints.
 * Static documentation assets (_site/) are served directly by Cloudflare Static
 * Assets; `run_worker_first: ["/api/*"]` routes `/api/*` requests here.
 */

const MAX_BODY_BYTES = 4096;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 5;
const MAX_TRACKED_IPS = 2048;

/** @type {Map<string, number[]>} */
const ipBuckets = new Map();

const TOPIC_LABELS = Object.freeze({
  model_tuning: "内网 / 量化小模型调优",
  framework_embed: "产品集成 Steerable 框架",
  enterprise_deploy: "企业私有化与定制交付",
  community_join: "进群受阻 / 预约拉群",
});

const ENTRY_LABELS = Object.freeze({
  hero: "首屏快捷入口",
  community: "底部技术对接区",
  mobile_bar: "手机底部悬浮栏",
  modal: "技术对接弹窗",
  auto_modal: "手机首屏自动弹窗",
});

/**
 * @param {unknown} value
 * @param {number} maxLen
 */
function cleanText(value, maxLen) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, maxLen);
}

/** @param {string} text */
function escapeLarkMd(text) {
  return text.replace(/[<>&]/g, (ch) => {
    if (ch === "<") return "＜";
    if (ch === ">") return "＞";
    return "＆";
  });
}

/** @param {string} contact */
export function classifyContact(contact) {
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) return "邮箱";
  const compact = contact.replace(/[\s-]/g, "");
  if (/^(\+?86)?1[3-9]\d{9}$/.test(compact)) return "手机号";
  return "微信号 / 其它";
}

/**
 * @param {string} ua
 * @param {string} referrer
 */
export function describeClientChannel(ua, referrer) {
  const isWeChat = /MicroMessenger/i.test(ua);
  const isWorkWeChat = /wxwork/i.test(ua);
  const isFeishu = /Lark|Feishu/i.test(ua);
  const isMobile = /Mobile|Android|iPhone|iPad|HarmonyOS/i.test(ua);

  let os = "未知系统";
  if (/iPhone|iPad|iOS/i.test(ua)) os = "iOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/HarmonyOS/i.test(ua)) os = "HarmonyOS";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Linux/i.test(ua)) os = "Linux";

  let container = isMobile ? "手机浏览器" : "桌面浏览器";
  if (isWorkWeChat) container = "企业微信内置浏览器";
  else if (isWeChat) container = "微信内置浏览器";
  else if (isFeishu) container = "飞书内置浏览器";

  const likelyQr = isMobile && (isWeChat || isWorkWeChat || !referrer);
  const tag = likelyQr ? "（手机扫码 / 社群直达）" : "";
  return `${os} · ${container}${tag}`;
}

/** @param {string | null} origin */
function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    const { hostname } = new URL(origin);
    return (
      hostname === "steerableframework.com" ||
      hostname.endsWith(".steerableframework.com") ||
      hostname.endsWith(".workers.dev") ||
      hostname === "127.0.0.1" ||
      hostname === "localhost"
    );
  } catch {
    return false;
  }
}

/**
 * @param {string} ip
 * @param {number} now
 */
function allowRateLimit(ip, now = Date.now()) {
  if (!ip) return true;
  if (ipBuckets.size > MAX_TRACKED_IPS) {
    for (const [key, stamps] of ipBuckets) {
      const fresh = stamps.filter((t) => now - t < RATE_WINDOW_MS);
      if (fresh.length === 0) ipBuckets.delete(key);
      else ipBuckets.set(key, fresh);
    }
    if (ipBuckets.size > MAX_TRACKED_IPS) ipBuckets.clear();
  }
  const prev = ipBuckets.get(ip) ?? [];
  const fresh = prev.filter((t) => now - t < RATE_WINDOW_MS);
  if (fresh.length >= RATE_MAX_REQUESTS) {
    ipBuckets.set(ip, fresh);
    return false;
  }
  fresh.push(now);
  ipBuckets.set(ip, fresh);
  return true;
}

export function resetRateLimitsForTest() {
  ipBuckets.clear();
}

/**
 * Generate Feishu custom-bot HMAC-SHA256 signature when `FEISHU_BOT_SECRET` is configured.
 * Feishu signs `"{timestamp}\n{secret}"` as the HMAC key with an empty message.
 * @param {string} secret
 * @param {number} timestampSec
 */
async function signFeishuWebhook(secret, timestampSec) {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(`${timestampSec}\n${secret}`);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new Uint8Array(0));
  const bytes = new Uint8Array(sig);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * @param {object} data
 * @param {string} data.topicKey
 * @param {string} data.topicLabel
 * @param {string} data.contact
 * @param {string} data.contactKind
 * @param {string} data.note
 * @param {string} data.entryLabel
 * @param {string} data.channel
 * @param {string} data.page
 * @param {string} data.referrer
 * @param {string} data.geo
 * @param {string} data.submittedAt
 */
export function buildFeishuLeadCard(data) {
  const isCommunity = data.topicKey === "community_join";
  const lines = [
    `**关注方向**：${escapeLarkMd(data.topicLabel)}`,
    `**联系方式（${data.contactKind}）**：\`${escapeLarkMd(data.contact)}\``,
  ];
  if (data.note) {
    lines.push(`**补充说明**：${escapeLarkMd(data.note)}`);
  }
  lines.push("---");
  lines.push(`**提交位置**：${escapeLarkMd(data.entryLabel)}`);
  lines.push(`**访问环境**：${escapeLarkMd(data.channel)}`);
  if (data.geo) {
    lines.push(`**网络地区**：${escapeLarkMd(data.geo)}`);
  }
  if (data.page) {
    lines.push(`**所在页面**：${escapeLarkMd(data.page)}`);
  }
  if (data.referrer) {
    lines.push(`**来源引荐**：${escapeLarkMd(data.referrer)}`);
  }
  lines.push(`**提交时间**：${escapeLarkMd(data.submittedAt)}`);

  return {
    msg_type: "interactive",
    card: {
      header: {
        title: {
          tag: "plain_text",
          content: `Steerable 官网新留资 · ${data.topicLabel}`,
        },
        template: isCommunity ? "blue" : "green",
      },
      elements: [
        {
          tag: "div",
          text: {
            tag: "lark_md",
            content: lines.join("\n"),
          },
        },
      ],
    },
  };
}

/**
 * @param {number} status
 * @param {Record<string, unknown>} body
 */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * @param {Request} request
 * @param {{
 *   ASSETS?: { fetch: (req: Request) => Promise<Response> },
 *   FEISHU_LEAD_WEBHOOK?: string,
 *   FEISHU_BOT_WEBHOOK?: string,
 *   FEISHU_WEBHOOK_URL?: string,
 *   FEISHU_BOT_SECRET?: string
 * }} env
 * @param {typeof fetch} [fetchImpl]
 */
export async function handleWorkerRequest(request, env = {}, fetchImpl = fetch) {
  const url = new URL(request.url);

  if (url.pathname !== "/api/lead") {
    if (env?.ASSETS?.fetch) return env.ASSETS.fetch(request);
    return jsonResponse(404, { ok: false, code: "not_found" });
  }

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        Allow: "POST, OPTIONS",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, code: "method_not_allowed" }), {
      status: 405,
      headers: {
        Allow: "POST, OPTIONS",
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }

  if (!isAllowedOrigin(request.headers.get("Origin"))) {
    return jsonResponse(403, { ok: false, code: "forbidden_origin" });
  }

  const rawText = await request.text();
  if (rawText.length > MAX_BODY_BYTES) {
    return jsonResponse(413, { ok: false, code: "payload_too_large" });
  }

  /** @type {Record<string, unknown>} */
  let body;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse(400, { ok: false, code: "invalid_json" });
    }
    body = /** @type {Record<string, unknown>} */ (parsed);
  } catch {
    return jsonResponse(400, { ok: false, code: "invalid_json" });
  }

  // Honeypot trap: bots filling hidden fields get a silent 200 without hitting Feishu.
  if (cleanText(body.website, 80)) {
    return jsonResponse(200, { ok: true });
  }

  const contact = cleanText(body.contact, 120);
  if (contact.length < 2) {
    return jsonResponse(400, { ok: false, code: "invalid_contact" });
  }

  const rawTopic = cleanText(body.topic, 60) || "model_tuning";
  const topicLabel =
    Object.prototype.hasOwnProperty.call(TOPIC_LABELS, rawTopic)
      ? TOPIC_LABELS[/** @type {keyof typeof TOPIC_LABELS} */ (rawTopic)]
      : rawTopic;

  const clientIp = cleanText(request.headers.get("CF-Connecting-IP") || "", 64);
  if (!allowRateLimit(clientIp)) {
    return jsonResponse(429, { ok: false, code: "rate_limited" });
  }

  const webhook = (
    env.FEISHU_LEAD_WEBHOOK ||
    env.FEISHU_BOT_WEBHOOK ||
    env.FEISHU_WEBHOOK_URL ||
    ""
  ).trim();
  if (!webhook) {
    return jsonResponse(503, { ok: false, code: "webhook_unconfigured" });
  }

  const note = cleanText(body.note, 300);
  const rawEntry = cleanText(body.entry, 40);
  const entryLabel =
    Object.prototype.hasOwnProperty.call(ENTRY_LABELS, rawEntry)
      ? ENTRY_LABELS[/** @type {keyof typeof ENTRY_LABELS} */ (rawEntry)]
      : "官网页面";
  const page = cleanText(body.page, 200);
  const referrer = cleanText(body.referrer, 200);
  const ua = cleanText(request.headers.get("User-Agent") || "", 300);
  const cf = /** @type {{ country?: string, region?: string, city?: string } | undefined} */ (
    /** @type {unknown} */ (request).cf
  );
  const geoParts = [cf?.country, cf?.region, cf?.city].filter(Boolean);
  const geo = geoParts.join(" · ");

  const submittedAt = new Date().toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  }) + " (UTC+8)";

  /** @type {Record<string, unknown>} */
  const payload = buildFeishuLeadCard({
    topicKey: rawTopic,
    topicLabel,
    contact,
    contactKind: classifyContact(contact),
    note,
    entryLabel,
    channel: describeClientChannel(ua, referrer),
    page,
    referrer,
    geo,
    submittedAt,
  });

  const secret = (env.FEISHU_BOT_SECRET || "").trim();
  if (secret) {
    const timestampSec = Math.floor(Date.now() / 1000);
    payload.timestamp = String(timestampSec);
    payload.sign = await signFeishuWebhook(secret, timestampSec);
  }

  try {
    const upstream = await fetchImpl(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    });
    if (!upstream.ok) {
      return jsonResponse(502, { ok: false, code: "upstream_http_error" });
    }
    const respJson = /** @type {{ code?: number, StatusCode?: number } | null} */ (
      await upstream.json().catch(() => null)
    );
    if (
      respJson &&
      ((typeof respJson.code === "number" && respJson.code !== 0) ||
        (typeof respJson.StatusCode === "number" && respJson.StatusCode !== 0))
    ) {
      return jsonResponse(502, { ok: false, code: "upstream_rejected" });
    }
  } catch {
    return jsonResponse(502, { ok: false, code: "upstream_network_error" });
  }

  return jsonResponse(200, { ok: true });
}

export default {
  /**
   * @param {Request} request
   * @param {Record<string, unknown>} env
   */
  fetch(request, env) {
    return handleWorkerRequest(request, env);
  },
};
