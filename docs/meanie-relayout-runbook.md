# meanie re-layout runbook: P0 (backups) and P2 (tank → rpool mirrors)

Target layout, decided 2026-12-05:

- **rpool:** 2 mirror pairs, about 864 GiB, holding the Proxmox root and every guest.
- **talos4 and talos5:** 2 passed-through SSDs each, for miroir later (P3).
- **tank:** goes away.

Background and the alternatives considered are in the side-session note `meanie-relayout.md`.

Every command runs as root on meanie unless it says WSL. The facts below come from meanie on 2026-12-04/05; re-check them in P0.1.

## Facts this runbook relies on
- **rpool** is one disk, `S4NANE0MA01310` part3. It is 444G with 8.4G used. Partitions: 1 BIOS boot, 2 ESP (1G, `FD48-18E3`), 3 ZFS. The host boots UEFI through `proxmox-boot-tool`. `rpool/data` exists and is empty.
- **tank** is raidz1 over the other 7 disks (part1 each). It holds 499G raw, about 330G of guest data.
- **The `local-data` storage** points at `rpool` but is limited to node `proxmox` (the NUC), so it is not usable on meanie. P2 adds `rpool-zfs`.
- **Guests on tank:**
  - VMs 108 (talos1), 114 (hass), 115 (talos4), 116 (talos5).
  - CTs 101 104 105 106 109 110 111 113 117 118 119 120 130 131 132 133.
  - No VM snapshots.
  - CT snapshots on 106, 118 and 130 (all one-off pre-change snapshots).
- **meanie uses no LVM** (`pvs` is empty).
- **PBS `backups`** has 1.83 TB free.
- **Backup pools:** CT 119 (jellyfin) is in `media` and CT 133 (agy-runner) in `kube`, since 2026-12-05.
- **Disk assignment.** Mirror partners and node pairs mix serial batches. `01309` and `01310` are consecutive serials, so they are kept apart.

Run this block in every meanie shell this runbook uses:

```sh
SDA=ata-VK000480GWSRR_S4NANE0MA01310   # rpool today, stays
R0B=ata-VK000480GWSRR_S44JNE0M203001   # rpool mirror-0 partner
R1A=ata-VK000480GWSRR_S4NANA0NC28822   # rpool mirror-1
R1B=ata-VK000480GWSRR_S44JNB0K703702   # rpool mirror-1
T4A=ata-VK000480GWSRR_S44JNE0M202795   # talos4 scsi2
T4B=ata-VK000480GWSRR_S4NANE0MA01309   # talos4 scsi3
T5A=ata-VK000480GWSRR_S44JNE0M203021   # talos5 scsi2
T5B=ata-VK000480GWSRR_S44JNB0K703684   # talos5 scsi3
FREED="R0B R1A R1B T4A T4B T5A T5B"     # never add SDA here
```

---

## P0: backups (about 2–3 h, no downtime)

### P0.1 Health gate
```sh
zpool status -x                     # "all pools are healthy"
pvesm status                        # backups active; rpool and tank as above
qm list; pct list                   # the guest list above; nothing new on tank
zfs list -t snapshot -r tank        # only the three CT snapshots
```
WSL:
```sh
kubectl get nodes                   # all Ready
flux get ks -A --status-selector ready=false   # empty
```

### P0.2 Record the current state (on TrueNAS, off meanie)
```sh
D=/mnt/public/meanie-p2-$(date +%F); mkdir -p "$D"
cp /etc/pve/storage.cfg /etc/pve/user.cfg /etc/pve/jobs.cfg "$D"/
for id in $(qm list | awk 'NR>1{print $1}'); do qm config "$id" > "$D/qm-$id.conf"; done
for id in $(pct list | awk 'NR>1{print $1}'); do pct config "$id" > "$D/pct-$id.conf"; done
zfs list -o name,used,refer,volsize,volblocksize -r tank rpool > "$D/zfs.txt"
zpool status -P > "$D/zpool-status.txt"
```

