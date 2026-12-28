set quiet := true
set shell := ['bash', '-euo', 'pipefail', '-c']

nixos_dir := justfile_dir() + '/nixos'

[private]
default:
    just -l nixos

[doc('Build a host without touching it: just nixos build bao2')]
build host:
    {{ nixos_dir }}/nixos.sh build {{ host }}

[doc('Build and activate a host: just nixos deploy bao2')]
deploy host:
    {{ nixos_dir }}/nixos.sh deploy {{ host }}

[doc('Build the Proxmox template or VPS disk image for a new host: just nixos image bao2')]
image host:
    {{ nixos_dir }}/nixos.sh image {{ host }}

[doc('Run the VM tests (needs /dev/kvm)')]
test:
    {{ nixos_dir }}/nixos.sh test

[doc('Update nixpkgs in flake.lock')]
update:
    {{ nixos_dir }}/nixos.sh update
