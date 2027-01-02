{
  description = "Homeops hosts on NixOS";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      host = name: nixpkgs.lib.nixosSystem { modules = [ ./hosts/${name}.nix ]; };
    in
    {
      nixosConfigurations = nixpkgs.lib.genAttrs [ "bao1" "bao2" "bao3" "wg-haproxy" ] host;

      checks.${system} = {
        openbao = pkgs.testers.runNixOSTest ./tests/openbao.nix;
        vps = pkgs.testers.runNixOSTest ./tests/vps.nix;
      };
    };
}
