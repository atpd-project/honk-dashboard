import { Code, ConnectError } from "@connectrpc/connect";

import { loadStoredString, saveStoredString } from "../lib/storage";
import { serverConnectUrl, type Server } from "./config";
import { QueryStore } from "./query";
import { StreamStore } from "./stream";
import {
  LogLevel,
  ServiceStatusType,
  type ClashModeData,
  type Connection,
  type ConnectionRow,
  type ConnectionsData,
  type DashboardApi,
  type DeprecatedWarning,
  type Group,
  type GroupItem,
  type GroupsData,
  type HonkDatapathDiagnostics,
  type HonkDatapathSummary,
  type LogsData,
  type OutboundsData,
  type RoutingTraceInput,
  type RoutingTraceResponse,
  type ServerInfo,
  type ServiceStatusData,
  type StatusData,
  type TailscaleData,
  type TailscaleEndpointStatus,
  type TailscalePeer,
} from "./types";

export const STATUS_HISTORY_LENGTH = 30;
const LOG_MAX_ENTRIES = 3000;
const CLOSED_CONNECTIONS_MAX = 1000;
const GROUP_EXPAND_KEY_PREFIX = "honk-group-expand:";

interface SseEvent {
  event: string;
  id: string;
  data: string;
}

interface RawErrorBody {
  error?: {
    code?: string;
    message?: string;
  };
}

interface RawDiscovery {
  auth?: {
    mode?: string;
    setup_required?: boolean;
    anonymous_loopback?: boolean;
    anonymous?: boolean;
  };
}

interface RawRuntime {
  observed_at: string;
  instance_id: string;
  lifecycle?: {
    state?: string;
    started_at?: string | null;
    uptime_seconds?: string | null;
  };
  traffic?: {
    connections?: {
      tcp?: number | null;
      udp?: number | null;
      total?: number | null;
    };
    bytes?: {
      upload?: string | null;
      download?: string | null;
    };
    rates?: {
      upload_bytes_per_second?: string | null;
      download_bytes_per_second?: string | null;
    } | null;
  };
  process?: {
    cpu_percent?: number | null;
  };
}

interface RawRuntimeMemory {
  process?: {
    rss_bytes?: string | null;
  } | null;
}

interface RawTrafficHistory {
  points?: Array<{
    upload_bytes_per_second?: string | null;
    download_bytes_per_second?: string | null;
  }>;
}

interface RawRuntimeMode {
  mode: string;
  mode_list: string[];
}

interface RawNodeRow {
  id: string;
  name: string;
  protocol: string;
  health?: Array<{
    transport?: string;
    purpose?: string;
    state?: string;
    latency_ms?: number | null;
    observed_at?: string;
  }>;
}

interface RawGroupSummary {
  id: string;
  name: string;
  policy?: { kind?: string; native?: string };
  selection?: { tcp_member_id?: string | null; udp_member_id?: string | null };
}

interface RawGroupDetail {
  id: string;
  name: string;
  policy?: { kind?: string; native?: string };
  members?: Array<{ id: string; name: string; kind: "node" | "group" }>;
  runtime?: {
    selection?: {
      tcp?: { member_id?: string; resolved_leaf_node_id?: string; source?: string } | null;
      udp?: { member_id?: string; resolved_leaf_node_id?: string; source?: string } | null;
    };
    health?: Array<{
      member_id?: string;
      transport?: string;
      purpose?: string;
      state?: string;
      latency_ms?: number | null;
      observed_at?: string;
    }>;
  };
  capabilities?: {
    can_select?: boolean;
    can_override?: boolean;
  };
}

interface RawConnection {
  id: string;
  flow_id?: string | null;
  pname?: string | null;
  process_path?: string | null;
  state: string;
  src?: string | null;
  dst?: string | null;
  domain?: string | null;
  outbound?: string | null;
  chain?: string[];
  rule_id?: string | null;
  rule_expression?: string | null;
  started_at?: string | null;
  upload_bytes?: string | null;
  download_bytes?: string | null;
}

interface RawConnectionList {
  tcp?: RawConnection[];
  udp?: RawConnection[];
}

interface RawTailscaleResponse {
  instances?: Array<{
    name: string;
    control_url: string;
    exit_node?: string | null;
    exit_node_active?: boolean;
    ready: boolean;
    auth_url?: string | null;
    self_ips?: string[];
    peers?: Array<{
      id: number;
      name: string;
      online: boolean;
      addresses?: string[];
      allowed_ips?: string[];
      route?: string | null;
      direct_rtt_ms?: number | null;
    }>;
  }>;
}

export class HonkApi implements DashboardApi {
  readonly config: Server;
  readonly serviceStatus: StreamStore<ServiceStatusData>;
  readonly status: StreamStore<StatusData>;
  readonly groups: StreamStore<GroupsData>;
  readonly clashMode: StreamStore<ClashModeData>;
  readonly logs: StreamStore<LogsData>;
  readonly connections: StreamStore<ConnectionsData>;
  readonly outbounds: StreamStore<OutboundsData>;
  readonly tailscale: StreamStore<TailscaleData>;
  readonly ebpfDiagnostics: QueryStore<HonkDatapathDiagnostics>;
  readonly ebpfDeepDiagnostics: QueryStore<HonkDatapathDiagnostics>;

  private readonly baseUrl: string;
  private logSequence = 0;
  private versionCache: ServerInfo | null = null;
  private startedAtCache: number | null = null;
  private authInitialized = false;
  private sessionToken: string | null = null;
  private groupIdByTag = new Map<string, string>();
  private memberIdByGroup = new Map<string, Map<string, string>>();
  private nodeIdByTag = new Map<string, string>();
  private runtimeListeners = new Set<() => void>();
  private refreshGroupsPending: (() => void) | null = null;
  private refreshModePending: (() => void) | null = null;
  private refreshConnectionsPending: (() => void) | null = null;

