# NUC reinstall runbook: fresh Proxmox on the PM981a

Goal: the NUC (Proxmox node `proxmox`, 192.168.3.90) runs a fresh Proxmox VE install on a Samsung PM981a 1 TB in its
internal M.2 slot. The EFI system partition sits on the same internal disk, so the NUC no longer boots from the USB
enclosure. The node leaves the cluster before the reinstall and joins it again afterwards, under the same name and IP.
Afterwards both nodes keep their guests on the same storage, `rpool-zfs`, so migrations need no `--target-storage` and
HA with ZFS replication becomes possible.

Commands run as root on the host named in each phase. "WSL" means the homeops checkout in WSL. The facts below come
from 2026-12-12; re-check them in P0.

For the next disk swap, the reinstall is no longer needed: [Next time: mirror the pool onto the new disk](#next-time-mirror-the-pool-onto-the-new-disk)
moves the running system to a new NVMe without leaving the cluster.

## Facts this runbook relies on

- **Hardware:** Intel NUC11ATBPE (Pentium Silver N6005, 4 cores, 24 GB). One internal M.2 2280 slot, PCIe Gen3.
- **Disks today:**
  - The internal **Samsung 980 1 TB** (`S649NL0T979794K`) holds all of `rpool` (part1, 928G, 81G allocated).
    SMART: 77% used, 549 TB written, no media errors, long throttled time.
  - A **WD Black SN750 250 GB** (`WDS250G3X0C-00SJG0`) in a StarTech USB-C enclosure (JMicron JMS583) holds the ESP
    (`sda2`, `0F48-374E`, the only entry in `/etc/kernel/proxmox-boot-uuids`) and an empty old rpool partition
    (`sda3`). The enclosure's cable disconnects at the slightest touch; SMART counts 762 unsafe shutdowns.
- **New disk:** a **PM981a 1 TB**, Dell OEM (`MZVLB1T0HBLR-000D1`, SN `S4GXNF0MB12325`, made 2019-11, FW 15302129).
  Its PSID is on the label: the photo is the only copy needed for a PSID revert.
- **Write load:** about 150 GB/day since the last boot (2026-10-03), so 600 TBW lasts about ten years.
- **Proxmox:** pve-manager 9.3.1 on meanie since its 2026-12-12 upgrade (9.2.26 on the NUC), so the 9.3-1 ISO matches. Same apt sources on both: `debian` and `proxmox`
  (no-subscription) enabled; `pve-test`, `pve-enterprise` and `ceph` present but disabled.
- **Cluster:** `Home` = meanie (nodeid 2, 192.168.3.91) + proxmox (nodeid 1, 192.168.3.90) + a QDevice on the Pi
  (`192.168.0.215`, ffsplit). No HA resources, so losing quorum fences nothing.
- **Guests on the NUC**, all on storage `local-data` (pool `rpool`, limited to node `proxmox`):
  - CT 100 `ns2` (privileged, bridge `dns`, 192.168.5.9, pool `critical`, snapshot `predns20260914`)
  - CT 102 `vaultwarden` (pool `network`, plus the every-other-day `backblaze` offsite job by VMID)
  - CT 112 `myspeed` (pool `network`): to be deleted
  - VM 103 `talos2` (control plane, 2 cores pinned to CPUs 0–1, 10 GB, 64G disk, SeaBIOS, MAC `BC:24:11:3B:AC:DE`,
    smbios uuid `f9c1d653-71b3-4c77-8e63-837844386c48`, pool `kube`)
- **Storage:** meanie's guests are on `rpool-zfs` (pool `rpool/data`, blocksize 16k, sparse, limited to node
  `meanie`). The NUC's are on `local-data`, the root of its `rpool`. Different IDs are why migrations between the two
  need `--target-storage` today.
- **meanie headroom:** 28 GB memory available, 331G free on `rpool-zfs`. ns2 and Vaultwarden add 8 GB. talos2 doesn't
  move: it is backed up while stopped and restored in P7.
