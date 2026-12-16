import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DISCOVER_COMMAND,
  defaultDiscoverPlan,
  diskSizeGb,
  discoveryHints,
  nicSpeedFromMbps,
  parseDiscovery,
  reportFor,
  validateDiscovery,
  withNodeReport,
  type DiscoveryReport,
} from "./discover";
import { cluster, discoveryOutput, disks, lsblkDisk, network, nics, node } from "./test-fixtures";

/** a pasted report that has to parse — the test fails here otherwise */
function report(pasted: string): DiscoveryReport {
  const { report, error } = parseDiscovery(pasted);
  if (!report) throw new Error(`expected a report, got: ${error}`);
  return report;
}

describe("the discover command", () => {
  // the command, run for real in bash: the tools it reads from stubbed as
  // functions, /sys/class/net pointed at a directory laid out like one
  function run(sys: string): string {
    const stubs = [
      "hostname() { echo pve01; }",
      'pveversion() { echo "pve-manager/9.2.1/1b2e3d4c (running kernel: 6.14.8-2-pve)"; }',
      `ip() { echo '[{"ifname":"lo","flags":["LOOPBACK","UP","LOWER_UP"],"address":"00:00:00:00:00:00"},{"ifname":"enp1s0","flags":["UP","LOWER_UP"],"address":"aa:bb:cc:00:01:01"},{"ifname":"enp2s0","flags":["UP"],"address":"aa:bb:cc:00:01:02"},{"ifname":"vmbr0","flags":["UP","LOWER_UP"],"address":"aa:bb:cc:00:01:01"}]'; }`,
      `lsblk() { echo '{"blockdevices":[{"name":"nvme0n1","type":"disk","size":500107862016,"rota":false,"tran":"nvme","model":"Samsung SSD 980","serial":"S64D","id-link":"nvme-Samsung_SSD_980_S64D"}]}'; }`,
    ].join("\n");
    return execFileSync("bash", ["-c", `${stubs}\n${DISCOVER_COMMAND.replace("/sys/class/net/*", `${sys}/*`)}`], { encoding: "utf8" });
  }

  it("prints one line of json the wizard reads back", () => {
    const sys = mkdtempSync(join(tmpdir(), "discover-"));
    try {
      // two physical nics (a device behind each), the second without link —
      // its speed can't be read, as sysfs refuses it then; and a bridge
      for (const name of ["enp1s0", "enp2s0", "vmbr0"]) mkdirSync(join(sys, name));
      writeFileSync(join(sys, "enp1s0", "device"), "");
      writeFileSync(join(sys, "enp1s0", "speed"), "10000\n");
      writeFileSync(join(sys, "enp2s0", "device"), "");

      const out = run(sys);
      expect(out.trim().split("\n")).toHaveLength(1);
      expect(report(out)).toEqual({
        hostname: "pve01",
        pveVersion: "pve-manager/9.2.1/1b2e3d4c (running kernel: 6.14.8-2-pve)",
        nics: [
          { name: "enp1s0", mac: "aa:bb:cc:00:01:01", speedMbps: 10000, link: true },
          { name: "enp2s0", mac: "aa:bb:cc:00:01:02", speedMbps: null, link: false },
        ],
        disks: [
          {
            name: "nvme0n1",
            sizeBytes: 500107862016,
            type: "nvme",
            transport: "nvme",
            model: "Samsung SSD 980",
            serial: "S64D",
            byId: "/dev/disk/by-id/nvme-Samsung_SSD_980_S64D",
          },
        ],
      });
    } finally {
      rmSync(sys, { recursive: true, force: true });
    }
  });

  it("still prints valid json on a machine with no physical nics", () => {
    const sys = mkdtempSync(join(tmpdir(), "discover-"));
    try {
      expect(report(run(sys)).nics).toEqual([]);
    } finally {
      rmSync(sys, { recursive: true, force: true });
    }
  });

  it("only reads", () => {
    // nothing that writes, moves or changes a setting
    expect(DISCOVER_COMMAND).not.toMatch(/>(?!\/dev\/null)|\b(rm|mv|cp|tee|dd|mkfs|wipefs|sgdisk|ethtool -s|ip link set|sysctl -w)\b/);
  });
});

describe("parseDiscovery", () => {
  it("reads the physical nics and whole disks out of a report", () => {
    const r = report(discoveryOutput());
    expect(r.hostname).toBe("pve01");
    expect(r.pveVersion).toMatch(/^pve-manager\/9\.2\.1\//);
    // lo and vmbr0 aren't nics: there's no device behind them
    expect(r.nics).toEqual([
      { name: "enp1s0", mac: "aa:bb:cc:00:01:01", speedMbps: 1000, link: true },
      { name: "enp2s0", mac: "aa:bb:cc:00:01:02", speedMbps: 1000, link: true },
    ]);
    expect(r.disks.map((d) => [d.name, d.type, d.byId])).toEqual([
      ["nvme0n1", "nvme", "/dev/disk/by-id/nvme-Samsung_SSD_980_500GB_S64DNF0R500001"],
      ["sda", "ssd", "/dev/disk/by-id/ata-Samsung_SSD_870_EVO_1TB_S6PTNF0R100001"],
    ]);
  });

  it("ignores a shell prompt and blank lines around the json", () => {
    expect(report(`root@pve01:~# printf …\n${discoveryOutput()}\nroot@pve01:~# `).hostname).toBe("pve01");
  });

  it("gives a bonded nic its own mac, not the bond's", () => {
    const r = report(
      discoveryOutput({
        nics: [
          { name: "enp1s0", mac: "aa:bb:cc:00:01:01" },
          { name: "enp2s0", mac: "aa:bb:cc:00:01:01", permaddr: "AA:BB:CC:00:01:02" },
        ],
      }),
    );
    expect(r.nics.map((n) => n.mac)).toEqual(["aa:bb:cc:00:01:01", "aa:bb:cc:00:01:02"]);
  });

  it("knows a nic without link has no speed", () => {
    const r = report(discoveryOutput({ nics: [{ name: "enp1s0", mac: "aa:bb:cc:00:01:01", link: false }] }));
    expect(r.nics).toEqual([{ name: "enp1s0", mac: "aa:bb:cc:00:01:01", speedMbps: null, link: false }]);
  });

  it("takes no speed sysfs can't mean", () => {
    for (const speed of [-1, 0, 4294967295]) {
      const r = report(discoveryOutput({ nics: [{ name: "enp1s0", mac: "aa:bb:cc:00:01:01", speed }] }));
      expect(r.nics[0].speedMbps).toBeNull();
    }
    const r = report(discoveryOutput({ nics: [{ name: "enp1s0", mac: "aa:bb:cc:00:01:01", speed: 2500 }] }));
    expect(r.nics[0].speedMbps).toBe(2500);
  });

  it("tells disk types apart: nvme by transport or name, hdd by rotation", () => {
    const r = report(
      discoveryOutput({
        disks: [
          lsblkDisk({ name: "nvme0n1", tran: "nvme" }),
          lsblkDisk({ name: "nvme1n1", tran: null }),
          lsblkDisk({ name: "sda", rota: false }),
          lsblkDisk({ name: "sdb", rota: true }),
          // older lsblk prints rotation as a string
          lsblkDisk({ name: "sdc", rota: "1" }),
          lsblkDisk({ name: "sdd", rota: "0" }),
        ],
      }),
    );
    expect(r.disks.map((d) => d.type)).toEqual(["nvme", "nvme", "ssd", "hdd", "hdd", "ssd"]);
  });

  it("leaves out what isn't a whole, real disk", () => {
    const r = report(
      discoveryOutput({
        disks: [
          lsblkDisk({ name: "sda" }),
          lsblkDisk({ name: "sr0", type: "rom" }),
          lsblkDisk({ name: "zram0" }),
          lsblkDisk({ name: "loop0", type: "loop" }),
        ],
      }),
    );
    expect(r.disks.map((d) => d.name)).toEqual(["sda"]);
  });

  it("keeps a disk without a by-id name, as having none", () => {
    const r = report(discoveryOutput({ disks: [lsblkDisk({ "id-link": null, serial: null })] }));
    expect(r.disks[0]).toMatchObject({ byId: null, serial: "" });
  });

  it("reads a size lsblk printed as a string", () => {
    expect(report(discoveryOutput({ disks: [lsblkDisk({ size: "1000204886016" })] })).disks[0].sizeBytes).toBe(1000204886016);
  });

  it("refuses what isn't the command's output", () => {
    for (const pasted of ["nvme0n1 477G", "{}", '{"hostname":"pve01"}', "[1,2,3]"]) {
      expect(parseDiscovery(pasted).error).toMatch(/^not what the discover command prints/);
    }
  });

  it("refuses a report cut off part way", () => {
    const whole = discoveryOutput();
    expect(parseDiscovery(whole.slice(0, whole.length / 2) + "}").error).toMatch(/^the json is cut off or broken/);
  });

  it("refuses a report from another version of the command", () => {
    expect(parseDiscovery(discoveryOutput().replace('"discover":1', '"discover":2')).error).toMatch(/another version of the command/);
  });

  it("refuses a report with a part missing", () => {
    expect(parseDiscovery(discoveryOutput().replace('"disks":', '"nodisks":')).error).toMatch(/^part of the report is missing/);
    expect(parseDiscovery(discoveryOutput().replace('"hostname":"pve01"', '"hostname":""')).error).toMatch(/^part of the report is missing/);
  });
});

describe("reportFor / withNodeReport", () => {
  it("starts with no reports", () => {
    expect(defaultDiscoverPlan()).toEqual({ reports: [] });
    expect(reportFor(defaultDiscoverPlan(), 2)).toBe("");
  });

  it("sets one node's report, padding the list to reach it", () => {
    const plan = withNodeReport(defaultDiscoverPlan(), 2, "x");
    expect(plan.reports).toEqual(["", "", "x"]);
    expect(withNodeReport(plan, 0, "y").reports).toEqual(["y", "", "x"]);
    expect(reportFor(plan, 2)).toBe("x");
  });
});

describe("validateDiscovery", () => {
  const [pve01, pve02] = cluster(2);

  it("treats an empty paste as not answered yet", () => {
    expect(validateDiscovery("", pve01, "lab.lan")).toBeNull();
    expect(validateDiscovery("  \n", pve01, "lab.lan")).toBeNull();
  });

  it("takes the node's own report, by short name or fqdn, in any case", () => {
    expect(validateDiscovery(discoveryOutput({ hostname: "pve02" }), pve02, "lab.lan")).toBeNull();
    expect(validateDiscovery(discoveryOutput({ hostname: "pve02.lab.lan" }), pve02, "lab.lan")).toBeNull();
    expect(validateDiscovery(discoveryOutput({ hostname: "PVE02" }), pve02, "lab.lan")).toBeNull();
  });

  it("refuses another node's report", () => {
    expect(validateDiscovery(discoveryOutput({ hostname: "pve01" }), pve02, "lab.lan")).toBe(
      "this report is from pve01, not pve02 — paste it under the node it came from",
    );
  });

  it("passes on what doesn't parse", () => {
    expect(validateDiscovery("hello", pve01, "lab.lan")).toMatch(/^not what the discover command prints/);
  });
});

describe("nicSpeedFromMbps / diskSizeGb", () => {
  it("names the speeds step 2 offers, and only those", () => {
    expect([1000, 2500, 10000, 25000, 100, 5000, 40000].map(nicSpeedFromMbps)).toEqual([
      "1gbe",
      "2.5gbe",
      "10gbe",
      "25gbe",
      "other",
      "other",
      "other",
    ]);
  });

  it("gives sizes in decimal gb, as disks are sold", () => {
    expect(diskSizeGb(500107862016)).toBe(500);
    expect(diskSizeGb(1000204886016)).toBe(1000);
    expect(diskSizeGb(0)).toBe(0);
  });
});

describe("discoveryHints", () => {
  // node(): two 1 gbe nics, a 500 gb nvme boot disk and one 1 tb ssd —
  // what discoveryOutput() reports
  const pve01 = node();
  const texts = (r: DiscoveryReport, n = pve01, bootDisk = "") => discoveryHints(n, r, bootDisk).map((h) => h.text);

  it("says nothing when the machine is what steps 2 and 8 declared", () => {
    expect(discoveryHints(pve01, report(discoveryOutput()), "nvme0n1")).toEqual([]);
  });

  it("warns when the report isn't from a proxmox node", () => {
    const [hint] = discoveryHints(pve01, report(discoveryOutput({ pve: "" })), "");
    expect(hint).toMatchObject({ tone: "warning" });
    expect(hint.text).toMatch(/^pve01 didn't report a proxmox version/);
  });

  it("warns when the machine has fewer nics than step 2 declares — and not when it has more", () => {
    const four = node({ nics: nics("1gbe", "1gbe", "10gbe", "10gbe") });
    expect(texts(report(discoveryOutput()), four)).toEqual([
      "step 2 declares 4 nics, but pve01 reports 2 — a nic without a driver doesn't show up at all, and only nics the machine has can be bound",
    ]);
    const one = node({ nics: nics("1gbe") });
    expect(texts(report(discoveryOutput()), one)).toEqual([]);
  });

  it("names the nics without link", () => {
    const r = report(
      discoveryOutput({
        nics: [
          { name: "enp1s0", mac: "aa:bb:cc:00:01:01" },
          { name: "enp2s0", mac: "aa:bb:cc:00:01:02", link: false },
        ],
      }),
    );
    const [hint] = discoveryHints(pve01, r, "");
    expect(hint).toMatchObject({ tone: "info" });
    expect(hint.text).toMatch(/^enp2s0 has no link — plug in every cable/);
  });

  it("warns per disk type the machine has fewer of than declared, boot disk included", () => {
    const n = node({ additionalDisks: disks({ type: "ssd" }, { type: "hdd", sizeGb: "4000" }, { type: "hdd", sizeGb: "4000" }) });
    expect(texts(report(discoveryOutput()), n)).toEqual([
      "step 2 declares 2 hdd disks (boot disk included), but pve01 reports 0 — a disk behind a raid controller can show up as another type, or not at all",
    ]);
    const nvmeShort = node({ bootDiskType: "nvme" });
    expect(texts(report(discoveryOutput({ disks: [lsblkDisk()] })), nvmeShort)).toEqual([
      "step 2 declares 1 nvme disk (boot disk included), but pve01 reports 0 — a disk behind a raid controller can show up as another type, or not at all",
    ]);
  });

  it("warns about disks no stable path can point at", () => {
    const r = report(discoveryOutput({ disks: [lsblkDisk({ name: "nvme0n1", tran: "nvme" }), lsblkDisk({ "id-link": null })] }));
    expect(texts(r)).toEqual([
      "sda has no /dev/disk/by-id name, so nothing stable can point at it — usually a disk without a serial, or one a raid controller hides",
    ]);
  });

  it("warns when step 8's boot disk isn't on the machine", () => {
    expect(texts(report(discoveryOutput()), pve01, "sdb")).toEqual(["step 8 names sdb as the boot disk, but pve01 reports no disk by that name"]);
    expect(texts(report(discoveryOutput()), pve01, "sda")).toEqual([]);
  });

  it("calls the node by its host label from step 3", () => {
    const named = node({ network: network({ hostLabel: "alpha" }), nics: nics("1gbe", "1gbe", "1gbe") });
    expect(texts(report(discoveryOutput()), named)[0]).toMatch(/but alpha reports 2/);
  });
});
