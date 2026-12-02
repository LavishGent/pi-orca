import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { setRuntimeChooser } from "./runtime.ts";

const openApp = "Open the Orca app";
const headless = "Run headless (no window)";
const cancel = "Cancel";

// Without a UI there is nobody to ask, so nothing is started.
export function useRuntimePrompt(ctx: ExtensionContext): void {
  setRuntimeChooser(
    ctx.hasUI
      ? async () => {
          const pick = await ctx.ui.select(
            "Orca is not running. How should pi-orca proceed?",
            [openApp, headless, cancel],
          );
          return pick === openApp
            ? "open"
            : pick === headless
              ? "headless"
              : "cancel";
        }
      : undefined,
  );
}