- **Network:** OVS. `vmbr0` has ports `eno1` and the USB 2.5G NIC `enxfc34972d20b8` (MTU 9000) and the `inband`
  management port (VLAN 3, 192.168.3.90/24, gw 192.168.3.1). The SDN zone `home` puts the vnets `guest` (4),
  `dns` (5), `node` (7), `camera` (10) and `iot` (55) on `vmbr0`.
  Only `enxfc34972d20b8` is cabled (2.5G, `r8152`); `eno1` (`r8169`) has no link.
- **The inband MAC pin** (`ovs_extra set Interface inband mac='"42:11:5a:5e:5c:39"'`) is in the NUC's config but has
  never been booted there: the NUC last booted 2026-10-03, before the pin was fixed. The same form survived a reboot
  on meanie. Never put a backslash in `ovs_extra`.
- **Host extras:**
  - `nut-client` against `ups@192.168.0.221`;
  - `prometheus-node-exporter` on :9100 (scraped by `scrapeconfig-proxmox-hosts.yaml`);
  - `/etc/cron.d/healthchecks-heartbeat` (a ping every 5 min);
  - `smartmontools`;
  - `zfs_arc_max=2487222272` and two blacklists in `/etc/modprobe.d`;
  - nginx proxying :80/:443 to the web UI with the node's Let's Encrypt certificate (ACME through the `vaderrp`
    plugin). `https://proxmox.vaderrp.com/` depends on it; P6.7 restores it.
- **etcd** has three members: talos1 (192.168.7.21), talos2 (.22), talos3 (.23). Talos is pinned to `v1.14.7` in
  `talos/talenv.yaml`.
- **References elsewhere:** Homepage and the edge keep pointing at `proxmox.vaderrp.com` / 192.168.3.90, which do not
  change. That name resolves straight to the NUC (`dns: false` in the edge routes), so browsers reach it on :443
  through the NUC's own nginx.

## P0. Before the day

1. **Check the PM981a in the NUC's enclosure.** The ESP drive is read only at boot and written only by kernel updates,
   so the running NUC does not need it for a few minutes. Don't run `apt` on the NUC until the SN750 is back.
   1. Unplug the enclosure, take the SN750 out, put the PM981a in, and plug the enclosure back into the NUC (mind
      the cable).
   2. `smartctl -a -d sntjmicron /dev/sdX`: Media Errors 0, Available Spare 100%, and a Percentage Used you can
      live with.
   3. `dd if=/dev/sdX of=/dev/null bs=1M count=200`. If it fails with I/O errors, the drive is Opal-locked; do a PSID
      revert on another machine with `sedutil-cli`.
   4. Put the SN750 back in the enclosure and plug it in again.
   5. `proxmox-boot-tool status` lists `0F48-374E` again.