### P0.3 PBS backup of every guest
```sh
vzdump 101 104 105 106 108 109 110 111 113 114 115 116 117 118 119 120 130 131 132 133 \
  --storage backups --mode snapshot --notes-template 'pre-P2 {{guestname}}'
for id in 101 104 105 106 108 109 110 111 113 114 115 116 117 118 119 120 130 131 132 133; do
  echo "$id $(pvesm list backups --vmid "$id" | tail -1 | awk '{print $1}')"
done                                # every line shows today's timestamp
```

### P0.4 Application-level copies
- **etcd** (WSL, keeps a copy off meanie):
  ```sh
  talosctl -n 192.168.7.21 etcd snapshot ~/etcd-pre-p2.db
  ```
- **Forgejo:**
  ```sh
  pct exec 130 -- su -s /bin/sh git -c 'cd /var/lib/forgejo && /usr/local/bin/forgejo dump -c /etc/forgejo/app.ini -f /var/lib/forgejo/pre-p2.zip'
  pct pull 130 /var/lib/forgejo/pre-p2.zip "$D/forgejo-pre-p2.zip"
  pct exec 130 -- rm /var/lib/forgejo/pre-p2.zip
  ```
- **Home Assistant:** Settings → System → Backups → Back up now. Download the file.
- **kopiur** (WSL): run `just kube snapshot`. Then check that the newest Snapshot of every policy is `Succeeded`:
  ```sh
  kubectl get snapshots.kopiur.home-operations.com -A --sort-by=.metadata.creationTimestamp
  ```

P0 is done when P0.3 lists today's backup for all 20 guests and every P0.4 copy exists.

---

## P2: rebuild (about 4–5 h, daytime)

Pick a daytime window. The PBS jobs run at night: daily 04:00, plus Fri 02:00, Sat 01:00/03:00 and Sun 01:00/03:00.

Keep the window clear of Talos upgrades as well. tuppr runs them in its maintenance window, weekdays 10:00–15:00 Europe/Helsinki (`kubernetes/apps/system-upgrade/tuppr/upgrades/talosupgrade.yaml`). Each node's upgrade power-cycles its VM, which would abort a `qm disk move` on that VM.
- Run P2 on a weekend, or on a weekday after 15:00, and only when no upgrade is pending. The v1.14.7 upgrade starts Mon 2026-12-07 10:00, so P2 comes after it finishes.
- Check before starting (WSL):
  ```sh
  kubectl get talosupgrades.tuppr.home-operations.com talos   # not mid-upgrade, nothing pending
  kubectl get nodes -o custom-columns=NAME:.metadata.name,OS:.status.nodeInfo.osImage   # every node on the target version
  ```

### Client sites
The five Drupal sites run on talos4 and talos5, on their `scsi1` local-path disks. Public traffic reaches them through the Cloudflare tunnel; it doesn't pass through the edge LXC (`forge/config/edge/routes.yaml` names none of them). P2 keeps them up as follows:
- **talos4 and talos5 never stop.** `qm disk move` copies their disks while the VMs run. The switch to the copy is a pause of well under a second.
- **They move last** (P2.4), right before tank is destroyed. All of P2 has a window where every moved guest lives on one unprotected disk (`SDA`), from its move until the P2.6 resilver finishes. Moving the client sites last cuts their share of that window to tank's destroy plus about 15 minutes of resilver, instead of the whole afternoon.
- **Fresh kopiur backups are taken just before their disks move**, so the worst case in that window is a restore from backups at most a few minutes old.
- **The copy is rate-limited** to 200 MiB/s, so the sites see slower disk I/O for a few minutes but keep serving.
- **The disk hot-plug in P2.10 needs no reboot.** If a node does need one, it waits for a quiet hour (see P2.10).

