import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MuseCredentials } from "../src/credentials";
import {
  aes128EcbDecrypt,
  aes128EcbEncrypt,
  aes256CbcDecrypt,
  extractOutboundFiles,
  hexToBytes,
  isAllowedTencentMediaUrl,
  md5Hex,
  normalizeAllowedSandboxPath,
  parseWeixinAesKey,
} from "../src/managed/media";
import { NativeConversations } from "../src/managed/native";
import { OutboxRelay } from "../src/managed/outbox";
import { wecomMessage, weixinMessages } from "../src/managed/protocol";
import { ManagedChannels } from "../src/managed/runtime";
import { ManagedStore } from "../src/managed/store";
import { MuseRpc } from "../src/noise";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("媒体加解密跨实现互操作与安全边界", () => {
  it("MD5、AES-128-ECB(微信)、AES-256-CBC(企微32字节填充) 与 Python cryptography 逐字节一致", async () => {
    expect(md5Hex(new TextEncoder().encode("cf-muse-media-interop-2026"))).toBe("ec02e06e68368feaa351d367e9884939");

    const k16 = hexToBytes("00112233445566778899aabbccddeeff");
    const wxPlain = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode("hello-weixin-image")]);
    const expectedWxCt = "6757603f6e91ba7c944b3c934782324a42addd79ad28530fe59398f198673697";
    const actualWxCt = aes128EcbEncrypt(wxPlain, k16);
    expect(Array.from(actualWxCt, (b) => b.toString(16).padStart(2, "0")).join("")).toBe(expectedWxCt);
    expect(aes128EcbDecrypt(hexToBytes(expectedWxCt), k16)).toEqual(wxPlain);
    expect(parseWeixinAesKey("00112233445566778899aabbccddeeff", true)).toEqual(k16);
    expect(parseWeixinAesKey(btoa("00112233445566778899aabbccddeeff"), false)).toEqual(k16);

    const wcPlain = await aes256CbcDecrypt(
      hexToBytes("0f3c4c964b06ccfbfdab759166b242dbb27e9487aef73f0fcfba81426a5bc7cf"),
      "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
    );
    expect(new TextDecoder().decode(wcPlain)).toBe("%PDF-1.7\nwecom-doc");
  });

  it("严格校验腾讯媒体域名白名单与沙箱路径安全边界", () => {
    expect(isAllowedTencentMediaUrl("https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=abc")).toBe(true);
    expect(isAllowedTencentMediaUrl("https://ww-aibot-img-123.cos.ap-guangzhou.myqcloud.com/file")).toBe(true);
    expect(isAllowedTencentMediaUrl("http://novac2c.cdn.weixin.qq.com/c2c/download")).toBe(false);
    expect(isAllowedTencentMediaUrl("https://evil.cos.ap-guangzhou.myqcloud.com/x")).toBe(false);
    expect(isAllowedTencentMediaUrl("https://169.254.169.254/latest")).toBe(false);

    expect(normalizeAllowedSandboxPath("/home/hatch/workspace/charts/a.png")).toBe("workspace/charts/a.png");
    expect(normalizeAllowedSandboxPath("sandbox://workspace/cf-inbound-media/a.png")).toBe("workspace/cf-inbound-media/a.png");
    expect(normalizeAllowedSandboxPath("sandbox:///home/hatch/workspace/charts/a.png")).toBe("workspace/charts/a.png");
    expect(normalizeAllowedSandboxPath("~/workspace/out/clip.mp4")).toBe("workspace/out/clip.mp4");
    expect(normalizeAllowedSandboxPath("/home/hatch/workspace/../.ssh/id_rsa")).toBeNull();
    expect(normalizeAllowedSandboxPath("sandbox://workspace/../.ssh/id_rsa")).toBeNull();
    expect(normalizeAllowedSandboxPath("/home/hatch/.config/weixin-bot/credentials.env")).toBeNull();
    expect(normalizeAllowedSandboxPath("workspace/secret_token.json")).toBeNull();

    const parsed = extractOutboundFiles("图表已生成\n[[FILE:/home/hatch/workspace/charts/a.png]]\n[[FILE:sandbox://workspace/cf-inbound-media/b.png]]\n[[FILE:/etc/passwd]]\n请查收");
    expect(parsed).toEqual({ text: "图表已生成\n请查收", files: ["workspace/charts/a.png", "workspace/cf-inbound-media/b.png"] });
  });
});