2. **Build the unattended installer ISO** (WSL, in `~/nuc-iso`) and write it to a USB stick with Rufus in DD image
   mode, or Etcher. It needs Proxmox VE 9.3-1 or newer, which can tag the management VLAN.
   1. Download `proxmox-ve_9.3-1.iso` and `SHA256SUMS` from `https://enterprise.proxmox.com/iso/`, then
      `sha256sum -c --ignore-missing SHA256SUMS`.
   2. Write `answer.toml` (mode 600). `root-password-hashed` is the NUC's current root hash
      (`ssh root@192.168.3.90 'getent shadow root | cut -d: -f2'`, piped straight into the file), and
      `root-ssh-keys` is the WSL `~/.ssh/id_rsa.pub`, which the NUC trusts today:
      ```toml
      [global]
      keyboard = "fi"
      country = "fi"
      fqdn = "proxmox.vaderrp.com"
      mailto = "<root's email from /etc/pve/user.cfg>"
      timezone = "Europe/Helsinki"
      root-password-hashed = "<hash>"
      root-ssh-keys = ["<id_rsa.pub>"]

      [network]
      source = "from-answer"
      cidr = "192.168.3.90/24"
      gateway = "192.168.3.1"
      dns = "192.168.5.7"
      filter.ID_NET_NAME_MAC = "enxfc34972d20b8"

      [network.vlan]
      vid = 3

      [network.interface-name-pinning]
      enabled = false

      [disk-setup]
      filesystem = "zfs"
      zfs.raid = "raid0"
      zfs.ashift = 12
      zfs.compress = "on"
      filter.ID_SERIAL = "*S4GXNF0MB12325*"
      ```
      Pinning stays off so that the restored OVS config's `eno1` and `enx…` names still match. The disk filter
      matches only the PM981a's serial: with any other disk the installer stops at a shell instead of wiping it.
   3. In a `debian:trixie` container with `/work` mounted on `~/nuc-iso`, add the `pve-no-subscription` repo and
      install `proxmox-auto-install-assistant xorriso`. Then run
      `proxmox-auto-install-assistant validate-answer answer.toml` and
      `proxmox-auto-install-assistant prepare-iso proxmox-ve_9.3-1.iso --fetch-from iso --answer-file answer.toml`,
      which writes `proxmox-ve_9.3-1-auto-from-iso.iso`.
   4. The prepared ISO holds the root hash: keep it mode 600 and wipe the stick after P4.
3. **Have a monitor and keyboard on the NUC.** Every network step in P4–P5 runs at its console.

## P1. Move the guests off (the NUC is still in the cluster)

From P1.3 to P7.1, talos2 is down. etcd keeps it as a member but then needs both talos1 and talos3, so it tolerates
no failure: a reboot of either one stops the control plane until it is back. During that window:

- don't merge Talos or Kubernetes version PRs (tuppr upgrades nodes when one lands);
- don't reboot, drain or change talos1, talos3, meanie or TrueNAS;
- keep the window short, starting P1.3 only when the rest of the day is clear.

1. **Silence alerts** for the window in Alertmanager: talos2 (`node="talos2"`, `instance=~"192.168.7.22.*"`), etcd
   member alerts, and the NUC's exporter (`instance="192.168.3.90:9100"`). Pause the NUC's check in healthchecks.
2. **Snapshot etcd** (WSL): `talosctl -n 192.168.7.21 etcd snapshot ./etcd-$(date +%F).db`.
3. **Stop talos2 and back it up while it is stopped.** The backup then holds everything etcd on talos2 wrote, its
   votes included, so the restored member rejoins like a node that was switched off for a while. talos2 stays in
   etcd's member list: don't run `etcd leave`, and don't delete its Node.
   1. WSL: `kubectl drain talos2 --ignore-daemonsets --delete-emptydir-data`
   2. On the NUC: `qm shutdown 103`, then wait until `qm status 103` says `stopped`.
   3. On the NUC: `vzdump 103 --storage backups --mode stop`
   4. On the NUC: `pvesm list backups --vmid 103` shows the new backup; note its volid. Verify it in PBS (datastore
      `Backups`, Content, Verify) before P3.
   5. From here on the old talos2 must never run again. A run after the backup would leave the backup older than what
      etcd remembers of talos2.
4. **Move ns2 and Vaultwarden to meanie** (on the NUC). Each restarts once; keepalived moves the DNS VIP to ns1
   meanwhile.
   ```sh
   pct migrate 100 meanie --target-storage rpool-zfs --restart
   pct migrate 102 meanie --target-storage rpool-zfs --restart
   ```
   Check that ns2 answers on 192.168.5.9 and that an ExternalSecret syncs (`just kube sync-es`).
5. **Delete myspeed:** `pct destroy 112 --purge 1`.
6. `pct list` and `qm list` on the NUC show only the stopped VM 103.

## P2. Save the NUC's own configuration

