# Nix package for the omp extension pi-matrix-bridge
# (https://github.com/rolznz/pi-matrix-bridge).
#
# Why this exists: `omp install npm:pi-matrix-bridge` fails because the
# transitive dependency @matrix-org/matrix-sdk-crypto-nodejs delivers its
# native module via a postinstall download script, which omp's bun-based
# installer never runs. This package builds that native module from source
# (Rust/napi) and assembles a complete, self-contained extension tree.
#
# The extension itself is built from this repo's `src/` with `npm run build`
# (tsc). The @earendil-works/pi-* peers are installed for type checking only and
# removed from the shipped tree; the omp host provides them at runtime.
#
# Build:
#   nix-build pi-matrix-bridge/
#
# Result layout:
#   result/lib/node_modules/pi-matrix-bridge/   complete extension
#   result/lib/matrix-sdk-crypto.linux-x64-gnu.node  (also under .../@matrix-org/...)
#
# Install into omp:
#   omp install npm:pi-matrix-bridge || true   # populates ~/.omp/plugins
#   cp result/lib/node_modules/pi-matrix-bridge/node_modules/@matrix-org/matrix-sdk-crypto-nodejs/matrix-sdk-crypto.linux-x64-gnu.node \
#      ~/.omp/plugins/node_modules/@matrix-org/matrix-sdk-crypto-nodejs/
#   omp install npm:pi-matrix-bridge           # validation now passes
{ pkgs ? import <nixpkgs> { } }:

let
  version = "0.5.0";

  # matrix-bot-sdk 0.8.0 pins this exact version; it is the only native module
  # in the dependency tree.
  cryptoVersion = "0.4.0";

  # Native Matrix E2EE module, built from source instead of the postinstall
  # download. cdylib crate -> libmatrix_sdk_crypto_nodejs.so, renamed to the
  # napi loader filename expected by @matrix-org/matrix-sdk-crypto-nodejs.
  matrix-sdk-crypto-nodejs = pkgs.rustPlatform.buildRustPackage {
    pname = "matrix-sdk-crypto-nodejs";
    version = cryptoVersion;

    src = pkgs.fetchFromGitHub {
      owner = "matrix-org";
      repo = "matrix-rust-sdk-crypto-nodejs";
      rev = "v${cryptoVersion}";
      hash = "sha256:1yjhgnrnl3s5m9spkyr8cxqa75xc9pyvwmg3za6h6jm10r6vfi8k";
    };

    cargoHash = "sha256-4AC+l52I8Z3sXiViNPe6GLCl1Z+GpqjbwkcFX6BhxDA=";

    # bundled-sqlite feature compiles vendored sqlite3 with cc; stdenv suffices.
    doCheck = false;

    installPhase = ''
      runHook preInstall
      so=$(find target -path '*release*' -name 'libmatrix_sdk_crypto_nodejs.so' | head -1)
      [[ -n "$so" ]] || { echo "native library not found"; exit 1; }
      install -Dm644 "$so" "$out/lib/matrix-sdk-crypto.linux-x64-gnu.node"
      runHook postInstall
    '';
  };
in
pkgs.buildNpmPackage {
  pname = "pi-matrix-bridge";
  inherit version;

  # Build outputs and build inputs are not package inputs. `result` is the
  # nix-build symlink, which must not be copied into the store.
  src = pkgs.lib.cleanSourceWith {
    src = ./.;
    filter =
      path: _type:
      let
        base = baseNameOf path;
      in
      !(builtins.elem base [
        "node_modules"
        "dist"
        "result"
        ".git"
      ]);
  };

  npmDepsHash = "sha256-Gnojt+HInObKy5BB+H0jJH/HBoLI9jrNS7eF0JOxc2A=";

  # npm ci installs devDependencies (typescript) and the @earendil-works/pi-*
  # peers so `tsc` can resolve host types; installPhase strips both afterwards.
  dontNpmBuild = false;

  installPhase = ''
    runHook preInstall

    # Production tree only; build tooling and host-provided peers stay out.
    npm prune --omit=dev --ignore-scripts
    rm -rf node_modules/@earendil-works
    rm -f node_modules/.bin/pi node_modules/.bin/pi-ai node_modules/.bin/pi-coding-agent node_modules/.bin/pi-tui

    mkdir -p "$out/lib/node_modules/pi-matrix-bridge"
    cp -r dist package.json node_modules "$out/lib/node_modules/pi-matrix-bridge/"

    # Inject the source-built native module; npm ci --ignore-scripts left the
    # package without it (its postinstall download never ran).
    install -Dm644 ${matrix-sdk-crypto-nodejs}/lib/matrix-sdk-crypto.linux-x64-gnu.node \
      "$out/lib/node_modules/pi-matrix-bridge/node_modules/@matrix-org/matrix-sdk-crypto-nodejs/matrix-sdk-crypto.linux-x64-gnu.node"

    runHook postInstall
  '';

  passthru.nativeModule = matrix-sdk-crypto-nodejs;

  meta = {
    description = "omp extension bridging Matrix to pi (Matrix-only fork of pi-messenger-bridge)";
    homepage = "https://github.com/rolznz/pi-matrix-bridge";
    license = pkgs.lib.licenses.mit;
  };
}
