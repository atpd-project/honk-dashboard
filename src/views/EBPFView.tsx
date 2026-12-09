import { useEffect, useRef, useState } from "react";

import { formatDateTime, type DelayTone } from "../api/format";
import { useQuery } from "../api/query";
import type { HonkDatapathDiagnostics } from "../api/types";
import { useApi } from "../app/context";
import { showError } from "../app/errorStore";
import { useI18n } from "../app/i18n";
import { Icon } from "../components/Icon";
import { Badge, Button, Card, DataLine, EmptyState, IconButton, Spinner, StateDot } from "../components/ui";
import styles from "./EBPFView.module.css";
import { ToolsPageHeader } from "./ToolsView";

function datapathTone(state: string): DelayTone {
  switch (state) {
    case "active":
    case "healthy":
    case "attached":
    case "coexisting":
    case "normal":
    case "pass":
      return "good";
    case "recovering":
    case "disabled":
    case "detached":
    case "warning":
    case "unavailable":
    case "absent":
    case "fail":
      return "medium";
    case "degraded":
    case "conflict":
    case "error":
      return "bad";
    case "netd_managed":
    case "skipped_by_policy":
    default:
      return "neutral";
  }
}

function badgeToneForState(state: string): "good" | "medium" | "danger" | "neutral" {
  const tone = datapathTone(state);
  if (tone === "bad") return "danger";
  return tone;
}

