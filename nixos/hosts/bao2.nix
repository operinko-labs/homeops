{
  imports = [
    ../modules/lxc.nix
    ../modules/openbao.nix
  ];

  networking.hostName = "bao2";
  homeops.gateway = "192.168.7.1";

  # The release this host was first installed with. Never change it on upgrades.
  system.stateVersion = "26.11";
}
