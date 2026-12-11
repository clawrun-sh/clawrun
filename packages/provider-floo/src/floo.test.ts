import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FlooSandboxProvider } from "./floo.js";

// Answers in Floo's wire shape: one line of JSON, then raw bytes.
function answer(fields: Record<string, unknown>, data = Buffer.alloc(0)): Response {
  const body = Buffer.concat([Buffer.from(JSON.stringify(fields) + "\n"), data]);
  return new Response(new Uint8Array(body), { status: 200 });
}

const calls: Array<{ url: string; args: Record<string, unknown>; payload: Buffer }> = [];

function mockFetch(handler: (call: string, args: Record<string, unknown>) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body: Uint8Array }) => {
      const raw = Buffer.from(init.body);
      const newline = raw.indexOf(0x0a);
      const args = JSON.parse(raw.subarray(0, newline).toString("utf-8"));
      calls.push({ url, args, payload: raw.subarray(newline + 1) });
      return handler(url.split("/").pop()!, args);
    }),
  );
}

beforeEach(() => {
  calls.length = 0;
  process.env.FLOO_KEY = "test-key";
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.FLOO_KEY;
});

describe("FlooSandboxProvider", () => {
  it("creates a sandbox and runs a command", async () => {
    mockFetch((call) => {
      switch (call) {
        case "app":
          return answer({ app_id: "app-1" });
        case "image":
          return answer({ built: true });
        case "create":
          return answer({ sandbox_id: "sb-1" });
        case "tunnels":
          return answer({
            tunnels: { "3001": { host: "sb-1-3001.floo.example", port: 443 } },
          });
        case "run":
          return answer(
            { process_id: "p-1", ended: true, returncode: 0, chunks: [[1, 3], [2, 3]] },
            Buffer.from("outerr"),
          );
        default:
          return answer({});
      }
    });

    const provider = new FlooSandboxProvider();
    const sandbox = await provider.create({ timeout: 60_000, ports: [3001] });
    expect(sandbox.id).toBe("sb-1");
    expect(sandbox.status).toBe("running");
    expect(sandbox.domain(3001)).toBe("https://sb-1-3001.floo.example");

    const create = calls.find((c) => c.url.endsWith("/create"))!;
    expect(create.args.app_id).toBe("app-1");
    expect(create.args.ports).toEqual([3001]);

    const result = await sandbox.runCommand("echo", ["hi"]);
    expect(result.exitCode).toBe(0);
    expect(await result.stdout()).toBe("out");
    expect(await result.stderr()).toBe("err");
    const run = calls.find((c) => c.url.endsWith("/run"))!;
    expect(run.args.args).toEqual(["echo", "hi"]);
  });

  it("writes and reads files, snapshots, and stops", async () => {
    mockFetch((call) => {
      switch (call) {
        case "app":
          return answer({ app_id: "app-1" });
        case "create":
          return answer({ sandbox_id: "sb-2" });
        case "read":
          return answer({}, Buffer.from("hello"));
        case "snapshot":
          return answer({ image_id: "im-1" });
        default:
          return answer({});
      }
    });

    const provider = new FlooSandboxProvider();
    const sandbox = await provider.create({ timeout: 60_000, snapshotId: "im-0" as never });
    await sandbox.writeFiles([{ path: "/tmp/a.txt", content: Buffer.from("hello") }]);
    const write = calls.find((c) => c.url.endsWith("/write"))!;
    expect(write.args.path).toBe("/tmp/a.txt");
    expect(write.payload.toString()).toBe("hello");

    expect((await sandbox.readFile("/tmp/a.txt"))?.toString()).toBe("hello");

    const snapshot = await sandbox.snapshot();
    expect(snapshot.id).toBe("im-1");
    expect((await provider.listSnapshots()).map((s) => s.id)).toEqual(["im-1"]);
    await provider.deleteSnapshot(snapshot.id);
    expect(await provider.listSnapshots()).toEqual([]);

    await sandbox.stop();
    expect(sandbox.status).toBe("stopped");
  });

  it("rejects restrictive network policy updates on a running sandbox", async () => {
    mockFetch((call) => {
      if (call === "app") return answer({ app_id: "app-1" });
      if (call === "create") return answer({ sandbox_id: "sb-3" });
      return answer({});
    });
    const sandbox = await new FlooSandboxProvider().create({ timeout: 1000 });
    await expect(sandbox.updateNetworkPolicy("allow-all")).resolves.toBeUndefined();
    await expect(sandbox.updateNetworkPolicy("deny-all")).rejects.toThrow(/fixed/);
  });

  it("requires an API key", async () => {
    delete process.env.FLOO_KEY;
    await expect(new FlooSandboxProvider().list()).rejects.toThrow(/FLOO_KEY/);
  });
});
