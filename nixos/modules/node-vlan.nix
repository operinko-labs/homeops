# A static address on the Node VLAN and the root key `just nixos deploy` uses,
# for every OpenBao node, container or VM.
{ config, lib, ... }:
let
  cfg = config.homeops;
in
{
  options.homeops = {
    prefixLength = lib.mkOption {
      type = lib.types.int;
      default = 24;
    };
    gateway = lib.mkOption { type = lib.types.str; };
  };

  config = {
    networking = {
      useNetworkd = true;
      useDHCP = false;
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
