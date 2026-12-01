import { observeWakeup, type StopHookInput } from "../core/wakeup.ts";
import { readStdinUtf8 } from "./hook-utils.ts";

async function main(): Promise<void> {
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }

  let parsed: StopHookInput;
  try {
    parsed = JSON.parse(raw) as StopHookInput;
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const decision = observeWakeup().evaluateStopHook(parsed);
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

main().catch(() => {
  // Fail open so hook errors never trap the Orchestrator session
  process.stdout.write("{}\n");
});
