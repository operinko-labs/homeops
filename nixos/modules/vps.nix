# The public relay in front of the cluster: haproxy inbound, Postfix outbound,
# WireGuard home. The NixOS counterpart of vps/apply.sh: it reads the same files
# from vps/config/, so Ubuntu and NixOS run the same config.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.homeops.vps;
  read = name: builtins.readFile (../../vps/config + "/${name}");
  lines = lib.splitString "\n";

  haproxyCfg = read "haproxy.cfg";
  # Every port haproxy binds is public.
  haproxyPorts = lib.unique (
    map lib.toInt (lib.concatLists (lib.filter lib.isList (builtins.split "\n *bind :::([0-9]+)" haproxyCfg)))
  );

  # main.cf as an attribute set. The module wants lists for these keys.
  listKeys = [
    "mydestination"
    "mynetworks"
    "relay_domains"
    "relayhost"
  ];
  mainCf = lib.listToAttrs (
    map (
      line:
      let
        kv = builtins.match "([A-Za-z_]+) *= *(.*)" line;
        name = lib.head kv;
        value = lib.trim (lib.last kv);
      in
      lib.nameValuePair name (
        if lib.elem name listKeys then
          lib.filter (v: v != "") (lib.splitString " " value)
        else if name == "message_size_limit" then
          lib.toInt value
        else
          value
      )
    ) (lib.filter (l: l != "" && !lib.hasPrefix "#" l) (lines (read "postfix-main.cf")))
  );

  wgKey = "/etc/wireguard/wg0.key";
  wgRender = ''
    umask 077
    install -m 600 /etc/homeops/wg0.conf.in /run/wg0/wg0.conf
    replace-secret @KEY@ ${wgKey} /run/wg0/wg0.conf
  '';
in
{
  options.homeops.vps = {
    publicInterface = lib.mkOption {
      type = lib.types.str;
      default = "eth0";
    };
    wireguardConfig = lib.mkOption {
      type = lib.types.str;
      default = lib.replaceStrings [ "{{ vps_wg_private_key }}" ] [ "@KEY@" ] (read "wg0.conf.j2");
      description = "wg-quick config, with @KEY@ for the private key.";
    };
  };

  config = {
    time.timeZone = "Europe/Helsinki";

    # --- haproxy
    services.haproxy = {
      enable = true;
      # It binds as root, then drops to `user haproxy` and its chroot itself.
      # Linux only lets it share port 25 with Postfix when both bind as one user.
      user = "root";
      group = "root";
      config = haproxyCfg;
    };
    users.users.haproxy = {
      isSystemUser = true;
      group = "haproxy";
    };
    users.groups.haproxy = { };
    systemd.services.haproxy = {
      # Before the tunnel is up its checks mark every backend down for a minute.
      after = [ "wg0.service" ];
      # The module leaves a running haproxy on its old config.
      reloadTriggers = [ config.environment.etc."haproxy.cfg".source ];
      serviceConfig = {
        # The module sets it for an unprivileged start. With it, setuid() fails.
        NoNewPrivileges = lib.mkForce false;
        StateDirectory = "haproxy";
        # `log /dev/log` from inside the chroot.
        BindReadOnlyPaths = "/run/systemd/journal/dev-log:/var/lib/haproxy/dev/log";
      };
    };
    system.checks = [
      (pkgs.runCommand "haproxy-check" { } ''
        # The build has no haproxy user to look up.
        sed -E '/^ *(user|group) haproxy$/d' ${config.environment.etc."haproxy.cfg".source} > haproxy.cfg
        ${lib.getExe config.services.haproxy.package} -c -f haproxy.cfg
        touch $out
      '')
    ];

    # --- Postfix, on the tunnel address only
    services.postfix = {
      enable = true;
      postmasterAlias = ""; # no local delivery
      settings.main = mainCf;
    };
    # Both fail while the tunnel address is missing.
    systemd.services.postfix-setup = {
      after = [ "wg0.service" ];
      wants = [ "wg0.service" ];
    };
    systemd.services.postfix = {
      after = [ "wg0.service" ];
      serviceConfig.RestartSec = 5;
    };

    # --- WireGuard. The private key is placed by hand and never enters the Nix store.
    systemd.tmpfiles.rules = [
      "d /etc/wireguard 0700 root root -"
      "z ${wgKey} 0400 root root -"
    ];
    environment.systemPackages = [ pkgs.wireguard-tools ];
    environment.etc."homeops/wg0.conf.in".text = cfg.wireguardConfig;
    systemd.services.wg0 = {
      description = "WireGuard tunnels to the cluster and the edge";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      unitConfig.ConditionPathExists = wgKey;
      path = [
        pkgs.iproute2
        pkgs.replace-secret
        pkgs.wireguard-tools
      ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        RuntimeDirectory = "wg0";
        RuntimeDirectoryMode = "0700";
      };
      script = ''
        ${wgRender}
        wg-quick up /run/wg0/wg0.conf
      '';
      # Not `wg-quick down`: its PostDown fails on the route that went with the link.
      preStop = "ip link delete wg0";
      # A restart drops every tunnel's session, and idle ones take minutes to
      # handshake again. So a change to the peers alone is synced in place.
      reload = ''
        ${wgRender}
        wg-quick strip /run/wg0/wg0.conf > /run/wg0/stripped
        wg syncconf wg0 /run/wg0/stripped
      '';
      restartTriggers = [ (lib.head (lib.splitString "[Peer]" cfg.wireguardConfig)) ];
      reloadTriggers = [ cfg.wireguardConfig ];
    };

    # --- firewall and forwarding
    boot.kernel.sysctl."net.ipv4.ip_forward" = 1;
    networking.firewall = {
      allowedTCPPorts = haproxyPorts;
      allowedUDPPorts = [ 51820 ];
      trustedInterfaces = [ "wg0" ];
      # Forward only for tunnel peers, and what homeops-rtc.nft sends to LiveKit.
      filterForward = true;
      extraForwardRules = ''
        iifname "wg0" oifname { "wg0", "${cfg.publicInterface}" } accept
      '';
    };
    networking.nftables = {
      enable = true;
      # Both tables replace themselves, and a flush would drop fail2ban's bans.
      flushRuleset = false;
      ruleset = lib.replaceStrings [ ''"eth0"'' ] [ ''"${cfg.publicInterface}"'' ] ''
        ${read "homeops-rtc.nft"}
        # Tunnel peers may reach the internet through this host.
        table ip homeops_nat
        delete table ip homeops_nat
        table ip homeops_nat {
          chain postrouting {
            type nat hook postrouting priority srcnat; policy accept;
            ip saddr 172.16.8.0/24 oifname "eth0" masquerade
          }
        }
      '';
    };

    # --- fail2ban, for this host's own sshd. haproxy limits Forgejo's port 22.
    services.fail2ban = {
      enable = true;
      maxretry = 3;
      bantime = "24h";
      ignoreIP = [
        "80.223.184.52"
        "192.168.0.0/16"
        "172.16.8.0/24"
        "10.42.0.0/16"
      ];
      jails.sshd.settings = {
        mode = "aggressive";
        port = "22,2222";
        findtime = "10m";
      };
    };
  };
}