Copy everything to meanie (the 980 also keeps the whole old system until it is wiped). Run it from WSL: the NUC's own
root can't SSH to meanie by IP ("Host key verification failed"), because its known_hosts entry is under the alias
`meanie`.

```sh
ssh root@192.168.3.90 'qm config 103 > /root/vm-103.conf && tar czf - /root/vm-103.conf /etc/network/interfaces \
    /etc/hosts /etc/nut /etc/cron.d/healthchecks-heartbeat /etc/nginx /etc/modprobe.d \
    /etc/default/prometheus-node-exporter /etc/apt/sources.list.d /etc/pve/nodes/proxmox' \
  | ssh root@192.168.3.91 "cat > /root/nuc-backup-$(date +%F).tgz"
```

On meanie: `tar tzf /root/nuc-backup-*.tgz` lists all of it.

## P3. Remove the node from the cluster

Past this point there is no going back to the 980's install: it would boot believing it is still a cluster member.
If the new install fails, the guests stay on meanie, and talos2 can be restored there instead
(`qmrestore <volid> 103 --storage rpool-zfs`, then P7.1 from step 2 on).

1. On meanie: `pvecm status` shows 2 nodes and the QDevice, quorate.
2. On meanie: `pvecm qdevice remove`. Proxmox wants the QDevice gone before nodes are removed or added.
3. On the NUC: `shutdown -h now`.
4. On meanie: `pvecm expected 1`. meanie now holds 1 of 2 votes; without this `/etc/pve` stays read-only. Its guests
   keep running either way.
5. On meanie:
   ```sh
   pvecm delnode proxmox
   cp -a /etc/pve/nodes/proxmox /root/nuc-pve-node-$(date +%F)
   rm -rf /etc/pve/nodes/proxmox
   for h in proxmox proxmox.vaderrp.com 192.168.3.90; do ssh-keygen -f /etc/pve/priv/known_hosts -R "$h"; done
   pvecm status   # 1 node, quorate
   ```

## P4. Swap the disk and install

1. Unplug the USB enclosure, so the installer and the firmware see only the PM981a. Leave the USB NIC plugged in:
   the installer uses it.
2. Take out the 980; label it and keep it. Fit the PM981a, with a thermal pad to the bottom lid.
3. Boot the installer stick in UEFI mode (F10 boot menu). "Automated Installation" starts by itself after 10 seconds
   and installs from the answer file (P0.2): ZFS RAID0 on the PM981a, `proxmox.vaderrp.com` at 192.168.3.90/24 on
   VLAN 3 through `enxfc34972d20b8`. It writes a VLAN-aware `vmbr0` on that NIC with the address on `vmbr0.3`.
   If it stops at a shell, the logs are `/tmp/auto_installer.log` and `/tmp/fetch_answer.log`.
4. After the first boot, `ping -c3 192.168.3.91` at the console. The installer's bridge is roughly this
   (no OVS yet, and only one port, so no loop); write it by hand only if the network didn't come up:
   ```
   auto lo
   iface lo inet loopback

   auto enxfc34972d20b8
   iface enxfc34972d20b8 inet manual

   auto vmbr0
   iface vmbr0 inet manual
       bridge-ports enxfc34972d20b8
       bridge-stp off
       bridge-fd 0
       bridge-vlan-aware yes
       bridge-vids 2-4094

   auto vmbr0.3
   iface vmbr0.3 inet static
       address 192.168.3.90/24
       gateway 192.168.3.1
   ```
   Then `ifreload -a` and `ping -c3 192.168.3.91`.
