import {
  sandboxId,
  snapshotId,
  type SandboxProvider,
  type ManagedSandbox,
  type SandboxId,
  type SnapshotId,
  type SandboxInfo,
  type SnapshotInfo,
  type CreateSandboxOptions,
  type RunCommandOptions,
  type CommandResult,
  type SnapshotRef,
  type NetworkPolicy,
  type SandboxStatus,
} from "@clawrun/provider";

/**
 * Floo Sandbox provider.
 *
 * Talks to Floo's sandbox API directly over HTTPS: each call is a POST to
 * `/v1/sandbox/<call>` whose body is one line of JSON (the arguments)
 * followed by any raw bytes the call carries, and the answer comes back in
 * the same shape. This is the wire protocol Floo's published Python SDK
 * (`floo-sandbox` on PyPI) speaks; there is no JavaScript SDK yet, so this
 * provider implements the small subset ClawRun needs.
 *
 * Auth: `FLOO_KEY` (or `FLOO_API_KEY`, the name the Python SDK uses) holds
 * the user's Floo API key. `FLOO_ORG_ID` optionally names the org to act in
 * and `FLOO_API_URL` overrides the API base (default https://api.getfloo.com).
 *
 * Model differences from Vercel Sandbox, and how they are mapped:
 * - A Floo sandbox keeps its files, env, and id between machines; a microVM
 *   attaches when a command runs and detaches when idle. Sandboxes are
 *   therefore created with no server-side lifetime, `timeout` is tracked
 *   locally for ClawRun's lifecycle deadlines, and `extendTimeout` only
 *   moves that local deadline.
 * - Network policy is fixed at create time on Floo (enforced by the host),
 *   so `updateNetworkPolicy` cannot change a running sandbox. Pass
 *   `networkPolicy` to `create`; a later restrictive update throws instead
 *   of silently doing nothing. `"allow-all"` is always a no-op.
 * - `snapshot()` keeps the sandbox's files as a Floo image and
 *   `create({ snapshotId })` starts from that image. Floo has no
 *   list/delete-snapshot call, so snapshots are remembered in-process for
 *   `listSnapshots`/`deleteSnapshot` (server-side they expire by TTL).
 */

const DEFAULT_API_URL = "https://api.getfloo.com";
const WIRE_VERSION = "1";
const WAIT_SECONDS = 20;

// The image sandboxes start from when no snapshot is given: Floo's
// debian-slim equivalent (Debian with Python, a compiler, pip, wheel, uv),
// plus Node.js, which ClawRun's sidecar and agents run on.
const DEFAULT_DOCKERFILE = [
  "FROM node:22-bookworm-slim",
  "RUN apt-get update",
  "RUN apt-get install -y gcc gfortran build-essential python3 python3-pip",
  "RUN echo 'debconf debconf/frontend select Noninteractive' | debconf-set-selections",
  "",
].join("\n");

interface Answer {
  fields: Record<string, unknown>;
  data: Buffer;
}

class FlooClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly orgId?: string;

  constructor() {
    const apiKey = process.env.FLOO_KEY ?? process.env.FLOO_API_KEY;
    if (!apiKey) {
      throw new Error("Floo provider: no API key. Set FLOO_KEY (or FLOO_API_KEY).");
    }
    this.apiKey = apiKey;
    this.baseUrl = (process.env.FLOO_API_URL ?? DEFAULT_API_URL).replace(/\/$/, "");
    this.orgId = process.env.FLOO_ORG_ID || undefined;
  }

  async call(
    name: string,
    args: Record<string, unknown> = {},
    payload?: Buffer,
  ): Promise<Answer> {
    const body = Buffer.concat([
      Buffer.from(JSON.stringify(args) + "\n", "utf-8"),
      payload ?? Buffer.alloc(0),
    ]);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/octet-stream",
      "User-Agent": "clawrun-provider-floo",
      "Floo-Sandbox-Wire": WIRE_VERSION,
    };
    if (this.orgId) headers["X-Floo-Org-Id"] = this.orgId;

    const res = await fetch(`${this.baseUrl}/v1/sandbox/${name}`, {
      method: "POST",
      headers,
      body: new Uint8Array(body),
    });
    const raw = Buffer.from(await res.arrayBuffer());
    const newline = raw.indexOf(0x0a);
    let fields: Record<string, unknown> = {};
    let data = Buffer.alloc(0);
    if (newline >= 0) {
      try {
        fields = JSON.parse(raw.subarray(0, newline).toString("utf-8")) as Record<
          string,
          unknown
        >;
        data = raw.subarray(newline + 1);
      } catch {
        fields = {};
      }
    }
    if (!res.ok || "error" in fields) {
      const detail =
        typeof fields.error === "string"
          ? fields.error
          : raw.toString("utf-8").slice(0, 500) || res.statusText;
      throw new Error(`Floo sandbox call "${name}" failed (${res.status}): ${detail}`);
    }
    return { fields, data };
  }
}