describe("微信/企微入站媒体与语音转文字解析 + 沙箱写入", () => {
  const cfg = { enabled: true, account: "bot", secret: "sec", allowedSenders: ["alice"] };

  it("解析微信图文混发、语音转文字与空语音，以及企微 mixed/voice", () => {
    const wx = weixinMessages({
      msgs: [
        {
          message_id: "m1", from_user_id: "alice", context_token: "ctx1",
          item_list: [
            { type: 1, text_item: { text: "帮我看这张图" } },
            { type: 2, image_item: { aeskey: "00112233445566778899aabbccddeeff", media: { encrypt_query_param: "p1" } } },
          ],
        },
        { message_id: "m2", from_user_id: "alice", context_token: "ctx2", item_list: [{ type: 3, voice_item: { text: "明天天气怎样" } }] },
        { message_id: "m3", from_user_id: "alice", context_token: "ctx3", item_list: [{ type: 3, voice_item: { text: "" } }] },
      ],
    }, cfg);
    expect(wx[0].text).toBe("帮我看这张图");
    expect(wx[0].media).toHaveLength(1);
    expect(wx[0].media![0].kind).toBe("image");
    expect(wx[1].text).toBe("明天天气怎样");
    expect(wx[2].text).toBe("/voice-empty");

    const wc = wecomMessage({
      cmd: "aibot_msg_callback",
      body: {
        msgid: "wc1", from: { userid: "alice" }, msgtype: "mixed",
        mixed: {
          msg_item: [
            { msgtype: "text", text: { content: "分析这份图" } },
            { msgtype: "image", image: { url: "https://ww-aibot-img-1.cos.ap-guangzhou.myqcloud.com/1", aeskey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" } },
          ],
        },
      },
    }, cfg)!;
    expect(wc.text).toBe("分析这份图");
    expect(wc.media).toHaveLength(1);
    expect(wc.media![0].channel).toBe("wecom");
  });

  it("forward() 自动下载解密入站图片并经 /fs/write 写入 Muse 沙箱，再连同路径提交给 Muse", async () => {
    await runInDurableObject(env.MOBILE.getByName("inbound-media-stage"), async (_instance, state) => {
      const store = new ManagedStore(state.storage.sql);
      const writes: Record<string, unknown>[] = [];
      const streamBodies: Record<string, unknown>[] = [];
      const call = vi.fn(async (path: string, _svc?: number, _m?: string, body?: unknown) => {
        if (path === "/session/start") return { session_id: "sess-media" };
        if (path.startsWith("/chat/history")) return { chat_events: [], has_more: false };
        if (path === "/fs/write") { writes.push(body as Record<string, unknown>); return { ok: true }; }
        return {};
      });
      const open = vi.fn(async (_p: string, _s?: number, _m?: string, body?: unknown) => {
        streamBodies.push(body as Record<string, unknown>);
        return 1;
      });
      const client = { call, open } as unknown as MuseRpc;
      const native = new NativeConversations(store, (op) => op(client, { account: "primary-account", vm: "fixture-vm" }), (op) => state.storage.transactionSync(op), vi.fn(), async () => ["primary-account"]);

      // 返回预先用 Python AES-128-ECB 加密的 PNG 密文
      const ct = hexToBytes("6757603f6e91ba7c944b3c934782324a42addd79ad28530fe59398f198673697");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(ct, { status: 200 })));

      const task = store.ingest({
        id: "img-msg-1", channel: "weixin", account: "bot", chat: "alice", sender: "alice", group: false,
        text: "看看图片内容", context: "ctx1",
        media: [{
          kind: "image", channel: "weixin",
          url: "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=abc",
          aesKey: "00112233445566778899aabbccddeeff", aesKeyHex: true,
        }],
      })!;

      await native.forward(task);
      expect(writes).toHaveLength(1);
      const writtenPath = String(writes[0].path);
      expect(writtenPath).toMatch(/^workspace\/cf-inbound-media\/[a-f0-9]{64}_0\.png$/);
      expect(writes[0].overwrite).toBe(true);
      expect(writes[0].create_parent).toBe(true);
      const sentItems = streamBodies[0].items as Array<Record<string, unknown>>;
      const sentText = String(sentItems[0].text);
      expect(sentText).toContain("看看图片内容");
      expect(sentText).toContain("/home/hatch/" + writtenPath);
      expect(sentItems[1]).toMatchObject({
        type: "image",
        mime_type: "image/png",
        filename: writtenPath.split("/").at(-1),
        data_base64: expect.any(String),
      });
    });
  });
});