5. **Update the PM981a's firmware** from Dell 1530.2129 to 1530.5129 ("improved SSD data management to prevent data
   integrity problems"), while the disk holds nothing but the fresh install. It has to happen now: over the USB
   enclosure the JMS583 bridge passes SMART reads but not a firmware download.
   1. The image is `~/pm981a-fw/15305129.bin` in WSL (1,310,720 bytes, SHA-256 `2558b20a4b18824846dcde7ef025795824951f5791385c2ec0d5db0071ba318d`).
      It was cut from Dell's package G4GWG
      (`downloads.dell.com/FOLDER08616185M/2/Samsung-PM981a-512GB-and-1TB-Solid-State-Drive-Firmware_G4GWG_WIN64_1530.5129_A00_01.EXE`,
      SHA-256 `009a9414…3716` as Dell publishes it): it sits inside `MUP_PM981a_15305129.exe`, 512 bytes before its
      `FW_IMAGE_META_SIGNATURE` header. Copy it over: `scp ~/pm981a-fw/15305129.bin root@192.168.3.90:/root/`.
   2. On the NUC: `sha256sum /root/15305129.bin` matches the hash above. `dpkg -l nvme-cli` shows it installed: it
      comes with Proxmox as a dependency of `libpve-storage-perl` (otherwise `apt install nvme-cli`).
   3. `nvme fw-log /dev/nvme0` shows the active slot (`afi`) and `15302129`.
   4. `nvme fw-download /dev/nvme0 --fw=/root/15305129.bin`
   5. `nvme fw-commit /dev/nvme0 --slot=2 --action=1` writes slot 2 and activates it at the next controller reset, so
      slot 1 keeps 15302129. If the drive rejects the image, it says so here and the old firmware stays active: skip
      the rest of this step.
   6. `poweroff`, then power on: a warm reboot may not reset the NVMe controller. Then `nvme fw-log /dev/nvme0` shows
      `afi : 0x2` and `15305129`, `smartctl -i /dev/nvme0` shows the same, and `zpool status rpool` is clean.
      If it still runs 15302129, `nvme fw-commit /dev/nvme0 --slot=2 --action=2` and power-cycle once more. If even
      that leaves it on the old firmware, carry on with it: nothing on the disk depends on the update.

## P5. Base configuration

1. **SSH from WSL:** `ssh-keygen -R 192.168.3.90 -R proxmox.vaderrp.com`, then `ssh root@192.168.3.90`. The answer
   file already installed the key. After the join, the cluster's `authorized_keys` takes over.
2. **Fetch the backup** (WSL):
   `ssh root@192.168.3.91 'cat /root/nuc-backup-*.tgz' | ssh root@192.168.3.90 'cat > /root/nuc-backup.tgz'`, then on
   the NUC `mkdir /root/old && tar xzf /root/nuc-backup.tgz -C /root/old`.
3. **Packages:**
   1. Copy meanie's repo setup and nag patch (WSL). The community-scripts post-install helper does the same but is
      interactive, so it can't run over a plain SSH command:
      ```sh
      ssh root@192.168.3.91 'tar czf - -C / etc/apt/sources.list.d/{ceph,debian,proxmox,pve-enterprise,pve-test}.sources \
          etc/apt/apt.conf.d/no-nag-script usr/local/bin/pve-remove-nag.sh' \
        | ssh root@192.168.3.90 'tar xzf - -C / && apt-get update && apt-get -y full-upgrade'
      ```
      The nag hook calls `/usr/local/bin/pve-remove-nag.sh`; without it every apt run fails in `DPkg::Post-Invoke`.
   2. Compare with the old sources:
      `grep -H -E '^(Types|URIs|Suites|Components|Enabled):' /etc/apt/sources.list.d/*.sources` and the same on
      `/root/old/etc/apt/sources.list.d/*.sources` (ignore the old `.bak`/`.dpkg-old` files). The same repos should be
      enabled: `debian` and `proxmox` (no-subscription); `pve-test`, `pve-enterprise` and `ceph` disabled. Then `apt update` runs cleanly, and `pveversion` on the NUC equals
      `pveversion` on meanie.
   3. `apt install openvswitch-switch corosync-qdevice nut-client prometheus-node-exporter smartmontools`