  constructor(config: Server) {
    this.config = config;
    this.baseUrl = serverConnectUrl(config.url);

    this.serviceStatus = new StreamStore<ServiceStatusData>(
      () => ({ status: null }),
      async ({ signal, update }) => {
        const pushRuntime = async () => {
          const runtime = await this.requestJson<RawRuntime>("/api/v1/runtime", { signal });
          if (runtime.lifecycle?.started_at) {
            const parsed = Date.parse(runtime.lifecycle.started_at);
            if (Number.isFinite(parsed)) {
              this.startedAtCache = parsed;
            }
          }
          update(() => ({
            status: {
              status: mapLifecycleState(runtime.lifecycle?.state),
              errorMessage:
                runtime.lifecycle?.state === "failed" ? "Engine reported failed state" : "",
            },
          }));
          for (const listener of this.runtimeListeners) {
            listener();
          }
        };

        await pushRuntime();
        await this.subscribeSse(
          "/api/v1/events?kinds=stream.ready,runtime.updated,generation.changed",
          signal,
          (evt) => {
            if (evt.event === "runtime.updated" || evt.event === "generation.changed") {
              void pushRuntime().catch(() => {});
            }
          },
        );
      },
    );

    this.status = new StreamStore<StatusData>(
      () => ({ current: null, uplinkHistory: [], downlinkHistory: [] }),
      async ({ signal, update }) => {
        let historyInit = { uplink: [] as number[], downlink: [] as number[] };
        try {
          const history = await this.requestJson<RawTrafficHistory>(
            "/api/v1/runtime/traffic/history",
            { signal },
          );
          const pts = (history.points ?? []).slice(-STATUS_HISTORY_LENGTH);
          historyInit = {
            uplink: pts.map((p) => Number(p.upload_bytes_per_second ?? "0") || 0),
            downlink: pts.map((p) => Number(p.download_bytes_per_second ?? "0") || 0),
          };
        } catch {
          // Traffic history may be disabled or unavailable.
        }

        const sampleOnce = async () => {
          const [runtime, memory] = await Promise.all([
            this.requestJson<RawRuntime>("/api/v1/runtime", { signal }),
            this.requestJson<RawRuntimeMemory>("/api/v1/runtime/memory", { signal }).catch(
              () => null,
            ),
          ]);
          const uplink = parseBigIntSafe(runtime.traffic?.rates?.upload_bytes_per_second);
          const downlink = parseBigIntSafe(runtime.traffic?.rates?.download_bytes_per_second);
          update((prev) => {
            const baseUp = prev.current === null ? historyInit.uplink : prev.uplinkHistory;
            const baseDown = prev.current === null ? historyInit.downlink : prev.downlinkHistory;
            return {
              current: {
                memory: parseBigIntSafe(memory?.process?.rss_bytes),
                cpuPercent: runtime.process?.cpu_percent ?? null,
                goroutines: 0,
                connectionsIn: runtime.traffic?.connections?.tcp ?? 0,
                connectionsOut: runtime.traffic?.connections?.udp ?? 0,
                trafficAvailable: runtime.traffic !== undefined,
                uplink,
                downlink,
                uplinkTotal: parseBigIntSafe(runtime.traffic?.bytes?.upload),
                downlinkTotal: parseBigIntSafe(runtime.traffic?.bytes?.download),
              },
              uplinkHistory: appendHistory(baseUp, Number(uplink)),
              downlinkHistory: appendHistory(baseDown, Number(downlink)),
            };
          });
        };

        await sampleOnce();
        await this.waitEventsOrPoll(signal, sampleOnce, 1000);
      },
    );

    this.clashMode = new StreamStore<ClashModeData>(
      () => ({ modeList: [], currentMode: "", loaded: false }),
      async ({ signal, update }) => {
        const pull = async () => {
          const res = await this.requestJson<RawRuntimeMode>("/api/v1/x-honk/runtime/mode", {
            signal,
          });
          update(() => ({
            modeList: res.mode_list ?? [],
            currentMode: res.mode ?? "",
            loaded: true,
          }));
        };
        await pull();
        this.refreshModePending = () => {
          void pull().catch(() => {});
        };
        try {
          await this.waitOnRuntimeTicks(signal, pull, 10_000);
        } finally {
          this.refreshModePending = null;
        }
      },
    );

    this.groups = new StreamStore<GroupsData>(
      () => ({ groups: [], loaded: false }),
      async ({ signal, update }) => {
        const pull = async () => {
          const data = await this.fetchGroups(signal);
          update(() => ({ groups: data, loaded: true }));
        };
        await pull();
        this.refreshGroupsPending = () => {
          void pull().catch(() => {});
        };
        try {
          await this.waitEventsOrPoll(signal, pull, 4000);
        } finally {
          this.refreshGroupsPending = null;
        }
      },
    );

    this.outbounds = new StreamStore<OutboundsData>(
      () => ({ outbounds: [], loaded: false }),
      async ({ signal, update }) => {
        const pull = async () => {
          const nodes = await this.fetchAllNodes(signal);
          update(() => ({
            outbounds: nodes.map((node) => nodeToGroupItem(node)),
            loaded: true,
          }));
        };
        await pull();
        await this.waitEventsOrPoll(signal, pull, 5000);
      },
    );

    this.logs = new StreamStore<LogsData>(
      () => ({ entries: [], defaultLevel: null }),
      async ({ signal, update }) => {
        try {
          const settings = await this.requestJson<{ log?: { level?: string } }>(
            "/api/v1/runtime/settings",
            { signal },
          );
          if (settings.log?.level) {
            update((data) => ({
              ...data,
              defaultLevel: parseLogLevel(settings.log!.level!),
            }));
          }
        } catch {
          // Ignore settings failure.
        }

        await this.subscribeSse("/api/v1/logs", signal, (evt) => {
          if (evt.event !== "log") {
            return;
          }
          try {
            const record = JSON.parse(evt.data) as {
              ts?: string;
              level?: string;
              target?: string;
              message?: string;
              fields?: Record<string, unknown> | null;
            };
            const formatted = formatHonkLog(record);
            update((data) => {
              let entries = data.entries.concat({
                id: this.logSequence++,
                level: parseLogLevel(record.level ?? "info"),
                message: formatted,
                target: record.target,
                ts: record.ts,
              });
              if (entries.length > LOG_MAX_ENTRIES) {
                entries = entries.slice(entries.length - LOG_MAX_ENTRIES);
              }
              return { ...data, entries };
            });
          } catch {
            // Skip malformed log record.
          }
        });
      },
    );

    this.connections = new StreamStore<ConnectionsData>(
      () => ({ rows: new Map(), loaded: false }),
      async ({ signal, update }) => {
        let lastFetchedAt = Date.now();
        const pull = async () => {
          const res = await this.requestJson<RawConnectionList>(
            "/api/v1/connections?detail=full&limit=200",
            { signal },
          );
          const now = Date.now();
          const elapsedSec = Math.max(0.25, (now - lastFetchedAt) / 1000);
          lastFetchedAt = now;
          const activeList: Array<{ raw: RawConnection; network: "tcp" | "udp" }> = [
            ...(res.tcp ?? []).map((raw) => ({ raw, network: "tcp" as const })),
            ...(res.udp ?? []).map((raw) => ({ raw, network: "udp" as const })),
          ];
          update((prev) => {
            const rows = new Map(prev.rows);
            const activeIds = new Set<string>();
            for (const { raw, network } of activeList) {
              activeIds.add(raw.id);
              const prevRow = rows.get(raw.id);
              const uplinkTotal = parseBigIntSafe(raw.upload_bytes);
              const downlinkTotal = parseBigIntSafe(raw.download_bytes);
              const upDelta =
                prevRow && uplinkTotal >= prevRow.uplinkTotal
                  ? Number(uplinkTotal - prevRow.uplinkTotal)
                  : 0;
              const downDelta =
                prevRow && downlinkTotal >= prevRow.downlinkTotal
                  ? Number(downlinkTotal - prevRow.downlinkTotal)
                  : 0;
              rows.set(raw.id, {
                connection: mapConnection(raw, network, prevRow?.connection.createdAt ?? now),
                uplinkRate: prevRow ? Math.round(upDelta / elapsedSec) : 0,
                downlinkRate: prevRow ? Math.round(downDelta / elapsedSec) : 0,
                uplinkTotal,
                downlinkTotal,
                closedAt: null,
              });
            }
            for (const [id, row] of rows) {
              if (!activeIds.has(id) && row.closedAt === null) {
                rows.set(id, {
                  ...row,
                  uplinkRate: 0,
                  downlinkRate: 0,
                  closedAt: now,
                });
              }
            }
            pruneClosedRows(rows);
            return { rows, loaded: true };
          });
        };

        await pull();
        this.refreshConnectionsPending = () => {
          void pull().catch(() => {});
        };
        try {
          await this.waitEventsOrPoll(signal, pull, 1000);
        } finally {
          this.refreshConnectionsPending = null;
        }
      },
      true,
    );

    this.tailscale = new StreamStore<TailscaleData>(
      () => ({ endpoints: [], loaded: false }),
      async ({ signal, update }) => {
        const pull = async () => {
          const res = await this.requestJson<RawTailscaleResponse>("/api/v1/x-honk/tailscale", {
            signal,
          });
          update(() => ({
            endpoints: (res.instances ?? []).map(mapTailscaleInstance),
            loaded: true,
          }));
        };
        await pull();
        await this.waitEventsOrPoll(signal, pull, 3000);
      },
    );

    this.ebpfDiagnostics = new QueryStore<HonkDatapathDiagnostics>((signal) =>
      this.fetchDatapathDiagnostics(false, signal),
    );
    this.ebpfDeepDiagnostics = new QueryStore<HonkDatapathDiagnostics>((signal) =>
      this.fetchDatapathDiagnostics(true, signal),
    );
  }

