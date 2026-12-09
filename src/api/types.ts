import type { Server } from "./config";
import type { QueryStore } from "./query";
import type { StreamStore } from "./stream";

export const ServiceStatusType = {
  IDLE: 0,
  STARTING: 1,
  STARTED: 2,
  STOPPING: 3,
  FATAL: 4,
} as const;

export type ServiceStatusType = (typeof ServiceStatusType)[keyof typeof ServiceStatusType];

export const LogLevel = {
  PANIC: 0,
  FATAL: 1,
  ERROR: 2,
  WARN: 3,
  INFO: 4,
  DEBUG: 5,
  TRACE: 6,
} as const;

export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel];

export interface ServiceStatus {
  status: ServiceStatusType;
  errorMessage: string;
}

export interface ServiceStatusData {
  status: ServiceStatus | null;
}

export interface StatusSample {
  memory: bigint;
  cpuPercent: number | null;
  goroutines: number;
  connectionsIn: number;
  connectionsOut: number;
  trafficAvailable: boolean;
  uplink: bigint;
  downlink: bigint;
  uplinkTotal: bigint;
  downlinkTotal: bigint;
}

export interface StatusData {
  current: StatusSample | null;
  uplinkHistory: number[];
  downlinkHistory: number[];
}

export interface GroupItem {
  id: string;
  tag: string;
  type: string;
  urlTestDelay: number;
  urlTestTime: number;
  kind?: "node" | "group";
  healthState?: string;
}

export interface Group {
  id: string;
  tag: string;
  type: string;
  selectable: boolean;
  canOverride: boolean;
  overridden: boolean;
  isExpand: boolean;
  selected: string;
  selectedId: string;
  items: GroupItem[];
}

export interface GroupsData {
  groups: Group[];
  loaded: boolean;
}

export interface ClashModeData {
  modeList: string[];
  currentMode: string;
  loaded: boolean;
}

export interface LogEntry {
  id: number;
  level: LogLevel;
  message: string;
  target?: string;
  ts?: string;
}

export interface LogsData {
  entries: LogEntry[];
  defaultLevel: LogLevel | null;
}

export interface ProcessInfo {
  processId: number;
  processPath: string;
  userId: number;
  userName: string;
}

export interface Connection {
  id: string;
  flowId?: string;
  inbound: string;
  inboundType: string;
  ipVersion: number;
  network: string;
  source: string;
  destination: string;
  domain: string;
  protocol: string;
  user: string;
  fromOutbound: string;
  outbound: string;
  outboundType: string;
  chainList: string[];
  rule: string;
  createdAt: number;
  closedAt: number;
  uplinkTotal: bigint;
  downlinkTotal: bigint;
  processInfo?: ProcessInfo;
}

export interface ConnectionRow {
  connection: Connection;
  uplinkRate: number;
  downlinkRate: number;
  uplinkTotal: bigint;
  downlinkTotal: bigint;
  closedAt: number | null;
}

export interface ConnectionsData {
  rows: Map<string, ConnectionRow>;
  loaded: boolean;
}

export interface OutboundsData {
  outbounds: GroupItem[];
  loaded: boolean;
}

export interface TailscalePeer {
  stableID: string;
  hostName: string;
  dnsName: string;
  os: string;
  tailscaleIPs: string[];
  online: boolean;
  exitNode: boolean;
  exitNodeOption: boolean;
  active: boolean;
  rxBytes: bigint;
  txBytes: bigint;
  lastSeen: bigint;
  lastHandshake?: number;
  sshHostKeys: string[];
  canReceiveFiles: boolean;
  shareeNode?: boolean;
  expired?: boolean;
  keyExpiry?: bigint;
  route?: string | null;
  directRttMs?: number | null;
}

export interface TailscaleUserGroup {
  userID: string | bigint;
  loginName: string;
  displayName: string;
  profilePicURL: string;
  peers: TailscalePeer[];
}