4. **Restore the files:**
   - `/etc/nut/{nut.conf,upsmon.conf,upssched.conf}`, then `systemctl restart nut-monitor`;
   - `/etc/cron.d/healthchecks-heartbeat`;
   - `/etc/default/prometheus-node-exporter`;
   - `/etc/modprobe.d/*`, then `update-initramfs -u -k all`;
   - `/etc/hosts` without the stale `pqd` line;
5. **Restore the OVS network.** On 2026-12-12 this ran remotely as a `systemd-run` script that did steps 2 and 3,
   pinged the gateway and meanie, and on failure put `/root/interfaces.installer` back, ran
   `ovs-vsctl --if-exists del-br vmbr0; ifreload -a`, and rebooted if even that left it offline. By hand, at the
   console:
   1. Check that `ip -br link` still shows `eno1` and `enxfc34972d20b8`.
   2. Copy `/root/old/etc/network/interfaces` into place. Keep its `source /etc/network/interfaces.d/*` line; the SDN
      file returns after the join.
   3. Delete the temporary Linux bridge first: ifupdown2 can't turn a live Linux bridge into an OVS bridge of the
      same name. `ip link del vmbr0.3; ip link del vmbr0; ifreload -a`
   4. `ip -br addr show inband` has 192.168.3.90 and MAC `42:11:5a:5e:5c:39`.
6. **Reboot once** and check that `inband` comes up with its address and MAC. This is the first boot of
   the MAC pin on the NUC. If it fails, comment out the `ovs_extra` line and `ifreload -a`.
7. `proxmox-boot-tool status` lists one ESP, on the PM981a.

## P6. Join the cluster

1. Join over SSH, so no password is needed (WSL):
   ```sh
   pub=$(ssh root@192.168.3.90 cat /root/.ssh/id_rsa.pub)
   ssh root@192.168.3.91 "echo '$pub' >> /etc/pve/priv/authorized_keys"
   ssh root@192.168.3.91 'cat /etc/ssh/ssh_host_*_key.pub' | sed 's/^/192.168.3.91,meanie /' \
     | ssh root@192.168.3.90 'cat >> /root/.ssh/known_hosts'
   ssh root@192.168.3.90 'pvecm add 192.168.3.91 --link0 192.168.3.90 --use_ssh 1'
   ```
   Then remove the old NUC's `root@proxmox` key from `/etc/pve/priv/authorized_keys` (back the file up first).
   Without `--use_ssh`, `pvecm add` asks for meanie's root password and its fingerprint instead.
2. On meanie: `pvecm status` shows 2 nodes, quorate.
3. **SDN:** `pvesh set /cluster/sdn` applies it. The NUC then has `/etc/network/interfaces.d/sdn`, and
   `ip -br link show node` exists.
4. **Storage:** make `rpool-zfs` the guest storage on both nodes and retire `local-data`. The installer's own
   `local-zfs` entry is already gone, replaced by the cluster's `storage.cfg`. The installer named the pool `rpool`
   and created `rpool/data`, the same as on meanie.
   ```sh
   pvesm set rpool-zfs --delete nodes   # every node, future ones included
   pvesm remove local-data              # nothing uses it since P3
   ```
   On the NUC, `pvesm status` shows `rpool-zfs` and `local` active.
5. **QDevice:** on meanie `pvecm qdevice setup 192.168.0.215 --force`. Then `pvecm status` shows 3 expected votes and
   the flags `Quorate Qdevice`.
6. **SSH:** `ssh root@192.168.3.90 true` from WSL, and `ssh proxmox true` from meanie. Migrations check the host key
   against `/etc/pve/nodes/proxmox/ssh_known_hosts`, which the join fills in; a plain `ssh proxmox` on meanie reads
   `/root/.ssh/known_hosts`, so add the NUC's new key there after checking its fingerprint.