function formatBytesCompact(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "unknown";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function formatBpfJit(value: number | null | undefined): string {
  if (value === null || value === undefined) return "unknown";
  switch (value) {
    case 0:
      return "disabled (0)";
    case 1:
      return "enabled (1)";
    case 2:
      return "debug (2)";
    default:
      return String(value);
  }
}

function badgeToneForSelection(sel: NonNullable<HonkDatapathDiagnostics["backendSelections"]>[number]): "good" | "medium" | "danger" | "neutral" {
  if (sel.active) return "good";
  if (sel.error) return "danger";
  if (sel.stage === "skipped_by_policy" || sel.selected === "netd_managed") {
    return "neutral";
  }
  if (sel.probed === "unknown" || sel.stage === "unprobed") {
    return "neutral";
  }
  return "medium";
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

export function EBPFView() {
  const api = useApi();
  const { t, language } = useI18n();
  const [deep, setDeep] = useState(false);
  const diagnosticQuery = deep ? api.ebpfDeepDiagnostics : api.ebpfDiagnostics;
  const diagnostics = useQuery(diagnosticQuery);
  const previousCountersRef = useRef<{
    values: Record<string, bigint>;
    observedAtMs: number;
    instanceId: string;
  } | null>(null);
  const [deltas, setDeltas] = useState<Record<string, { delta: bigint; rate: number | null }>>({});

  useEffect(() => {
    void diagnosticQuery.refresh();
    return () => diagnosticQuery.invalidate();
  }, [diagnosticQuery]);

  const data = diagnostics.data;

  useEffect(() => {
    if (diagnostics.phase !== "loaded" || !data?.counters.values) {
      return;
    }
    const observedAtMs = parseIsoMs(data.counters.observedAt) ?? Date.now();
    const nextValues: Record<string, bigint> = {};
    for (const [key, raw] of Object.entries(data.counters.values)) {
      try {
        nextValues[key] = BigInt(raw);
      } catch {
        nextValues[key] = 0n;
      }
    }
    const prev = previousCountersRef.current;
    const nextDeltas: Record<string, { delta: bigint; rate: number | null }> = {};
    if (prev && prev.instanceId === data.instanceId) {
      const elapsedSec = (observedAtMs - prev.observedAtMs) / 1000;
      for (const [key, val] of Object.entries(nextValues)) {
        const old = prev.values[key];
        if (old !== undefined && val >= old) {
          const delta = val - old;
          nextDeltas[key] = {
            delta,
            rate: elapsedSec > 0 ? Number(delta) / elapsedSec : null,
          };
        }
      }
    }
    previousCountersRef.current = {
      values: nextValues,
      observedAtMs,
      instanceId: data.instanceId,
    };
    setDeltas(nextDeltas);
  }, [diagnostics.phase, data]);

  const exportJson = () => {
    if (!data) return;
    const json = JSON.stringify(data, null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `honk-ebpf-${data.detail}-${Date.now()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const refresh = () => {
    void diagnosticQuery.refresh().catch(showError);
  };

  const observedAtMs = parseIsoMs(data?.observedAt);

  return (
    <div className="page">
      <ToolsPageHeader
        title={t("eBPF Diagnostics")}
        actions={
          <div className={styles.headerActions}>
            <Button onClick={() => setDeep((v) => !v)}>
              {deep ? t("Deep") : t("Summary")}
            </Button>
            {data && (
              <IconButton title={t("Export JSON")} onClick={exportJson}>
                <Icon name="save" />
              </IconButton>
            )}
            <IconButton
              title={t("Refresh")}
              onClick={refresh}
              disabled={diagnostics.phase === "loading"}
            >
              {diagnostics.phase === "loading" ? <Spinner /> : <Icon name="sync" />}
            </IconButton>
          </div>
        }
      />

      {observedAtMs !== null && (
        <div className={styles.observedAt}>
          {t("Observed at")} {formatDateTime(observedAtMs, language)} · {data?.instanceId}
        </div>
      )}

      {diagnostics.phase === "error" && (
        <div className={styles.warning}>{diagnostics.error}</div>
      )}

      {diagnostics.phase === "loading" && data === null && (
        <div className={styles.loading}>
          <Spinner />
        </div>
      )}

      {data !== null && <DiagnosticsBody data={data} deltas={deltas} language={language} />}

      {diagnostics.phase === "loaded" && data === null && (
        <EmptyState icon="developer_board">{t("No eBPF diagnostics")}</EmptyState>
      )}
    </div>
  );
}

function DiagnosticsBody(props: {
  data: HonkDatapathDiagnostics;
  deltas: Record<string, { delta: bigint; rate: number | null }>;
  language: string;
}) {
  const { t } = useI18n();
  const { data, deltas, language } = props;
  const attachments =
    data.tc && data.tc.attachments.length > 0
      ? data.tc.attachments
      : (data.datapath?.ebpf?.attachments ?? []);
  const counterEntries = Object.entries(data.counters.values ?? {});
  const activityKeys = new Set([
    "tcp_flows_admitted",
    "udp_flows_admitted",
    "sk_lookup_assigns",
    "fragment_verdict_hits",
    "fragment_verdict_records",
  ]);
  const activityCounters = counterEntries.filter(([key]) => activityKeys.has(key));
  const faultCounters = counterEntries.filter(([key]) => !activityKeys.has(key));

  return (
    <div className={styles.summary}>
      <Card icon="developer_board" title={t("Datapath")} wide>
        <div className={styles.healthCard}>
          <div className={styles.healthHeadline}>
            <StateDot tone={datapathTone(data.state)} />
            <span>{data.state}</span>
            <div className={styles.badges}>
              <Badge tone={badgeToneForState(data.state)}>{data.kind}</Badge>
              <Badge tone="neutral">{data.detail}</Badge>
              {data.schemaVersion !== undefined && (
                <Badge tone="neutral">{`v${data.schemaVersion}`}</Badge>
              )}
              {data.tc?.attachMode && <Badge tone="neutral">{data.tc.attachMode}</Badge>}
              {data.admissionEnabled !== null && (
                <Badge tone={data.admissionEnabled ? "good" : "medium"}>
                  {data.admissionEnabled ? t("Admission enabled") : t("Admission closed")}
                </Badge>
              )}
              {data.admissionPressure === true && (
                <Badge tone="danger">{t("Admission pressure")}</Badge>
              )}
              {data.retireActive === true && <Badge tone="medium">{t("Retire active")}</Badge>}
            </div>
          </div>
          <div className={styles.summaryMetrics}>
            <DataLine
              label={t("Routing generation")}
              value={data.routingGenerationId ?? t("Unknown")}
              mono
            />
            <DataLine
              label="VPN gate"
              value={
                data.flags.vpnGate
                  ? `${data.flags.vpnReady ? "ready" : "pending"}${data.flags.vpnInterface ? ` (${data.flags.vpnInterface})` : ""}`
                  : t("Disabled")
              }
              mono
            />
            {data.flags.rawFlags !== null && (
              <DataLine
                label="Datapath flags"
                value={`0x${data.flags.rawFlags.toString(16).padStart(8, "0")}`}
                mono
              />
            )}
            {(data.tc || data.datapath?.ebpf) && (
              <DataLine
                label="Hooks / Programs"
                value={
                  data.tc
                    ? `${data.tc.health} (${data.tc.attachedCount}/${data.tc.expectedCount})${data.datapath?.ebpf ? ` · ${data.datapath.ebpf.programs}` : ""}`
                    : `${data.datapath?.ebpf?.hooks} · ${data.datapath?.ebpf?.programs}`
                }
                mono
              />
            )}
          </div>
        </div>
      </Card>

      {data.platform && (
        <Card icon="memory" title={t("Kernel & Platform")} wide>
          <div className={styles.healthCard}>
            <div className={styles.badges}>
              <Badge tone="neutral">{`${data.platform.os} · ${data.platform.arch}`}</Badge>
              {data.platform.kernelVersion && (
                <Badge
                  tone={
                    data.platform.kernelFloorMet === true
                      ? "good"
                      : data.platform.kernelFloorMet === false
                        ? "danger"
                        : "neutral"
                  }
                >
                  {`${data.platform.kernelVersion} (floor >= ${data.platform.kernelFloor})`}
                </Badge>
              )}
              {data.platform.pageSizeBytes !== null && data.platform.pageSizeBytes !== undefined && (
                <Badge tone="neutral">{`page ${formatBytesCompact(data.platform.pageSizeBytes)}`}</Badge>
              )}
              <Badge tone={data.platform.btfAvailable ? "good" : "danger"}>
                {data.platform.btfAvailable
                  ? `BTF (${formatBytesCompact(data.platform.btfSizeBytes)})`
                  : "BTF missing"}
              </Badge>
              <Badge tone={data.platform.socketOwnership.active ? "good" : "medium"}>
                {`ownership: ${data.platform.socketOwnership.mode}`}
              </Badge>
              {data.platform.socketOwnership.soMarkConflictMitigated && (
                <Badge tone="good">fwmark isolated</Badge>
              )}
            </div>
            <div className={styles.summaryMetrics}>
              {data.platform.release && (
                <DataLine label={t("Kernel release")} value={data.platform.release} mono />
              )}
              <DataLine
                label={t("Socket ownership")}
                value={`${data.platform.socketOwnership.mode}${data.platform.socketOwnership.detail ? ` · ${data.platform.socketOwnership.detail}` : ""}`}
                mono
              />
              <DataLine
                label="BPF JIT / stats"
                value={`${formatBpfJit(data.platform.bpfJitEnable)} · ${data.platform.bpfStatsEnabled === true ? "stats on" : data.platform.bpfStatsEnabled === false ? "stats off" : "stats unknown"}`}
                mono
              />
              <DataLine
                label="cgroup v2"
                value={data.platform.cgroupV2Path ?? t("Unknown")}
                mono
              />
              {(data.platform.daensNetnsId !== null && data.platform.daensNetnsId !== undefined) && (
                <DataLine
                  label="daens netns"
                  value={`id ${data.platform.daensNetnsId}${data.platform.daensNetnsCookie !== null && data.platform.daensNetnsCookie !== undefined ? ` · cookie 0x${data.platform.daensNetnsCookie.toString(16)}` : ""}`}
                  mono
                />
              )}
            </div>
            {data.platform.cgroupHooks.length > 0 && (
              <div className={styles.itemList}>
                {data.platform.cgroupHooks.map((hook) => (
                  <div key={hook.hook} className={styles.item}>
                    <div className={styles.itemTitle}>
                      <span>{hook.hook}</span>
                      <div className={styles.badges}>
                        <Badge tone="neutral">{hook.owner}</Badge>
                        <Badge tone={badgeToneForState(hook.status)}>{hook.status}</Badge>
                      </div>
                    </div>
                    <DataLine
                      label="Flags / Progs"
                      value={`${hook.flags !== null && hook.flags !== undefined ? `0x${hook.flags.toString(16)}` : "-"}${hook.multiAttach ? " (ALLOW_MULTI)" : hook.flags !== null && hook.flags !== undefined ? " (SINGLE)" : ""} · ${hook.programIds.length > 0 ? `[${hook.programIds.join(", ")}]` : "[]"}`}
                      mono
                    />
                    {hook.error && <div className={styles.warningInline}>{hook.error}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>
      )}

      {data.backendSelections && data.backendSelections.length > 0 && (
        <Card icon="tune" title={t("Backend Selections")} wide>
          <div className={styles.itemList}>
            {data.backendSelections.map((sel) => (
              <div key={sel.subsystem} className={styles.item}>
                <div className={styles.itemTitle}>
                  <span>{sel.subsystem}</span>
                  <div className={styles.badges}>
                    {sel.verified && <Badge tone="good">verified</Badge>}
                    <Badge tone={badgeToneForSelection(sel)}>{sel.selected}</Badge>
                  </div>
                </div>
                <DataLine label="Configured" value={sel.configured} mono />
                {sel.probed !== undefined && (
                  <DataLine
                    label="Probed / Stage"
                    value={`${sel.probed}${sel.stage ? ` · ${sel.stage}` : ""}`}
                    mono
                  />
                )}
                <DataLine label="Active" value={sel.active ? "yes" : "no"} mono />
                {sel.fallbackReason && (
                  <div className={styles.quiet}>{sel.fallbackReason}</div>
                )}
                {sel.error && <div className={styles.warningInline}>{sel.error}</div>}
              </div>
            ))}
          </div>
        </Card>
      )}

      {(data.udpTrace || data.janitor || data.policy) && (
        <div className={styles.cardGrid}>
          {data.udpTrace && (
            <Card icon="hub" title={t("UDP Receive Trace")}>
              <div>
                <DataLine
                  label="Backend"
                  value={data.udpTrace.backend}
                  mono
                />
                <DataLine
                  label="Enabled"
                  value={data.udpTrace.enabled ? "yes" : "no"}
                  mono
                />
                <DataLine
                  label="Probes"
                  value={`cand:${data.udpTrace.candidateAttached ? "ok" : "no"} v4:${data.udpTrace.ipv4Attached ? "ok" : "no"} v6:${data.udpTrace.ipv6Attached ? "ok" : "no"}`}
                  mono
                />
                <DataLine
                  label="Registered sockets"
                  value={data.udpTrace.registeredSockets}
                  mono
                />
                {data.udpTrace.fallbackReason && (
                  <div className={styles.quiet} style={{ marginTop: 6 }}>
                    {data.udpTrace.fallbackReason}
                  </div>
                )}
                {data.udpTrace.error && (
                  <div className={styles.warningInline}>{data.udpTrace.error}</div>
                )}
              </div>
            </Card>
          )}

          {data.janitor && (
            <Card icon="sync" title={t("Janitor & Reclaim")}>
              <div>
                <DataLine label="Cadence" value={data.janitor.cadenceMode} mono />
                <DataLine
                  label="Sweeps / Last"
                  value={`${data.janitor.sweepsTotal.toLocaleString(language)} (${data.janitor.lastDurationMs} ms)`}
                  mono
                />
                <DataLine
                  label="Last sweep"
                  value={(() => {
                    const ms = parseIsoMs(data.janitor.lastSweepAt);
                    return ms !== null ? formatDateTime(ms, language) : "never";
                  })()}
                  mono
                />
                <DataLine
                  label="Conn scanned / deleted"
                  value={`${data.janitor.connStateScanned.toLocaleString(language)} / ${data.janitor.connStateDeleted.toLocaleString(language)}`}
                  mono
                />
                <DataLine
                  label="Aux deleted (redir / handoff)"
                  value={`${data.janitor.redirectDeleted.toLocaleString(language)} / ${data.janitor.handoffDeleted.toLocaleString(language)}`}
                  mono
                />
                <DataLine
                  label="Pressure transitions"
                  value={`${data.janitor.pressureActive ? "active" : "normal"} (${data.janitor.pressureTransitions})`}
                  mono
                />
              </div>
            </Card>
          )}

          {data.policy && (
            <Card icon="dns" title={t("Policy & Dispatch")}>
              <div>
                <DataLine label="Routing" value={data.policy.routingState} mono />
                <DataLine
                  label="Listeners"
                  value={
                    data.policy.listenersPublished === null
                      ? "unknown"
                      : data.policy.listenersPublished
                        ? "published"
                        : "pending"
                  }
                  mono
                />
                <DataLine label="pname() support" value={data.policy.pnameSupport} mono />
                {data.tc && (
                  <DataLine
                    label="TC hooks"
                    value={`${data.tc.health} (${data.tc.attachedCount}/${data.tc.expectedCount})`}
                    mono
                  />
                )}
              </div>
            </Card>
          )}
        </div>
      )}

      {data.degradations.length > 0 && (
        <Card icon="warning_amber" title={t("Degradations")} wide>
          <div className={styles.timeline}>
            {data.degradations.map((deg, idx) => (
              <div key={`${deg.component}-${deg.code}-${idx}`} className={styles.runtimeNotice}>
                <div className={styles.noticeHeadline}>
                  <Badge tone="medium">{deg.component}</Badge>
                  <span style={{ fontWeight: 600 }}>{deg.code}</span>
                </div>
                <div className={styles.noticeError}>
                  {deg.message} ({deg.reason})
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {data.errors.length > 0 && (
        <div className={styles.warning}>
          {data.errors.map((err) => `${err.code}: ${err.message}`).join(" · ")}
        </div>
      )}

      <Card icon="memory" title={t("BPF Maps")} wide>
        {data.mapHealth && (
          <div className={styles.badges} style={{ marginBottom: 10 }}>
            <Badge tone="neutral">{`total ${data.mapHealth.total}`}</Badge>
            <Badge tone="good">{`observable ${data.mapHealth.observable}`}</Badge>
            <Badge tone="neutral">{`configured ${data.mapHealth.configured}`}</Badge>
            <Badge tone="neutral">{`n/a ${data.mapHealth.notApplicable}`}</Badge>
            {data.mapHealth.unavailable > 0 && (
              <Badge tone="medium">{`unavailable ${data.mapHealth.unavailable}`}</Badge>
            )}
            {data.mapHealth.high > 0 && (
              <Badge tone="danger">{`high ${data.mapHealth.high}`}</Badge>
            )}
          </div>
        )}
        {data.maps.length === 0 ? (
          <div className={styles.quiet}>{t("No maps reported")}</div>
        ) : (
          <div className={styles.itemList}>
            {data.maps.map((map) => {
              const pct =
                map.entries !== null && map.maxEntries > 0
                  ? Math.min(100, Math.round((map.entries / map.maxEntries) * 1000) / 10)
                  : null;
              return (
                <div key={map.name} className={styles.item}>
                  <div className={styles.itemTitle}>
                    <span>{map.name}</span>
                    <div className={styles.badges}>
                      {map.category && <Badge tone="neutral">{map.category}</Badge>}
                      {map.observable === false && <Badge tone="neutral">non-observable</Badge>}
                      {map.admissionCritical && <Badge tone="medium">critical</Badge>}
                      <Badge tone={badgeToneForState(map.pressure)}>{map.pressure}</Badge>
                    </div>
                  </div>
                  {map.purpose && <div className={styles.quiet}>{map.purpose}</div>}
                  <DataLine
                    label="Type"
                    value={`${map.mapType}${map.lifecycle ? ` · ${map.lifecycle}` : ""}${map.evictionMode ? ` · ${map.evictionMode}` : ""}`}
                    mono
                  />
                  <DataLine
                    label="Occupancy mode"
                    value={`${map.occupancyMode}${map.observationFallback ? ` (${map.observationFallback})` : ""}`}
                    mono
                  />
                  {(map.keySize !== null && map.keySize !== undefined) && (
                    <DataLine
                      label="ABI"
                      value={`key ${map.keySize}B · val ${map.valueSize ?? "-"}B${map.mapFlags !== null && map.mapFlags !== undefined ? ` · flags 0x${map.mapFlags.toString(16)}` : ""}`}
                      mono
                    />
                  )}
                  {(map.warningPercent !== null && map.warningPercent !== undefined) && (
                    <DataLine
                      label="Thresholds"
                      value={`warn ${map.warningPercent}% · crit ${map.criticalPercent ?? "-"}%`}
                      mono
                    />
                  )}
                  {map.error && <div className={styles.warningInline}>{map.error}</div>}
                  <div className={styles.occupancy}>
                    {pct !== null && (
                      <div className={styles.occupancyBar} style={{ width: `${Math.max(pct, 2)}%` }} />
                    )}
                    <span>
                      {map.entries !== null
                        ? `${map.entries.toLocaleString(language)} / ${map.maxEntries.toLocaleString(language)}${pct !== null ? ` (${pct}%)` : ""}`
                        : `max ${map.maxEntries.toLocaleString(language)}`}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <div className={styles.cardGrid}>
        <Card icon="speed" title={t("Kernel Activity")}>
          {!data.counters.available ? (
            <div className={styles.quiet}>{data.counters.error ?? t("Counters unavailable")}</div>
          ) : activityCounters.length === 0 ? (
            <div className={styles.quiet}>{t("No activity counters")}</div>
          ) : (
            <div>
              {activityCounters.map(([key, raw]) => {
                const info = deltas[key];
                const formatted = /^\d+$/.test(raw) ? BigInt(raw).toLocaleString(language) : raw;
                return (
                  <DataLine
                    key={key}
                    label={key}
                    value={
                      <span className={styles.counterValue}>
                        <span>{formatted}</span>
                        {info && info.delta > 0n && info.rate !== null && (
                          <span style={{ color: "var(--accent)", fontSize: "var(--text-xs)" }}>
                            +{info.rate.toLocaleString(language, { maximumFractionDigits: 1 })}/s
                          </span>
                        )}
                      </span>
                    }
                    mono
                  />
                );
              })}
            </div>
          )}
        </Card>

        <Card icon="warning_amber" title={t("Failures & Pressure")}>
          {!data.counters.available ? (
            <div className={styles.quiet}>{data.counters.error ?? t("Counters unavailable")}</div>
          ) : faultCounters.length === 0 ? (
            <div className={styles.quiet}>{t("No counters")}</div>
          ) : (
            <div>
              {faultCounters.map(([key, raw]) => {
                const info = deltas[key];
                const num = /^\d+$/.test(raw) ? BigInt(raw) : 0n;
                const formatted = /^\d+$/.test(raw) ? num.toLocaleString(language) : raw;
                return (
                  <DataLine
                    key={key}
                    label={key}
                    value={
                      <span className={styles.counterValue}>
                        <span style={num > 0n ? { color: "var(--danger, #e5534b)" } : undefined}>
                          {formatted}
                        </span>
                        {info && info.delta > 0n && info.rate !== null && (
                          <span style={{ color: "var(--danger, #e5534b)", fontSize: "var(--text-xs)" }}>
                            +{info.rate.toLocaleString(language, { maximumFractionDigits: 1 })}/s
                          </span>
                        )}
                      </span>
                    }
                    mono
                  />
                );
              })}
            </div>
          )}
        </Card>

        <Card icon="cable" title={`${t("Attachments")} (${attachments.length})`}>
          {attachments.length === 0 ? (
            <div className={styles.quiet}>{t("No attachments")}</div>
          ) : (
            <div className={styles.itemList}>
              {attachments.map((att, idx) => (
                <div key={`${att.name}-${idx}`} className={styles.item}>
                  <div className={styles.itemTitle}>
                    <span>{att.name}</span>
                    <Badge tone={badgeToneForState(att.state)}>{att.state}</Badge>
                  </div>
                  <DataLine label="Kind" value={att.kind} mono />
                  {att.interface && (
                    <DataLine
                      label="Target"
                      value={`${att.interface}${att.direction ? ` (${att.direction})` : ""}`}
                      mono
                    />
                  )}
                  {att.cgroup && <DataLine label="Cgroup" value={att.cgroup} mono />}
                  {att.hook && <DataLine label="Hook" value={att.hook} mono />}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {data.programs && (
        <Card icon="terminal" title={`${t("Programs")} (${data.programs.length})`} wide>
          {data.programs.length === 0 ? (
            <div className={styles.quiet}>{t("No loaded programs")}</div>
          ) : (
            <div className={styles.itemList}>
              {data.programs.map((prog) => (
                <div key={`${prog.id}-${prog.name}`} className={styles.item}>
                  <div className={styles.itemTitle}>
                    <span>{prog.name}</span>
                    <Badge tone="neutral">#{prog.id}</Badge>
                  </div>
                  {prog.programType && <DataLine label="Type" value={prog.programType} mono />}
                  {prog.mapCount !== null && <DataLine label="Maps" value={prog.mapCount} mono />}
                </div>
              ))}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
