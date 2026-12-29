# Three OpenBao nodes and a stand-in for the edge, in VMs: the certificate sync,
# static unseal, Raft join, firewall and a reboot. It uses the production
# addresses inside the test's own network and throwaway keys.
{ pkgs, lib, ... }:
let
  certs = pkgs.runCommand "bao-test-certs" { nativeBuildInputs = [ pkgs.openssl ]; } ''
    mkdir $out; cd $out
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
      -subj /CN=bao-test -keyout privkey.pem -out fullchain.pem \
      -addext "subjectAltName=DNS:bao.vaderrp.com,DNS:bao1.vaderrp.com,DNS:bao2.vaderrp.com,DNS:bao3.vaderrp.com"
  '';
  sshKey = pkgs.runCommand "bao-test-ssh" { nativeBuildInputs = [ pkgs.openssh ]; } ''
    mkdir $out; ssh-keygen -q -t ed25519 -N "" -f $out/id
  '';
  # Stands in for forge/config/edge/bao-cert-export.
  certExport = pkgs.writeShellScript "bao-cert-export" ''
    exec ${pkgs.gnutar}/bin/tar -chf - -C ${certs} fullchain.pem privkey.pem | ${pkgs.gzip}/bin/gzip
  '';
  addr = ip: {
    networking.useDHCP = false;
    networking.interfaces.eth1.ipv4.addresses = lib.mkForce [
      {
        address = ip;
        prefixLength = 16;
      }
    ];
  };
  bao =
    name:
    { config, ... }:
    {
      imports = [
        ../modules/openbao.nix
        (addr config.homeops.address)
      ];
      options.homeops.address = lib.mkOption { type = lib.types.str; };
      config = {
        networking.hostName = name;
        networking.extraHosts = ''
          192.168.7.40 bao1.vaderrp.com
          192.168.7.41 bao2.vaderrp.com
          192.168.7.42 bao3.vaderrp.com
        '';
        security.pki.certificateFiles = [ "${certs}/fullchain.pem" ];
      };
    };
in
{
  name = "homeops-openbao";

  nodes = {
    bao1 = bao "bao1";
    bao2 = bao "bao2";
    bao3 = bao "bao3";
    edge = {
      imports = [ (addr "192.168.0.5") ];
      networking.firewall.enable = false;
      services.openssh = {
        enable = true;
        ports = [ 2222 ];
      };
    };
  };

  testScript =
    { nodes, ... }:
    let
      sealKey = lib.head nodes.bao1.systemd.services.openbao.unitConfig.ConditionPathExists;
    in
    ''
    import json

    nodes = [bao1, bao2, bao3]
    env = "BAO_ADDR=https://bao1.vaderrp.com:8200 "
    state = "bash ${../openbao-state.sh}"
    start_all()

    edge.wait_for_open_port(2222)
    edge.succeed(
        "mkdir -p -m 700 /root/.ssh; "
        "echo \"command=\\\"${certExport}\\\",restrict $(cat ${sshKey}/id.pub)\" > /root/.ssh/authorized_keys"
    )

    with subtest("nothing starts without the seal key and certificate"):
        for n in nodes:
            n.wait_for_unit("multi-user.target")
            n.fail("systemctl is-active openbao")
            n.succeed("systemctl start openbao-sandbox-check")
            t.assertIn("${sealKey}", n.succeed(state))

    with subtest("certificate sync"):
        for n in nodes:
            n.succeed("install -Dm600 ${sshKey}/id /root/.ssh/bao-cert-sync")
            n.succeed("ssh-keyscan -p 2222 192.168.0.5 > /root/.ssh/known_hosts")
            n.succeed("systemctl start bao-cert-sync")
            assert "640 root:openbao" in n.succeed("stat -c '%a %U:%G' /etc/openbao/tls/privkey.pem")

    with subtest("bao1 initialises and unseals from the key file"):
        for n in nodes:
            n.succeed("printf %032d 7 > ${sealKey}; chown openbao:openbao ${sealKey}; chmod 400 ${sealKey}")
        t.assertEqual("stopped", bao1.succeed(state).strip())
        bao1.succeed("systemctl start openbao")
        bao1.wait_for_open_port(8200, "192.168.7.40")
        root = json.loads(bao1.succeed(env + "bao operator init -recovery-shares=1 -recovery-threshold=1 -format=json"))["root_token"]
        env += f"BAO_TOKEN={root} "
        bao1.wait_until_succeeds("curl -fs https://bao1.vaderrp.com:8200/v1/sys/health")

    with subtest("bao2 and bao3 join and become voters"):
        for n in [bao2, bao3]:
            n.succeed("systemctl start openbao")
        bao1.wait_until_succeeds(
            env + "bao operator raft list-peers -format=json"
            " | jq -e '[.data.config.servers[] | select(.voter)] | length == 3'"
        )

        t.assertEqual("current", bao2.succeed(state).strip())

    with subtest("firewall"):
        edge.fail("${pkgs.netcat}/bin/nc -z -w 3 192.168.7.41 8200")
        edge.fail("${pkgs.netcat}/bin/nc -z -w 3 192.168.7.41 8201")
        edge.fail("${pkgs.netcat}/bin/nc -z -w 3 192.168.7.41 22")

    with subtest("a standby skips the snapshot"):
        bao2.succeed("install -Dm400 /dev/null /etc/openbao/secrets/snapshot-s3.env")
        bao2.succeed("cd /etc/openbao/secrets; touch snapshot-role-id snapshot-secret-id")
        bao2.succeed("systemctl start bao-snapshot")
        bao2.succeed("journalctl -u bao-snapshot | grep 'bao2 is not active (health 429)'")

    with subtest("the leader takes a snapshot"):
        # The bucket is a directory in the job's private /tmp.
        bao1.succeed(
            "mkdir -p /etc/openbao/secrets; cd /etc/openbao/secrets; "
            "printf 'RCLONE_CONFIG_SNAP_TYPE=alias\nRCLONE_CONFIG_SNAP_REMOTE=/tmp/s3\nPING_URL=file:///etc/hostname\n' > snapshot-s3.env; "
            f"export {env}; "
            "bao auth enable approle; "
            "bao policy write snapshot ${../../openbao/policies/snapshot.hcl}; "
            "bao write auth/approle/role/snapshot token_policies=snapshot; "
            "bao read -field=role_id auth/approle/role/snapshot/role-id > snapshot-role-id; "
            "bao write -f -field=secret_id auth/approle/role/snapshot/secret-id > snapshot-secret-id"
        )
        bao1.succeed("systemctl start bao-snapshot")
        bao1.succeed("journalctl -u bao-snapshot | grep 'bao1 uploaded hourly/'")

    with subtest("bao2 reboots and unseals itself"):
        bao2.shutdown()
        bao2.start()
        bao2.wait_until_succeeds("curl -fs 'https://bao2.vaderrp.com:8200/v1/sys/health?standbyok=true'")
  '';
}
