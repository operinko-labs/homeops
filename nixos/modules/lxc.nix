# Base for every NixOS LXC. The container is created with `--ostype unmanaged`,
# so Proxmox writes nothing inside it: address, DNS, hostname and SSH keys all
# come from here.
{
  config,
  lib,
  modulesPath,
  ...
}:
let
  cfg = config.homeops;
in
{
  imports = [
    ./base.nix
    (modulesPath + "/virtualisation/proxmox-lxc.nix")
  ];

  options.homeops = {
    prefixLength = lib.mkOption {
      type = lib.types.int;
      default = 24;
    };
    gateway = lib.mkOption { type = lib.types.str; };
  };

  config = {
    proxmoxLXC = {
      manageNetwork = true;
      manageHostName = true;
    };

    networking = {
      useNetworkd = true;
      useDHCP = false;
      useHostResolvConf = false;
      nameservers = [
        "192.168.5.8"
        "192.168.5.9"
      ];
      search = [ "vaderrp.com" ];
    };
    services.resolved.enable = false;
    systemd.network.networks."10-eth0" = {
      matchConfig.Name = "eth0";
      address = [ "${cfg.address}/${toString cfg.prefixLength}" ];
      gateway = [ cfg.gateway ];
      networkConfig.IPv6AcceptRA = false;
    };

    users.users.root.openssh.authorizedKeys.keys = [ "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINvE94gNIYMTNbv+X/g4af/f+yel/eKBHi7P7idGV1Cg homeops-wsl" ];
  };
}
