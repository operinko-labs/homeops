# The relay between a public client and a stand-in for the cluster: every
# haproxy port, outbound mail, the RTC forwarding, the tunnel and a reboot.
{ pkgs, lib, ... }:
let
  keys = import "${pkgs.path}/nixos/tests/wireguard/snakeoil-keys.nix";
  pub = peer: lib.trim keys.${peer}.publicKey;
  homeIps = map (n: "172.16.8.${toString n}") [ 1 10 11 12 13 20 ];
in
{
  name = "homeops-vps";
  globalTimeout = 600;

  nodes = {
    client = {
      networking.firewall.enable = false;
      environment.systemPackages = [
        pkgs.netcat
        pkgs.openssl
      ];
      # Receives what Postfix delivers.
      systemd.services.mx = {
        wantedBy = [ "multi-user.target" ];
        environment.PYTHONUNBUFFERED = "1";
        script = "exec ${pkgs.python3.withPackages (p: [ p.aiosmtpd ])}/bin/python -m aiosmtpd -n -l 0.0.0.0:25";
      };
    };

    home =
      { nodes, ... }:
      {
        networking.firewall.enable = false;
        environment.systemPackages = [ pkgs.python3 ];
        networking.wireguard.interfaces.wg0 = {
          ips = map (ip: "${ip}/32") homeIps;
          inherit (keys.peer1) privateKey;
          listenPort = 51820;
          peers = [
            {
              publicKey = pub "peer0";
              allowedIPs = [ "172.16.8.2/32" ];
              endpoint = "${nodes.vps.networking.primaryIPAddress}:51820";
              persistentKeepalive = 1;
            }
          ];
        };
        systemd.services.backends = {
          wantedBy = [ "multi-user.target" ];
          after = [ "wireguard-wg0.service" ];
          serviceConfig = {
            ExecStart = "${lib.getExe pkgs.python3} ${./backends.py}";
            Restart = "always";
            RestartSec = 1;
          };
        };
      };

    vps =
      { options, nodes, ... }:
      let
        # Production's [Interface] section with the test's own peer. It has an
        # Endpoint, like talos7, so the VPS can dial it after a reboot.
        interface = lib.head (lib.splitString "[Peer]" options.homeops.vps.wireguardConfig.default);
        config = ''
          ${interface}
          [Peer]
          PublicKey = ${pub "peer1"}
          AllowedIPs = ${lib.concatMapStringsSep ", " (ip: "${ip}/32") homeIps}
          Endpoint = ${nodes.home.networking.primaryIPAddress}:51820
          PersistentKeepalive = 25
        '';
      in
      {
        imports = [ ../modules/vps.nix ];
        homeops.vps = {
          publicInterface = "eth1";
          wireguardConfig = lib.mkDefault config;
        };
        # What modules/base.nix sets; the test framework owns nixpkgs options.
        services.openssh = {
          enable = true;
          ports = [ 2222 ];
        };
        specialisation.new-peer.configuration.homeops.vps.wireguardConfig = config + ''
          [Peer]
          PublicKey = HgGgSWTZz8vQ3RL0ogT88LLh1TPLW0FweBxC0xJvOzw=
          AllowedIPs = 172.16.8.99/32
        '';
      };
  };

  testScript =
    { nodes, ... }:
    let
      ip = lib.mapAttrs (_: n: n.networking.primaryIPAddress) nodes;
    in
    ''
      vps_ip = "${ip.vps}"

      # haproxy can hold a backend down for a minute after the tunnel comes up
      # (inter 30s, rise 2), so both retry.
      def reach(port, want):
          client.wait_until_succeeds(f"echo hi | nc -N -w 5 {vps_ip} {port} | grep -F '{want}'", timeout=120)

      def tls(sni, want):
          def attempt(_last):
              client.execute(f"timeout 5 openssl s_client -connect {vps_ip}:443 -servername {sni} </dev/null")
              return home.execute(f"journalctl -u backends -o cat | grep -F '{want}'")[0] == 0
          retry(attempt, timeout_seconds=120)

      start_all()

      with subtest("without the key there is no tunnel, but ssh is up"):
          vps.wait_for_unit("multi-user.target")
          vps.wait_for_open_port(2222)
          vps.fail("systemctl is-active wg0")

      with subtest("the tunnel and Postfix start once the key is there"):
          vps.succeed("umask 077; echo '${keys.peer0.privateKey}' > /etc/wireguard/wg0.key")
          vps.succeed("systemctl restart wg0 haproxy postfix")
          vps.wait_for_open_port(465, timeout=20)
          vps.wait_until_succeeds("ping -c1 -W1 172.16.8.10")
          home.wait_for_unit("backends")
          assert "600" in vps.succeed("stat -c %a /run/wg0/wg0.conf")
          vps.fail("grep -r '${keys.peer0.privateKey}' /etc/homeops")

      with subtest("mail ports reach Stalwart with the client's address"):
          for port in [25, 465, 587, 993, 995, 4190]:
              reach(port, f"172.16.8.10:{port} client=${ip.client}")

      with subtest("443 is split by name"):
          tls("mail.erinko.fi", "172.16.8.10:443 client=${ip.client}")
          tls("webmail.erinko.fi", "172.16.8.11:443 client=no-proxy-header")
          tls("forgejo.vaderrp.com", "172.16.8.20:8443 client=${ip.client}")

      with subtest("Meta's crawler is refused for Forgejo only"):
          client.succeed("ip addr add 57.141.20.1/32 dev eth1")
          vps.succeed("ip route add 57.141.20.1/32 dev eth1")
          for sni in ["forgejo.vaderrp.com", "mail.erinko.fi"]:
              client.execute(f"timeout 5 openssl s_client -bind 57.141.20.1 -connect {vps_ip}:443 -servername {sni} </dev/null")
          home.wait_until_succeeds("journalctl -u backends -o cat | grep -F '172.16.8.10:443 client=57.141.20.1'", timeout=20)
          home.fail("journalctl -u backends -o cat | grep -F '172.16.8.20:8443 client=57.141.20.1'")

      with subtest("Forgejo SSH and MatrixRTC"):
          reach(22, "172.16.8.20:22")
          reach(30001, "172.16.8.12:30001")
          client.succeed(f"echo hi | nc -u -w 3 {vps_ip} 30002 | grep 'rtc from 172.16.8.2'")

      with subtest("outbound mail leaves through Postfix, which is not public"):
          vps.wait_for_open_port(25, "172.16.8.2")
          home.succeed(
              "python3 -c \"import smtplib; s = smtplib.SMTP('172.16.8.2', 25); "
              "s.sendmail('a@erinko.fi', ['b@[${ip.client}]'], 'Subject: relayed-ok\\n\\nhi')\""
          )
          client.wait_until_succeeds("journalctl -u mx -o cat | grep relayed-ok", timeout=60)
          t.assertEqual("172.16.8.2:25", vps.succeed("ss -Hltnp | grep master | awk '{print $4}'").strip())
          vps.fail("journalctl -b | grep -i 'unsupported dictionary'")
          t.assertEqual("haproxy", vps.succeed("ps -C haproxy -o user= | tail -1").strip())
          vps.succeed("journalctl -t haproxy | grep 'ft_smtp bk_smtp/talos7'")

      with subtest("a tunnel peer reaches the internet through the VPS"):
          home.succeed(
              "wg set wg0 peer ${pub "peer0"} allowed-ips 172.16.8.2/32,${ip.client}/32",
              "ip route add ${ip.client}/32 dev wg0 src 172.16.8.1",
          )
          home.succeed("ping -c2 -W2 ${ip.client}")
          home.succeed("ip route del ${ip.client}/32 dev wg0")

      with subtest("nobody outside the tunnel can route into it"):
          client.succeed(f"ip route add 172.16.8.0/24 via {vps_ip}")
          client.fail("echo hi | nc -u -w 3 172.16.8.12 30002 | grep rtc")
          client.succeed("ip route del 172.16.8.0/24")

      with subtest("fail2ban bans on ssh, and a firewall reload keeps the ban"):
          vps.wait_until_succeeds("fail2ban-client status sshd")
          client.succeed(f"nc -z -w 3 {vps_ip} 2222")
          vps.succeed("fail2ban-client set sshd banip ${ip.client}")
          client.wait_until_fails(f"nc -z -w 3 {vps_ip} 2222", timeout=20)
          vps.succeed("systemctl reload nftables")
          client.fail(f"nc -z -w 3 {vps_ip} 2222")
          client.succeed(f"nc -z -w 3 {vps_ip} 443")
          vps.succeed("fail2ban-client set sshd unbanip ${ip.client}")

      with subtest("a new peer is synced without restarting the tunnel"):
          state = "systemctl show wg0 -p ActiveEnterTimestampMonotonic; cat /sys/class/net/wg0/ifindex"
          before = vps.succeed(state)
          vps.succeed("/run/current-system/specialisation/new-peer/bin/switch-to-configuration test")
          vps.succeed("wg show wg0 allowed-ips | grep 172.16.8.99")
          t.assertEqual(before, vps.succeed(state))
          reach(25, "172.16.8.10:25 client=${ip.client}")

      with subtest("the tunnel restarts cleanly"):
          vps.succeed("systemctl stop wg0")
          vps.fail("systemctl is-failed wg0")
          vps.succeed("systemctl start wg0")

      with subtest("everything returns after a reboot"):
          vps.shutdown()
          vps.start()
          reach(25, "172.16.8.10:25 client=${ip.client}")
          vps.wait_for_open_port(25, "172.16.8.2")
          client.wait_until_succeeds(f"echo hi | nc -u -w 3 {vps_ip} 30002 | grep rtc", timeout=30)
    '';
}