  retryNow(): void {
    this.serviceStatus.retryNow();
    this.status.retryNow();
    this.groups.retryNow();
    this.clashMode.retryNow();
    this.logs.retryNow();
    this.connections.retryNow();
    this.outbounds.retryNow();
    this.tailscale.retryNow();
  }

  reconnectNow(): void {
    this.serviceStatus.reconnectNow();
    this.status.reconnectNow();
    this.groups.reconnectNow();
    this.clashMode.reconnectNow();
    this.logs.reconnectNow();
    this.connections.reconnectNow();
    this.outbounds.reconnectNow();
    this.tailscale.reconnectNow();
  }

  async urlTest(outboundTag: string, groupId?: string, memberId?: string): Promise<void> {
    const resolvedGroupId = groupId ?? this.groupIdByTag.get(outboundTag);
    const target =
      resolvedGroupId !== undefined && memberId === undefined
        ? { type: "group", group_id: resolvedGroupId }
        : { type: "node", node_id: memberId ?? this.nodeIdByTag.get(outboundTag) ?? outboundTag };

    await this.requestJson("/api/v1/probes", {
      method: "POST",
      body: JSON.stringify({
        target,
        kind: "http",
        transport: ["tcp"],
        ip_version: "any",
        warmth: "cold",
      }),
    });
    this.refreshGroupsPending?.();
  }

  async selectOutbound(
    groupTag: string,
    outboundTag: string,
    groupId?: string,
    memberId?: string,
  ): Promise<void> {
    const gid = groupId ?? this.groupIdByTag.get(groupTag);
    if (!gid) {
      throw new Error(`Unknown group: ${groupTag}`);
    }
    const mid =
      memberId ??
      this.memberIdByGroup.get(gid)?.get(outboundTag) ??
      this.nodeIdByTag.get(outboundTag);
    if (!mid) {
      throw new Error(`Unknown member ${outboundTag} in group ${groupTag}`);
    }
    await this.requestJson(`/api/v1/groups/${encodeURIComponent(gid)}/selection`, {
      method: "PUT",
      body: JSON.stringify({ member_id: mid, network: "both" }),
    });
    this.refreshGroupsPending?.();
  }

  async clearGroupOverride(groupTag: string, groupId?: string): Promise<void> {
    const gid = groupId ?? this.groupIdByTag.get(groupTag);
    if (!gid) {
      throw new Error(`Unknown group: ${groupTag}`);
    }
    await this.requestJson(`/api/v1/groups/${encodeURIComponent(gid)}/selection?network=both`, {
      method: "DELETE",
    });
    this.refreshGroupsPending?.();
  }

  async setGroupExpand(groupTag: string, isExpand: boolean): Promise<void> {
    saveStoredString(`${GROUP_EXPAND_KEY_PREFIX}${groupTag}`, isExpand ? "1" : "0");
  }

  async setClashMode(mode: string): Promise<void> {
    await this.requestJson("/api/v1/x-honk/runtime/mode", {
      method: "PUT",
      body: JSON.stringify({ mode }),
    });
    this.refreshModePending?.();
  }

  async setLogLevel(level: LogLevel): Promise<void> {
    await this.requestJson("/api/v1/runtime/settings", {
      method: "PATCH",
      body: JSON.stringify({ log: { level: logLevelToString(level) } }),
    });
  }

