# Base for every NixOS LXC. The container is created with `--ostype unmanaged`,
# so Proxmox writes nothing inside it: address, DNS, hostname and SSH keys all
# come from here and node-vlan.nix.
{ modulesPath, ... }:
{
  imports = [
    ./base.nix
    ./node-vlan.nix
    (modulesPath + "/virtualisation/proxmox-lxc.nix")
  ];

  proxmoxLXC = {
    manageNetwork = true;
    manageHostName = true;
  };
  networking.useHostResolvConf = false;
}