describe("出站媒体发送与微信 context_token 失效/缺失自动企微兜底", () => {
  it.each(["reject", "timeout", "retry-native-upload", "retry-fallback-upload", "file-send-timeout"] as const)("recovers WeCom media without replaying an uncertain send (%s)", async (scenario) => {
    await runInDurableObject(env.MOBILE.getByName("outbound-wecom-media-" + scenario), async (_instance, state) => {
      const createRuntime = () => new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
      let runtime = createRuntime();
      const store = new ManagedStore(state.storage.sql);
      state.storage.sql.exec("INSERT INTO config VALUES ('wecom',?)", JSON.stringify({
        enabled: true, account: "wc-bot", secret: "wc-sec", allowedSenders: ["alice"],
      }));
      const task = store.ingest({ id: "native:s1:presentation:card", channel: "wecom", account: "wc-bot",
        chat: "alice", sender: "alice", group: false, text: "", context: "" })!;
      store.complete(task, "");
      store.setOutboundFiles(task.id, ["workspace/gold.webp"], { account: "primary-account", vm: "fixture-vm" });
      const bytes = new TextEncoder().encode("RIFF1234WEBP");
      type InternalRuntime = {
        rpc: <T>(op: (c: MuseRpc) => Promise<T>) => Promise<T>;
        ensureWecom: () => Promise<void>;
        deliver: () => Promise<void>;
        frame: (value: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      const calls: string[] = [];
      const fileUploadStates: string[] = [];
      let uploaded = "";
      const failedUpload = scenario === "retry-native-upload" ? "image" : scenario === "retry-fallback-upload" ? "file" : null;
      let failUpload = failedUpload !== null;
      const setup = (instance: ManagedChannels) => {
        const internal = instance as unknown as InternalRuntime;
        vi.spyOn(internal, "ensureWecom").mockResolvedValue();
        vi.spyOn(internal, "rpc").mockImplementation(async (op) => op({
          call: async () => ({ kind: "file", size: bytes.length }),
          raw: async () => ({ status: 206, body: bytes, headers: new Headers({ "Content-Range": "bytes 0-" + (bytes.length - 1) + "/" + bytes.length }) }),
        } as unknown as MuseRpc));
        vi.spyOn(internal, "frame").mockImplementation(async (frame) => {
          const body = frame.body as Record<string, unknown>;
          if (frame.cmd === "aibot_upload_media_init") {
            uploaded = String(body.type);
            calls.push("upload:" + uploaded);
            if (uploaded === "file") {
              fileUploadStates.push(store.sql.exec<{ state: string }>("SELECT state FROM outbound").one().state);
            }
            if (uploaded === failedUpload && failUpload) {
              failUpload = false;
              throw new Error("platform_connection_lost");
            }
            return { errcode: 0, body: { upload_id: "upload-" + uploaded } };
          }
          if (frame.cmd === "aibot_upload_media_finish") return { errcode: 0, body: { media_id: "media-" + uploaded } };
          if (frame.cmd === "aibot_upload_media_chunk") return { errcode: 0 };
          const kind = String(body.msgtype);
          calls.push("send:" + kind);
          expect(body).toMatchObject({ chatid: "alice", [kind]: { media_id: "media-" + kind } });
          if (kind === "image") {
            if (scenario === "timeout") throw new Error("platform_response_unknown");
            if (scenario === "retry-native-upload") return { errcode: 0 };
            return { errcode: 846697 };
          }
          if (scenario === "file-send-timeout") throw new Error("platform_response_unknown");
          return { errcode: 0 };
        });
        return internal;
      };

      await setup(runtime).deliver();
      if (failedUpload) {
        const firstCalls = failedUpload === "image"
          ? ["upload:image"] : ["upload:image", "send:image", "upload:file"];
        expect(store.sql.exec("SELECT state FROM outbound").one()).toEqual({ state: "pending" });
        expect(calls).toEqual(firstCalls);
        expect(store.get("outbound-error:1")).toMatchObject({ code: "platform_connection_lost", retry_after: expect.any(Number) });
        runtime = createRuntime();
        const afterRestart = setup(runtime);
        await afterRestart.deliver();
        expect(calls).toEqual(firstCalls);
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        await Promise.all([afterRestart.deliver(), afterRestart.deliver()]);
        expect(calls).toEqual([...firstCalls, "upload:" + failedUpload, "send:" + failedUpload]);
      } else {
        expect(calls).toEqual(scenario === "timeout" ? ["upload:image", "send:image"] : ["upload:image", "send:image", "upload:file", "send:file"]);
        runtime = createRuntime();
        const callCount = calls.length;
        await setup(runtime).deliver();
        expect(calls).toHaveLength(callCount);
      }
      const asFile = scenario === "reject" || scenario === "retry-fallback-upload";
      const delivered = asFile || scenario === "retry-native-upload";
      expect(fileUploadStates).toHaveLength(scenario === "retry-fallback-upload" ? 2 : asFile || scenario === "file-send-timeout" ? 1 : 0);
      expect(fileUploadStates.every((value) => value === "pending")).toBe(true);
      const response = await runtime.fetch(new Request("https://internal/admin/managed/status"));
      expect(await response.json()).toMatchObject({
        deliveries: [{ state: delivered ? "delivered" : "unknown", media_sent: delivered ? 1 : 0, media_sent_as_file: asFile ? 1 : 0 }],
      });
      await state.storage.deleteAlarm();
    });
  });

  it("支持 Muse 回复 [[FILE:...]] 拉取沙箱图片并经微信 getuploadurl + CDN 加密上传送达", async () => {
    await runInDurableObject(env.MOBILE.getByName("outbound-weixin-media"), async (_instance, state) => {
      const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
      const store = new ManagedStore(state.storage.sql);
      state.storage.sql.exec("INSERT INTO config VALUES ('weixin',?)", JSON.stringify({
        enabled: true, account: "wx-bot", secret: "wx-sec", allowedSenders: ["alice"],
      }));
      const task = store.ingest({
        id: "native:s1:ans1", channel: "weixin", account: "wx-bot", chat: "alice", sender: "alice",
        group: false, text: "已生图", context: "ctx-ok",
      })!;
      store.complete(task, "图表已生成");
      const owner = { account: "secondary", vm: "media-owner" };
      store.setOutboundFiles(task.id, ["workspace/charts/out.png"], owner);

      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const internal = runtime as unknown as {
        rpc: <T>(op: (c: MuseRpc) => Promise<T>, target?: { account: string; vm: string }) => Promise<T>;
        deliver: () => Promise<void>;
      };
      vi.spyOn(internal, "rpc").mockImplementation(async (op, target) => {
        expect(target).toEqual(owner);
        const fakeRpc = {
          call: async (path: string) => {
            if (path === "/fs/stat") return { kind: "file", size: pngBytes.length };
            return {};
          },
          raw: async () => ({ status: 206, body: pngBytes, headers: new Headers({ "Content-Range": "bytes 0-" + (pngBytes.length - 1) + "/" + pngBytes.length }) }),
        } as unknown as MuseRpc;
        return op(fakeRpc);
      });

      const wxSent: Record<string, unknown>[] = [];
      let uploadedCipherBytes = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/ilink/bot/getuploadurl")) {
          return Response.json({ ret: 0, upload_full_url: "https://novac2c.cdn.weixin.qq.com/c2c/upload?p=1" });
        }
        if (url.startsWith("https://novac2c.cdn.weixin.qq.com/c2c/upload")) {
          const body = init?.body as Uint8Array;
          uploadedCipherBytes = body.byteLength;
          return new Response("", { status: 200, headers: { "x-encrypted-param": "dl-param-xyz" } });
        }
        if (url.endsWith("/ilink/bot/sendmessage")) {
          wxSent.push(JSON.parse(String(init?.body)));
          return Response.json({ ret: 0, message_id: "12345" });
        }
        throw new Error("unexpected url " + url);
      }));

      await internal.deliver();
      expect(uploadedCipherBytes).toBe(16); // 12 bytes -> 16 bytes PKCS#7 AES-128-ECB
      expect(wxSent).toHaveLength(2);
      expect(((wxSent[0].msg as Record<string, unknown>).item_list as Record<string, unknown>[])[0].type).toBe(1);
      const mediaItem = ((wxSent[1].msg as Record<string, unknown>).item_list as Record<string, unknown>[])[0];
      expect(mediaItem.type).toBe(2);
      expect(((mediaItem.image_item as Record<string, unknown>).media as Record<string, unknown>).encrypt_query_param).toBe("dl-param-xyz");
      expect(state.storage.sql.exec<{ state: string }>("SELECT state FROM outbound").one().state).toBe("delivered");
      const status = await runtime.fetch(new Request("https://internal/admin/managed/status"));
      expect(await status.json()).toMatchObject({ deliveries: [{ state: "delivered", media_sent: 1 }] });
      await state.storage.deleteAlarm();
    });
  });

  it("OutboxRelay 在微信无 context_token 时自动企微兜底（且若企微自身已有相同正文不重复发）", async () => {
    await runInDurableObject(env.MOBILE.getByName("outbox-wx-fallback"), async (_instance, state) => {
      const store = new ManagedStore(state.storage.sql);
      const native = new NativeConversations(store, async () => { throw new Error("unused"); }, (op) => state.storage.transactionSync(op), vi.fn(), async () => ["primary-account"]);
      const files: Record<string, Uint8Array> = {
        "workspace/weixin-bot/state/outbox.jsonl": new TextEncoder().encode(""),
        "workspace/wecom-bot/state/outbox.jsonl": new TextEncoder().encode(""),
      };
      const fakeRpc = {
        call: async (_p: string, _s?: number, _m?: string, body?: unknown) => ({
          entries: (body as { paths: string[] }).paths.map((p) => ({ path: "/" + p, kind: "file", size: files[p].length })),
        }),
        raw: async (p: string, _s?: number, _m?: string, h?: Record<string, string>) => {
          const m = /^bytes=(\d+)-(\d+)$/.exec(h?.range ?? "")!;
          const key = p.replace(/^\/media\/raw\//, "");
          return { status: 206, headers: new Headers({ "Content-Range": `bytes ${m[1]}-${m[2]}/${files[key].length}` }), body: files[key].slice(Number(m[1]), Number(m[2]) + 1) };
        },
      } as unknown as MuseRpc;
      const relay = new OutboxRelay(store, (op) => op(fakeRpc, { account: "primary-account", vm: "fixture-vm" }), (op) => state.storage.transactionSync(op), (c, a, ch, g) => native.latestRoute(c, a, ch, g));
      const cfgs = {
        weixin: { enabled: true, account: "wx", secret: "s", allowedSenders: ["alice"], wecomFallbacks: [{ weixinChat: "alice", wecomAccount: "wc", wecomChat: "alice" }] },
        wecom: { enabled: true, account: "wc", secret: "s", allowedSenders: ["alice"] },
      };
      await relay.sync(cfgs); // 初始高水位 = 0

      // 微信新增 2 条：一条企微也有（不重复），一条仅微信有（应自动回退企微）
      files["workspace/weixin-bot/state/outbox.jsonl"] = new TextEncoder().encode(
        '{"id":"dup1","mode":"send","to_user_id":"alice","content":"双渠道同发"}\n'
        + '{"id":"onlywx","mode":"send","to_user_id":"alice","content":"仅微信定时提醒"}\n',
      );
      files["workspace/wecom-bot/state/outbox.jsonl"] = new TextEncoder().encode(
        '{"id":"wc1","mode":"send","chatid":"alice","content":"双渠道同发"}\n',
      );
      expect(await relay.sync(cfgs)).toBe(2);
      const rows = state.storage.sql.exec<{ route: string; text: string }>("SELECT route,text FROM outbound ORDER BY id").toArray();
      expect(rows.map((r) => [JSON.parse(r.route).channel, r.text])).toEqual([
        ["wecom", "双渠道同发"],
        ["wecom", "仅微信定时提醒"],
      ]);
    });
  });

  it("主动推送发微信收到腾讯明确拒收(platform_rejected)时，自动转企微兜底补发", async () => {
    await runInDurableObject(env.MOBILE.getByName("deliver-wx-reject-fallback"), async (_instance, state) => {
      const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
      const store = new ManagedStore(state.storage.sql);
      state.storage.sql.exec("INSERT INTO config VALUES ('weixin',?)", JSON.stringify({
        enabled: true, account: "wx", secret: "s", allowedSenders: ["alice"],
        wecomFallbacks: [{ weixinChat: "alice", wecomAccount: "wc", wecomChat: "alice" }],
      }));
      state.storage.sql.exec("INSERT INTO config VALUES ('wecom',?)", JSON.stringify({
        enabled: true, account: "wc", secret: "s", allowedSenders: ["alice"],
      }));
      const task = store.ingest({
        id: "push:alert-1", channel: "weixin", account: "wx", chat: "alice", sender: "alice",
        group: false, text: "重要定时提醒", context: "expired-ctx",
      })!;
      store.complete(task, "重要定时提醒");

      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ret: -100, errmsg: "context expired" })));
      const internal = runtime as unknown as {
        ensureWecom: () => Promise<void>;
        frame: (f: Record<string, unknown>) => Promise<Record<string, unknown>>;
        deliver: () => Promise<void>;
      };
      vi.spyOn(internal, "ensureWecom").mockResolvedValue(undefined);
      const wecomSent = vi.spyOn(internal, "frame").mockResolvedValue({ errcode: 0 });

      await internal.deliver();
      expect(wecomSent).toHaveBeenCalledTimes(1);
      const out = state.storage.sql.exec<{ state: string; route: string }>("SELECT state,route FROM outbound ORDER BY id").toArray();
      expect(out.map((r) => [JSON.parse(r.route).channel, r.state])).toEqual([
        ["weixin", "unknown"],
        ["wecom", "delivered"],
      ]);
    });
  });
});