  async closeConnection(id: string): Promise<void> {
    await this.requestEmpty(`/api/v1/connections/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    this.refreshConnectionsPending?.();
  }

  async closeAllConnections(): Promise<void> {
    await this.requestJson("/api/v1/connections?all=true", {
      method: "DELETE",
    });
    this.refreshConnectionsPending?.();
  }

  async clearLogs(): Promise<void> {
    this.logs.reconnectNow();
  }

  async serverInfo(): Promise<ServerInfo> {
    if (this.versionCache) {
      return this.versionCache;
    }
    const [ver, caps] = await Promise.all([
      this.requestJson<{ engine?: { version?: string } }>("/api/v1/version"),
      this.requestJson<{
        resources?: Record<string, { available?: boolean } & Record<string, unknown>>;
      }>("/api/v1/capabilities"),
    ]);
    const resources = caps.resources ?? {};
    const xHonk = (resources["x-honk"] ?? {}) as Record<string, { available?: boolean }>;
    this.versionCache = {
      version: ver.engine?.version ?? "honk",
      apiVersion: 1,
      capabilities: {
        clashMode: xHonk.runtime_mode?.available === true,
        ebpf: resources.datapath?.available === true,
        tailscale: true,
        taildrop: false,
        tailscaleSSH: false,
        usbip: false,
        openVpnAndOpenConnect: false,
        networkQuality: false,
        stun: false,
        routingTrace: resources.routing_trace?.available === true,
        runtimeLogLevel: true,
      },
    };
    return this.versionCache;
  }

  async getStartedAt(): Promise<number> {
    if (this.startedAtCache !== null) {
      return this.startedAtCache;
    }
    const runtime = await this.requestJson<RawRuntime>("/api/v1/runtime");
    const parsed = runtime.lifecycle?.started_at ? Date.parse(runtime.lifecycle.started_at) : NaN;
    this.startedAtCache = Number.isFinite(parsed) ? parsed : Date.now();
    return this.startedAtCache;
  }

  async getDeprecatedWarnings(): Promise<DeprecatedWarning[]> {
    return [];
  }

  async setTailscaleExitNode(endpointTag: string, stableID: string): Promise<void> {
    await this.requestJson(
      `/api/v1/x-honk/tailscale/${encodeURIComponent(endpointTag)}/exit-node`,
      {
        method: "PUT",
        body: JSON.stringify({ exit_node: stableID === "" ? null : stableID }),
      },
    );
  }

  async tailscaleLogout(): Promise<void> {
    throw new ConnectError("Tailscale logout is not supported by honk native API", Code.Unimplemented);
  }

  async tailscaleReauth(endpointTag: string): Promise<void> {
    await this.requestJson(
      `/api/v1/x-honk/tailscale/${encodeURIComponent(endpointTag)}/reauth`,
      { method: "POST" },
    );
  }

  async traceRouting(input: RoutingTraceInput): Promise<RoutingTraceResponse> {
    const raw = await this.requestJson<{
      mode: string;
      instance_id: string;
      generation_id: string;
      observed_at: string;
      evaluations: Array<{
        outcome: string;
        outbound: string;
        rule_id: string | null;
        expression: string | null;
        matched: boolean;
        missing_inputs: string[];
        rules: Array<{
          index: number;
          kind: string;
          matched: boolean;
          outcome: string;
          outbound: string | null;
          expression: string;
        }>;
      }>;
    }>("/api/v1/routing/trace", {
      method: "POST",
      body: JSON.stringify({
        input: {
          network: input.network,
          domain: input.domain || null,
          dst_ip: input.dstIp || null,
          dst_port: input.dstPort,
          src_ip: input.srcIp || null,
          src_port: input.srcPort ?? null,
          pname: input.pname || null,
        },
        resolve: "none",
      }),
    });
    return {
      mode: raw.mode,
      instanceId: raw.instance_id,
      generationId: raw.generation_id,
      observedAt: raw.observed_at,
      evaluations: (raw.evaluations ?? []).map((e) => ({
        outcome: e.outcome,
        outbound: e.outbound,
        ruleId: e.rule_id,
        expression: e.expression,
        matched: e.matched,
        missingInputs: e.missing_inputs ?? [],
        rules: e.rules ?? [],
      })),
    };
  }

  private async fetchAllNodes(signal?: AbortSignal): Promise<RawNodeRow[]> {
    const all: RawNodeRow[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const qs: string = cursor
        ? `/api/v1/nodes?limit=200&cursor=${encodeURIComponent(cursor)}`
        : "/api/v1/nodes?limit=200";
      const res: { nodes?: RawNodeRow[]; next_cursor?: string | null } = await this.requestJson(
        qs,
        { signal },
      );
      for (const node of res.nodes ?? []) {
        all.push(node);
        this.nodeIdByTag.set(node.name, node.id);
      }
      if (!res.next_cursor) {
        break;
      }
      cursor = res.next_cursor;
    }
    return all;
  }

  private async fetchGroups(signal?: AbortSignal): Promise<Group[]> {
    const [summaries, nodes] = await Promise.all([
      this.requestJson<RawGroupSummary[]>("/api/v1/groups", { signal }),
      this.fetchAllNodes(signal).catch(() => [] as RawNodeRow[]),
    ]);
    const nodeById = new Map<string, RawNodeRow>();
    for (const node of nodes) {
      nodeById.set(node.id, node);
    }
    const details = await Promise.all(
      summaries.map((s) =>
        this.requestJson<RawGroupDetail>(`/api/v1/groups/${encodeURIComponent(s.id)}`, {
          signal,
        }),
      ),
    );
    const policyByGroupId = new Map<string, string>();
    for (const d of details) {
      policyByGroupId.set(d.id, d.policy?.kind ?? "group");
    }
    this.groupIdByTag.clear();
    this.memberIdByGroup.clear();

    return details.map((detail) => {
      this.groupIdByTag.set(detail.name, detail.id);
      const memberIds = new Map<string, string>();
      this.memberIdByGroup.set(detail.id, memberIds);

      const healthByMember = new Map<
        string,
        NonNullable<NonNullable<RawGroupDetail["runtime"]>["health"]>[number]
      >();
      for (const h of detail.runtime?.health ?? []) {
        if (!h.member_id) continue;
        const existing = healthByMember.get(h.member_id);
        if (!existing || (h.purpose === "data" && h.transport === "tcp")) {
          healthByMember.set(h.member_id, h);
        }
      }

      const items: GroupItem[] = (detail.members ?? []).map((member) => {
        memberIds.set(member.name, member.id);
        const node = member.kind === "node" ? nodeById.get(member.id) : undefined;
        const gh = healthByMember.get(member.id);
        const nh = node?.health?.find((x) => x.purpose === "data" && x.transport === "tcp") ?? node?.health?.[0];
        const sample = gh ?? nh;
        const latencyMs = sample?.latency_ms != null ? Math.max(1, Math.round(sample.latency_ms)) : 0;
        const observedAt = sample?.observed_at ? Date.parse(sample.observed_at) : 0;
        return {
          id: member.id,
          tag: member.name,
          type:
            member.kind === "group"
              ? (policyByGroupId.get(member.id) ?? "group")
              : (node?.protocol ?? "node"),
          urlTestDelay: latencyMs,
          urlTestTime: Number.isFinite(observedAt) ? observedAt : 0,
          kind: member.kind,
          healthState: sample?.state,
        };
      });

      const tcpSel = detail.runtime?.selection?.tcp;
      const selectedId = tcpSel?.member_id ?? "";
      const selectedMember = (detail.members ?? []).find((m) => m.id === selectedId);
      const storedExpand = loadStoredString(`${GROUP_EXPAND_KEY_PREFIX}${detail.name}`);

      return {
        id: detail.id,
        tag: detail.name,
        type: detail.policy?.kind ?? "selector",
        selectable: Boolean(detail.capabilities?.can_select || detail.capabilities?.can_override),
        canOverride: Boolean(detail.capabilities?.can_override),
        overridden: tcpSel?.source === "override",
        isExpand: storedExpand !== "0",
        selected: selectedMember?.name ?? "",
        selectedId,
        items,
      };
    });
  }

  private async fetchDatapathDiagnostics(
    deep: boolean,
    signal: AbortSignal,
  ): Promise<HonkDatapathDiagnostics> {
    const [diag, dp] = await Promise.all([
      this.requestJson<{
        schema_version?: number;
        observed_at: string;
        instance_id: string;
        detail: "summary" | "deep";
        kind: string;
        state: string;
        routing_generation_id: string | null;
        admission_enabled: boolean | null;
        admission_pressure: boolean | null;
        retire_active: boolean | null;
        flags: {
          vpn_gate: boolean;
          vpn_ready: boolean;
          vpn_interface: string | null;
          raw_flags: number | null;
        };
        tc?: {
          health: string;
          attach_mode: string | null;
          attached_count: number;
          expected_count: number;
          attachments: Array<{
            name: string;
            kind: string;
            interface?: string;
            direction?: string;
            cgroup?: string;
            hook?: string;
            state: string;
          }>;
        };
        policy?: {
          routing_state: string;
          generation_id: string | null;
          listeners_published: boolean | null;
          pname_support: string;
        };
        platform?: {
          os: string;
          arch: string;
          release?: string | null;
          kernel_version?: string | null;
          kernel_floor: string;
          kernel_floor_met?: boolean | null;
          page_size_bytes?: number | null;
          btf_available: boolean;
          btf_size_bytes?: number | null;
          bpf_jit_enable?: number | null;
          bpf_stats_enabled?: boolean | null;
          cgroup_v2_path?: string | null;
          daens_netns_id?: number | null;
          daens_netns_cookie?: number | null;
          socket_ownership: {
            mode: string;
            active: boolean;
            so_mark_conflict_mitigated: boolean;
            detail?: string | null;
          };
          cgroup_hooks: Array<{
            hook: string;
            owner: string;
            flags?: number | null;
            multi_attach: boolean;
            program_ids: number[];
            honk_attached: boolean;
            status: string;
            error?: string | null;
          }>;
        };
        udp_trace?: {
          enabled: boolean;
          backend: string;
          candidate_attached: boolean;
          ipv4_attached: boolean;
          ipv6_attached: boolean;
          registered_sockets: number;
          fallback_reason?: string | null;
          error?: string | null;
        };
        janitor?: {
          sweeps_total: number;
          last_sweep_at: string | null;
          last_duration_ms: number;
          conn_state_scanned: number;
          conn_state_deleted: number;
          redirect_scanned: number;
          redirect_deleted: number;
          handoff_scanned: number;
          handoff_deleted: number;
          pressure_active: boolean;
          admission_pressure: boolean;
          pressure_transitions: number;
          cadence_mode: string;
        };
        map_health?: {
          total: number;
          observable: number;
          configured: number;
          not_applicable: number;
          unavailable: number;
          high: number;
        };
        backend_selections?: Array<{
          subsystem: string;
          configured: string;
          probed?: string;
          verified?: boolean;
          selected: string;
          stage?: string;
          active: boolean;
          fallback_reason?: string | null;
          error?: string | null;
        }>;
        degradations: Array<{
          component: string;
          code: string;
          message: string;
          reason: string;
          since: string;
        }>;
        counters: {
          available: boolean;
          observed_at: string;
          values: Record<string, string> | null;
          error: string | null;
        };
        maps: Array<{
          name: string;
          id: number | null;
          map_type: string;
          category?: string;
          purpose?: string;
          lifecycle?: string;
          eviction_mode?: string;
          observable?: boolean;
          admission_critical?: boolean;
          warning_percent?: number | null;
          critical_percent?: number | null;
          key_size?: number | null;
          value_size?: number | null;
          map_flags?: number | null;
          entries: number | null;
          max_entries: number;
          occupancy_mode: string;
          pressure: string;
          observation_fallback?: string | null;
          error: string | null;
        }>;
        programs: Array<{
          id: number;
          name: string;
          program_type: string | null;
          map_count: number | null;
          map_ids: number[];
        }> | null;
        errors: Array<{ code: string; message: string }>;
      }>(`/api/v1/x-honk/datapath/diagnostics?detail=${deep ? "deep" : "summary"}`, { signal }),
      this.requestJson<{
        observed_at: string;
        kind: string;
        state: string;
        visibility: string;
        vpn_server_bypass?: {
          enabled: boolean;
          ready: boolean;
          interface: string | null;
        } | null;
        ebpf?: {
          backend: string;
          programs: string;
          hooks: string;
          health: string;
          last_error: string | null;
          checked_at: string;
          routing: {
            state: string;
            generation_id: string | null;
            epoch: string | null;
          };
          attachments?: Array<{
            name: string;
            kind: string;
            interface?: string;
            direction?: string;
            cgroup?: string;
            hook?: string;
            state: string;
          }>;
          maps?: {
            state: string;
            conn_state?: {
              occupancy: number | null;
              capacity: number;
              occupancy_known: boolean;
            } | null;
          };
        } | null;
        errors: Array<{ code: string; message: string }>;
      }>("/api/v1/datapath?detail=full", { signal }).catch(() => null),
    ]);

    const datapath: HonkDatapathSummary | null = dp
      ? {
          observedAt: dp.observed_at,
          kind: dp.kind,
          state: dp.state,
          visibility: dp.visibility,
          vpnServerBypass: dp.vpn_server_bypass ?? null,
          ebpf: dp.ebpf
            ? {
                backend: dp.ebpf.backend,
                programs: dp.ebpf.programs,
                hooks: dp.ebpf.hooks,
                health: dp.ebpf.health,
                lastError: dp.ebpf.last_error,
                checkedAt: dp.ebpf.checked_at,
                routing: {
                  state: dp.ebpf.routing.state,
                  generationId: dp.ebpf.routing.generation_id,
                  epoch: dp.ebpf.routing.epoch,
                },
                attachments: dp.ebpf.attachments,
                maps: dp.ebpf.maps
                  ? {
                      state: dp.ebpf.maps.state,
                      connState: dp.ebpf.maps.conn_state
                        ? {
                            occupancy: dp.ebpf.maps.conn_state.occupancy,
                            capacity: dp.ebpf.maps.conn_state.capacity,
                            occupancyKnown: dp.ebpf.maps.conn_state.occupancy_known,
                          }
                        : null,
                    }
                  : undefined,
              }
            : null,
          errors: dp.errors ?? [],
        }
      : null;

    return {
      schemaVersion: diag.schema_version,
      observedAt: diag.observed_at,
      instanceId: diag.instance_id,
      detail: diag.detail,
      kind: diag.kind,
      state: diag.state,
      routingGenerationId: diag.routing_generation_id,
      admissionEnabled: diag.admission_enabled,
      admissionPressure: diag.admission_pressure,
      retireActive: diag.retire_active,
      flags: {
        vpnGate: diag.flags.vpn_gate,
        vpnReady: diag.flags.vpn_ready,
        vpnInterface: diag.flags.vpn_interface,
        rawFlags: diag.flags.raw_flags,
      },
      tc: diag.tc
        ? {
            health: diag.tc.health,
            attachMode: diag.tc.attach_mode,
            attachedCount: diag.tc.attached_count,
            expectedCount: diag.tc.expected_count,
            attachments: diag.tc.attachments ?? [],
          }
        : undefined,
      policy: diag.policy
        ? {
            routingState: diag.policy.routing_state,
            generationId: diag.policy.generation_id,
            listenersPublished: diag.policy.listeners_published,
            pnameSupport: diag.policy.pname_support,
          }
        : undefined,
      platform: diag.platform
        ? {
            os: diag.platform.os,
            arch: diag.platform.arch,
            release: diag.platform.release ?? null,
            kernelVersion: diag.platform.kernel_version ?? null,
            kernelFloor: diag.platform.kernel_floor,
            kernelFloorMet: diag.platform.kernel_floor_met ?? null,
            pageSizeBytes: diag.platform.page_size_bytes ?? null,
            btfAvailable: diag.platform.btf_available,
            btfSizeBytes: diag.platform.btf_size_bytes ?? null,
            bpfJitEnable: diag.platform.bpf_jit_enable ?? null,
            bpfStatsEnabled: diag.platform.bpf_stats_enabled ?? null,
            cgroupV2Path: diag.platform.cgroup_v2_path ?? null,
            daensNetnsId: diag.platform.daens_netns_id ?? null,
            daensNetnsCookie: diag.platform.daens_netns_cookie ?? null,
            socketOwnership: {
              mode: diag.platform.socket_ownership.mode,
              active: diag.platform.socket_ownership.active,
              soMarkConflictMitigated: diag.platform.socket_ownership.so_mark_conflict_mitigated,
              detail: diag.platform.socket_ownership.detail ?? null,
            },
            cgroupHooks: (diag.platform.cgroup_hooks ?? []).map((hook) => ({
              hook: hook.hook,
              owner: hook.owner,
              flags: hook.flags ?? null,
              multiAttach: hook.multi_attach,
              programIds: hook.program_ids ?? [],
              honkAttached: hook.honk_attached,
              status: hook.status,
              error: hook.error ?? null,
            })),
          }
        : undefined,
      udpTrace: diag.udp_trace
        ? {
            enabled: diag.udp_trace.enabled,
            backend: diag.udp_trace.backend,
            candidateAttached: diag.udp_trace.candidate_attached,
            ipv4Attached: diag.udp_trace.ipv4_attached,
            ipv6Attached: diag.udp_trace.ipv6_attached,
            registeredSockets: diag.udp_trace.registered_sockets,
            fallbackReason: diag.udp_trace.fallback_reason ?? null,
            error: diag.udp_trace.error ?? null,
          }
        : undefined,
      janitor: diag.janitor
        ? {
            sweepsTotal: diag.janitor.sweeps_total,
            lastSweepAt: diag.janitor.last_sweep_at,
            lastDurationMs: diag.janitor.last_duration_ms,
            connStateScanned: diag.janitor.conn_state_scanned,
            connStateDeleted: diag.janitor.conn_state_deleted,
            redirectScanned: diag.janitor.redirect_scanned,
            redirectDeleted: diag.janitor.redirect_deleted,
            handoffScanned: diag.janitor.handoff_scanned,
            handoffDeleted: diag.janitor.handoff_deleted,
            pressureActive: diag.janitor.pressure_active,
            admissionPressure: diag.janitor.admission_pressure,
            pressureTransitions: diag.janitor.pressure_transitions,
            cadenceMode: diag.janitor.cadence_mode,
          }
        : undefined,
      mapHealth: diag.map_health
        ? {
            total: diag.map_health.total,
            observable: diag.map_health.observable,
            configured: diag.map_health.configured,
            notApplicable: diag.map_health.not_applicable,
            unavailable: diag.map_health.unavailable,
            high: diag.map_health.high,
          }
        : undefined,
      backendSelections: diag.backend_selections?.map((item) => ({
        subsystem: item.subsystem,
        configured: item.configured,
        probed: item.probed,
        verified: item.verified,
        selected: item.selected,
        stage: item.stage,
        active: item.active,
        fallbackReason: item.fallback_reason ?? null,
        error: item.error ?? null,
      })),
      degradations: diag.degradations ?? [],
      counters: {
        available: diag.counters.available,
        observedAt: diag.counters.observed_at,
        values: diag.counters.values,
        error: diag.counters.error,
      },
      maps: (diag.maps ?? []).map((m) => ({
        name: m.name,
        id: m.id,
        mapType: m.map_type,
        category: m.category,
        purpose: m.purpose,
        lifecycle: m.lifecycle,
        evictionMode: m.eviction_mode,
        observable: m.observable,
        admissionCritical: m.admission_critical,
        warningPercent: m.warning_percent ?? null,
        criticalPercent: m.critical_percent ?? null,
        keySize: m.key_size ?? null,
        valueSize: m.value_size ?? null,
        mapFlags: m.map_flags ?? null,
        entries: m.entries,
        maxEntries: m.max_entries,
        occupancyMode: m.occupancy_mode,
        pressure: m.pressure,
        observationFallback: m.observation_fallback ?? null,
        error: m.error,
      })),
      programs: diag.programs
        ? diag.programs.map((p) => ({
            id: p.id,
            name: p.name,
            programType: p.program_type,
            mapCount: p.map_count,
            mapIds: p.map_ids,
          }))
        : null,
      errors: diag.errors ?? [],
      datapath,
    };
  }

  private async ensureAuth(signal?: AbortSignal): Promise<void> {
    if (this.authInitialized || this.config.secret === "") {
      return;
    }
    this.authInitialized = true;
    // Direct token / bearer secret does not need a password login exchange unless
    // the server advertises password mode and the user entered "username:password".
    const sep = this.config.secret.indexOf(":");
    if (sep <= 0 || this.config.secret.startsWith("hnk1_")) {
      return;
    }
    try {
      const res = await fetch(this.buildUrl("/api"), { signal });
      if (!res.ok) return;
      const discovery = (await res.json()) as RawDiscovery;
      if (discovery.auth?.mode === "password") {
        const username = this.config.secret.slice(0, sep);
        const password = this.config.secret.slice(sep + 1);
        const loginRes = await fetch(this.buildUrl("/api/v1/auth/login"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password }),
          signal,
        });
        if (loginRes.ok) {
          const body = (await loginRes.json()) as { token?: string };
          if (typeof body.token === "string" && body.token !== "") {
            this.sessionToken = body.token;
          }
        }
      }
    } catch {
      this.authInitialized = false;
    }
  }

  private buildUrl(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private authHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers(extra);
    const token = this.sessionToken ?? (this.config.secret !== "" ? this.config.secret : null);
    if (token !== null) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    return headers;
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    await this.ensureAuth(init.signal ?? undefined);
    const headers = this.authHeaders();
    if (init.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    const response = await fetch(this.buildUrl(path), {
      ...init,
      headers,
    });
    if (!response.ok) {
      throw await parseApiError(response);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  }

  private async requestEmpty(path: string, init: RequestInit = {}): Promise<void> {
    await this.ensureAuth(init.signal ?? undefined);
    const response = await fetch(this.buildUrl(path), {
      ...init,
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      throw await parseApiError(response);
    }
  }

  private async subscribeSse(
    path: string,
    signal: AbortSignal,
    onEvent: (event: SseEvent) => void,
  ): Promise<void> {
    await this.ensureAuth(signal);
    let lastId: string | null = null;
    while (!signal.aborted) {
      const headers = this.authHeaders({ Accept: "text/event-stream" });
      if (lastId) {
        headers.set("Last-Event-ID", lastId);
      }
      const response = await fetch(this.buildUrl(path), {
        headers,
        signal,
      });
      if (!response.ok) {
        throw await parseApiError(response);
      }
      if (!response.body) {
        throw new Error("SSE stream missing response body");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventName = "message";
      let eventId = "";
      let dataLines: string[] = [];

      const flush = () => {
        if (dataLines.length > 0) {
          if (eventId !== "") {
            lastId = eventId;
          }
          onEvent({
            event: eventName,
            id: eventId,
            data: dataLines.join("\n"),
          });
        }
        eventName = "message";
        eventId = "";
        dataLines = [];
      };

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line === "") {
            flush();
          } else if (line.startsWith(":")) {
            // Heartbeat comment.
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("id:")) {
            eventId = line.slice(3).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
          nl = buffer.indexOf("\n");
        }
      }
      if (!signal.aborted) {
        await sleepWithSignal(1000, signal);
      }
    }
  }

  private async waitEventsOrPoll(
    signal: AbortSignal,
    pull: () => Promise<void>,
    intervalMs: number,
  ): Promise<void> {
    while (!signal.aborted) {
      await sleepWithSignal(intervalMs, signal);
      if (signal.aborted) {
        return;
      }
      await pull();
    }
  }

  private async waitOnRuntimeTicks(
    signal: AbortSignal,
    pull: () => Promise<void>,
    fallbackMs: number,
  ): Promise<void> {
    while (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          this.runtimeListeners.delete(done);
          resolve();
        };
        const timer = setTimeout(done, fallbackMs);
        signal.addEventListener("abort", done, { once: true });
        this.runtimeListeners.add(done);
      });
      if (signal.aborted) {
        return;
      }
      await pull();
    }
  }
}

async function parseApiError(response: Response): Promise<ConnectError> {
  let codeName = "";
  let message = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as RawErrorBody;
    codeName = body.error?.code ?? "";
    if (body.error?.message) {
      message = body.error.message;
    }
  } catch {
    // Non-JSON error body.
  }
  let code = Code.Unknown;
  if (response.status === 401 || codeName === "authentication_required") {
    code = Code.Unauthenticated;
  } else if (response.status === 403) {
    code = Code.PermissionDenied;
  } else if (codeName === "capability_not_supported") {
    code = Code.Unimplemented;
  } else if (response.status === 404) {
    code = Code.NotFound;
  } else if (response.status === 400) {
    code = Code.InvalidArgument;
  } else if (response.status === 503) {
    code = Code.Unavailable;
  }
  return new ConnectError(message, code);
}

function mapLifecycleState(state?: string): ServiceStatusType {
  switch (state) {
    case "starting":
      return ServiceStatusType.STARTING;
    case "running":
    case "reloading":
    case "degraded":
      return ServiceStatusType.STARTED;
    case "draining":
      return ServiceStatusType.STOPPING;
    case "failed":
      return ServiceStatusType.FATAL;
    default:
      return ServiceStatusType.IDLE;
  }
}

function parseLogLevel(level: string): LogLevel {
  switch (level.toLowerCase()) {
    case "panic":
      return LogLevel.PANIC;
    case "fatal":
      return LogLevel.FATAL;
    case "error":
      return LogLevel.ERROR;
    case "warn":
    case "warning":
      return LogLevel.WARN;
    case "debug":
      return LogLevel.DEBUG;
    case "trace":
      return LogLevel.TRACE;
    default:
      return LogLevel.INFO;
  }
}

function logLevelToString(level: LogLevel): string {
  switch (level) {
    case LogLevel.ERROR:
    case LogLevel.FATAL:
    case LogLevel.PANIC:
      return "error";
    case LogLevel.WARN:
      return "warn";
    case LogLevel.DEBUG:
      return "debug";
    case LogLevel.TRACE:
      return "trace";
    default:
      return "info";
  }
}

function formatHonkLog(record: {
  ts?: string;
  level?: string;
  target?: string;
  message?: string;
  fields?: Record<string, unknown> | null;
}): string {
  const level = (record.level ?? "info").toUpperCase().padEnd(5, " ");
  const ts = record.ts ? record.ts.slice(11, 19) : "";
  const target = record.target ? `[${record.target}] ` : "";
  const fields =
    record.fields && Object.keys(record.fields).length > 0
      ? " " +
        Object.entries(record.fields)
          .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
          .join(" ")
      : "";
  return `${ts ? `${ts} ` : ""}${level} ${target}${record.message ?? ""}${fields}`;
}

function mapConnection(
  raw: RawConnection,
  network: "tcp" | "udp",
  fallbackCreatedAt: number,
): Connection {
  const startedAt = raw.started_at ? Date.parse(raw.started_at) : NaN;
  const src = raw.src ?? "";
  const dst = raw.dst ?? "";
  const ipVersion = src.includes(":") || dst.includes(":") ? 6 : src || dst ? 4 : 0;
  return {
    id: raw.id,
    flowId: raw.flow_id ?? undefined,
    inbound: "ebpf",
    inboundType: "honk",
    ipVersion,
    network,
    source: src,
    destination: dst,
    domain: raw.domain ?? "",
    protocol: "",
    user: "",
    fromOutbound: "",
    outbound: raw.outbound ?? "",
    outboundType: "",
    chainList: raw.chain ? [...raw.chain].reverse() : raw.outbound ? [raw.outbound] : [],
    rule: raw.rule_expression ?? raw.rule_id ?? "",
    createdAt: Number.isFinite(startedAt) ? startedAt : fallbackCreatedAt,
    closedAt: 0,
    uplinkTotal: parseBigIntSafe(raw.upload_bytes),
    downlinkTotal: parseBigIntSafe(raw.download_bytes),
    processInfo:
      raw.process_path || raw.pname
        ? { processId: 0, processPath: raw.process_path ?? raw.pname ?? "", userId: 0, userName: "" }
        : undefined,
  };
}

function nodeToGroupItem(node: RawNodeRow): GroupItem {
  const sample =
    node.health?.find((h) => h.purpose === "data" && h.transport === "tcp") ?? node.health?.[0];
  return {
    id: node.id,
    tag: node.name,
    type: node.protocol,
    urlTestDelay: sample?.latency_ms != null ? Math.max(1, Math.round(sample.latency_ms)) : 0,
    urlTestTime: sample?.observed_at ? Date.parse(sample.observed_at) : 0,
    kind: "node",
    healthState: sample?.state,
  };
}

function mapTailscaleInstance(
  inst: NonNullable<RawTailscaleResponse["instances"]>[number],
): TailscaleEndpointStatus {
  const peers: TailscalePeer[] = (inst.peers ?? []).map((p) => ({
    stableID: String(p.id),
    hostName: p.name,
    dnsName: p.name,
    os: p.route ?? "",
    tailscaleIPs: p.addresses ?? [],
    online: p.online,
    exitNode: inst.exit_node === p.name && Boolean(inst.exit_node_active),
    exitNodeOption: false,
    active: p.online,
    rxBytes: 0n,
    txBytes: 0n,
    lastSeen: 0n,
    lastHandshake: 0,
    sshHostKeys: [],
    canReceiveFiles: false,
    route: p.route ?? null,
    directRttMs: p.direct_rtt_ms ?? null,
  }));

  const selfPeer: TailscalePeer = {
    stableID: "self",
    hostName: inst.name,
    dnsName: inst.name,
    os: "honk",
    tailscaleIPs: inst.self_ips ?? [],
    online: inst.ready,
    exitNode: false,
    exitNodeOption: false,
    active: inst.ready,
    rxBytes: 0n,
    txBytes: 0n,
    lastSeen: 0n,
    lastHandshake: 0,
    sshHostKeys: [],
    canReceiveFiles: false,
  };

  const exitPeer = inst.exit_node
    ? peers.find((p) => p.hostName === inst.exit_node || p.tailscaleIPs.includes(inst.exit_node!))
    : undefined;

  return {
    endpointTag: inst.name,
    backendState: inst.ready ? "Running" : inst.auth_url ? "NeedsLogin" : "Starting",
    stateText: inst.ready ? "Connected" : inst.auth_url ? "Needs Login" : "Starting",
    authURL: inst.auth_url ?? "",
    networkName: inst.control_url,
    magicDNSSuffix: "",
    controlURL: inst.control_url,
    self: selfPeer,
    exitNode: exitPeer,
    userGroups: [
      {
        userID: "peers",
        loginName: "Peers",
        displayName: "Peers",
        profilePicURL: "",
        peers,
      },
    ],
    canShareFiles: false,
    waitingFileCount: 0,
    receivingFileCount: 0,
  };
}

function parseBigIntSafe(value: string | number | null | undefined): bigint {
  if (value === null || value === undefined || value === "") {
    return 0n;
  }
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

function appendHistory(history: number[], value: number): number[] {
  const next = history.concat(value);
  if (next.length > STATUS_HISTORY_LENGTH) {
    return next.slice(next.length - STATUS_HISTORY_LENGTH);
  }
  return next;
}

function pruneClosedRows(rows: Map<string, ConnectionRow>) {
  let closedCount = 0;
  for (const row of rows.values()) {
    if (row.closedAt !== null) {
      closedCount += 1;
    }
  }
  if (closedCount <= CLOSED_CONNECTIONS_MAX) {
    return;
  }
  const closedRows: { id: string; closedAt: number }[] = [];
  for (const [id, row] of rows) {
    if (row.closedAt !== null) {
      closedRows.push({ id, closedAt: row.closedAt });
    }
  }
  closedRows.sort((left, right) => left.closedAt - right.closedAt);
  for (let i = 0; i < closedRows.length - CLOSED_CONNECTIONS_MAX; i++) {
    rows.delete(closedRows[i].id);
  }
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