7. **nginx and the certificate**, which `https://proxmox.vaderrp.com/` depends on (its A record points at the NUC,
   not the edge). This comes after the join: `pvecm add` replaces the node's `/etc/pve`, so a certificate or ACME
   setting written before it is lost. The old files are still in `/root/old`. nginx proxies :80/:443 to pveproxy on
   :8006 with the node's Let's Encrypt certificate, and ACME renews it through the cluster's `vaderrp` plugin:
   ```sh
   pvenode config set --acme account=default --acmedomain0 proxmox.vaderrp.com,plugin=vaderrp
   pvenode cert set /root/old/etc/pve/nodes/proxmox/pveproxy-ssl.pem /root/old/etc/pve/nodes/proxmox/pveproxy-ssl.key --force 1
   systemctl restart pveproxy   # cert set --restart didn't take on 2026-12-12
   apt install nginx && install -m 644 /root/old/etc/nginx/sites-available/default /etc/nginx/sites-available/default
   nginx -t && systemctl restart nginx
   ```
   If the old certificate has expired, `pvenode acme cert order` instead of `cert set`.

## P7. Guests back

1. **Restore talos2** from the P1.3 backup:
   1. On the NUC: `qmrestore <volid> 103 --storage rpool-zfs`. The restore keeps the MAC (talos2's config selects
      its interface by it), the smbios UUID and the CPU pinning.
   2. The restored config still names `local:iso/metal-amd64-grub.iso`, which the new `local` storage doesn't have, so
      the VM wouldn't start: `qm set 103 --delete ide2 --boot 'order=scsi0;net0'`
   3. `pvesh get /pools --poolid kube` lists 103. If not, `pvesh set /pools --poolid kube --vms 103`.
   4. `qm start 103`.
   5. WSL: `talosctl -n 192.168.7.21 etcd members` lists three members, and `talosctl -n 192.168.7.22 service etcd`
      is Running. talos2 catches up from the leader by itself.
   6. WSL, from a fresh-`main` worktree (`mise trust` it first, or `just` waits on a prompt):
      `just talos apply-node 192.168.7.22 --dry-run`. The name `talos2` doesn't resolve from WSL. Apply without
      `--dry-run` only if it shows changes. Then `kubectl uncordon talos2`.
   7. `kubectl get node talos2 --show-labels` is Ready and has `vaderrp.com/hypervisor=nuc`.
2. **ns2 and Vaultwarden back** (on meanie):
   ```sh
   pct migrate 100 proxmox --restart
   pct migrate 102 proxmox --restart
   ```
3. Expire the silences and resume the healthchecks check. The NUC's exporter target comes back on :9100
   (Prometheus job `proxmox-hosts`, `instance="nuc"`).

## P8. Afterwards

