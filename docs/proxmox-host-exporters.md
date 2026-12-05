# Proxmox host exporters

Prometheus scrapes node-exporter on the two Proxmox hosts for disk health, temperatures and ZFS pool fill. The scrape job is `proxmox-hosts` (`kubernetes/apps/observability/kube-prometheus-stack/app/scrapeconfig-proxmox-hosts.yaml`) and the alerts are in `alertrules-proxmox-hardware.yaml` next to it.

| Host | Address | Watched |
| --- | --- | --- |
| meanie (DL360 Gen9) | `192.168.3.91:9100` | 8× HPE VK000480GWSRR SATA SSDs (P440ar, HBA mode), ZFS `rpool` (two mirror pairs), plus two disks each passed through to talos4/5 |
| nuc (NUC11ATK, Proxmox node `proxmox`) | `192.168.3.90:9100` | Samsung 980 NVMe (`nvme0`) and its replacement, ZFS `rpool` |

Everything comes from Debian packages, so a normal `apt full-upgrade` keeps it current. Set up on 2026-12-05 (PVE 9.2, Debian trixie).

## Where each metric comes from

| Metric | Source |
| --- | --- |
| `node_zfs_zpool_state` | node-exporter's built-in `zfs` collector |
| `node_hwmon_temp_*` (live temperatures, including NVMe with its warning and critical limits) | node-exporter's built-in `hwmon` collector |
| `smartmon_*` (SATA SMART attributes) | `prometheus-node-exporter-smartmon.timer` runs `smartmon.sh` every 15 minutes |
| `nvme_*` (NVMe wear and spare) | `prometheus-node-exporter-nvme.timer` runs `nvme_metrics.py` every 15 minutes, on the NUC only (needs `nvme-cli`) |
| `zfs_zpool_*`, `zfs_dataset_*` | `prometheus-node-exporter-zfs-zpool.timer` runs `zfs_zpool.sh` every 5 minutes. This timer is local and not shipped by Debian |

The textfile collectors write to `/var/lib/prometheus/node-exporter/*.prom`. The `ProxmoxTextfileMetricsStale` alert fires when a timer stops refreshing its file.

## Setup (both hosts unless noted)

```sh
apt-get install --no-install-recommends prometheus-node-exporter prometheus-node-exporter-collectors
```

`--no-install-recommends` leaves out `ipmitool` and `jq`. `smartmontools` is already part of Proxmox. On meanie, which has no NVMe, the NVMe timer stays inactive through its condition.

### LAN-only access

node-exporter listens on `:9100`. A systemd drop-in lets only the management VLAN and the Talos node VLAN connect, plus localhost. Cilium masquerades Prometheus's scrapes to its node's `192.168.7.x` address. This uses no firewall rules, so it doesn't interact with the Proxmox firewall.

`/etc/systemd/system/prometheus-node-exporter.service.d/lan-only.conf`:

```ini
# homeops: only the management and Talos node VLANs may scrape :9100
# (cluster pods are masqueraded to their node's 192.168.7.x address).
[Service]
IPAddressDeny=any
IPAddressAllow=localhost 192.168.3.0/24 192.168.7.0/24
```

### ZFS pool and dataset metrics

The script ships with the collectors package but has no timer. It needs bash, because it fails under `sh`.

`/etc/systemd/system/prometheus-node-exporter-zfs-zpool.service`:

```ini
# homeops: pool size/free/health and dataset usage for node-exporter's textfile collector
[Unit]
Description=Collect ZFS pool and dataset metrics for prometheus-node-exporter

[Service]
Type=oneshot
Environment=TMPDIR=/var/lib/prometheus/node-exporter
ExecStart=/bin/bash -o pipefail -c "/bin/bash /usr/share/prometheus-node-exporter-collectors/zfs_zpool.sh | sponge /var/lib/prometheus/node-exporter/zfs_zpool.prom"
```

`/etc/systemd/system/prometheus-node-exporter-zfs-zpool.timer`:

```ini
[Unit]
Description=Run ZFS pool metrics collection every 5 minutes

[Timer]
OnBootSec=0
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
```

```sh
systemctl daemon-reload
systemctl enable --now prometheus-node-exporter-zfs-zpool.timer
systemctl restart prometheus-node-exporter
```

### Wear-levelling attribute on meanie's SSDs (meanie only)

smartctl's drive database doesn't know the HPE-badged Samsung PM883, so it lists attribute 173 as `Unknown_Attribute`, and `smartmon.sh` drops attributes it can't name. A local drive-database entry names it `Wear_Leveling_Count`.

`/etc/smart_drivedb.h`:

```c
/* homeops: name attribute 173 on meanie's HPE-badged Samsung PM883 SSDs so
   smartmon.sh exports it (it only keeps known attribute names). */
{ "HPE VK000480GWSRR (Samsung PM883 OEM)",
  "VK000480GWSRR",
  "", "",
  "-v 173,raw48,Wear_Leveling_Count"
},
```

## Relation to smartd emails

smartd (from `smartmontools`) was already running on both hosts and mailing root through `smartd-runner`. Its setup is unchanged:
- meanie: `DEVICESCAN -d removable -n standby -m root -M exec /usr/share/smartmontools/smartd-runner`.
- NUC: the same line, plus an explicit `/dev/sda -d nvme -H -l error` line. That `/dev/sda` is now the USB-attached old drive, so smartd skips it. smartd still finds `/dev/nvme0` itself.

smartd sends one email per problem for:
- a failed SMART health check;
- NVMe critical warnings: spare below threshold, temperature at the drive's warning limit (82 °C on the Samsung 980), reliability degraded, read-only;
- new error-log or self-test errors.

The Prometheus rules leave those to smartd and cover what it doesn't send:
- sustained temperature;
- wear well before failure;
- reallocated sectors;
- ZFS pool fill;
- the exporters themselves.

The local `/etc/smart_drivedb.h` entry on meanie only renames attribute 173 and leaves its threshold alone. smartd picks it up at its next restart and behaves the same.

## Alert thresholds

- **NVMe temperature:**
  - It is read live from hwmon (`node_hwmon_temp_celsius`, composite sensor `temp1`) and compared with the drive's own limits (`temp_max` = warning, `temp_crit` = critical). A replacement drive brings its own thresholds.
  - `NvmeRunningHot` (warning) fires when the hourly average stays within 7 °C of the warning limit for 30 minutes.
  - `NvmeTemperatureCritical` fires within 2 °C of the critical limit.
- **SATA SSD temperature:** `SataSsdRunningHot` fires on an hourly average above 55 °C, and critical is at 60 °C, the VK000480GWSRR's recommended maximum (`smartctl -l scttemp`). smartd isn't set up to watch these temperatures (no `-W`).
- **Wear:**
  - NVMe Percentage Used above 90%. smartd only logs it.
  - SATA attribute 173 below 20. smartd mails only at the drive's threshold of 5.
  - NVMe available spare below twice the drive's threshold. smartd mails only once spare is below the threshold itself.
- **ZFS pool fill:**
  - It is measured on the pool's root dataset as used ÷ (used + available), not as `zpool list` CAP.
  - Thin zvols fail with ENOSPC when the root dataset has no space available. Reservations such as meanie's `rpool/reserve` (100G) count as used, so this happens before `zpool list` CAP reaches 100%.
  - If it does, `zfs set reservation=none rpool/reserve` buys room.
- **Pool state:** `ZfsUnexpectedPoolState` (in the kube-prometheus-stack HelmRelease) fires for any pool that is not `online`.
