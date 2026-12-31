import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { openControlStore } from "../../src/control-store.mjs";
import { feedbackPolicyVersion } from "../../src/feedback-api.mjs";
import { callFeedback } from "../../src/feedback-client.mjs";
import { tokenHash } from "../../src/google.mjs";
import { createCloudServer, sessionCookieName } from "../../src/server.mjs";
import { cloudRoute } from "../../src/transport.mjs";
import { close, fakeGoogle, listen } from "../fake-google.mjs";

export const draft = (clientId) => ({ clientId, body: "演示反馈\n第二行", policyVersion: feedbackPolicyVersion });
export const release = { components: { plugin: "0.4.23", executor: "0.4.23", website: "2026-12-25 12:00 UTC" }, confirmation: "在演示环境逐个核对三处可用" };
const cliPath = fileURLToPath(new URL("../../src/cli.mjs", import.meta.url));

export async function service(t, initialVersion = feedbackPolicyVersion, quotas = {}) {
  const directory = mkdtempSync(join(tmpdir(), "hifabu-feedback-api-"));
  let now = Date.UTC(2026, 11, 24);
  const clock = () => now;
  const google = await fakeGoogle(clock);
  const listener = createServer();
  const origin = await listen(listener);
  const options = { origin, dataDir: directory, google: google.config, ownerEmail: "owner@example.test", clock,
    feedbackQuotas: quotas };
  let server = createCloudServer({ ...options, feedbackPolicyVersion: initialVersion });
  listener.on("request", (req, res) => server.emit("request", req, res));
  const store = openControlStore(join(directory, "control.db"), { clock });
  t.after(async () => {
    store.close();
    await close(listener);
    server.emit("close");
    await close(google.server);
    rmSync(directory, { recursive: true, force: true });
  });

  function account(subject) {
    const { token, user } = store.signIn({ provider: "google", subject, email: `${subject}@example.test` });
    return { user, token, headers: { Cookie: `${sessionCookieName}=${token}` } };
  }
  function device(account, role = "maker") {
    const token = randomBytes(32).toString("base64url");
    const id = store.addMachine(account.user.id, { name: role, role, refreshTokenHash: tokenHash(token) });
    return { id, token, headers: { Authorization: `Bearer ${token}` } };
  }
  const alice = account("alice");
  const bob = account("bob");
  const owner = account("owner");
  const maker = device(alice);
  const executor = device(alice, "executor");
  function call(name, args = {}, identity = alice) {
    return callFeedback(origin, name, args, identity?.headers);
  }
  function raw(name, args, { identity = alice, fields, body, headers } = {}) {
    const route = cloudRoute(name, args);
    return fetch(new URL(route.path, origin), {
      method: route.method,
      body: body ?? JSON.stringify(fields),
      headers: { Origin: origin, "Content-Type": "application/json", ...identity?.headers, ...headers },
    });
  }

  async function cli(args, identity, input, binary = false) {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, "feedback", ...args], {
      env: { ...process.env, HIFABU_ORIGIN: origin,
        HIFABU_DEVICE_CREDENTIAL: identity?.headers.Authorization ? identity.token : "",
        HIFABU_SESSION_TOKEN: identity?.headers.Cookie ? identity.token : "" },
    });
    const exited = once(child, "exit");
    child.stdin.end(Buffer.isBuffer(input) ? input : JSON.stringify(input));
    const [output, err, [code]] = await Promise.all([buffer(child.stdout), text(child.stderr), exited]);
    return { data: binary && code === 0 ? output : JSON.parse(output), err, code };
  }

  return { directory, origin, listener, store, alice, bob, owner, maker, executor, device, call, raw, cli,
    advance: (ms) => { now += ms; },
    restart(version) {
      server.emit("close");
      server = createCloudServer({ ...options, feedbackPolicyVersion: version });
    },
    submit: (suffix, identity) => call("feedback.submit", draft(suffix), identity),
    move: (id, revision, status, evidence) => call("feedback.admin.move", { id, revision, status, evidence }, owner),
    ask: (id, revision) => call("feedback.admin.ask", { id, revision, body: "请补充演示版本" }, owner),
    show: (id) => call("feedback.admin.show", { id }, owner),
  };
}
