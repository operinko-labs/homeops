# nixos/: hosts defined with NixOS

Each host is `hosts/<name>.nix` plus the modules it imports. `modules/base.nix` is shared by all of them (SSH, garbage
collection), `modules/node-vlan.nix` gives the OpenBao nodes their static address and root key, and `modules/lxc.nix` adds
what a Proxmox container needs.

| Host | What it is | Module |
|---|---|---|
| `bao1` | OpenBao Raft voter, LXC on meanie | `modules/openbao.nix` |
| `bao2` | OpenBao Raft voter, LXC on the NUC | `modules/openbao.nix` |
| `bao3` | OpenBao Raft voter, VM on TrueNAS | `modules/openbao.nix` |
| `wg-haproxy` | the UpCloud VPS: mail relay and public entrypoint | `modules/vps.nix` |

| Command | What it does |
|---|---|
| `just nixos build <host>` | builds the host, touches nothing |
| `just nixos deploy <host>` | builds, copies the missing store paths over SSH, activates |
| `just nixos image <host>` | writes a Proxmox template (`~/nixos-bao2.tar.xz`) or, for a VM, a whole disk (`~/nixos-bao3.img.xz`) |
| `just nixos test` | runs the VM tests (needs `/dev/kvm`, which WSL has) |
| `just nixos update` | moves `flake.lock` to the newest nixpkgs of the release |

Run them from WSL. Nix runs in Docker (`nixos.sh`) with its store in the Docker volume `homeops-nix`, so there is
nothing to install. The container sees `nixos/`, `openbao/`, `vps/config/` and `.minijinja.toml`, without gitignored files, and no
SSH keys.

## What is not in Git

- **The container itself:** VMID, cores, memory, disk and MAC are in Proxmox. The `pct create` line is below.
- **Secrets:** the seal key, the snapshot credentials, the cert-sync key and the VPS's WireGuard key are placed by hand.
  Never put one in a `.nix` file: the Nix store is readable by every user on the host.
- **The Raft data:** a new node gets it from the leader.

## How the OpenBao module relates to openbao/

It renders `openbao/config/*.j2` and runs `openbao/config/*.sh` as they are, and reads the addresses and the seal key id
from `openbao/mod.just`. A change there reaches the Debian nodes through `apply-node` and a NixOS node through
`deploy`. `just openbao apply-node <n>` notices a NixOS node and calls `deploy`, so `just openbao upgrade` works with a
mix of both. The systemd units and timers are the exception: `modules/openbao.nix` has its own copy, so change both.

OpenBao comes from nixpkgs. If its version is not the one in `openbao/versions.env`, the build fails, and
`just openbao upgrade` stops before it touches a node. Run `just nixos update` and commit `flake.lock`. If nixpkgs does
not have the version yet, wait for it.

`deploy` restarts OpenBao only when its binary or config changed, and only while the other two nodes are healthy. To
undo a deploy, run this on the host with the number of an older generation, then `systemctl restart openbao` if its
version or config differs:

```sh
nix-env -p /nix/var/nix/profiles/system --switch-generation <N> \
  && /nix/var/nix/profiles/system/bin/switch-to-configuration switch
```

## Replace the Debian bao2 with NixOS

Done on 2026-12-28, and CT 107 is destroyed. These are the steps to do it again for another node.

This is "Replace one dead node" from `openbao/README.md`, done on purpose. The new container is CT 141, with bao2's
address, MAC and SSH host keys. From step 3 until step 5 has finished, the cluster runs on two nodes and tolerates no
failure, so don't reboot meanie or TrueNAS then.

1. **Prepare** (WSL). Bring the cluster to the pinned version first, so that the new node joins peers of its own version:

    ```sh
    just openbao upgrade
    just nixos test
    just nixos image bao2
    scp ~/nixos-bao2.tar.xz root@192.168.3.90:/var/lib/vz/template/cache/
    ```

2. **Create CT 141 with its network link down** (on the NUC) and check that OpenBao's systemd sandbox works in an
   unprivileged LXC. The VM test can't show that.

    ```sh
    pct create 141 local:vztmpl/nixos-bao2.tar.xz --hostname bao2 --ostype unmanaged --unprivileged 1 \
      --features nesting=1 --rootfs rpool-zfs:8 --cores 1 --memory 1024 --swap 512 --tags 7.41 \
      --net0 name=eth0,bridge=node,hwaddr=BC:24:11:28:DA:23,type=veth,link_down=1
    pct start 141
    in141() { pct exec 141 -- /run/current-system/sw/bin/bash -lc "$1"; }
    in141 'systemctl start openbao-sandbox-check && echo sandbox OK'
    in141 'nft list ruleset | grep 8201'
    in141 'systemctl --failed'      # only systemd-networkd-wait-online, because the link is down
    pct shutdown 141
    ```

    If a check fails, stop here: bao2 has not been touched. `pct destroy 141` cleans up.

