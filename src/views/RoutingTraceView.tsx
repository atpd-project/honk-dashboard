import { useState } from "react";

import type { RoutingTraceResponse } from "../api/types";
import { useApi } from "../app/context";
import { showError } from "../app/errorStore";
import { useI18n } from "../app/i18n";
import { AdaptiveSegmented, Badge, Button, Card, DataLine, Field, Spinner } from "../components/ui";
import { ToolsPageHeader } from "./ToolsView";

export function RoutingTraceView() {
  const api = useApi();
  const { t } = useI18n();
  const [network, setNetwork] = useState<"tcp" | "udp">("tcp");
  const [domain, setDomain] = useState("api.github.com");
  const [dstIp, setDstIp] = useState("");
  const [dstPort, setDstPort] = useState("443");
  const [srcIp, setSrcIp] = useState("");
  const [pname, setPname] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RoutingTraceResponse | null>(null);

  const run = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!api.traceRouting || running) {
      return;
    }
    const portNum = Number.parseInt(dstPort, 10);
    if (!Number.isFinite(portNum) || portNum <= 0 || portNum > 65535) {
      showError("Invalid destination port (1-65535)");
      return;
    }
    if (domain.trim() === "" && dstIp.trim() === "") {
      showError("Provide a domain or destination IP");
      return;
    }
    setRunning(true);
    try {
      const response = await api.traceRouting({
        network,
        domain: domain.trim() || undefined,
        dstIp: dstIp.trim() || undefined,
        dstPort: portNum,
        srcIp: srcIp.trim() || undefined,
        pname: pname.trim() || undefined,
      });
      setResult(response);
    } catch (error) {
      showError(error);
    } finally {
      setRunning(false);
    }
  };

  const primary = result?.evaluations[0] ?? null;

  return (
    <div className="page">
      <ToolsPageHeader title={t("Routing Trace")} />
      <div className="settings-stack">
        <Card title={t("Trace Input")} wide>
          <form onSubmit={run} style={{ display: "grid", gap: 12 }}>
            <Field label={t("Network")}>
              <AdaptiveSegmented
                options={[
                  { value: "tcp", label: "TCP" },
                  { value: "udp", label: "UDP" },
                ]}
                value={network}
                onChange={(val) => setNetwork(val === "udp" ? "udp" : "tcp")}
              />
            </Field>
            <Field label={t("Domain")}>
              <input
                className="input"
                value={domain}
                placeholder="api.github.com"
                onChange={(e) => setDomain(e.target.value)}
              />
            </Field>
            <Field label={t("Destination IP")}>
              <input
                className="input"
                value={dstIp}
                placeholder={t("Optional")}
                onChange={(e) => setDstIp(e.target.value)}
              />
            </Field>
            <Field label={t("Destination Port")}>
              <input
                className="input"
                value={dstPort}
                placeholder="443"
                onChange={(e) => setDstPort(e.target.value)}
              />
            </Field>
            <Field label={t("Source IP")}>
              <input
                className="input"
                value={srcIp}
                placeholder={t("Optional")}
                onChange={(e) => setSrcIp(e.target.value)}
              />
            </Field>
            <Field label={t("Process")}>
              <input
                className="input"
                value={pname}
                placeholder={t("Optional")}
                onChange={(e) => setPname(e.target.value)}
              />
            </Field>
            <div className="row-actions">
              <Button variant="primary" type="submit" disabled={running || !api.traceRouting}>
                {running ? <Spinner /> : t("Run Trace")}
              </Button>
            </div>
          </form>
        </Card>

        {primary && (
          <Card
            title={t("Result")}
            actions={<Badge tone={primary.matched ? "good" : "neutral"}>{primary.outcome}</Badge>}
            wide
          >
            <DataLine label={t("Outbound")} value={primary.outbound} mono />
            {primary.ruleId && <DataLine label="Rule ID" value={primary.ruleId} mono />}
            {primary.expression && (
              <DataLine label={t("Match rule")} value={primary.expression} mono />
            )}
            <DataLine label="Generation" value={result!.generationId} mono />
            {primary.missingInputs.length > 0 && (
              <DataLine label="Missing inputs" value={primary.missingInputs.join(", ")} mono />
            )}
          </Card>
        )}
      </div>
    </div>
  );
}
