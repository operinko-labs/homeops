#!/usr/bin/env bash
# Creates the bao3 VM on TrueNAS from the Debian 13 generic cloud image.
# Run from WSL: scp the cloud-init seed ISO to truenas_admin@192.168.0.221:/tmp/bao3-seed.iso, then
#   ssh truenas_admin@192.168.0.221 bash -s -- <mac> < openbao/truenas-create-vm.sh
# (see openbao/README.md, Provisioning). Refuses to run if bao3 or its zvol exists.
set -euo pipefail
MAC="$1"
ISO_DIR=/mnt/Nakkiallas/Download/ISOs
ZVOL=Nakkiallas/Nodepool/bao3
grep -q '"name"' <<<"$(sudo midclt call vm.query '[["name","=","bao3"]]')" && { echo "bao3 VM already exists"; exit 1; }
sudo zfs list "$ZVOL" >/dev/null 2>&1 && { echo "$ZVOL already exists"; exit 1; }
sudo install -m 0644 /tmp/bao3-seed.iso "$ISO_DIR/bao3-seed.iso" && rm -f /tmp/bao3-seed.iso
tmp=$(sudo mktemp -d "$ISO_DIR/.bao3.XXXXXX")
base=https://cloud.debian.org/images/cloud/trixie/latest
sudo curl -fsSL -o "$tmp/img.qcow2" "$base/debian-13-genericcloud-amd64.qcow2"
sudo curl -fsSL -o "$tmp/SHA512SUMS" "$base/SHA512SUMS"
want=$(grep ' debian-13-genericcloud-amd64.qcow2$' <(sudo cat "$tmp/SHA512SUMS") | awk '{print $1}')
got=$(sudo sha512sum "$tmp/img.qcow2" | awk '{print $1}')
[ -n "$want" ] && [ "$want" = "$got" ] || { echo "checksum mismatch"; sudo rm -rf "$tmp"; exit 1; }
sudo midclt call pool.dataset.create "{\"name\":\"$ZVOL\",\"type\":\"VOLUME\",\"volsize\":17179869184,\"sparse\":true,\"volblocksize\":\"16K\"}" >/dev/null
sleep 2
sudo qemu-img convert -O raw "$tmp/img.qcow2" "/dev/zvol/$ZVOL"
sudo rm -rf "$tmp"
id=$(sudo midclt call vm.create '{"name":"bao3","description":"OpenBao Raft voter (homeops openbao/)","vcpus":1,"cores":1,"threads":1,"memory":1024,"bootloader":"UEFI","autostart":true}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
sudo midclt call vm.device.create "{\"vm\":$id,\"attributes\":{\"dtype\":\"DISK\",\"type\":\"VIRTIO\",\"path\":\"/dev/zvol/$ZVOL\"},\"order\":1001}" >/dev/null
sudo midclt call vm.device.create "{\"vm\":$id,\"attributes\":{\"dtype\":\"NIC\",\"type\":\"VIRTIO\",\"nic_attach\":\"br7\",\"mac\":\"$MAC\"}}" >/dev/null
sudo midclt call vm.device.create "{\"vm\":$id,\"attributes\":{\"dtype\":\"CDROM\",\"path\":\"$ISO_DIR/bao3-seed.iso\"},\"order\":1002}" >/dev/null
sudo midclt call vm.start "$id" >/dev/null
echo "created VM id $id"
sudo midclt call vm.query "[[\"id\",\"=\",$id]]" | python3 -c '
import json,sys
v=json.load(sys.stdin)[0]; print(v["name"], v["status"]["state"]); [print("  ",d["attributes"].get("dtype"), d["attributes"].get("path") or d["attributes"].get("nic_attach")) for d in v["devices"]]'
