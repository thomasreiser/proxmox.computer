"use client";

import { useContext, useState } from "react";
import { nodeFqdn } from "./answer-file";
import { bootDiskFor } from "./boot-disk";
import {
  DISCOVER_COMMAND,
  diskSizeGb,
  discoveryHints,
  nicSpeedFromMbps,
  parseDiscovery,
  reportFor,
  validateDiscovery,
  withNodeReport,
  type DiscoveredNic,
  type DiscoveryReport,
} from "./discover";
import { RevealErrorsContext } from "./form-fields";
import type { Hint } from "./hints";
import { Command, GuideStep } from "./install-guide";
import { webUiUrl } from "./install";
import { nicSpeedLabel, type DiscoverPlan, type NodeInfo, type PersistedState } from "./wizard-state";

/**
 * Step 9: run one read-only command on each installed node, paste what it
 * prints. Everything read out of a report lives in discover.ts.
 */
export function DiscoverPanel({
  state,
  onDiscoverChange,
}: {
  state: PersistedState;
  onDiscoverChange: (update: (plan: DiscoverPlan) => DiscoverPlan) => void;
}) {
  return (
    <ol className="flex flex-col" style={{ gap: "var(--space-4)", listStyle: "none", margin: 0, padding: 0 }} aria-label="discover, step by step">
      <GuideStep n={1} title="run this on each node">
        <p className="body-sm text-ink-muted">
          Log in to each installed node as <span className="code">root</span> — over
          ssh, or in its web ui under the node&apos;s <strong>Shell</strong> — and run:
        </p>
        <Command text={DISCOVER_COMMAND} />
        <p className="body-sm text-ink-muted">
          It only reads: the nics, their macs, speeds and link from{" "}
          <span className="code">ip</span> and <span className="code">/sys/class/net</span>; the
          disks, their serials and <span className="code">/dev/disk/by-id</span> names from{" "}
          <span className="code">lsblk</span>; and the node&apos;s hostname and proxmox version.
          It prints one line of json. Nothing leaves the node but what you copy.
        </p>
        <ul className="flex flex-col border border-border" aria-label="where to log in" style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {state.nodes.map((node, i) => {
            const url = webUiUrl(node);
            const ip = node.network.cidr.split("/")[0].trim();
            return (
              <li key={i} className={`flex flex-col px-3 py-2${i > 0 ? " border-t border-border" : ""}`}>
                <span className="body-sm code">
                  {ip ? `ssh root@${ip}` : "no address set in step 3"}
                  {url && <span className="text-ink-muted"> · {url}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      </GuideStep>

      <GuideStep n={2} title="paste what it printed">
        <p className="body-sm text-ink-muted">
          Each node&apos;s output goes under that node. It&apos;s read here, in this browser, and
          saved encrypted with the rest of the setup — it never leaves this page.
        </p>
        <div className="pc-stepflow__fields">
          {state.nodes.map((node, i) => (
            <NodeReport
              key={i}
              id={`report-${i}`}
              node={node}
              fqdn={nodeFqdn(node, state.hostnameSuffix)}
              hostnameSuffix={state.hostnameSuffix}
              bootDisk={bootDiskFor(state, i)}
              value={reportFor(state.discover, i)}
              onChange={(value) => onDiscoverChange((plan) => withNodeReport(plan, i, value))}
            />
          ))}
        </div>
      </GuideStep>
    </ol>
  );
}

function NodeReport({
  id,
  node,
  fqdn,
  hostnameSuffix,
  bootDisk,
  value,
  onChange,
}: {
  id: string;
  node: NodeInfo;
  fqdn: string;
  hostnameSuffix: string;
  bootDisk: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [touched, setTouched] = useState(false);
  const reveal = useContext(RevealErrorsContext);
  const error = validateDiscovery(value, node, hostnameSuffix);
  // a report is pasted whole, never typed, so a bad one is flagged at once
  const showError = (touched || reveal || value.trim() !== "") && error;
  const report = error ? null : parseDiscovery(value).report;
  return (
    <div className={`pc-field ${showError ? "pc-field--error" : ""}`}>
      <label className="label pc-field__label" htmlFor={id}>
        report — {fqdn}
      </label>
      <div className="pc-field__control">
        <textarea
          id={id}
          className="pc-field__input pc-field__textarea code"
          rows={report ? 2 : 4}
          spellCheck={false}
          placeholder={'{"discover":1,"hostname":…}'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => setTouched(true)}
        />
      </div>
      <span className="body-sm pc-field__hint">{showError ? error : "the command's whole output, from { to }"}</span>
      {report && <ReportSummary fqdn={fqdn} report={report} bootDisk={bootDisk} hints={discoveryHints(node, report, bootDisk)} />}
    </div>
  );
}

function speedText(nic: DiscoveredNic): string {
  if (nic.speedMbps === null) return "—";
  const speed = nicSpeedFromMbps(nic.speedMbps);
  return speed === "other" ? `${nic.speedMbps} mb/s` : nicSpeedLabel(speed);
}

function ReportSummary({ fqdn, report, bootDisk, hints }: { fqdn: string; report: DiscoveryReport; bootDisk: string; hints: Hint[] }) {
  return (
    <div className="flex flex-col" style={{ gap: "var(--space-3)", marginTop: "var(--space-3)" }}>
      <p className="body-sm text-ink-muted">
        {report.pveVersion || "no proxmox version"} · {report.nics.length === 1 ? "1 nic" : `${report.nics.length} nics`} ·{" "}
        {report.disks.length === 1 ? "1 disk" : `${report.disks.length} disks`}
      </p>
      <div className="pc-table-wrap">
        <table className="pc-table" aria-label={`nics of ${fqdn}`}>
          <thead>
            <tr>
              <th>nic</th>
              <th>mac</th>
              <th>speed</th>
              <th>link</th>
            </tr>
          </thead>
          <tbody>
            {report.nics.map((nic) => (
              <tr key={nic.name}>
                <td className="code">{nic.name}</td>
                <td className="code">{nic.mac}</td>
                <td>{speedText(nic)}</td>
                <td>{nic.link ? "up" : "no link"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pc-table-wrap">
        <table className="pc-table" aria-label={`disks of ${fqdn}`}>
          <thead>
            <tr>
              <th>disk</th>
              <th>size</th>
              <th>type</th>
              <th>model</th>
              <th>serial</th>
              <th>by-id</th>
            </tr>
          </thead>
          <tbody>
            {report.disks.map((disk) => (
              <tr key={disk.name}>
                <td className="code">
                  {disk.name}
                  {disk.name === bootDisk && <span className="text-ink-muted"> (boot)</span>}
                </td>
                <td>{diskSizeGb(disk.sizeBytes)} gb</td>
                <td>{disk.type}</td>
                <td>{disk.model || "—"}</td>
                <td className="code">{disk.serial || "—"}</td>
                <td className="code">{disk.byId ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {hints.map((hint, i) => (
        <div key={i} className={`pc-callout pc-callout--${hint.tone}`}>
          <span className="code pc-callout__glyph">{hint.glyph}</span>
          <div className="pc-callout__body">
            <p className="body-sm pc-callout__text">{hint.text}</p>
          </div>
        </div>
      ))}
    </div>
  );
}
