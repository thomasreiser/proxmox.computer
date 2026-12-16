// Step 9: the machines say what they actually are. Once a node is
// installed, one read-only command on it prints a line of json — its nics
// with their macs, speeds and link, its disks with their serials and
// /dev/disk/by-id names — and the visitor pastes that back here. Nothing
// phones home: the paste is parsed in the browser and saved with the rest
// of the setup, encrypted.
//
// This is identity, not intent. The wizard still never asks anyone to type
// a mac or a device path; the machine reports them, and binding them to
// the roles declared in steps 2–4 is the next phase's job. What this step
// does with a report is read it, check it came from the right node, and
// say where it doesn't fit what steps 2 and 8 declared.

import { nodeFqdn } from "./answer-file";
import type { Hint } from "./hints";
import type { DiscoverPlan, DiskType, NicSpeed, NodeInfo } from "./wizard-state";

export function defaultDiscoverPlan(): DiscoverPlan {
  return { reports: [] };
}

/** the report format the command below prints — a report carrying another is refused */
export const DISCOVER_FORMAT = 1;

/**
 * The command, run as root on an installed node. Every part only reads:
 * `ip -j link` for the nics, macs and link state; /sys/class/net for the
 * speed of each physical nic (one with a device behind it); lsblk for the
 * whole disks and their by-id names; hostname and pveversion to say which
 * node it is. One line of json comes out, and nothing is written.
 */
export const DISCOVER_COMMAND =
  `printf '{"discover":${DISCOVER_FORMAT},"hostname":"%s","pve":"%s","links":%s,"speeds":{%s},"disks":%s}\\n' ` +
  `"$(hostname)" "$(pveversion 2>/dev/null)" "$(ip -j link show)" ` +
  `"$(for d in /sys/class/net/*; do [ -e "$d/device" ] && printf '"%s":%s\\n' "\${d##*/}" "$(cat "$d/speed" 2>/dev/null || echo -1)"; done | paste -sd, -)" ` +
  `"$(lsblk -J -b -d -o NAME,TYPE,SIZE,ROTA,TRAN,MODEL,SERIAL,ID-LINK)"`;

export interface DiscoveredNic {
  // the kernel's name for it, e.g. enp3s0 — reported, never asked for
  name: string;
  // the burned-in mac, lowercase — a bonded nic's own, not the bond's
  mac: string;
  // the negotiated speed, null while there's no link (or the driver won't say)
  speedMbps: number | null;
  // a cable is in and the far end is up
  link: boolean;
}

export interface DiscoveredDisk {
  name: string;
  sizeBytes: number;
  type: DiskType;
  // sata, sas, nvme, usb… — "" when lsblk doesn't know
  transport: string;
  model: string;
  serial: string;
  // the stable path, e.g. /dev/disk/by-id/nvme-Samsung_SSD_980_S5GXNF0R123456 — null when there's none
  byId: string | null;
}

export interface DiscoveryReport {
  hostname: string;
  // pveversion's line, e.g. pve-manager/9.2.1/… — "" off a proxmox node
  pveVersion: string;
  nics: DiscoveredNic[];
  disks: DiscoveredDisk[];
}

export type ParsedDiscovery = { report: DiscoveryReport; error: null } | { report: null; error: string };

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

const NOT_A_REPORT = "not what the discover command prints — run the command above on the node and paste its output";

// sysfs reports -1 (or 2^32 - 1) for a nic without link — no real nic is a terabit
function speedOf(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n > 0 && n < 1_000_000 ? n : null;
}

function nicsOf(links: unknown[], speeds: Loose): DiscoveredNic[] {
  return links.flatMap((link) => {
    if (!isObject(link)) return [];
    const name = text(link.ifname);
    // only nics with a device behind them are in `speeds`: no bridges, bonds, vlans or lo
    if (!name || !(name in speeds)) return [];
    // a bonded nic takes the bond's mac; permaddr keeps its own
    const mac = (text(link.permaddr) || text(link.address)).toLowerCase();
    if (!MAC.test(mac)) return [];
    const flags = Array.isArray(link.flags) ? link.flags : [];
    return [{ name, mac, speedMbps: speedOf(speeds[name]), link: flags.includes("LOWER_UP") }];
  });
}