3. **Take the old bao2 out** (WSL, with an admin login). If `just openbao status` shows bao2 as the active node, run
   `BAO_ADDR=https://bao2.vaderrp.com:8200 bao operator step-down` first.

    ```sh
    just openbao snapshot
    ssh root@192.168.3.90 'pct shutdown 107 && pct set 107 --onboot 0'
    bao operator raft remove-peer bao2
    ```

    CT 107 must not run again after this.

4. **Copy the secrets** from CT 107 to CT 141 (on the NUC). They go from one container to the other without touching
   the workstation:

    ```sh
    pct mount 107; pct mount 141
    tar -C /var/lib/lxc/107/rootfs --numeric-owner -cf - etc/openbao/{unseal,secrets,tls} \
        --no-recursion root/.ssh root/.ssh/{bao-cert-sync,known_hosts} etc/ssh/ssh_host_{ed25519,rsa}_key{,.pub} \
      | tar -C /var/lib/lxc/141/rootfs --numeric-owner -xpf -
    pct unmount 107; pct unmount 141
    ```

    The `openbao` user has another uid on NixOS. systemd-tmpfiles corrects the ownership at boot.

5. **Start it** (on the NUC). It unseals itself and joins through `retry_join`.

    ```sh
    pct set 141 --onboot 1 --net0 name=eth0,bridge=node,hwaddr=BC:24:11:28:DA:23,type=veth
    pct start 141
    ```

6. **Check** (WSL): `just openbao status` shows three voters and one leader, `just nixos deploy bao2` finds nothing to
   restart, and `BAO_TOKEN=… BAO_SNAPSHOT_CHECK=1 just openbao smoke` passes.
7. **Clean up:** `pct destroy 107 --purge` on the NUC, because it still holds the seal key and Raft data.

**Going back to Debian** at any point after step 3: stop CT 141, run `bao operator raft remove-peer bao2` if it had
joined, and provision bao2 again as `openbao/README.md` describes. Don't start CT 107: its Raft state is out of date.

### The same for bao1

Done on 2026-12-29: 76 seconds from stopping CT 140 until the cluster had three voters again. The steps are the same, on
meanie (192.168.3.91) instead of the NUC, with these values:

| | bao2 | bao1 |
|---|---|---|
| Old and new container | CT 107, CT 141 | CT 140, CT 142 |
| MAC | `BC:24:11:28:DA:23` | `BC:24:11:9A:8C:43` |
| Tag | `7.41` | `7.40` |
| Must stay up from step 3 to 5 | meanie, TrueNAS | the NUC, TrueNAS |

- **Before step 3**, let bao2 lead and take a snapshot there. A step-down can also elect bao3; then step that one down too.
- **In step 3, disconnect the old container** after its shutdown:
  `pct set 140 --onboot 0 --net0 name=eth0,bridge=node,hwaddr=BC:24:11:9A:8C:43,type=veth,link_down=1`. `update-lxcs.sh` on meanie
  starts every stopped container on Sundays at 06:00, and CT 140 would come back with bao1's address and old Raft data.
- That script skips NixOS containers, so bao1's OS is updated by `just nixos update` and `just nixos deploy bao1`.

### The same for bao3

Done on 2027-01-02: 69 seconds from stopping the VM until the cluster had three voters again. bao3 is VM 8 on TrueNAS, so
it gets a new disk instead of a new container. The VM keeps its MAC and UEFI settings. meanie and the NUC must stay up from
step 2 to 4. The VM's own screen can't log in, because root has no password.

1. **Prepare** (WSL). bao1 or bao2 must lead. Write the image to a new zvol, which leaves bao3 alone:

    ```sh
    just nixos image bao3
    nas=truenas_admin@192.168.0.221
    ssh $nas 'sudo midclt call pool.dataset.create "{\"name\":\"Nakkiallas/Nodepool/bao3-nixos\",\"type\":\"VOLUME\",\"volsize\":17179869184,\"sparse\":true,\"volblocksize\":\"16K\"}"'
    xz -dc ~/nixos-bao3.img.xz | ssh $nas 'sudo dd of=/dev/zvol/Nakkiallas/Nodepool/bao3-nixos bs=1M iflag=fullblock conv=nocreat,fsync'
    ```

