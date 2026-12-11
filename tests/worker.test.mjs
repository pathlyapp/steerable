import assert from "node:assert/strict";
import crypto from "node:crypto";
import { beforeEach, describe, it } from "node:test";

import worker, {
  classifyContact,
  describeClientChannel,
  handleWorkerRequest,
  resetRateLimitsForTest,
} from "../worker.js";

function makeLeadRequest(body, init = {}) {
  const headers = new Headers({
    "Content-Type": "application/json",
    Origin: "https://steerableframework.com",
    "CF-Connecting-IP": "203.0.113.10",
    "User-Agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Mobile/15E148 MicroMessenger/8.0.54",
    ...init.headers,
  });
  return new Request(init.url ?? "https://steerableframework.com/api/lead", {
    method: init.method ?? "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("worker /api/lead", () => {
  beforeEach(() => {
    resetRateLimitsForTest();
  });

  it("delegates non-API paths to ASSETS binding or returns 404", async () => {
    let delegatedUrl = "";
    const assetReq = new Request("https://steerableframework.com/zh/");
    const delegated = await worker.fetch(assetReq, {
      ASSETS: {
        async fetch(req) {
          delegatedUrl = req.url;
          return new Response("static-zh", { status: 200 });
        },
      },
    });
    assert.equal(delegated.status, 200);
    assert.equal(await delegated.text(), "static-zh");
    assert.equal(delegatedUrl, "https://steerableframework.com/zh/");

    const fallback = await handleWorkerRequest(assetReq, {});
    assert.equal(fallback.status, 404);
  });

  it("handles OPTIONS preflight and rejects GET on /api/lead", async () => {
    const preflight = await handleWorkerRequest(
      new Request("https://steerableframework.com/api/lead", { method: "OPTIONS" }),
      {},
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("Allow"), "POST, OPTIONS");

    const getRes = await handleWorkerRequest(
      new Request("https://steerableframework.com/api/lead", { method: "GET" }),
      {},
    );
    assert.equal(getRes.status, 405);
  });

  it("rejects untrusted Cross-Origin POST requests", async () => {
    const req = makeLeadRequest(
      { topic: "model_tuning", contact: "wx_steerable" },
      { headers: { Origin: "https://evil.example.com" } },
    );
    const res = await handleWorkerRequest(req, {
      FEISHU_LEAD_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
    });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { ok: false, code: "forbidden_origin" });
  });

  it("silently accepts honeypot submissions without calling Feishu", async () => {
    let webhookCalled = false;
    const req = makeLeadRequest({
      topic: "model_tuning",
      contact: "spammer@example.com",
      website: "https://spam.example.com",
    });
    const res = await handleWorkerRequest(
      req,
      { FEISHU_LEAD_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
      async () => {
        webhookCalled = true;
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(webhookCalled, false);
  });

  it("validates payload size, JSON syntax, and minimum contact length", async () => {
    const oversize = makeLeadRequest("x".repeat(5000));
    assert.equal((await handleWorkerRequest(oversize, {})).status, 413);

    const badJson = makeLeadRequest("{not-json");
    assert.equal((await handleWorkerRequest(badJson, {})).status, 400);

    const shortContact = makeLeadRequest({ topic: "model_tuning", contact: "a" });
    const shortRes = await handleWorkerRequest(shortContact, {});
    assert.equal(shortRes.status, 400);
    assert.deepEqual(await shortRes.json(), { ok: false, code: "invalid_contact" });
  });

  it("returns 503 when Feishu webhook secret is not configured", async () => {
    const req = makeLeadRequest({ topic: "framework_embed", contact: "13800138000" });
    const res = await handleWorkerRequest(req, {});
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, code: "webhook_unconfigured" });
  });

  it("formats Feishu interactive card, escapes Lark markdown, and signs with FEISHU_BOT_SECRET", async () => {
    /** @type {{ url: string, body: Record<string, any> } | null} */
    let captured = null;
    const secret = "sec_test_key";

    const req = makeLeadRequest({
      topic: "enterprise_deploy",
      contact: "architect@corp.cn",
      note: "内网 Qwen3-32B <私有化> & 评测",
      entry: "hero",
      page: "https://steerableframework.com/zh/",
    });

    const res = await handleWorkerRequest(
      req,
      {
        FEISHU_LEAD_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/mock",
        FEISHU_BOT_SECRET: secret,
      },
      async (url, init) => {
        captured = {
          url: String(url),
          body: JSON.parse(String(init?.body ?? "{}")),
        };
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      },
    );

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.ok(captured);
    assert.equal(captured.url, "https://open.feishu.cn/open-apis/bot/v2/hook/mock");
    assert.equal(captured.body.msg_type, "interactive");
    assert.equal(
      captured.body.card.header.title.content,
      "Steerable 官网新留资 · 企业私有化与定制交付",
    );
    assert.equal(captured.body.card.header.template, "green");

    const md = captured.body.card.elements[0].text.content;
    assert.match(md, /联系方式（邮箱）.*architect@corp\.cn/);
    assert.match(md, /内网 Qwen3-32B ＜私有化＞ ＆ 评测/);
    assert.match(md, /首屏快捷入口/);
    assert.match(md, /iOS · 微信内置浏览器（手机扫码 \/ 社群直达）/);

    assert.equal(typeof captured.body.timestamp, "string");
    const expectedSign = crypto
      .createHmac("sha256", `${captured.body.timestamp}\n${secret}`)
      .update(Buffer.alloc(0))
      .digest("base64");
    assert.equal(captured.body.sign, expectedSign);
  });

  it("enforces per-IP rate limiting and surfaces upstream rejections", async () => {
    const env = {
      FEISHU_LEAD_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/mock",
    };
    /** @type {Record<string, any> | null} */
    let lastCard = null;
    const okFetch = async (_url, init) => {
      lastCard = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    for (let i = 0; i < 5; i++) {
      const res = await handleWorkerRequest(
        makeLeadRequest({
          topic: "community_join",
          contact: `wx_user_${i}`,
          entry: "auto_modal",
        }),
        env,
        okFetch,
      );
      assert.equal(res.status, 200);
    }
    assert.match(lastCard?.card?.elements?.[0]?.text?.content ?? "", /手机首屏自动弹窗/);

    const limited = await handleWorkerRequest(
      makeLeadRequest({ topic: "community_join", contact: "wx_user_6" }),
      env,
      okFetch,
    );
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), { ok: false, code: "rate_limited" });

    resetRateLimitsForTest();
    const rejected = await handleWorkerRequest(
      makeLeadRequest({ topic: "community_join", contact: "wx_user_7" }),
      env,
      async () => new Response(JSON.stringify({ code: 19021, msg: "sign match fail" }), { status: 200 }),
    );
    assert.equal(rejected.status, 502);
    assert.deepEqual(await rejected.json(), { ok: false, code: "upstream_rejected" });
  });

  it("classifies contact types and client channels accurately", () => {
    assert.equal(classifyContact("team@steerableframework.com"), "邮箱");
    assert.equal(classifyContact("+86 139-1234-5678"), "手机号");
    assert.equal(classifyContact("steerable_dev"), "微信号 / 其它");

    assert.equal(
      describeClientChannel(
        "Mozilla/5.0 (Linux; Android 15) Mobile MicroMessenger/8.0.50",
        "",
      ),
      "Android · 微信内置浏览器（手机扫码 / 社群直达）",
    );
    assert.equal(
      describeClientChannel(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 Chrome/131.0",
        "https://github.com/pathlyapp/steerable",
      ),
      "macOS · 桌面浏览器",
    );
  });
});