describe("MuseCredentials 非白名单审批提醒与 Cookie 过期告警去重", () => {
  it("非白名单 pending approval 首次触发手机推送，再次轮询同 id 不重复刷屏", async () => {
    const pushed: Record<string, unknown>[] = [];
    const fakeMobile = {
      getByName: () => ({
        fetch: async (req: Request) => {
          pushed.push(await req.json());
          return Response.json({ ok: true });
        },
      }),
    };

    await runInDurableObject(env.CREDENTIALS.getByName("approval-alert-test"), async (_instance, state) => {
      const creds = new MuseCredentials(state, {
        ...env,
        MUSE_COOKIE: "hatch_sess=ok",
        MUSE_VM_ID: "vm-alert",
        AUTO_APPROVAL_ENABLED: "true",
        AUTO_APPROVAL_POLICY_JSON: JSON.stringify({ rules: [{ host: "allowed.test", port: 443, scheme: "https", methods: ["GET"] }] }),
        MANAGED_CHANNELS_ENABLED: "true",
        MOBILE: fakeMobile as unknown as DurableObjectNamespace,
      });

      const rpc = {
        call: async (path: string) => {
          if (path === "/approvals") return { pending_approvals: [{ approval_id: "apr-hold-1" }] };
          if (path === "/approvals/apr-hold-1") {
            return {
              approval: {
                approval_id: "apr-hold-1",
                host: "unknown-api.example.com",
                port: 443,
                method: "POST",
                scheme: "https",
                status: "pending",
                request_expires_at_ms: Date.now() + 300_000,
              },
            };
          }
          return {};
        },
        close: () => {},
      } as unknown as MuseRpc;

      vi.spyOn(MuseRpc, "connect").mockResolvedValue(rpc);
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/noise")) {
          const [client, server] = Object.values(new WebSocketPair());
          server.accept();
          return new Response(null, { status: 101, webSocket: client });
        }
        return Response.json({ access_token: "acc", token: "hatch" });
      }));

      const r1 = await creds.poll("durable_object_alarm");
      const r2 = await creds.poll("durable_object_alarm");
      expect(r1.ok).toBe(true);
      expect(r1.held).toBe(1);
      expect(r2.held).toBe(1);
      expect(pushed).toHaveLength(1);
      expect(String(pushed[0].text)).toContain("unknown-api.example.com:443");
      expect(String(pushed[0].id)).toBe("approval-apr-hold-1");
    });
  });

  it("Cookie 明确 401 失效时仅推送一次过期告警，不重复刷屏", async () => {
    const pushed: Record<string, unknown>[] = [];
    const fakeMobile = {
      getByName: () => ({
        fetch: async (req: Request) => {
          pushed.push(await req.json());
          return Response.json({ ok: true });
        },
      }),
    };

    await runInDurableObject(env.CREDENTIALS.getByName("cookie-expiry-alert-test"), async (_instance, state) => {
      const creds = new MuseCredentials(state, {
        ...env,
        MUSE_COOKIE: "hatch_sess=expired",
        MUSE_VM_ID: "vm-exp",
        MANAGED_CHANNELS_ENABLED: "true",
        MOBILE: fakeMobile as unknown as DurableObjectNamespace,
      });

      vi.stubGlobal("fetch", vi.fn(async () => new Response("unauthorized", { status: 401 })));
      await creds.scheduledRenewal(Date.now(), "54 20 * * *");
      await creds.scheduledRenewal(Date.now(), "54 20 * * *");
      expect(pushed).toHaveLength(1);
      expect(String(pushed[0].text)).toContain("Cookie 已过期");
    });
  });

  it("支持管理台快捷续期、免密一键启停渠道与脱敏状态读取", async () => {
    const { managedPage } = await import("../src/managed/page");
    const pageHtml = await managedPage(true).text();
    expect(pageHtml).toContain("主动消息推送 / 渠道测试台");
    expect(pageHtml).toContain("网关连通性探测");
    expect(pageHtml).toContain("最近入站任务");
    expect(pageHtml).toContain('data-secret-eye="weixin"');
    expect(pageHtml).toContain('data-secret-eye="wecom"');
    const scriptMatch = pageHtml.match(/<script[^>]*>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(scriptMatch?.[1]).toContain('split(/\\s+/)');
    expect(scriptMatch?.[1]).toContain("MASKED_SENTINEL");
    expect(() => new Function(scriptMatch![1])).not.toThrow();

    await runInDurableObject(env.MOBILE.getByName("admin-toggle-test"), async (_instance, state) => {
      const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
      await runtime.fetch(new Request("https://internal/admin/managed/weixin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, account: "wx-bot", secret: "top-secret-tok", allowedSenders: ["u1", "u2"] }),
      }));

      const st1 = await (await runtime.fetch(new Request("https://internal/admin/managed/status"))).text();
      expect(st1).not.toContain("top-secret-tok");
      expect(st1).not.toContain("u1");
      expect(JSON.parse(st1).channels.weixin).toMatchObject({ configured: true, enabled: true, sender_count: 2 });

      const togOff = await runtime.fetch(new Request("https://internal/admin/managed/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "weixin", enabled: false }),
      }));
      expect(togOff.status).toBe(200);
      const st2 = await (await runtime.fetch(new Request("https://internal/admin/managed/status"))).json() as { channels: { weixin: { enabled: boolean } } };
      expect(st2.channels.weixin.enabled).toBe(false);

      const rev1 = await (await runtime.fetch(new Request("https://internal/admin/managed/reveal", { method: "POST" }))).text();
      expect(rev1).not.toContain("top-secret-tok");
      expect(JSON.parse(rev1)).toMatchObject({
        weixin: { configured: true, enabled: false, account: "wx-bot", allowedSenders: ["u1", "u2"], hasSecret: true },
        wecom: null,
      });

      const revSecret = await runtime.fetch(new Request("https://internal/admin/managed/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "weixin", revealSecret: true }),
      }));
      expect(revSecret.status).toBe(200);
      expect(revSecret.headers.get("Cache-Control")).toBe("no-store");
      expect(await revSecret.json()).toEqual({ channel: "weixin", secret: "top-secret-tok" });

      const keepSecretRes = await runtime.fetch(new Request("https://internal/admin/managed/weixin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, account: "", secret: "", allowedSenders: ["u1", "u2", "u3"] }),
      }));
      expect(keepSecretRes.status).toBe(200);
      const rev2 = await (await runtime.fetch(new Request("https://internal/admin/managed/reveal", { method: "POST" }))).json() as {
        weixin: { account: string; allowedSenders: string[] };
      };
      expect(rev2.weixin).toMatchObject({ account: "wx-bot", allowedSenders: ["u1", "u2", "u3"] });
      const storedRow = state.storage.sql.exec<{ value: string }>("SELECT value FROM config WHERE channel='weixin'").one();
      expect(JSON.parse(storedRow.value).secret).toBe("top-secret-tok");
    });
  });

  it("支持多 Muse 账号（多 Cookie 池）独立隔离存储、动态 vm_id 探测、切换默认账号与删除", async () => {
    const coord = env.CREDENTIALS.getByName("multi-account-coord");
    const createRes = await coord.fetch(new Request("https://internal/admin/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "create", id: "muse-backup", label: "备用二号" }),
    }));
    expect(createRes.status).toBe(200);
    const list1 = await createRes.json() as {
      default_account: string;
      accounts: Array<{ id: string; label: string; is_default: boolean; configured: boolean }>;
    };
    expect(list1.default_account).toBe("primary-account");
    expect(list1.accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "primary-account", is_default: true }),
      expect.objectContaining({ id: "muse-backup", label: "备用二号", is_default: false, configured: false }),
    ]));

    // 副账号尚未导入 Cookie 时不能被设为默认账号
    const badActivate = await coord.fetch(new Request("https://internal/admin/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "activate", id: "muse-backup" }),
    }));
    expect(badActivate.status).toBe(409);

    // 能够正常重命名与删除非默认的副账号
    const renameRes = await coord.fetch(new Request("https://internal/admin/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "rename", id: "muse-backup", label: "二号工作机" }),
    }));
    expect(renameRes.status).toBe(200);
    const list2 = await renameRes.json() as { accounts: Array<{ id: string; label: string }> };
    expect(list2.accounts.find((a) => a.id === "muse-backup")?.label).toBe("二号工作机");

    const delRes = await coord.fetch(new Request("https://internal/admin/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", id: "muse-backup" }),
    }));
    expect(delRes.status).toBe(200);
    const list3 = await delRes.json() as { accounts: Array<{ id: string }> };
    expect(list3.accounts.some((a) => a.id === "muse-backup")).toBe(false);
  });
});