2. **Stop the old bao3** (WSL): `just openbao snapshot`, then `ssh $nas 'sudo midclt call -j vm.stop 8'`.
3. **Copy the secrets** (root shell on TrueNAS). It doesn't show a zvol's partitions, so go through loop devices. The old
   root is partition 1, the new one partition 2.

    ```sh
    cd /run && mkdir -p bao-old bao-new
    old=$(losetup -rfP --show /dev/zvol/Nakkiallas/Nodepool/bao3)
    new=$(losetup -fP --show /dev/zvol/Nakkiallas/Nodepool/bao3-nixos)
    mount -o ro,noload ${old}p1 bao-old; mount ${new}p2 bao-new
    tar -C bao-old --numeric-owner -cf - etc/openbao/{unseal,secrets,tls} \
        --no-recursion root/.ssh root/.ssh/{bao-cert-sync,known_hosts} etc/ssh/ssh_host_{ed25519,rsa}_key{,.pub} \
      | tar -C bao-new --numeric-owner -xpf -
    umount bao-old bao-new; losetup -d $old $new; rmdir bao-old bao-new
    ```

4. **Swap:** run `bao operator raft remove-peer bao3` (WSL, with an admin login). Until then `vm.start 8` brings the old bao3
   back; after it, the old disk must not boot again. Then start the VM on the new disk (root shell on TrueNAS). The disk is
   device 56 of VM 8 (`midclt call vm.query`):

    ```sh
    midclt call vm.device.update 56 '{"attributes": {"dtype": "DISK", "type": "VIRTIO", "path": "/dev/zvol/Nakkiallas/Nodepool/bao3-nixos"}}'
    midclt call vm.start 8
    ```

5. **Check** as in step 6 for bao2. Then let bao3 lead and run `just openbao snapshot`, so a real backup from it is proven.
   A step-down only moved the lead between bao1 and bao2, so stop `openbao` on the standby of those two, step the leader
   down, and start the standby again.
6. **Clean up:** delete the old zvol, because it still holds the seal key and Raft data.

## The VPS

`modules/vps.nix` reads `haproxy.cfg`, `postfix-main.cf`, `wg0.conf.j2` and `homeops-rtc.nft` from `vps/config/`. Change them
there, then `just nixos deploy wg-haproxy`. The firewall opens every port haproxy binds.

- **Updates are not automatic.** Run `just nixos update`, commit `flake.lock` and `just nixos deploy wg-haproxy`. A new
  kernel needs a reboot after that.
- **fail2ban only watches sshd.** Postfix only listens in the tunnel, and haproxy limits Forgejo's SSH port itself.
- **Forwarding is filtered.** Only tunnel peers and the MatrixRTC port are forwarded.
- **Root has no password**, so UpCloud's web console can't log in. If SSH breaks, attach the disk to another server.

A change to the WireGuard peers alone is synced in place. After a boot, haproxy can hold a backend down for a minute
(`inter 30s`, `rise 2`).

## Rebuild the VPS

The VPS moved from Ubuntu to NixOS on 2026-12-29 this way, with 2 min 20 s of downtime. A new disk is built here, tried
on a temporary server and swapped into the VPS, which keeps its addresses and reverse DNS. Never run two servers with the
WireGuard key at once. Don't delete the VPS or its network interface: its IPv4 has the release policy `release`.

1. **Build and import** (WSL): `just nixos test`, then `just nixos image wg-haproxy`. Create an empty 10 GB storage in
   `fi-hel2` and import the file into it. The control panel only imports from a URL; the API takes a direct upload
   (`POST /1.3/storage/<uuid>/import` with `{"storage_import": {"source": "direct_upload"}}`, then `curl -X PUT
   --data-binary @nixos-wg-haproxy.img.xz -H 'Content-Type: application/x-xz' <direct_upload_url>`). The import's
   `sha256sum` is that of the unpacked image.
2. **Try it on a temporary server** in the same zone and on the same plan, with that storage as its disk:
    - `ssh -i ~/.ssh/id_ed25519_erinko -p 2222 root@<temporary IP>` works, and `systemctl --failed` lists only `postfix-setup`.
    - Place the secrets, then shut it down, detach the disk and don't start it again. The tunnel starts at the next boot.
      If the old VPS is gone, skip the host keys; clients then see new ones.

      ```sh
      new='ssh -i ~/.ssh/id_ed25519_erinko -p 2222 root@<temporary IP>'
      bash openbao/infra-get.sh vps vps_wg_private_key | $new 'umask 077; cat > /etc/wireguard/wg0.key'
      ssh -p 2222 root@212.147.241.182 'tar -C /etc/ssh -cf - ssh_host_{ed25519,rsa}_key{,.pub}' | $new 'tar -C /etc/ssh -xpf -'
      $new poweroff
      ```

3. **Swap:** check that `postqueue -p` on the VPS is empty, stop the VPS, detach its disk, attach the new one at `virtio:0`
   and start it. To go back, do the same with the old disk.
4. **Check:** `wg show wg0 latest-handshakes` has all five peers, mail goes both ways, `https://forgejo.vaderrp.com` and
   `git fetch` over SSH work from outside, and `just nixos deploy wg-haproxy` finds nothing to change.
5. **Clean up:** delete the temporary server and the old disk.