The alternative, moving the sites to talos6/7 for the duration, means two kopiur restore cutovers per site, each with a few minutes of downtime. Those nodes are also slower (HDD-backed TrueNAS). That is more downtime than this order.

### Downtime per guest

| Guest | Downtime |
|---|---|
| VMs 108, 114, 115, 116, and with them the client sites | none (moved online) |
| ns1 118 | about 1 min (ns2 holds the VIP) |
| edge 120 | under 1 min |
| forgejo 130 | 1–2 min |
| smart-home CTs | under 1 min each |
| tdarr, jellyfin, sabnzbd | 1–3 min each |
| plex 111 | 10–15 min, or until P2.8 if it goes through PBS |
| runners 131, 132 | from P2.2 until P2.8 (CI is down) |

**Point of no return:** P2.5 (destroying tank). Before it, every moved guest still has its old volume on tank as `unusedN`, so moving it back is the rollback. After it, the rollback is the P0 backups.

### P2.1 Prepare
```sh
pct delsnapshot 106 pre-upgrade-20261107   # superseded by the P0 backups; they would also
pct delsnapshot 118 predns20260914         # leave dangling tank references in the configs
pct delsnapshot 130 pre-forgejo-17
pvesm add zfspool rpool-zfs --pool rpool/data --content images,rootdir   --sparse 1 --blocksize 16k --nodes meanie
pvesm status | grep rpool-zfs              # active
```
`blocksize 16k` matters: `qm disk move` creates the new zvol with the target storage's blocksize, so the VM disks leave tank's 64k volblocks behind. That 64k size is the main source of the read-modify-write amplification.

### P2.2 Take the runners out (P2.8 restores them)
Check in Forgejo (Site administration → Actions → Runners) that no job is running. Then:
```sh
pct shutdown 131; pct shutdown 132
vzdump 131 132 --storage backups --mode stop --notes-template 'pre-P2 {{guestname}}'
pvesm list backups --vmid 131 | tail -1; pvesm list backups --vmid 132 | tail -1   # today's
pct destroy 131; pct destroy 132
```

### P2.3 Move the containers, one at a time
```sh
mv_ct() { pct shutdown "$1" && pct move-volume "$1" rootfs rpool-zfs && pct start "$1" && pct config "$1" | grep -E '^(rootfs|unused)'; }
```
1. **ns1.** First confirm the VIP answers while ns1 is down:
   ```sh
   pct shutdown 118; dig +short @192.168.5.7 forgejo.vaderrp.com   # answers via ns2
   pct move-volume 118 rootfs rpool-zfs && pct start 118
   ```
2. **Infra:** `mv_ct 120; mv_ct 130; mv_ct 133`
3. **Smart home:** `for id in 101 104 105 106 109 113; do mv_ct $id; done`
4. **Media:** `for id in 117 110 119; do mv_ct $id; done`
5. **Plex:** it moves only if the VM disks still to come fit beside it with rpool staying under about 80%.
   ```sh
   left=$(zfs list -Hp -o name,refer -r tank | awk '$1 ~ /vm-|subvol-111-/ {s+=$2} END {print s}')
   avail=$(zfs list -Hp -o avail rpool)
   echo "still to move: $((left>>30))G, rpool available: $((avail>>30))G"
   ```
   If "still to move" is under 70% of "available", run `mv_ct 111`. Otherwise send Plex through PBS, and restore it in P2.8:
   ```sh
   pct shutdown 111; vzdump 111 --storage backups --mode stop --notes-template 'pre-P2 {{guestname}}'
   pct destroy 111
   ```