// lsblk's json is "0"/"1" in older releases and a boolean in newer ones
function rotates(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function disksOf(devices: unknown[]): DiscoveredDisk[] {
  return devices.flatMap((device) => {
    if (!isObject(device) || device.type !== "disk") return [];
    const name = text(device.name);
    // memory-backed block devices aren't disks anyone can bind
    if (!name || /^(zram|ram|loop)\d/.test(name)) return [];
    const sizeBytes = Number(device.size);
    const transport = text(device.tran).toLowerCase();
    const idLink = text(device["id-link"]);
    const type: DiskType = transport === "nvme" || name.startsWith("nvme") ? "nvme" : rotates(device.rota) ? "hdd" : "ssd";
    return [
      {
        name,
        sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
        type,
        transport,
        model: text(device.model),
        serial: text(device.serial),
        byId: idLink ? `/dev/disk/by-id/${idLink}` : null,
      },
    ];
  });
}

/**
 * A pasted report, read. Whatever surrounds the json — a shell prompt, a
 * trailing newline — is ignored; anything that isn't the command's output
 * is refused with a message saying what to do instead.
 */
export function parseDiscovery(pasted: string): ParsedDiscovery {
  const start = pasted.indexOf("{");
  const end = pasted.lastIndexOf("}");
  if (start < 0 || end < start) return { report: null, error: NOT_A_REPORT };
  let value: unknown;
  try {
    value = JSON.parse(pasted.slice(start, end + 1));
  } catch {
    return { report: null, error: "the json is cut off or broken — copy the command's whole output, from { to }" };
  }
  if (!isObject(value) || typeof value.discover !== "number") return { report: null, error: NOT_A_REPORT };
  if (value.discover !== DISCOVER_FORMAT) {
    return { report: null, error: "this came from another version of the command — run the one above and paste its output" };
  }
  const disks = isObject(value.disks) ? value.disks.blockdevices : undefined;
  if (!Array.isArray(value.links) || !isObject(value.speeds) || !Array.isArray(disks) || !text(value.hostname)) {
    return { report: null, error: "part of the report is missing — copy the command's whole output, from { to }" };
  }
  return {
    report: {
      hostname: text(value.hostname).toLowerCase(),
      pveVersion: text(value.pve),
      nics: nicsOf(value.links, value.speeds),
      disks: disksOf(disks),
    },
    error: null,
  };
}

/** node i's report as pasted — "" when there's none yet */
export function reportFor(plan: DiscoverPlan, i: number): string {
  return plan.reports[i] ?? "";
}

/** the plan with node i's report set — the list padded so it lines up with the nodes */
export function withNodeReport(plan: DiscoverPlan, i: number, value: string): DiscoverPlan {
  const length = Math.max(plan.reports.length, i + 1);
  return { reports: Array.from({ length }, (_, j) => (j === i ? value : (plan.reports[j] ?? ""))) };
}

/** the name the node answers to — its host label from step 3, or its name */
function hostLabelOf(node: NodeInfo): string {
  return (node.network.hostLabel || node.name).toLowerCase();
}

/**
 * A pasted report for this node — null when it's valid, or not pasted
 * yet. A report from another node is refused: bound to this one, it would
 * hand this node another machine's macs and disks.
 */
export function validateDiscovery(pasted: string, node: NodeInfo, hostnameSuffix: string): string | null {
  if (!pasted.trim()) return null;
  const { report, error } = parseDiscovery(pasted);
  if (!report) return error;
  const label = hostLabelOf(node);
  if (report.hostname !== label && report.hostname !== nodeFqdn(node, hostnameSuffix).toLowerCase()) {
    return `this report is from ${report.hostname}, not ${label} — paste it under the node it came from`;
  }
  return null;
}

/** a nic's negotiated speed in step 2's terms — "other" for one step 2 has no name for */
export function nicSpeedFromMbps(mbps: number): NicSpeed {
  switch (mbps) {
    case 1000:
      return "1gbe";
    case 2500:
      return "2.5gbe";
    case 10000:
      return "10gbe";
    case 25000:
      return "25gbe";
    default:
      return "other";
  }
}

/** a size in decimal gigabytes — how disks are sold, and how step 2 asks for them */
export function diskSizeGb(sizeBytes: number): number {
  return Math.round(sizeBytes / 1e9);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function warn(text: string): Hint {
  return { tone: "warning", glyph: "!", text };
}

/**
 * Where a valid report doesn't fit what steps 2 and 8 declared for the
 * node. Advice only — the machine is what it is, and the setup may be
 * what needs changing.
 */
export function discoveryHints(node: NodeInfo, report: DiscoveryReport, bootDisk: string): Hint[] {
  const host = hostLabelOf(node);
  const hints: Hint[] = [];

  if (!report.pveVersion.startsWith("pve-manager/")) {
    hints.push(warn(`${host} didn't report a proxmox version — run the command on the installed node, not on the installer or another machine`));
  }

  if (report.nics.length < node.nics.length) {
    hints.push(
      warn(
        `step 2 declares ${plural(node.nics.length, "nic")}, but ${host} reports ${report.nics.length} — a nic without a driver doesn't show up at all, and only nics the machine has can be bound`,
      ),
    );
  }

  const unlinked = report.nics.filter((n) => !n.link);
  if (unlinked.length > 0 && report.nics.length > 0) {
    hints.push({
      tone: "info",
      glyph: "#",
      text: `${unlinked.map((n) => n.name).join(", ")} ${unlinked.length === 1 ? "has" : "have"} no link — plug in every cable you plan to use before binding: a port's link and speed are how two identical ports are told apart`,
    });
  }

  const declared: DiskType[] = [node.bootDiskType, ...node.additionalDisks.map((d) => d.type)];
  for (const type of ["nvme", "ssd", "hdd"] as const) {
    const want = declared.filter((t) => t === type).length;
    const found = report.disks.filter((d) => d.type === type).length;
    if (found < want) {
      hints.push(
        warn(
          `step 2 declares ${plural(want, `${type} disk`)} (boot disk included), but ${host} reports ${found} — a disk behind a raid controller can show up as another type, or not at all`,
        ),
      );
    }
  }

  const noById = report.disks.filter((d) => !d.byId);
  if (noById.length > 0) {
    hints.push(
      warn(
        `${noById.map((d) => d.name).join(", ")} ${noById.length === 1 ? "has" : "have"} no /dev/disk/by-id name, so nothing stable can point at ${noById.length === 1 ? "it" : "them"} — usually a disk without a serial, or one a raid controller hides`,
      ),
    );
  }

  const boot = bootDisk.trim();
  if (boot && !report.disks.some((d) => d.name === boot)) {
    hints.push(warn(`step 8 names ${boot} as the boot disk, but ${host} reports no disk by that name`));
  }

  return hints;
}
