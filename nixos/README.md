# nixos/: hosts defined with NixOS

Each host is `hosts/<name>.nix` plus the modules it imports. `modules/base.nix` is shared by all of them (SSH, garbage
collection), and `modules/lxc.nix` adds what a Proxmox container needs.

| Host | What it is | Module |
|---|---|---|
| `bao2` | OpenBao Raft voter, LXC on the NUC | `modules/openbao.nix` |
| `wg-haproxy` | the UpCloud VPS; not live yet, see the last section | `modules/vps.nix` |

| Command | What it does |
|---|---|
| `just nixos build <host>` | builds the host, touches nothing |
| `just nixos deploy <host>` | builds, copies the missing store paths over SSH, activates |
| `just nixos image <host>` | writes a Proxmox template (`~/nixos-bao2.tar.xz`) or a whole disk (`~/nixos-wg-haproxy.img.xz`) |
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

## How the VPS module relates to vps/

It reads `haproxy.cfg`, `postfix-main.cf`, `wg0.conf.j2` and `homeops-rtc.nft` from `vps/config/`, so Ubuntu and NixOS run
the same config until the swap. The firewall opens every port haproxy binds. What differs from Ubuntu:

- **Updates are not automatic.** Ubuntu installs security fixes itself and reboots at 04:30. Here, run `just nixos update`,
  commit `flake.lock` and `just nixos deploy wg-haproxy`. A new kernel needs a reboot after that.
- **fail2ban only watches sshd.** The haproxy filter never matched a log line, and Postfix only listens in the tunnel.
- **Forwarding is filtered.** Ubuntu forwards anything. Here only tunnel peers and the MatrixRTC port are forwarded.
- The NAT rule that lets tunnel peers reach the internet was only in the VPS's saved iptables rules. It is in the module now.

A change to the WireGuard peers alone is synced in place. After a boot, haproxy can hold a backend down for a minute
(`inter 30s`, `rise 2`), as on Ubuntu.

## Replace the Ubuntu VPS with NixOS

The new disk is built here, tried on a temporary server and then swapped into the existing one. The Ubuntu disk stays as
the way back. Mail, public Forgejo and MatrixRTC are down during step 3. Both disks hold the same WireGuard key, so never
run both with it at once.

1. **Build and import** (WSL): `just nixos test`, then `just nixos image wg-haproxy`. Create an empty 10 GB storage in the
   VPS's zone and import the file into it. The control panel only imports from a URL; the API takes a direct upload
   (`POST /1.3/storage/<uuid>/import` with `"source": "direct_upload"`, then `curl -XPUT --data-binary @nixos-wg-haproxy.img.xz
   -H 'Content-Type: application/x-xz' <direct_upload_url>`).
2. **Try it on a temporary server** in the same zone, with that storage as its boot disk:
    - `ssh -i ~/.ssh/id_ed25519_erinko -p 2222 root@<temporary IP>` works, and `systemctl --failed` lists only `postfix-setup`.
    - Stop and start it once and check that it keeps its public IPv4. UpCloud's docs don't say. If it changes, stop here.
    - Place the secrets, then shut it down and don't start it again. The tunnel starts at the next boot:

      ```sh
      new='ssh -i ~/.ssh/id_ed25519_erinko -p 2222 root@<temporary IP>'
      bash openbao/infra-get.sh vps vps_wg_private_key | $new 'umask 077; cat > /etc/wireguard/wg0.key'
      ssh -p 2222 root@212.147.241.182 'tar -C /etc/ssh -cf - ssh_host_{ed25519,rsa}_key{,.pub}' | $new 'tar -C /etc/ssh -xpf -'
      $new poweroff
      ```

3. **Swap:** check that `postqueue -p` on the VPS is empty, stop the VPS, detach its Ubuntu disk, attach the new one as the boot disk
   and start it.
4. **Check:** `wg show wg0 latest-handshakes` has all five peers, mail goes both ways, `https://forgejo.vaderrp.com` and
   `git fetch` over SSH work from outside, and `just nixos deploy wg-haproxy` finds nothing to change.
5. **Clean up** after a week: delete the temporary server and the Ubuntu disk, and retire `just vps apply`.

**Going back:** stop the VPS, attach the Ubuntu disk as the boot disk again and start it.
