import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/server/app.js";
import type { BootstrapConfig, CookieSecureMode } from "../src/server/bootstrap.js";
import { createDatabase } from "../src/server/db/database.js";
import { normalizeProviderBaseUrl } from "../src/server/http/admin-route-utils.js";
import { normalizeBackupS3Endpoint } from "../src/server/http/backup-routes.js";
import {
  isPrivateOrLanHostname,
  normalizeOrigin,
} from "../src/server/http/origin-utils.js";
import { createAdminSessionStore } from "../src/server/lib/admin-session.js";
import { AppHttpError } from "../src/server/lib/http.js";
import { resolveRuntimeSecrets } from "../src/server/lib/runtime-secrets.js";

async function startTestServer(options: {
  tempRoot: string;
  trustProxy: boolean;
  cookieSecure: CookieSecureMode;
  allowPrivateHttp?: boolean;
}) {
  const databasePath = join(options.tempRoot, "data", "bitsearch.db");
  const runtimeSecrets = resolveRuntimeSecrets(databasePath);
  const bootstrap: BootstrapConfig = {
    port: 0,
    host: "127.0.0.1",
    databasePath,
    encryptionKey: runtimeSecrets.values.encryptionKey,
    adminAuthKey: runtimeSecrets.values.adminAuthKey,
    sessionSecret: runtimeSecrets.values.sessionSecret,
    mcpBearerToken: runtimeSecrets.values.mcpBearerToken,
    trustProxy: options.trustProxy,
    cookieSecure: options.cookieSecure,
    allowPrivateHttp: options.allowPrivateHttp ?? true,
    runtimeSecrets,
  };
  const db = createDatabase(bootstrap);
  const app = createApp({
    bootstrap,
    db,
    adminSessions: createAdminSessionStore(bootstrap.sessionSecret, options.cookieSecure),
  });
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    bootstrap,
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      db.sqlite.close();
    },
  };
}

test("COOKIE_SECURE=auto omits Secure flag on plain HTTP and sets it when HTTPS via trusted proxy", async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "bitsearch-lan-cookie-"));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const srv = await startTestServer({
    tempRoot,
    trustProxy: true,
    cookieSecure: "auto",
  });
  t.after(() => srv.close());

  // Plain HTTP login (no X-Forwarded-Proto)
  const httpLogin = await fetch(`${srv.baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authKey: srv.bootstrap.adminAuthKey }),
  });
  assert.equal(httpLogin.status, 200);
  const httpCookie = httpLogin.headers.get("set-cookie") ?? "";
  assert.match(httpCookie, /bitsearch_admin_session=/);
  assert.doesNotMatch(httpCookie, /;\s*Secure\b/i);
  assert.equal(httpLogin.headers.get("strict-transport-security"), null);
  assert.equal(httpLogin.headers.get("cross-origin-opener-policy"), null);

  // Follow-up authenticated call over plain HTTP succeeds
  const sessionCookiePair = httpCookie.split(";")[0];
  const systemRes = await fetch(`${srv.baseUrl}/api/admin/system`, {
    headers: { cookie: sessionCookiePair },
  });
  assert.equal(systemRes.status, 200);

  // HTTPS via trusted reverse proxy
  const httpsLogin = await fetch(`${srv.baseUrl}/api/admin/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({ authKey: srv.bootstrap.adminAuthKey }),
  });
  assert.equal(httpsLogin.status, 200);
  const httpsCookie = httpsLogin.headers.get("set-cookie") ?? "";
  assert.match(httpsCookie, /;\s*Secure\b/i);
  assert.match(httpsLogin.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
  assert.equal(httpsLogin.headers.get("cross-origin-opener-policy"), "same-origin");
});

