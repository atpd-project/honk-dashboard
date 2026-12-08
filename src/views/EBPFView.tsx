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
    case "normal":
      return "good";
    case "recovering":
    case "disabled":
    case "detached":
    case "warning":
      return "medium";
    case "degraded":
    case "error":
      return "bad";
    default:
      return "neutral";
  }
}

function badgeToneForState(state: string): "good" | "medium" | "danger" | "neutral" {
  const tone = datapathTone(state);
  if (tone === "bad") return "danger";
  return tone;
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
  const attachments = data.datapath?.ebpf?.attachments ?? [];
  const counterEntries = Object.entries(data.counters.values ?? {});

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
            {data.datapath?.ebpf && (
              <DataLine
                label="Hooks / Programs"
                value={`${data.datapath.ebpf.hooks} · ${data.datapath.ebpf.programs}`}
                mono
              />
            )}
          </div>
        </div>
      </Card>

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
                    <Badge tone={badgeToneForState(map.pressure)}>{map.pressure}</Badge>
                  </div>
                  <DataLine label="Type" value={map.mapType} mono />
                  <DataLine label="Occupancy mode" value={map.occupancyMode} mono />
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
        <Card icon="speed" title={t("Kernel Counters")}>
          {!data.counters.available ? (
            <div className={styles.quiet}>{data.counters.error ?? t("Counters unavailable")}</div>
          ) : counterEntries.length === 0 ? (
            <div className={styles.quiet}>{t("No counters")}</div>
          ) : (
            <div>
              {counterEntries.map(([key, raw]) => {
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
