# What every NixOS host shares: SSH, updates from the workstation and garbage
# collection. Hosts add their own network and root keys.
{ config, lib, ... }:
let
  cfg = config.homeops;
in
{
  options.homeops = {
    address = lib.mkOption {
      type = lib.types.str;
      description = "IPv4 address of the host. `just nixos deploy` connects to it.";
    };
    sshPort = lib.mkOption {
      type = lib.types.port;
      default = 22;
    };
  };

  config = {
    nixpkgs.hostPlatform = "x86_64-linux";

    services.openssh = {
      enable = true;
      ports = [ cfg.sshPort ];
      settings = {
        PasswordAuthentication = false;
        KbdInteractiveAuthentication = false;
        PermitRootLogin = "prohibit-password";
      };
    };
    users.mutableUsers = false;

    nix = {
      settings.experimental-features = [
        "nix-command"
        "flakes"
      ];
      channel.enable = false;
      # Old generations are the rollback: keep two weeks of them.
      gc = {
        automatic = true;
        dates = "weekly";
        options = "--delete-older-than 14d";
      };
    };

    # Builds happen on the workstation, so keep docs and the nixpkgs source out.
    documentation.enable = false;
    environment.defaultPackages = [ ];
    nixpkgs.flake = {
      setNixPath = false;
      setFlakeRegistry = false;
    };
  };
}