### P2.4 Move the VMs online, client sites last
The bandwidth limit keeps talos1's etcd and the client sites responsive while tank is being read. Without `--delete`, each old volume stays as `unusedN`.
```sh
qm disk move 114 efidisk0 rpool-zfs   # if refused while running: qm shutdown 114, move, qm start 114
qm disk move 114 scsi0 rpool-zfs --bwlimit 204800
qm disk move 108 scsi0 rpool-zfs --bwlimit 204800
```
Take fresh kopiur backups (WSL), and wait until the new Snapshots are all `Succeeded`:
```sh
just kube snapshot
kubectl get snapshots.kopiur.home-operations.com -A | grep manual-   # every new one Succeeded
```
Then move talos5 and talos4, and go straight on to P2.5–P2.6:
```sh
for d in scsi0 scsi1; do qm disk move 116 $d rpool-zfs --bwlimit 204800; done
for d in scsi0 scsi1; do qm disk move 115 $d rpool-zfs --bwlimit 204800; done
```
After each VM:
- `qm config <id> | grep -E '^(scsi|efidisk|unused)'` shows the live disk on `rpool-zfs` and the old one as `unusedN`.
- For Talos VMs, check in WSL: `kubectl get nodes`, and `talosctl -n 192.168.7.21 etcd status`.
- After talos4 and talos5, check that the client sites answer.

rpool sits at roughly 60–80% until P2.7 doubles it. ZfsPoolFillingUp can fire during that window.

### P2.5 Point of no return: destroy tank
Nothing may still use tank except `unusedN` leftovers and `tank/reserve`:
```sh
grep -h tank-zfs /etc/pve/qemu-server/*.conf /etc/pve/lxc/*.conf | grep -v '^unused'   # prints nothing
```
Drop the leftovers, then the storage and the pool:
```sh
for f in /etc/pve/qemu-server/*.conf; do
  u=$(grep -oE '^unused[0-9]+: tank-zfs' "$f" | cut -d: -f1 | paste -sd,)
  [ -n "$u" ] && qm disk unlink "$(basename "$f" .conf)" --idlist "$u" --force
done
for f in /etc/pve/lxc/*.conf; do
  for u in $(grep -oE '^unused[0-9]+: tank-zfs' "$f" | cut -d: -f1); do pct set "$(basename "$f" .conf)" --delete "$u"; done
done
zfs list -H -o name -r tank          # only tank and tank/reserve
grep -rl tank-zfs /etc/pve/ || true  # only storage.cfg
pvesm remove tank-zfs
zpool destroy tank
for v in $FREED; do d=/dev/disk/by-id/${!v}; zpool labelclear -f "$d-part1"; sgdisk --zap-all "$d"; done
udevadm settle
```

### P2.6 Make rpool a mirror
```sh
sgdisk /dev/disk/by-id/$SDA -R /dev/disk/by-id/$R0B
sgdisk -G /dev/disk/by-id/$R0B
udevadm settle
zpool attach rpool /dev/disk/by-id/$SDA-part3 /dev/disk/by-id/$R0B-part3
zpool wait -t resilver rpool
proxmox-boot-tool format /dev/disk/by-id/$R0B-part2
proxmox-boot-tool init /dev/disk/by-id/$R0B-part2
proxmox-boot-tool status             # two ESPs, both uefi
zpool status rpool                   # mirror-0: SDA-part3 + R0B-part3, ONLINE
```

### P2.7 Add the second mirror pair
```sh
zpool add -n -o ashift=12 rpool mirror /dev/disk/by-id/$R1A /dev/disk/by-id/$R1B   # dry run: mirror-0 + mirror-1
zpool add -o ashift=12 rpool mirror /dev/disk/by-id/$R1A /dev/disk/by-id/$R1B
zfs create -o reservation=100G -o mountpoint=none rpool/reserve   # emergency headroom, as tank/reserve was
zfs set org.debian:periodic-trim=enable rpool    # the monthly zfsutils trim skips SATA pools otherwise
zpool list rpool                     # about 888G
```
Existing data stays on mirror-0. New writes favour mirror-1 until the two even out.

