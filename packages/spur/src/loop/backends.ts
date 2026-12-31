/**
 * Which backends this machine can build and run: asked of the machine itself,
 * once, before the first item. What runs elsewhere is molq's to know.
 */
import { runProcess } from "@tack/devkit";

/** By backend: the program that builds for it, and a command that prints something only when a device is there. */
const PROBES: Readonly<Record<string, { build: string; device: string }>> = {
  cuda: { build: "nvcc", device: "nvidia-smi -L" },
  hip: { build: "hipcc", device: "rocminfo | grep -i 'device type: *gpu'" },
  metal: { build: "xcrun", device: "system_profiler SPDisplaysDataType | grep -i metal" },
  sycl: { build: "icpx", device: "sycl-ls | grep -i gpu" },
};

export type Devices = (backend: string) => Promise<{ device: boolean; toolchain: boolean }>;

export const onThisMachine: Devices = async (backend) => {
  if (backend === "cpu") return { device: true, toolchain: true };
  const probe = PROBES[backend];
  if (probe === undefined) return { device: false, toolchain: false };
  const says = async (command: string): Promise<boolean> => {
    const { code, stdout } = await runProcess(["bash", "-c", command], { cwd: process.cwd(), timeoutMs: 30_000 }).catch(() => ({ code: 1, stdout: "" }));
    return code === 0 && stdout.trim() !== "";
  };
  const [device, toolchain] = await Promise.all([says(probe.device), says(`command -v ${probe.build}`)]);
  return { device, toolchain };
};