- **myspeed:** its edge route is gone from git (#2254). `just forge apply-edge` then has edge-dns-sync delete the
  record.
- **Backups:** the next runs of the `critical`, `network` and `kube` jobs, and the Vaultwarden offsite job, include
  100, 102 and 103.
- **HA (later):** with `rpool-zfs` on both nodes, add replication jobs (`pvesr`, every 15 minutes say) for the guests
  HA should manage, then make them HA resources. A guest recovered on the other node loses up to one interval of
  writes.
- **Old disks:** the SN750 and its enclosure are free (replace the cable before reusing them). Keep the 980 until
  nothing is missing, then wipe it.

## Next time: mirror the pool onto the new disk

Since 2026-12-12 the NUC's root is a single-disk ZFS pool with its ESP on the same disk, so it can move to a new
NVMe while Proxmox keeps running. ZFS mirrors the pool onto the new disk, `proxmox-boot-tool` makes it bootable, and
the disks swap during one short shutdown. Node name, IP, cluster membership, certificates, nginx and guests all stay
as they are, so P2–P7 don't apply. The layout on 2026-12-13:

- `nvme0n1`, the PM981a, 953.9 GB: p1 BIOS boot (1007 KiB), p2 ESP (1 GiB, `6306-C621`, the only entry in
  `/etc/kernel/proxmox-boot-uuids`), p3 ZFS (952.9 GiB, sectors 2099200–2000409230).
- `rpool` on `/dev/disk/by-id/nvme-eui.344758304db123250025384600000001-part3`, 13.6 GB allocated, `ashift=12`,
  `autoexpand=off`.
- systemd-boot: UEFI entries `Linux Boot Manager` and `UEFI OS` (the fallback `\EFI\BOOT\BOOTX64.EFI`).

Needs:

- A new NVMe **at least as large as the PM981a**: `zpool attach` refuses a smaller device. For a smaller disk, use
  the reinstall above or `zfs send | zfs receive`.
- A USB enclosure for the new disk while it mirrors. The StarTech one holds the Ventoy rescue drive, and its cable
  drops at a touch; a dropped link mid-resilver only restarts the resilver, but a second enclosure is simpler.
- The new disk's firmware and SMART checked first, as in P0 and P4.5.

Steps, on the NUC unless noted:

1. **Find the new disk:** `lsblk -o NAME,SIZE,MODEL,SERIAL,TRAN` shows it as `sdX` with `TRAN` `usb`. Use its
   `/dev/disk/by-id/usb-…` names below, and double-check the serial: every later step writes to it.
2. **Copy the partition table, then give the copy new GUIDs:**
   ```sh
   sgdisk /dev/nvme0n1 -R /dev/sdX   # replicate nvme0n1's table onto sdX
   sgdisk -G /dev/sdX
   ```
   For a larger disk, stretch p3 to the end before the attach:
   `sgdisk -d 3 -n 3:2099200:0 -t 3:BF01 /dev/sdX`.
3. **Mirror the pool:**
   ```sh
   zpool attach rpool /dev/disk/by-id/nvme-eui.344758304db123250025384600000001-part3 /dev/disk/by-id/usb-<new>-part3
   ```
   `zpool status rpool` shows the resilver; it copies only allocated data, minutes for ~14 GB. Wait for `mirror-0`
   with both members `ONLINE` and `resilvered … with 0 errors`.
4. **Make the new disk bootable:** `proxmox-boot-tool format /dev/sdX2`, then `proxmox-boot-tool init /dev/sdX2`.
   `proxmox-boot-tool status` lists both ESPs with the current kernels.
5. **Scrub:** `zpool scrub rpool`, then `zpool status rpool` shows 0 errors.
6. **Prepare the shutdown.** talos2 goes down with the NUC, the same exposure as P1 for a much shorter window:
   silence alerts (P1.1), snapshot etcd (P1.2), drain talos2 (P1.3.1) and `qm shutdown 103`. Move ns2 and Vaultwarden
   to meanie (P1.4), or accept them being down for the swap: ns1 holds the DNS VIP meanwhile. No vzdump is needed;
   the pool moves with the disk.
7. **Swap the disks:** `shutdown -h now`, put the new disk in the M.2 slot and keep the old one aside, then power on.
   The pool stays mirrored through the swap, so the old disk is a working fallback until step 8. If the NUC doesn't
   boot on its own, pick the NVMe in the F10 boot menu, then tidy the entries with `efibootmgr`.
8. **Drop the old disk from the pool and the boot list:**
   ```sh
   zpool status rpool            # DEGRADED, the old member UNAVAIL; note its name or GUID
   zpool detach rpool <old member>
   proxmox-boot-tool clean       # forgets the missing ESP
   proxmox-boot-tool status      # one ESP, the new disk's
   ```
   For a larger disk: `zpool online -e rpool /dev/disk/by-id/nvme-<new>-part3`. The new disk's by-id name is now
   `nvme-…`; ZFS finds pool members by label, so the change of path needs nothing.
9. **Bring talos2 back:** `qm start 103` if it isn't running, `kubectl uncordon talos2`, check etcd as in P7, move
   ns2 and Vaultwarden back if they moved, and expire the silences.
