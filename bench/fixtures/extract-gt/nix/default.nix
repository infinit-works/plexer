let
  sub = import ./lib/sub.nix;
  # decoyPkg must never link
  result = sub.buildPkg "demo";
in
result