export interface TailscaleEndpointStatus {
  endpointTag: string;
  backendState: string;
  stateText: string;
  authURL: string;
  networkName: string;
  magicDNSSuffix: string;
  controlURL?: string;
  keyAuth?: boolean;
  unreadFileCount?: number;
  self?: TailscalePeer;
  exitNode?: TailscalePeer;
  userGroups: TailscaleUserGroup[];
  canShareFiles: boolean;
  waitingFileCount: number;
  receivingFileCount: number;
}

export interface TailscaleData {
  endpoints: TailscaleEndpointStatus[];
  loaded: boolean;
}

export interface DeprecatedWarning {
  message: string;
  migrationLink: string;
}

export type CapabilityKey =
  | "clashMode"
  | "ebpf"
  | "tailscale"
  | "taildrop"
  | "tailscaleSSH"
  | "usbip"
  | "openVpnAndOpenConnect"
  | "networkQuality"
  | "stun"
  | "routingTrace"
  | "runtimeLogLevel";

export interface ServerInfo {
  version: string;
  apiVersion: number;
  capabilities?: Partial<Record<CapabilityKey, boolean>>;
}

export interface HonkDatapathAttachment {
  name: string;
  kind: string;
  interface?: string;
  direction?: string;
  cgroup?: string;
  hook?: string;
  state: string;
}

export interface HonkDatapathSummary {
  observedAt: string;
  kind: string;
  state: string;
  visibility: string;
  vpnServerBypass?: {
    enabled: boolean;
    ready: boolean;
    interface: string | null;
  } | null;
  ebpf?: {
    backend: string;
    programs: string;
    hooks: string;
    health: string;
    lastError: string | null;
    checkedAt: string;
    routing: {
      state: string;
      generationId: string | null;
      epoch: string | null;
    };
    attachments?: HonkDatapathAttachment[];
    maps?: {
      state: string;
      connState?: {
        occupancy: number | null;
        capacity: number;
        occupancyKnown: boolean;
      } | null;
    };
  } | null;
  errors: Array<{ code: string; message: string }>;
}

export interface HonkSocketOwnershipDiagnostics {
  mode: string;
  active: boolean;
  soMarkConflictMitigated: boolean;
  detail?: string | null;
}

export interface HonkCgroupHookObservation {
  hook: string;
  owner: string;
  flags?: number | null;
  multiAttach: boolean;
  programIds: number[];
  honkAttached: boolean;
  status: string;
  error?: string | null;
}

export interface HonkKernelPlatformDiagnostics {
  os: string;
  arch: string;
  release?: string | null;
  kernelVersion?: string | null;
  kernelFloor: string;
  kernelFloorMet?: boolean | null;
  pageSizeBytes?: number | null;
  btfAvailable: boolean;
  btfSizeBytes?: number | null;
  bpfJitEnable?: number | null;
  bpfStatsEnabled?: boolean | null;
  cgroupV2Path?: string | null;
  daensNetnsId?: number | null;
  daensNetnsCookie?: number | null;
  socketOwnership: HonkSocketOwnershipDiagnostics;
  cgroupHooks: HonkCgroupHookObservation[];
}

