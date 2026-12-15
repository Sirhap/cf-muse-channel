import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { adminLoginPage, adminPage } from "../src/admin-page";
import { managedPage } from "../src/managed/page";
import { handleRequest } from "../src/index";

it("exposes only fixed install assets without opening an administrator session", async () => {
  const bindings = { ...env, MUSE_ADMIN_KEY: "test-admin-install" };
  const dispatch = vi.fn(async () => new Response("unexpected"));
  const get = (path: string) => handleRequest(new Request("https://example.test" + path), bindings, dispatch);
  const reply = await get("/admin/manifest.webmanifest");
  expect(reply.headers.get("Content-Type")).toContain("application/manifest+json");
  const manifest = await reply.json<{ icons: { src: string; sizes: string }[] }>();
  expect(manifest).toMatchObject({ start_url: "/admin", display: "standalone", scope: "/admin" });
  expect(manifest.icons.map(icon => icon.sizes)).toEqual(["192x192", "512x512"]);
  const icons = [...manifest.icons, { src: "/admin/muse-relay-180.png", sizes: "180x180" }];
  for (const icon of icons) {
    const response = await get(icon.src);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    const bytes = new DataView(await response.arrayBuffer());
    expect(bytes.getUint32(0)).toBe(0x89504e47);
    expect(bytes.getUint32(16) + "x" + bytes.getUint32(20)).toBe(icon.sizes);
  }
  expect((await get("/admin/muse-relay-999.png")).status).toBe(404);
  expect((await get("/admin/accounts")).status).toBe(401);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps install metadata on entry pages and mounts the reminder only after login", async () => {
  for (const [index, response] of [adminPage(), adminLoginPage(), adminPage(false, true), managedPage()].entries()) {
    expect(response.headers.get("Content-Security-Policy")).toContain("manifest-src 'self'");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const page = await response.text();
    expect(page).toContain('rel="apple-touch-icon"');
    expect(page).toContain('href="/admin/manifest.webmanifest"');
    expect(page.includes("muse-relay.install.v1")).toBe(index >= 2);
    for (const script of page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) expect(() => new Function(script[1])).not.toThrow();
  }
});