it("stages all inbound images while keeping the full UTF-8 chat request within the inline budget", async () => {
  await runInDurableObject(env.MOBILE.getByName("combined-inline-media"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    const files = new Set<string>();
    const sent: {items: {type: string; text?: string}[]}[] = [];
    const client = {
      call: async (path: string, _service: number, _method: string, body: { path: string }) => {
        if (path === "/session/start") return { session_id: "media-session" };
        if (path === "/fs/write") files.add(body.path);
        return {};
      },
      open: async (_path: string, _service: number, _method: string, body: typeof sent[number]) => { sent.push(body); return 1; },
    } as unknown as MuseRpc;
    const native = new NativeConversations(store, op => op(client, { account: "primary-account", vm: "vm" }),
      op => state.storage.transactionSync(op), vi.fn(), async () => ["primary-account"]);
    const key = "00112233445566778899aabbccddeeff";
    const image = { kind: "image" as const, channel: "weixin" as const, aesKey: key, aesKeyHex: true,
      url: "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=test" };
    const bytes = new Uint8Array(850_000);
    bytes.set([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
    const ct = aes128EcbEncrypt(bytes, hexToBytes(key));
    vi.stubGlobal("fetch", async () => new Response(ct));
    const message = { channel: "weixin" as const, account: "wx", chat: "alice", sender: "alice", group: false, context: "ctx" };
    await native.forward(store.ingest({ ...message, id: "pair", text: "看看", media: [image, image] })!);
    expect(files.size).toBe(2);
    expect(sent[0].items.map(item => item.type)).toEqual(["text", "image"]);
    for (const file of files) expect(sent[0].items[0].text).toContain(file);
    await native.forward(store.ingest({ ...message, id: "large-text", text: "图".repeat(330_000), media: [image] })!);
    expect(sent[1].items.map(item => item.type)).toEqual(["text"]);
    expect(files.size).toBe(3);
    for (const body of sent) expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});

it("keeps AES-ECB block boundaries and validates every padding byte after scratch-buffer reuse", () => {
  const key = hexToBytes("00112233445566778899aabbccddeeff");
  for (const n of [0, 1, 15, 16, 17, 511, 8192]) {
    const data = Uint8Array.from({ length: n }, (_, i) => i % 251);
    const cipher = aes128EcbEncrypt(data, key);
    expect(aes128EcbDecrypt(cipher, key)).toEqual(data);
    expect(() => aes128EcbDecrypt(cipher.subarray(1), key)).toThrow("invalid_aes_ciphertext");
  }
  const bad = aes128EcbEncrypt(Uint8Array.of(...new Uint8Array(15), 2), key);
  expect(() => aes128EcbDecrypt(bad.subarray(0, 16), key)).toThrow("invalid_pkcs7_padding");
});