export interface HonkDatapathDiagnostics {
  schemaVersion?: number;
  observedAt: string;
  instanceId: string;
  detail: "summary" | "deep";
  kind: string;
  state: string;
  routingGenerationId: string | null;
  admissionEnabled: boolean | null;
  admissionPressure: boolean | null;
  retireActive: boolean | null;
  flags: {
    vpnGate: boolean;
    vpnReady: boolean;
    vpnInterface: string | null;
    rawFlags: number | null;
  };
  tc?: {
    health: string;
    attachMode: string | null;
    attachedCount: number;
    expectedCount: number;
    attachments: HonkDatapathAttachment[];
  };
  policy?: {
    routingState: string;
    generationId: string | null;
    listenersPublished: boolean | null;
    pnameSupport: string;
  };
  platform?: HonkKernelPlatformDiagnostics;
  udpTrace?: {
    enabled: boolean;
    backend: string;
    candidateAttached: boolean;
    ipv4Attached: boolean;
    ipv6Attached: boolean;
    registeredSockets: number;
    fallbackReason?: string | null;
    error?: string | null;
  };
  janitor?: {
    sweepsTotal: number;
    lastSweepAt: string | null;
    lastDurationMs: number;
    connStateScanned: number;
    connStateDeleted: number;
    redirectScanned: number;
    redirectDeleted: number;
    handoffScanned: number;
    handoffDeleted: number;
    pressureActive: boolean;
    admissionPressure: boolean;
    pressureTransitions: number;
    cadenceMode: string;
  };
  mapHealth?: {
    total: number;
    observable: number;
    configured: number;
    notApplicable: number;
    unavailable: number;
    high: number;
  };
  backendSelections?: Array<{
    subsystem: string;
    configured: string;
    probed?: string;
    verified?: boolean;
    selected: string;
    stage?: string;
    active: boolean;
    fallbackReason?: string | null;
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
    observedAt: string;
    values: Record<string, string> | null;
    error: string | null;
  };
  maps: Array<{
    name: string;
    id: number | null;
    mapType: string;
    category?: string;
    purpose?: string;
    lifecycle?: string;
    evictionMode?: string;
    observable?: boolean;
    admissionCritical?: boolean;
    warningPercent?: number | null;
    criticalPercent?: number | null;
    keySize?: number | null;
    valueSize?: number | null;
    mapFlags?: number | null;
    entries: number | null;
    maxEntries: number;
    occupancyMode: string;
    pressure: string;
    observationFallback?: string | null;
    error: string | null;
  }>;
  programs: Array<{
    id: number;
    name: string;
    programType: string | null;
    mapCount: number | null;
    mapIds: number[];
  }> | null;
  errors: Array<{ code: string; message: string }>;
  datapath?: HonkDatapathSummary | null;
}

export interface RoutingTraceInput {
  network: "tcp" | "udp";
  domain?: string;
  dstIp?: string;
  dstPort: number;
  srcIp?: string;
  srcPort?: number;
  pname?: string;
}

export interface RoutingTraceEvaluation {
  outcome: string;
  outbound: string;
  ruleId: string | null;
  expression: string | null;
  matched: boolean;
  missingInputs: string[];
  rules: Array<{
    index: number;
    kind: string;
    matched: boolean;
    outcome: string;
    outbound: string | null;
    expression: string;
  }>;
}

export interface RoutingTraceResponse {
  mode: string;
  instanceId: string;
  generationId: string;
  observedAt: string;
  evaluations: RoutingTraceEvaluation[];
}

export interface DashboardApi {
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

  retryNow(): void;
  reconnectNow(): void;
  urlTest(outboundTag: string, groupId?: string, memberId?: string): Promise<void>;
  selectOutbound(
    groupTag: string,
    outboundTag: string,
    groupId?: string,
    memberId?: string,
  ): Promise<void>;
  clearGroupOverride?(groupTag: string, groupId?: string): Promise<void>;
  setGroupExpand(groupTag: string, isExpand: boolean): Promise<void>;
  setClashMode(mode: string): Promise<void>;
  setLogLevel?(level: LogLevel): Promise<void>;
  closeConnection(id: string): Promise<void>;
  closeAllConnections(): Promise<void>;
  clearLogs(): Promise<void>;
  serverInfo(): Promise<ServerInfo>;
  getStartedAt(): Promise<number>;
  getDeprecatedWarnings(): Promise<DeprecatedWarning[]>;
  setTailscaleExitNode(endpointTag: string, stableID: string): Promise<void>;
  tailscaleLogout(endpointTag: string): Promise<void>;
  tailscaleReauth?(endpointTag: string): Promise<void>;
  traceRouting?(input: RoutingTraceInput): Promise<RoutingTraceResponse>;
}
