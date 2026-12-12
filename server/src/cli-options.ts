import { parseArgs } from "node:util";

export class UsageError extends Error {}

const options = {
  demo: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  once: { type: "boolean" },
  "dry-run": { type: "boolean" },
  "publish-pr": { type: "boolean" },
  board: { type: "string" },
  provider: { type: "string" },
  mode: { type: "string" },
  product: { type: "string" },
  cadence: { type: "string" },
  out: { type: "string" }
} as const;

export type Flags = ReturnType<typeof parseCliArgs>["flags"];

const commands: Record<string, readonly (keyof typeof options)[]> = {
  doctor: [],
  sync: [],
  board: ["board"],
  plan: ["provider"],
  run: ["mode", "dry-run", "publish-pr"],
  digest: ["cadence", "out"],
  daemon: ["once", "product", "dry-run", "publish-pr"]
};

export function parseCliArgs(args: string[]) {
  try {
    const { values: flags, positionals: [command, ...positionals] } =
      parseArgs({ args, options, allowPositionals: true, strict: true });
    if (command && !flags.help) {
      if (!Object.hasOwn(commands, command)) throw new UsageError(`Unknown command "${command}".`);
      const supported = commands[command]!;
      for (const key of Object.keys(flags) as (keyof typeof options)[]) {
        if (key !== "demo" && key !== "help" && !supported.includes(key)) {
          throw new UsageError(`--${key} does not apply to ${command}.`);
        }
      }
      const count = command === "daemon" || command === "doctor" ? 0 : 1;
      if (positionals.length !== count) throw new UsageError(`Check the arguments for ${command}.`);
    }
    return { command, positionals, flags };
  } catch (error) {
    if (error instanceof TypeError) throw new UsageError(error.message);
    throw error;
  }
}

/** Both run and daemon require explicit publish intent. A dry run always wins. */
export function deliveryOptions(flags: Flags) {
  const publishPr = flags["publish-pr"] === true && !flags["dry-run"];
  return { dryRun: !publishPr, publishPr };
}