test("COOKIE_SECURE=true forces Secure on plain HTTP and COOKIE_SECURE=false disables it on HTTPS", async (t) => {
  const tempRootA = mkdtempSync(join(tmpdir(), "bitsearch-cookie-true-"));
  const tempRootB = mkdtempSync(join(tmpdir(), "bitsearch-cookie-false-"));
  t.after(() => {
    rmSync(tempRootA, { recursive: true, force: true });
    rmSync(tempRootB, { recursive: true, force: true });
  });

  const strictSrv = await startTestServer({
    tempRoot: tempRootA,
    trustProxy: false,
    cookieSecure: "true",
  });
  t.after(() => strictSrv.close());

  const strictRes = await fetch(`${strictSrv.baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authKey: strictSrv.bootstrap.adminAuthKey }),
  });
  assert.match(strictRes.headers.get("set-cookie") ?? "", /;\s*Secure\b/i);

  const relaxedSrv = await startTestServer({
    tempRoot: tempRootB,
    trustProxy: true,
    cookieSecure: "false",
  });
  t.after(() => relaxedSrv.close());

  const relaxedRes = await fetch(`${relaxedSrv.baseUrl}/api/admin/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({ authKey: relaxedSrv.bootstrap.adminAuthKey }),
  });
  assert.doesNotMatch(relaxedRes.headers.get("set-cookie") ?? "", /;\s*Secure\b/i);
});

test("isPrivateOrLanHostname recognizes loopback, RFC1918, IPv6 ULA/link-local, Docker single-label, and LAN suffixes", () => {
  const allowedHosts = [
    "localhost",
    "127.0.0.1",
    "::1",
    "[::1]",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.2.7",
    "169.254.1.10",
    "fd00::1",
    "[fd12:3456::1]",
    "[fe80::1]",
    "[::ffff:c0a8:101]",
    "host.docker.internal",
    "axonhub",
    "firecrawl",
    "minio-s3",
    "nas.local",
    "bitsearch.lan",
    "gateway.internal",
    "box.home.arpa",
  ];
  for (const host of allowedHosts) {
    assert.equal(isPrivateOrLanHostname(host), true, `expected ${host} to be private/LAN`);
  }

  const publicHosts = [
    "example.com",
    "api.openai.com",
    "8.8.8.8",
    "1.1.1.1",
    "172.32.0.1",
    "192.169.1.1",
    "2001:4860:4860::8888",
    "fd::1",
    "[::ffff:808:808]",
    ".local",
    "bad..local",
  ];
  for (const host of publicHosts) {
    assert.equal(isPrivateOrLanHostname(host), false, `expected ${host} to be public`);
  }
});

test("normalizeOrigin, normalizeProviderBaseUrl, and normalizeBackupS3Endpoint enforce ALLOW_PRIVATE_HTTP consistently", () => {
  // Private/LAN HTTP accepted when allowPrivateHttp = true
  assert.equal(normalizeOrigin("http://192.168.1.10:8097", true), "http://192.168.1.10:8097");
  assert.equal(normalizeOrigin("http://bitsearch.lan:8097", true), "http://bitsearch.lan:8097");
  assert.equal(normalizeOrigin("http://[::1]:8097", true), "http://[::1]:8097");
  assert.equal(normalizeProviderBaseUrl("http://axonhub:8090/v1/", true), "http://axonhub:8090/v1");
  assert.equal(normalizeBackupS3Endpoint("http://192.168.2.7:9000/", true), "http://192.168.2.7:9000");
  assert.equal(normalizeBackupS3Endpoint("http://minio:9000", true), "http://minio:9000");
  assert.equal(normalizeBackupS3Endpoint("", false), "");

  // Public HTTP always rejected even when allowPrivateHttp = true
  assert.throws(() => normalizeOrigin("http://example.com", true), /invalid_origin/);
  assert.throws(
    () => normalizeProviderBaseUrl("http://example.com/v1", true),
    (err: unknown) => err instanceof AppHttpError && err.code === "invalid_provider_base_url",
  );
  assert.throws(
    () => normalizeBackupS3Endpoint("http://s3.example.com", true),
    (err: unknown) => err instanceof AppHttpError && err.code === "invalid_backup_s3_endpoint",
  );

  // Private HTTP rejected when allowPrivateHttp = false
  assert.throws(() => normalizeOrigin("http://192.168.1.10:8097", false), /invalid_origin/);
  assert.throws(
    () => normalizeProviderBaseUrl("http://192.168.1.10:8090/v1", false),
    (err: unknown) => err instanceof AppHttpError && err.code === "invalid_provider_base_url",
  );
  assert.throws(
    () => normalizeBackupS3Endpoint("http://192.168.2.7:9000", false),
    (err: unknown) => err instanceof AppHttpError && err.code === "invalid_backup_s3_endpoint",
  );
});