function networkFields(policy: NetworkPolicy): Record<string, unknown> | undefined {
  if (policy === "allow-all") return undefined;
  if (policy === "deny-all") return { blocked: true };
  if (policy.subnets?.deny?.length) {
    throw new Error(
      "Floo provider: subnet deny lists are not supported; Floo network policy is an allowlist of domains and CIDRs.",
    );
  }
  return {
    cidrs: policy.subnets?.allow ?? [],
    domains: policy.allow ?? [],
  };
}

function sizeFields(vcpus: number): Record<string, unknown> {
  if (vcpus <= 1) return {};
  // Floo sizes: 2 vCPUs / 2048 MiB, 4 vCPUs / 4096 MiB. CPU is a
  // [request, limit] pair; the request is a quarter of the limit.
  const memory = vcpus <= 2 ? 2048 : 4096;
  return { cpu: [vcpus / 4, vcpus], memory: [memory, memory] };
}

interface SandboxState {
  id: SandboxId;
  createdAt: number;
  timeout: number;
  status: SandboxStatus;
  tunnels: Map<number, string>;
}

class FlooManagedSandbox implements ManagedSandbox {
  constructor(
    private client: FlooClient,
    private state: SandboxState,
    private onSnapshot: (info: SnapshotInfo) => void,
  ) {}

  get id(): SandboxId {
    return this.state.id;
  }

  get status(): SandboxStatus {
    return this.state.status;
  }

  get timeout(): number {
    return this.state.timeout;
  }

  get createdAt(): number {
    return this.state.createdAt;
  }

  async updateNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    if (policy === "allow-all") return;
    throw new Error(
      "Floo provider: network policy is fixed when a sandbox is created and cannot be changed on a running sandbox. Pass networkPolicy to create() instead.",
    );
  }

  async runCommand(
    cmdOrOpts: string | RunCommandOptions,
    args?: string[],
  ): Promise<CommandResult> {
    const opts: RunCommandOptions =
      typeof cmdOrOpts === "string" ? { cmd: cmdOrOpts, args } : cmdOrOpts;
    const started = await this.client.call("run", {
      sandbox_id: this.state.id,
      args: [opts.cmd, ...(opts.args ?? [])],
      workdir: null,
      env: opts.env ?? {},
      timeout: null,
    });
    const processId = started.fields.process_id as string;

    if (opts.detached) {
      return {
        exitCode: 0,
        stdout: async () => "",
        stderr: async () => "",
      };
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const collect = (answer: Answer): number => {
      const chunks = (answer.fields.chunks ?? []) as Array<[number, number]>;
      let offset = 0;
      for (const [descriptor, size] of chunks) {
        const chunk = answer.data.subarray(offset, offset + size);
        (descriptor === 1 ? stdoutChunks : stderrChunks).push(Buffer.from(chunk));
        offset += size;
      }
      return chunks.length;
    };

    let taken = collect(started);
    let answer = started;
    while (!answer.fields.ended) {
      if (opts.signal?.aborted) {
        await this.client
          .call("kill", { sandbox_id: this.state.id, process_id: processId })
          .catch(() => undefined);
        throw new Error("Floo provider: runCommand aborted");
      }
      answer = await this.client.call("output", {
        sandbox_id: this.state.id,
        process_id: processId,
        after: taken,
        seconds: WAIT_SECONDS,
      });
      taken = ((answer.fields.after as number | undefined) ?? taken) + collect(answer);
    }
    await this.client
      .call("forget", { sandbox_id: this.state.id, process_id: processId })
      .catch(() => undefined);

    const returncode = answer.fields.returncode;
    return {
      exitCode: typeof returncode === "number" ? returncode : 1,
      stdout: async () => Buffer.concat(stdoutChunks).toString("utf-8"),
      stderr: async () => Buffer.concat(stderrChunks).toString("utf-8"),
    };
  }

  async writeFiles(files: Array<{ path: string; content: Buffer }>): Promise<void> {
    for (const file of files) {
      await this.client.call(
        "write",
        { sandbox_id: this.state.id, path: file.path, mode: null },
        file.content,
      );
    }
  }

  async readFile(path: string): Promise<Buffer | null> {
    try {
      const answer = await this.client.call("read", {
        sandbox_id: this.state.id,
        path,
      });
      return answer.data;
    } catch {
      return null;
    }
  }

  async stop(): Promise<void> {
    await this.client.call("terminate", { sandbox_id: this.state.id });
    this.state.status = "stopped";
  }

  async snapshot(): Promise<SnapshotRef> {
    const answer = await this.client.call("snapshot", {
      sandbox_id: this.state.id,
      ttl: 30 * 24 * 3600,
    });
    const id = snapshotId(answer.fields.image_id as string);
    this.onSnapshot({ id, createdAt: Date.now(), sandboxId: this.state.id });
    return { id };
  }

  async extendTimeout(ms: number): Promise<void> {
    // No server-side lifetime to extend (see header): move the local
    // deadline ClawRun's lifecycle manager reads.
    this.state.timeout += ms;
  }

  domain(port: number): string {
    const host = this.state.tunnels.get(port);
    if (!host) {
      throw new Error(
        `Floo provider: no tunnel for port ${port} on sandbox ${this.state.id}. ` +
          `Declare the port in create({ ports }) so Floo forwards it.`,
      );
    }
    return `https://${host}`;
  }
}

