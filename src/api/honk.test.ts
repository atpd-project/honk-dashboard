import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeCapabilities } from "../app/capabilities";
import { configurePreferenceStorage } from "../lib/storage";
import { HonkApi } from "./honk";
import { LogLevel, ServiceStatusType } from "./types";

beforeEach(() => {
  const store = new Map<string, unknown>();
  configurePreferenceStorage({
    get: (name) => store.get(name) ?? null,
    set: (name, value) => {
      store.set(name, value);
    },
    remove: (name) => {
      store.delete(name);
    },
    subscribe: () => () => {},
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("makeCapabilities", () => {
  it("supports explicit Honk capability flags and preserves DaemonApi defaults", () => {
    const unloaded = makeCapabilities(null);
    expect(unloaded.ready).toBe(false);
    expect(unloaded.supports("clashMode")).toBe(false);

    const legacy = makeCapabilities(6);
    expect(legacy.ready).toBe(true);
    expect(legacy.supports("ebpf")).toBe(true);
    expect(legacy.supports("clashMode")).toBe(true);
    expect(legacy.supports("routingTrace")).toBe(false);

    const daemon = makeCapabilities({ version: "1.12.0", apiVersion: 7 });
    expect(daemon.supports("clashMode")).toBe(true);
    expect(daemon.supports("ebpf")).toBe(true);
    expect(daemon.supports("taildrop")).toBe(true);
    expect(daemon.supports("routingTrace")).toBe(false);

    const honk = makeCapabilities({
      version: "0.1.0",
      apiVersion: 1,
      capabilities: {
        clashMode: true,
        ebpf: true,
        tailscale: true,
        taildrop: false,
        tailscaleSSH: false,
        usbip: false,
        openVpnAndOpenConnect: false,
        networkQuality: false,
        stun: false,
        routingTrace: true,
        runtimeLogLevel: true,
      },
    });
    expect(honk.ready).toBe(true);
    expect(honk.supports("clashMode")).toBe(true);
    expect(honk.supports("ebpf")).toBe(true);
    expect(honk.supports("routingTrace")).toBe(true);
    expect(honk.supports("taildrop")).toBe(false);
    expect(honk.supports("usbip")).toBe(false);
  });
});

describe("HonkApi", () => {
  it("reads version, capabilities, groups, and controls nodes and clash_mode over native_api", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body: string }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(init?.credentials).not.toBe("include");
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ method, url, auth: headers.get("Authorization"), body });

      if (url.endsWith("/api")) {
        return jsonResponse({ auth: { mode: "bearer" } });
      }
      if (url.endsWith("/api/v1/version")) {
        return jsonResponse({ engine: { name: "honk", version: "0.2.0" } });
      }
      if (url.endsWith("/api/v1/capabilities")) {
        return jsonResponse({
          resources: {
            datapath: { available: true },
            routing_trace: { available: true },
            "x-honk": {
              runtime_mode: { available: true },
            },
          },
        });
      }
      if (url.endsWith("/api/v1/groups")) {
        return jsonResponse([
          { id: "g-auto", name: "Auto", policy: { kind: "url_test" } },
          { id: "g-proxy", name: "Proxy", policy: { kind: "selector" } },
        ]);
      }
      if (url.includes("/api/v1/nodes")) {
        return jsonResponse({
          nodes: [
            {
              id: "n-1",
              name: "HK-01",
              protocol: "vless",
              health: [{ transport: "tcp", purpose: "data", state: "ok", latency_ms: 42 }],
            },
            {
              id: "n-2",
              name: "JP-01",
              protocol: "hy2",
              health: [{ transport: "tcp", purpose: "data", state: "ok", latency_ms: 68 }],
            },
          ],
          next_cursor: null,
        });
      }
      if (url.endsWith("/api/v1/groups/g-auto")) {
        return jsonResponse({
          id: "g-auto",
          name: "Auto",
          policy: { kind: "url_test" },
          members: [
            { id: "n-1", name: "HK-01", kind: "node" },
            { id: "n-2", name: "JP-01", kind: "node" },
          ],
          runtime: {
            selection: {
              tcp: { member_id: "n-1", source: "override" },
            },
          },
          capabilities: { can_select: false, can_override: true },
        });
      }
      if (url.endsWith("/api/v1/groups/g-proxy")) {
        return jsonResponse({
          id: "g-proxy",
          name: "Proxy",
          policy: { kind: "selector" },
          members: [
            { id: "g-auto", name: "Auto", kind: "group" },
            { id: "n-2", name: "JP-01", kind: "node" },
          ],
          runtime: {
            selection: {
              tcp: { member_id: "n-2", source: "selector" },
            },
          },
          capabilities: { can_select: true, can_override: false },
        });
      }
      if (url.endsWith("/api/v1/x-honk/runtime/mode")) {
        return jsonResponse({ mode: "Global", mode_list: ["Rule", "Global", "Direct"] });
      }
      if (url.endsWith("/api/v1/connections?all=true")) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/api/v1/routing/trace")) {
        return jsonResponse({
          mode: "Rule",
          instance_id: "inst-1",
          generation_id: "gen-2",
          observed_at: "2026-12-08T00:00:00Z",
          evaluations: [
            {
              outcome: "route",
              outbound: "Proxy",
              rule_id: "r1",
              expression: "domain_suffix(example.com)",
              matched: true,
              missing_inputs: [],
              rules: [],
            },
          ],
        });
      }
      return jsonResponse({});
    });

    const api = new HonkApi({ id: "local", name: "local", url: "http://127.0.0.1:9080", secret: "sec-123" });
    const info = await api.serverInfo();
    expect(info.version).toBe("0.2.0");
    expect(info.capabilities?.clashMode).toBe(true);
    expect(info.capabilities?.ebpf).toBe(true);
    expect(info.capabilities?.routingTrace).toBe(true);
    expect(info.capabilities?.taildrop).toBe(false);

    // Subscribe to groups stream to populate group & member ID mappings
    const unsubGroups = api.groups.subscribe(() => {});
    await vi.waitFor(() => {
      expect(api.groups.getSnapshot().data.loaded).toBe(true);
    });
    const groups = api.groups.getSnapshot().data.groups;
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      id: "g-auto",
      tag: "Auto",
      canOverride: true,
      overridden: true,
      selected: "HK-01",
    });
    expect(groups[1]).toMatchObject({
      id: "g-proxy",
      tag: "Proxy",
      selectable: true,
      selected: "JP-01",
    });
    expect(groups[1].items[0]).toMatchObject({ kind: "group", type: "url_test", tag: "Auto" });
    expect(groups[1].items[1]).toMatchObject({
      kind: "node",
      type: "hy2",
      tag: "JP-01",
      urlTestDelay: 68,
    });

    await api.selectOutbound("Proxy", "Auto");
    await api.clearGroupOverride("Auto");
    await api.urlTest("HK-01", undefined, "n-1");
    await api.setClashMode("Global");
    await api.setLogLevel(LogLevel.DEBUG);
    await api.closeAllConnections();
    const trace = await api.traceRouting({ network: "tcp", domain: "example.com", dstPort: 443 });
    expect(trace.mode).toBe("Rule");
    expect(trace.evaluations[0].outbound).toBe("Proxy");

    unsubGroups();

    const selectCall = calls.find(
      (c) => c.method === "PUT" && c.url.endsWith("/api/v1/groups/g-proxy/selection"),
    );
    expect(selectCall?.auth).toBe("Bearer sec-123");
    expect(JSON.parse(selectCall!.body)).toEqual({ member_id: "g-auto", network: "both" });

    const clearCall = calls.find(
      (c) =>
        c.method === "DELETE" && c.url.endsWith("/api/v1/groups/g-auto/selection?network=both"),
    );
    expect(clearCall).toBeDefined();

    const probeCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/api/v1/probes"));
    expect(JSON.parse(probeCall!.body)).toMatchObject({
      target: { type: "node", node_id: "n-1" },
      kind: "http",
      transport: ["tcp"],
    });

    const modeCall = calls.find(
      (c) => c.method === "PUT" && c.url.endsWith("/api/v1/x-honk/runtime/mode"),
    );
    expect(JSON.parse(modeCall!.body)).toEqual({ mode: "Global" });

    const logCall = calls.find(
      (c) => c.method === "PATCH" && c.url.endsWith("/api/v1/runtime/settings"),
    );
    expect(JSON.parse(logCall!.body)).toEqual({ log: { level: "debug" } });

    const closeAllCall = calls.find(
      (c) => c.method === "DELETE" && c.url.endsWith("/api/v1/connections?all=true"),
    );
    expect(closeAllCall?.body).toBe("");
  });

  it("streams clashMode, connections, runtime lifecycle, and SSE logs", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/v1/runtime")) {
        return jsonResponse({
          observed_at: "2026-12-08T00:00:00Z",
          instance_id: "inst-1",
          lifecycle: { state: "running", started_at: "2026-12-08T00:00:00Z" },
        });
      }
      if (url.includes("/api/v1/events")) {
        return sseResponse(["event: stream.ready\ndata: {}\n\n"]);
      }
      if (url.endsWith("/api/v1/x-honk/runtime/mode")) {
        return jsonResponse({ mode: "Rule", mode_list: ["Rule", "Global", "Direct"] });
      }
      if (url.includes("/api/v1/connections")) {
        return jsonResponse({
          tcp: [
            {
              id: "c-1",
              state: "active",
              pname: "curl",
              process_path: "/usr/bin/curl",
              src: "10.0.0.2:1234",
              dst: "1.1.1.1:443",
              domain: "one.one.one.one",
              outbound: "Proxy",
              rule_expression: "rule_set(geoip-us)",
              upload_bytes: "1024",
              download_bytes: "4096",
            },
          ],
          udp: [],
        });
      }
      if (url.endsWith("/api/v1/runtime/settings")) {
        return jsonResponse({ log: { level: "warn" } });
      }
      if (url.endsWith("/api/v1/logs")) {
        return sseResponse([
          'event: log\ndata: {"ts":"2026-12-08T01:02:03Z","level":"warn","target":"router","message":"route miss","fields":{"host":"example.com"}}\n\n',
        ]);
      }
      if (url.includes("/api/v1/x-honk/datapath/diagnostics")) {
        return jsonResponse({
          schema_version: 3,
          observed_at: "2026-12-08T01:02:03Z",
          instance_id: "inst-1",
          detail: "summary",
          kind: "ebpf",
          state: "active",
          routing_generation_id: "inst-1:datapath:1",
          admission_enabled: true,
          admission_pressure: false,
          retire_active: false,
          flags: { vpn_gate: false, vpn_ready: false, vpn_interface: null, raw_flags: 0 },
          tc: {
            health: "attached",
            attach_mode: "tcx",
            attached_count: 5,
            expected_count: 5,
            attachments: [],
          },
          policy: {
            routing_state: "published",
            generation_id: "inst-1:datapath:1",
            listeners_published: true,
            pname_support: "unavailable",
          },
          platform: {
            os: "android",
            arch: "aarch64",
            release: "6.12.38-android16",
            kernel_version: "6.12.38",
            kernel_floor: "6.1.0",
            kernel_floor_met: true,
            page_size_bytes: 4096,
            btf_available: true,
            btf_size_bytes: 7200927,
            bpf_jit_enable: 1,
            bpf_stats_enabled: false,
            cgroup_v2_path: "/sys/fs/cgroup",
            daens_netns_id: 0,
            daens_netns_cookie: 4096,
            socket_ownership: {
              mode: "sk_storage",
              active: true,
              so_mark_conflict_mitigated: true,
              detail: "ANDROID_SOCKET_OWNERSHIP + SOCKET_IDENTITY (sk_storage)",
            },
            cgroup_hooks: [
              {
                hook: "sock_ops",
                owner: "honk",
                flags: 2,
                multi_attach: true,
                program_ids: [91],
                honk_attached: true,
                status: "attached",
                error: null,
              },
            ],
          },
          udp_trace: {
            enabled: true,
            backend: "kprobe_kretprobe",
            candidate_attached: true,
            ipv4_attached: true,
            ipv6_attached: true,
            registered_sockets: 2,
            fallback_reason: "ENOTSUPP",
          },
          janitor: {
            sweeps_total: 4,
            last_sweep_at: "2026-12-08T01:02:00Z",
            last_duration_ms: 2,
            conn_state_scanned: 10,
            conn_state_deleted: 1,
            redirect_scanned: 3,
            redirect_deleted: 0,
            handoff_scanned: 2,
            handoff_deleted: 0,
            pressure_active: false,
            admission_pressure: false,
            pressure_transitions: 0,
            cadence_mode: "steady_60s",
          },
          map_health: {
            total: 1,
            observable: 1,
            configured: 0,
            not_applicable: 0,
            unavailable: 0,
            high: 0,
          },
          backend_selections: [
            {
              subsystem: "udp_receive_trace",
              configured: "fentry_fexit",
              probed: "pass",
              verified: true,
              selected: "kprobe_kretprobe",
              stage: "attached",
              active: true,
              fallback_reason: "ENOTSUPP",
            },
          ],
          degradations: [],
          counters: {
            available: true,
            observed_at: "2026-12-08T01:02:03Z",
            values: { tcp_flows_admitted: "12", udp_conn_overflow: "0" },
            error: null,
          },
          maps: [
            {
              name: "CONN_STATE_MAP",
              id: 1,
              map_type: "hash",
              category: "conntrack",
              purpose: "Main TCP/UDP conntrack state",
              lifecycle: "fenced_janitor",
              eviction_mode: "fenced_janitor",
              observable: true,
              admission_critical: true,
              warning_percent: 70,
              critical_percent: 85,
              key_size: 40,
              value_size: 48,
              map_flags: 1,
              entries: 12,
              max_entries: 524288,
              occupancy_mode: "percpu_gauge",
              pressure: "normal",
              observation_fallback: null,
              error: null,
            },
          ],
          programs: null,
          errors: [],
        });
      }
      if (url.includes("/api/v1/datapath")) {
        return jsonResponse({
          observed_at: "2026-12-08T01:02:03Z",
          kind: "ebpf",
          state: "active",
          visibility: "partial",
          ebpf: {
            backend: "real",
            programs: "loaded",
            hooks: "attached",
            health: "healthy",
            last_error: null,
            checked_at: "2026-12-08T01:02:03Z",
            routing: { state: "published", generation_id: "inst-1:datapath:1", epoch: null },
            attachments: [],
          },
          errors: [],
        });
      }
      return jsonResponse({});
    });

    const api = new HonkApi({ id: "local", name: "local", url: "http://127.0.0.1:9080", secret: "" });
    const unsubSvc = api.serviceStatus.subscribe(() => {});
    const unsubMode = api.clashMode.subscribe(() => {});
    const unsubConn = api.connections.subscribe(() => {});
    const unsubLogs = api.logs.subscribe(() => {});
    const unsubDiag = api.ebpfDiagnostics.subscribe(() => {});
    void api.ebpfDiagnostics.refresh();

    await vi.waitFor(() => {
      expect(api.serviceStatus.getSnapshot().data.status?.status).toBe(ServiceStatusType.STARTED);
      expect(api.clashMode.getSnapshot().data.loaded).toBe(true);
      expect(api.connections.getSnapshot().data.loaded).toBe(true);
      expect(api.logs.getSnapshot().data.entries.length).toBeGreaterThan(0);
      expect(api.ebpfDiagnostics.getSnapshot().phase).toBe("loaded");
    });

    expect(api.clashMode.getSnapshot().data).toEqual({
      currentMode: "Rule",
      modeList: ["Rule", "Global", "Direct"],
      loaded: true,
    });

    const diag = api.ebpfDiagnostics.getSnapshot().data;
    expect(diag?.schemaVersion).toBe(3);
    expect(diag?.platform?.os).toBe("android");
    expect(diag?.platform?.socketOwnership.mode).toBe("sk_storage");
    expect(diag?.platform?.cgroupHooks[0]?.status).toBe("attached");
    expect(diag?.mapHealth?.observable).toBe(1);
    expect(diag?.udpTrace?.backend).toBe("kprobe_kretprobe");
    expect(diag?.janitor?.cadenceMode).toBe("steady_60s");
    expect(diag?.backendSelections?.[0]?.selected).toBe("kprobe_kretprobe");
    expect(diag?.backendSelections?.[0]?.verified).toBe(true);
    expect(diag?.backendSelections?.[0]?.probed).toBe("pass");
    expect(diag?.maps[0]?.category).toBe("conntrack");
    expect(diag?.maps[0]?.evictionMode).toBe("fenced_janitor");
    expect(diag?.maps[0]?.keySize).toBe(40);
    expect(diag?.maps[0]?.admissionCritical).toBe(true);

    const row = api.connections.getSnapshot().data.rows.get("c-1");
    expect(row?.connection.processInfo?.processPath).toBe("/usr/bin/curl");
    expect(row?.connection.rule).toBe("rule_set(geoip-us)");
    expect(row?.downlinkTotal).toBe(4096n);

    expect(api.logs.getSnapshot().data.defaultLevel).toBe(LogLevel.WARN);
    expect(api.logs.getSnapshot().data.entries[0].message).toContain(
      "01:02:03 WARN  [router] route miss host=example.com",
    );

    unsubSvc();
    unsubMode();
    unsubConn();
    unsubLogs();
    unsubDiag();
  });
});
