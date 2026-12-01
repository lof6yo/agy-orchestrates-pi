import {
  WakeupAbortError,
  observeWakeup,
  parseWaitArgs,
} from "../core/wakeup.ts";

async function main(): Promise<void> {
  const spec = parseWaitArgs(process.argv.slice(2));
  const observer = observeWakeup({
    stateDir: spec.stateDir,
    scriptUrl: import.meta.url,
  });

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(130));
  process.once("SIGTERM", () => controller.abort(143));

  try {
    const result = await observer.wait(spec, { signal: controller.signal });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(0);
  } catch (err) {
    if (err instanceof WakeupAbortError) {
      const exitCode = typeof err.reason === "number" ? err.reason : 130;
      process.exit(exitCode);
    }
    throw err;
  }
}

void main();
