# The OpenBao node on TrueNAS, a UEFI VM. `just nixos image bao3` builds its
# whole disk.
{ modulesPath, ... }:
{
  imports = [
    ../modules/base.nix
    ../modules/node-vlan.nix
    ../modules/openbao.nix
    (modulesPath + "/profiles/qemu-guest.nix")
    (modulesPath + "/virtualisation/disk-image.nix")
  ];

  networking = {
    hostName = "bao3";
    usePredictableInterfaceNames = false;
  };
  homeops.gateway = "192.168.7.1";

  # The root partition grows to the disk at boot.
  image.format = "raw";
  virtualisation.diskSize = "auto";

  # The ESP is 256 MB, and every generation can bring its own kernel and initrd.
  boot.loader.systemd-boot.configurationLimit = 4;

  # TrueNAS shows the serial port as the VM's console.
  boot.kernelParams = [ "console=ttyS0" ];

  # The release this host was first installed with. Never change it on upgrades.
  system.stateVersion = "26.11";
}
