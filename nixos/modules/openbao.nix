# An OpenBao Raft voter. The NixOS counterpart of openbao/apply-node.sh: it uses
# the same templates, scripts and variables, so the Debian and NixOS nodes run
# the same config.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  repo = ../../openbao;
  node = config.networking.hostName;

  # openbao/mod.just is the source of truth for addresses and the seal key id.
  justLines = lib.splitString "\n" (builtins.readFile (repo + "/mod.just"));
  justVar =
    name:
    let
      found = lib.filter (m: m != null) (map (builtins.match "${name} := '([^']*)'.*") justLines);
    in
    if found == [ ] then throw "openbao/mod.just: no ${name}" else lib.head (lib.head found);

  pinned = lib.head (
    builtins.match ".*\nOPENBAO_VERSION=v([0-9.]+).*" (builtins.readFile (repo + "/versions.env"))
  );
  package = config.services.openbao.package;
  sealKey = "/etc/openbao/unseal/${justVar "seal_key_id"}.key";

  vars = pkgs.writeText "openbao-vars.json" (
    builtins.toJSON {
      node_name = node;
      node_ip = justVar "${node}_ip";
      admin_ip = justVar "admin_ip";
      seal_key_id = justVar "seal_key_id";
      openbao_version = pinned;
      nodes = map (name: {
        inherit name;
        ip = justVar "${name}_ip";
      }) [ "bao1" "bao2" "bao3" ];
    }
  );
  render =
    template:
    pkgs.runCommand template { nativeBuildInputs = [ pkgs.minijinja ]; } ''
      minijinja-cli --config-file ${../../.minijinja.toml} --strict \
        ${repo + "/config/${template}.j2"} --format json ${vars} > $out
    '';

  script = name: "${pkgs.runtimeShell} ${repo + "/config/${name}.sh"}";
in
{
  options.homeops.openbao.config = lib.mkOption {
    type = lib.types.package;
    readOnly = true;
    default = render "openbao.hcl";
  };

  config = {
    assertions = [
      {
        assertion = package.version == pinned;
        message = "nixpkgs has OpenBao ${package.version}, openbao/versions.env pins ${pinned}. Run `just nixos update`, or wait for nixpkgs to catch up.";
      }
    ];

    homeops.address = justVar "${node}_ip";

    # A fixed user, because the seal key and certificate on disk belong to it.
    users.users.openbao = {
      isSystemUser = true;
      group = "openbao";
    };
    users.groups.openbao = { };

    # Secrets are placed by hand (`just openbao place-secret`) and never enter
    # the Nix store. These rules only fix directories and ownership.
    systemd.tmpfiles.rules = [
      "d /etc/openbao 0750 root openbao -"
      "d /etc/openbao/tls 0750 root openbao -"
      "d /etc/openbao/unseal 0750 root openbao -"
      "d /etc/openbao/secrets 0700 root root -"
      "z /etc/openbao/unseal/*.key 0400 openbao openbao -"
      "z /etc/openbao/tls/*.pem 0640 root openbao -"
      "z /etc/openbao/secrets/* 0400 root root -"
    ];

    networking.firewall.enable = false;
    networking.nftables = {
      enable = true;
      rulesetFile = render "nftables.conf";
    };

    services.openbao.enable = true;
    environment.systemPackages = [
      pkgs.jq
      pkgs.rclone
    ];

    systemd.services = {
      # The module never restarts OpenBao on a switch. `just nixos deploy` does,
      # after checking that the other two nodes are healthy.
      openbao = {
        restartIfChanged = false;
        after = [ "network-online.target" ];
        wants = [ "network-online.target" ];
        unitConfig.ConditionPathExists = [
          sealKey
          "/etc/openbao/tls/fullchain.pem"
        ];
        serviceConfig = {
          ExecStart = lib.mkForce "${lib.getExe package} server -config=${config.homeops.openbao.config}";
          RestartSec = 5;
        };
      };

      # OpenBao's systemd sandbox without network or secrets, to try in a new
      # container before it replaces a node: systemctl start openbao-sandbox-check
      openbao-sandbox-check.serviceConfig =
        removeAttrs config.systemd.services.openbao.serviceConfig [
          "ExecReload"
          "Restart"
          "RestartSec"
          "RuntimeDirectory"
          "RuntimeDirectoryMode"
          "StateDirectory"
          "StateDirectoryMode"
        ]
        // {
          Type = "oneshot";
          ExecStart = "${lib.getExe package} version";
        };

      bao-cert-sync = {
        description = "Sync the OpenBao API certificate from the edge LXC";
        after = [ "network-online.target" ];
        wants = [ "network-online.target" ];
        unitConfig.ConditionPathExists = "/root/.ssh/bao-cert-sync";
        path = with pkgs; [
          diffutils
          gnutar
          gzip
          openssh
          openssl
        ];
        serviceConfig = {
          Type = "oneshot";
          ExecStart = script "bao-cert-sync";
          ProtectSystem = "strict";
          ReadWritePaths = "/etc/openbao/tls";
          StateDirectory = "bao-cert-sync";
          # read-only, not yes: yes would hide the SSH key and known_hosts.
          ProtectHome = "read-only";
          PrivateTmp = true;
          NoNewPrivileges = true;
        };
      };

      bao-snapshot = {
        description = "Hourly OpenBao Raft snapshot to S3 (active node only)";
        after = [
          "network-online.target"
          "openbao.service"
        ];
        wants = [ "network-online.target" ];
        unitConfig.ConditionPathExists = map (f: "/etc/openbao/secrets/${f}") [
          "snapshot-s3.env"
          "snapshot-role-id"
          "snapshot-secret-id"
        ];
        path = with pkgs; [
          curl
          gawk
          hostname-debian # `hostname -I`
          package
          rclone
        ];
        serviceConfig = {
          Type = "oneshot";
          ExecStart = script "bao-snapshot";
          Environment = [
            "RCLONE_CONFIG=/dev/null"
            "HOME=/root" # without it, bao looks for getent and sh to find its home
          ];
          ProtectSystem = "strict";
          ProtectHome = true;
          PrivateTmp = true;
          NoNewPrivileges = true;
        };
      };
    };

    systemd.timers = {
      bao-cert-sync = {
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnBootSec = "2min";
          OnCalendar = "daily";
          RandomizedDelaySec = "30min";
          Persistent = true;
        };
      };
      bao-snapshot = {
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnCalendar = "*-*-* *:15:00";
          RandomizedDelaySec = 60;
          Persistent = true;
        };
      };
    };
  };
}
