{
  description = "Homeops LXCs on NixOS";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      host = name: nixpkgs.lib.nixosSystem { modules = [ ./hosts/${name}.nix ]; };
    in
    {
      nixosConfigurations.bao2 = host "bao2";

      checks.${system}.openbao = pkgs.testers.runNixOSTest ./tests/openbao.nix;
    };
}