### P2.8 Restore the runners (and Plex if it went through PBS)
```sh
for id in 131 132; do pct restore "$id" "$(pvesm list backups --vmid "$id" | tail -1 | awk '{print $1}')" --storage rpool-zfs; pct start "$id"; done
pvesh set /pools --poolid kube --vms 131,132   # destroy took them out of the pool, and with it the Friday backup job
grep '^pool:kube' /etc/pve/user.cfg            # lists 131,132 again
```
For Plex, restore 111 the same way, then run `pvesh set /pools --poolid media --vms 111`. In Forgejo, check that both runners are online and that a workflow run succeeds.

### P2.9 Host guards before handing disks to Talos
meanie uses no LVM, so make LVM ignore every device. Otherwise the host would scan the volumes miroir creates inside the passed-through disks. In `/etc/lvm/lvm.conf`, change:
```
global_filter=["r|/dev/zd.*|","r|/dev/rbd.*|"]
```
to:
```
global_filter=["r|.*|"]
```
then:
```sh
lvmconfig devices/global_filter      # shows the new filter
update-initramfs -u -k all           # proxmox-boot-tool copies it to both ESPs
```

### P2.10 Pass the disks to talos4 and talos5
`backup=0` keeps the Friday kube backup job from reading whole raw disks.
```sh
qm set 115 --scsi2 /dev/disk/by-id/$T4A,serial=talos4-d1,discard=on,ssd=1,iothread=1,backup=0
qm set 115 --scsi3 /dev/disk/by-id/$T4B,serial=talos4-d2,discard=on,ssd=1,iothread=1,backup=0
qm set 116 --scsi2 /dev/disk/by-id/$T5A,serial=talos5-d1,discard=on,ssd=1,iothread=1,backup=0
qm set 116 --scsi3 /dev/disk/by-id/$T5B,serial=talos5-d2,discard=on,ssd=1,iothread=1,backup=0
qm pending 115; qm pending 116       # nothing pending = hot-plugged
```
If a change stays pending, don't reboot in this window. A talos4/5 reboot takes the client sites on that node down for 2–3 minutes, because their local-path volumes pin them there (medikabalans.fi returned 503 in P1). The disks aren't needed until P3, so apply it later at a quiet hour, with a drained `qm reboot`, one node at a time as in P1.

WSL:
```sh
talosctl -n 192.168.7.24 get disks   # two new 480 GB disks, drive-scsi2 and drive-scsi3
talosctl -n 192.168.7.25 get disks
talosctl -n 192.168.7.24 get volumestatus u-local-storage   # still on drive-scsi1
```
Talos leaves the new disks raw: the `local-storage` selector only matches `drive-scsi1`. They wait for miroir in P3.

### P2.11 Final checks
```sh
zpool status rpool                   # mirror-0 and mirror-1 ONLINE, no errors
zpool scrub rpool
pvesm status                         # rpool-zfs active, tank-zfs gone
qm list; pct list                    # everything running that ran before
```
WSL:
```sh
kubectl get nodes
flux get ks -A --status-selector ready=false
```
Also check:
- Gatus is all green.
- The next PBS jobs succeed; the Friday 02:00 kube job is the first to hit the Talos VMs.
- After a few days, the host write rate in the Proxmox dashboard should drop well below the old about 1.76 TB/day.

### P2.12 Repository follow-ups (one pull request after P2)
`main` only takes changes through pull requests (see `AGENTS.md`), so push a branch and open the PR with `tea pr create`.
- `kubernetes/apps/observability/kube-prometheus-stack/app/alertrules-proxmox-hardware.yaml`: replace the `tank/reserve` (250G) text with `rpool/reserve` (100G).
- `docs/proxmox-host-exporters.md`: lines 7 and 132–133, which describe the pools and the reserve.
- `docs/network-map.md`: lines 49 and 310, which mention the `tank-zfs` pool.
- `forge/README.md`: lines 17 and 68, which provision new CTs on `tank-zfs`. Change them to `rpool-zfs`.