export class FlooSandboxProvider implements SandboxProvider {
  private client?: FlooClient;
  private appId?: string;
  private snapshots: SnapshotInfo[] = [];

  private getClient(): FlooClient {
    this.client ??= new FlooClient();
    return this.client;
  }

  private async getAppId(): Promise<string> {
    if (!this.appId) {
      const answer = await this.getClient().call("app", {
        name: process.env.FLOO_SANDBOX_APP ?? "clawrun",
        create_if_missing: true,
      });
      this.appId = answer.fields.app_id as string;
    }
    return this.appId;
  }

  private async tunnels(id: SandboxId): Promise<Map<number, string>> {
    const tunnels = new Map<number, string>();
    try {
      const answer = await this.getClient().call("tunnels", { sandbox_id: id });
      const found = (answer.fields.tunnels ?? {}) as Record<
        string,
        { host: string; port: number }
      >;
      for (const [port, at] of Object.entries(found)) {
        tunnels.set(Number(port), at.host);
      }
    } catch {
      // No tunnels (no ports declared): domain() will say so if called.
    }
    return tunnels;
  }

  async create(opts: CreateSandboxOptions): Promise<ManagedSandbox> {
    const client = this.getClient();
    const args: Record<string, unknown> = {
      app_id: await this.getAppId(),
      // No server-side lifetime: the sandbox persists until stop().
      timeout: null,
    };
    if (opts.snapshotId) {
      args.image_id = opts.snapshotId;
    } else {
      args.dockerfile = DEFAULT_DOCKERFILE;
      while (
        !(await client.call("image", {
          dockerfile: DEFAULT_DOCKERFILE,
          seconds: WAIT_SECONDS,
        })).fields.built
      ) {
        // First build of the image takes a while; keep asking.
      }
    }
    if (opts.ports?.length) args.ports = opts.ports;
    if (opts.resources) Object.assign(args, sizeFields(opts.resources.vcpus));
    if (opts.networkPolicy) {
      const network = networkFields(opts.networkPolicy);
      if (network) args.network = network;
    }

    const answer = await client.call("create", args);
    const id = sandboxId(answer.fields.sandbox_id as string);
    return new FlooManagedSandbox(
      client,
      {
        id,
        createdAt: Date.now(),
        timeout: opts.timeout,
        status: "running",
        tunnels: await this.tunnels(id),
      },
      (info) => this.snapshots.push(info),
    );
  }

  async get(id: SandboxId): Promise<ManagedSandbox> {
    const client = this.getClient();
    await client.call("session", { sandbox_id: id });
    const waited = await client.call("wait", { sandbox_id: id, seconds: 0 });
    const finished = waited.fields.exit_code !== null && waited.fields.exit_code !== undefined;
    return new FlooManagedSandbox(
      client,
      {
        id,
        createdAt: Date.now(),
        timeout: 0,
        status: finished ? "stopped" : "running",
        tunnels: await this.tunnels(id),
      },
      (info) => this.snapshots.push(info),
    );
  }

  async list(): Promise<SandboxInfo[]> {
    const answer = await this.getClient().call("list", {
      app_id: await this.getAppId(),
      tags: {},
    });
    const ids = (answer.fields.sandboxes ?? []) as string[];
    return ids.map((id) => ({
      id: sandboxId(id),
      status: "running" as SandboxStatus,
      createdAt: 0,
      timeout: 0,
      memory: 512,
      vcpus: 1,
    }));
  }

  async listSnapshots(): Promise<SnapshotInfo[]> {
    return [...this.snapshots];
  }

  async deleteSnapshot(id: SnapshotId): Promise<void> {
    // No server-side delete call; the image expires by its TTL.
    this.snapshots = this.snapshots.filter((s) => s.id !== id);
  }
}
