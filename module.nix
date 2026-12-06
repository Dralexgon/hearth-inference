# alex-inference: local inference for the whole PC: llama-swap on 127.0.0.1:8094, text models on llama.cpp's
# llama-server (ROCm), image models on stable-diffusion.cpp's sd-server (ROCm). Imported by the
# dotfiles' nixos/modules/llm.nix through the `alex-inference` flake input. The model list is models.nix.
{ lib, pkgs, username, ... }:

let
  home = "/home/${username}";
  # The live checkout, not the store copy: the weights aren't in git.
  root = "${home}/dev/ai/alex-inference";
  models = "${root}/models";
  # Image models, one folder per kind (checkpoints/, diffusion_models/, text_encoders/, vae/, loras/, upscale_models/)
  images = "${root}/image-models";
  # Written by ~/dev/ai/llama-funnel/key.sh (the public Funnel, llm-funnel.nix in the dotfiles)
  keyFile = "${home}/dev/ai/llama-funnel/api-key";

  # sd-cli / sd-server on ROCm, built for the RX 9070 XT only (faster to build). Not Vulkan:
  # Chroma lost the Vulkan device and reset the GPU; on ROCm it runs fine (tested 2026-12-03).
  stable-diffusion = pkgs.stable-diffusion-cpp.override {
    rocmSupport = true;
    rocmGpuTargets = [ "gfx1201" ];
  };

  # A chat model (opencode's "llama" provider, Fireside, Nova, Open WebUI).
  # --fit sizes the context and the GPU layers to the free VRAM and keeps 4 GiB of it free: at
  # ~15.4 GB used, Hyprland crashed (amdgpu "Not enough memory for command submission").
  llm = name: file: extra: {
    inherit name;
    cmd = "${pkgs.llama-cpp-rocm}/bin/llama-server --host 127.0.0.1 --port \${PORT} -m ${models}/${file}"
      + " --fit on --fit-target 4096 --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 --jinja --no-webui"
      + " ${extra}";
    metadata.kind = "text";
  };

  # An image model: one sd-server per model (it preloads the model given on its command line).
  # The flags after the model files are its defaults when a request leaves them out.
  image = name: args: {
    inherit name;
    cmd = "${stable-diffusion}/bin/sd-server --listen-ip 127.0.0.1 --listen-port \${PORT}"
      + " --vae-tiling --lora-model-dir ${images}/loras ${args}";
    checkEndpoint = "/sdapi/v1/sd-models"; # sd-server has no /health
    metadata.kind = "image";
  };
  zimage = encoder: "--diffusion-model ${images}/diffusion_models/z-image-turbo-Q5_K_M.gguf"
    + " --llm ${images}/text_encoders/${encoder} --vae ${images}/vae/ae.safetensors --steps 8 --cfg-scale 1";

  # llama-swap: every local model behind one port. A request names its model; llama-swap starts
  # it and stops whatever else is loaded first (no groups = one model in the VRAM at a time), so
  # apps never load two models over each other. A request still running (a picture being drawn,
  # an answer being written) is never cut: the next swap waits for it. Idle models unload after
  # 10 minutes. Its web UI (models, logs, activity) is http://127.0.0.1:8094/ui/.
  swapSettings = withKey: {
    healthCheckTimeout = 300; # Gemma 26B with --fit takes a while
    globalTTL = 600;
    logToStdout = "proxy";
    startPort = 10001;
    apiKeys = lib.optional withKey "\${env.LLAMA_SWAP_API_KEY}";
    models = import ./models.nix { inherit llm image zimage models images; };
  };
  # Checked with `llama-swap -validate` at build time, like the NixOS module does
  swapConfig = withKey:
    pkgs.runCommandLocal "llama-swap${lib.optionalString withKey "-key"}.yaml" {
      file = (pkgs.formats.yaml { }).generate "llama-swap.yaml" (swapSettings withKey);
      nativeBuildInputs = [ pkgs.llama-swap ];
      LLAMA_SWAP_API_KEY = "validate-only";
    } ''
      llama-swap -validate -config $file
      cp $file $out
    '';
in
{
  environment.systemPackages = [
    pkgs.llama-cpp-rocm # llama-server, llama-cli... (GPU through ROCm)
    pkgs.llama-swap
    stable-diffusion # sd-cli, sd-server
  ];

  # llama-swap on port 8094 (opencode, imagegen, Fireside, Nova, Open WebUI, the Funnel). It
  # alone uses no VRAM. A user service, not the NixOS module's system one: that one can't read
  # the home folder.
  systemd.user.services.llama-swap = {
    description = "llama-swap (local models on demand, one at a time)";
    wantedBy = [ "default.target" ];
    # At boot the port can be unbindable for a few seconds: keep retrying instead of
    # hitting the start limit (5 tries in 2 s) and leaving the Funnel on a 502.
    unitConfig.StartLimitIntervalSec = 0;
    serviceConfig = {
      RestartSec = "5s";
      # With a key from ~/dev/ai/llama-funnel/key.sh, every request needs it, opencode's and
      # imagegen's included. Without one it stays open, on 127.0.0.1 only.
      ExecStart = pkgs.writeShellScript "llama-swap" ''
        config=${swapConfig false}
        if [ -s ${keyFile} ]; then
          LLAMA_SWAP_API_KEY=$(${pkgs.coreutils}/bin/head -n1 ${keyFile})
          export LLAMA_SWAP_API_KEY
          config=${swapConfig true}
        fi
        exec ${pkgs.llama-swap}/bin/llama-swap --listen 127.0.0.1:8094 --config "$config"
      '';
      Restart = "on-failure";
    };
  };
}
