import {
  BOARD_ADAPTER_KINDS,
  BoardAdapterKind,
  BoardClause,
  BoardDef,
  BoardFilter,
  CARD_KINDS,
  CardKind,
  COLUMN_IDS,
  ColumnId,
  LabelPolicy,
  PRIORITIES,
  Priority,
  PROVIDER_IDS,
  ProviderId,
  RouteConfig,
  RouteRole,
  canonicalVendor
} from "./domain.js";

export class FactoryConfigError extends Error {
  constructor(
    message: string,
    readonly path: string
  ) {
    super(`${path}: ${message}`);
    this.name = "FactoryConfigError";
  }
}

export interface ProtectedRule {
  glob: string;
  action: "deny" | "plan_only";
  reason: string;
  allow?: string[];
}

export interface VerifyProfile {
  id: string;
  when: string[];
  cwd: string;
  commands: string[];
}

export interface DigestConfig {
  cadences: Array<"daily" | "weekly">;
  timezone: string;
  toEnv: string;
  fromEnv: string;
  replyToEnv: string | null;
}

export interface BoardAdapterConfig {
  adapter: BoardAdapterKind;
  externalId: string | null;
  columnMap: Record<ColumnId, string>;
  approvers: string[];
  pollIntervalSeconds: number;
  autoPlanIntake: boolean;
}

export interface FactoryManifest {
  schema: "factory.config/v1";
  product: {
    slug: string;
    name: string;
    repo: string;
    checkout: string;
    defaultBranch: string;
  };
  board: BoardAdapterConfig;
  github: {
    labelPolicy: LabelPolicy;
    managedPrefix: "sf";
    labelMap: {
      column: Record<ColumnId, string | null>;
      kind: Record<CardKind, string | null>;
      priority: Record<Priority, string | null>;
    };
    bodyMarkerPrefix: "factory:card=";
  };
  rules: {
    maxOpenPrs: number;
    requirePlanApproval: boolean;
    protected: ProtectedRule[];
    denyCommands: string[];
    notes: string[];
  };
  verify: VerifyProfile[];
  boards: BoardDef[];
  route: RouteConfig;
  digest: DigestConfig;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LABEL_POLICIES: readonly LabelPolicy[] = ["read-only", "sync-existing", "manage"];
const ROUTE_ROLES: readonly RouteRole[] = ["planner", "builder", "reviewer"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertObject(v: unknown, path: string, allowedKeys?: readonly string[]): Record<string, unknown> {
  if (!isRecord(v)) {
    throw new FactoryConfigError("Expected an object", path);
  }
  if (allowedKeys) {
    for (const key of Object.keys(v)) {
      if (!allowedKeys.includes(key)) {
        throw new FactoryConfigError(`Unknown key "${key}"`, `${path}.${key}`);
      }
    }
  }
  return v;
}

function assertString(v: unknown, path: string, nonEmpty = true): string {
  if (typeof v !== "string") {
    throw new FactoryConfigError("Expected a string", path);
  }
  if (nonEmpty && v.trim().length === 0) {
    throw new FactoryConfigError("String must not be empty", path);
  }
  return v;
}

function assertStringArray(v: unknown, path: string): string[] {
  if (!Array.isArray(v)) {
    throw new FactoryConfigError("Expected an array of strings", path);
  }
  return v.map((item, idx) => assertString(item, `${path}[${idx}]`));
}

function parseLabelRecord<K extends string>(
  v: unknown,
  keys: readonly K[],
  path: string
): Record<K, string | null> {
  const obj = assertObject(v, path, keys);
  const out = {} as Record<K, string | null>;
  for (const key of keys) {
    const val = obj[key];
    if (val === null || val === undefined) {
      out[key] = null;
    } else if (typeof val === "string" && val.trim().length > 0) {
      out[key] = val;
    } else {
      throw new FactoryConfigError("Expected a non-empty string or null", `${path}.${key}`);
    }
  }
  return out;
}

function parseBoardClause(v: unknown, path: string): BoardClause {
  const obj = assertObject(v, path);
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    throw new FactoryConfigError("Board clause must have exactly one key", path);
  }
  const key = keys[0]!;
  if (key === "pathPrefix") {
    return { pathPrefix: assertString(obj.pathPrefix, `${path}.pathPrefix`) };
  }
  if (key === "label") {
    return { label: assertString(obj.label, `${path}.label`) };
  }
  if (key === "kind") {
    const kind = assertString(obj.kind, `${path}.kind`) as CardKind;
    if (!CARD_KINDS.includes(kind)) {
      throw new FactoryConfigError(`Invalid kind "${kind}"`, `${path}.kind`);
    }
    return { kind };
  }
  if (key === "titleIncludes") {
    return { titleIncludes: assertString(obj.titleIncludes, `${path}.titleIncludes`) };
  }
  throw new FactoryConfigError(`Unsupported board clause key "${key}"`, path);
}

function parseBoardFilter(v: unknown, path: string): BoardFilter {
  const obj = assertObject(v, path);
  if ("match" in obj) {
    if (obj.match !== "all" || Object.keys(obj).length !== 1) {
      throw new FactoryConfigError('Filter with "match" must be { "match": "all" }', path);
    }
    return { match: "all" };
  }
  if ("any" in obj) {
    if (!Array.isArray(obj.any) || obj.any.length === 0 || Object.keys(obj).length !== 1) {
      throw new FactoryConfigError('Filter "any" must be a non-empty clause array', path);
    }
    return {
      any: obj.any.map((c, idx) => parseBoardClause(c, `${path}.any[${idx}]`))
    };
  }
  throw new FactoryConfigError('Filter must specify "match": "all" or "any": [...]', path);
}

export interface ParseManifestOptions {
  allowDemoRoute?: boolean;
}

const DEFAULT_COLUMN_MAP: Record<ColumnId, string> = {
  intake: "Intake",
  ready: "Ready",
  building: "Building",
  in_review: "In review",
  done: "Done"
};

function parseBoardAdapterConfig(v: unknown, path: string): BoardAdapterConfig {
  if (v === undefined) {
    return {
      adapter: "github-issues",
      externalId: null,
      columnMap: { ...DEFAULT_COLUMN_MAP },
      approvers: [],
      pollIntervalSeconds: 60,
      autoPlanIntake: false
    };
  }
  const obj = assertObject(v, path, [
    "adapter",
    "externalId",
    "columnMap",
    "approvers",
    "pollIntervalSeconds",
    "autoPlanIntake"
  ]);
  const adapter = assertString(obj.adapter, `${path}.adapter`) as BoardAdapterKind;
  if (!BOARD_ADAPTER_KINDS.includes(adapter)) {
    throw new FactoryConfigError(`Invalid board adapter "${adapter}"`, `${path}.adapter`);
  }
  const externalId =
    obj.externalId === null || obj.externalId === undefined
      ? null
      : assertString(obj.externalId, `${path}.externalId`);
  if ((adapter === "trello" || adapter === "asana") && !externalId) {
    throw new FactoryConfigError(
      `Board adapter "${adapter}" requires a non-empty externalId (board/project ID)`,
      `${path}.externalId`
    );
  }
  let columnMap: Record<ColumnId, string> = { ...DEFAULT_COLUMN_MAP };
  if (obj.columnMap !== undefined) {
    const mapObj = assertObject(obj.columnMap, `${path}.columnMap`, COLUMN_IDS);
    for (const col of COLUMN_IDS) {
      if (mapObj[col] !== undefined) {
        columnMap[col] = assertString(mapObj[col], `${path}.columnMap.${col}`);
      }
    }
  }
  const approvers =
    obj.approvers === undefined ? [] : assertStringArray(obj.approvers, `${path}.approvers`);
  const pollIntervalSeconds =
    obj.pollIntervalSeconds === undefined
      ? 60
      : typeof obj.pollIntervalSeconds === "number" &&
          Number.isInteger(obj.pollIntervalSeconds) &&
          obj.pollIntervalSeconds >= 10 &&
          obj.pollIntervalSeconds <= 86400
        ? obj.pollIntervalSeconds
        : (() => {
            throw new FactoryConfigError(
              "pollIntervalSeconds must be an integer between 10 and 86400",
              `${path}.pollIntervalSeconds`
            );
          })();
  const autoPlanIntake =
    obj.autoPlanIntake === undefined
      ? false
      : typeof obj.autoPlanIntake === "boolean"
        ? obj.autoPlanIntake
        : (() => {
            throw new FactoryConfigError("autoPlanIntake must be boolean", `${path}.autoPlanIntake`);
          })();
  return { adapter, externalId, columnMap, approvers, pollIntervalSeconds, autoPlanIntake };
}

export function parseManifest(raw: unknown, options: ParseManifestOptions = {}): FactoryManifest {
  const root = assertObject(raw, "$", [
    "schema",
    "product",
    "board",
    "github",
    "rules",
    "verify",
    "boards",
    "route",
    "digest"
  ]);

  if (root.schema !== "factory.config/v1") {
    throw new FactoryConfigError('Expected schema "factory.config/v1"', "$.schema");
  }

  const productObj = assertObject(root.product, "$.product", [
    "slug",
    "name",
    "repo",
    "checkout",
    "defaultBranch"
  ]);
  const slug = assertString(productObj.slug, "$.product.slug");
  if (!SLUG_RE.test(slug)) {
    throw new FactoryConfigError("Slug must be lowercase kebab-case", "$.product.slug");
  }
  const name = assertString(productObj.name, "$.product.name");
  const repo = assertString(productObj.repo, "$.product.repo");
  if (!REPO_RE.test(repo)) {
    throw new FactoryConfigError('Repo must be "owner/name"', "$.product.repo");
  }
  const checkout = assertString(productObj.checkout, "$.product.checkout");
  if (checkout.startsWith("-")) {
    throw new FactoryConfigError("Checkout path must not start with '-'", "$.product.checkout");
  }
  const defaultBranch = assertString(productObj.defaultBranch, "$.product.defaultBranch");
  if (defaultBranch.startsWith("-") || /\s/.test(defaultBranch) || defaultBranch.includes("..")) {
    throw new FactoryConfigError("defaultBranch must be a safe git branch name", "$.product.defaultBranch");
  }

  const board = parseBoardAdapterConfig(root.board, "$.board");

  const githubObj = assertObject(root.github, "$.github", [
    "labelPolicy",
    "managedPrefix",
    "labelMap",
    "bodyMarkerPrefix"
  ]);
  const labelPolicy = assertString(githubObj.labelPolicy, "$.github.labelPolicy") as LabelPolicy;
  if (!LABEL_POLICIES.includes(labelPolicy)) {
    throw new FactoryConfigError(`Invalid labelPolicy "${labelPolicy}"`, "$.github.labelPolicy");
  }
  if (githubObj.managedPrefix !== "sf") {
    throw new FactoryConfigError('managedPrefix must be "sf"', "$.github.managedPrefix");
  }
  if (githubObj.bodyMarkerPrefix !== "factory:card=") {
    throw new FactoryConfigError('bodyMarkerPrefix must be "factory:card="', "$.github.bodyMarkerPrefix");
  }
  const labelMapObj = assertObject(githubObj.labelMap, "$.github.labelMap", [
    "column",
    "kind",
    "priority"
  ]);
  const labelMap = {
    column: parseLabelRecord(labelMapObj.column, COLUMN_IDS, "$.github.labelMap.column"),
    kind: parseLabelRecord(labelMapObj.kind, CARD_KINDS, "$.github.labelMap.kind"),
    priority: parseLabelRecord(labelMapObj.priority, PRIORITIES, "$.github.labelMap.priority")
  };

  const rulesObj = assertObject(root.rules, "$.rules", [
    "maxOpenPrs",
    "requirePlanApproval",
    "protected",
    "denyCommands",
    "notes"
  ]);
  const maxOpenPrs =
    rulesObj.maxOpenPrs === undefined
      ? 2
      : typeof rulesObj.maxOpenPrs === "number" &&
          Number.isInteger(rulesObj.maxOpenPrs) &&
          rulesObj.maxOpenPrs >= 1 &&
          rulesObj.maxOpenPrs <= 20
        ? rulesObj.maxOpenPrs
        : (() => {
            throw new FactoryConfigError("maxOpenPrs must be an integer between 1 and 20", "$.rules.maxOpenPrs");
          })();

  const requirePlanApproval =
    rulesObj.requirePlanApproval === undefined
      ? true
      : typeof rulesObj.requirePlanApproval === "boolean"
        ? rulesObj.requirePlanApproval
        : (() => {
            throw new FactoryConfigError("requirePlanApproval must be boolean", "$.rules.requirePlanApproval");
          })();

  if (!Array.isArray(rulesObj.protected)) {
    throw new FactoryConfigError("Expected protected array", "$.rules.protected");
  }
  const protectedRules: ProtectedRule[] = rulesObj.protected.map((item, idx) => {
    const p = `$.rules.protected[${idx}]`;
    const r = assertObject(item, p, ["glob", "action", "reason", "allow"]);
    const action = r.action;
    if (action !== "deny" && action !== "plan_only") {
      throw new FactoryConfigError('action must be "deny" or "plan_only"', `${p}.action`);
    }
    const rule: ProtectedRule = {
      glob: assertString(r.glob, `${p}.glob`),
      action,
      reason: assertString(r.reason, `${p}.reason`)
    };
    if (r.allow !== undefined) {
      rule.allow = assertStringArray(r.allow, `${p}.allow`);
    }
    return rule;
  });

  const denyCommands = assertStringArray(rulesObj.denyCommands, "$.rules.denyCommands");
  if (denyCommands.length === 0) {
    throw new FactoryConfigError("denyCommands must not be empty", "$.rules.denyCommands");
  }
  const notes =
    rulesObj.notes === undefined ? [] : assertStringArray(rulesObj.notes, "$.rules.notes");

  if (!Array.isArray(root.verify)) {
    throw new FactoryConfigError("Expected verify array", "$.verify");
  }
  const verifyIds = new Set<string>();
  const verify: VerifyProfile[] = root.verify.map((item, idx) => {
    const p = `$.verify[${idx}]`;
    const v = assertObject(item, p, ["id", "when", "cwd", "commands"]);
    const id = assertString(v.id, `${p}.id`);
    if (!SLUG_RE.test(id)) {
      throw new FactoryConfigError("Verify profile id must be kebab-case", `${p}.id`);
    }
    if (verifyIds.has(id)) {
      throw new FactoryConfigError(`Duplicate verify id "${id}"`, `${p}.id`);
    }
    verifyIds.add(id);
    const when = assertStringArray(v.when, `${p}.when`);
    const cwd = assertString(v.cwd, `${p}.cwd`);
    const commands = assertStringArray(v.commands, `${p}.commands`);
    if (commands.length === 0) {
      throw new FactoryConfigError("commands must not be empty", `${p}.commands`);
    }
    return { id, when, cwd, commands };
  });

  if (!Array.isArray(root.boards) || root.boards.length === 0) {
    throw new FactoryConfigError("Expected non-empty boards array", "$.boards");
  }
  const boardIds = new Set<string>();
  let globalCount = 0;
  const boards: BoardDef[] = root.boards.map((item, idx) => {
    const p = `$.boards[${idx}]`;
    const b = assertObject(item, p, ["id", "name", "builtin", "filter", "verify"]);
    const id = assertString(b.id, `${p}.id`);
    if (!SLUG_RE.test(id)) {
      throw new FactoryConfigError("Board id must be lowercase kebab-case", `${p}.id`);
    }
    if (boardIds.has(id)) {
      throw new FactoryConfigError(`Duplicate board id "${id}"`, `${p}.id`);
    }
    boardIds.add(id);
    const bName = assertString(b.name, `${p}.name`);
    const filter = parseBoardFilter(b.filter, `${p}.filter`);
    const bVerify = assertStringArray(b.verify, `${p}.verify`);
    for (const vid of bVerify) {
      if (!verifyIds.has(vid)) {
        throw new FactoryConfigError(`Unknown verify profile "${vid}"`, `${p}.verify`);
      }
    }
    const builtin = b.builtin === true;
    if (id === "global") {
      globalCount += 1;
      if (!builtin || !("match" in filter && filter.match === "all")) {
        throw new FactoryConfigError(
          'Global board must set builtin: true and filter: { match: "all" }',
          p
        );
      }
    }
    return { id, name: bName, ...(builtin ? { builtin: true } : {}), filter, verify: bVerify };
  });
  if (globalCount !== 1) {
    throw new FactoryConfigError('Manifest must contain exactly one "global" board', "$.boards");
  }

  const routeObj = assertObject(root.route, "$.route", ROUTE_ROLES);
  const route = {} as RouteConfig;
  for (const role of ROUTE_ROLES) {
    const slotObj = assertObject(routeObj[role], `$.route.${role}`, ["provider", "model"]);
    const provider = assertString(slotObj.provider, `$.route.${role}.provider`) as ProviderId;
    if (!PROVIDER_IDS.includes(provider)) {
      throw new FactoryConfigError(`Unknown provider "${provider}"`, `$.route.${role}.provider`);
    }
    if (provider === "demo" && !options.allowDemoRoute) {
      throw new FactoryConfigError("The demo runner requires demo mode", `$.route.${role}.provider`);
    }
    const model =
      slotObj.model === null || slotObj.model === undefined
        ? null
        : assertString(slotObj.model, `$.route.${role}.model`);
    route[role] = { provider, model };
  }

  if (route.builder.provider === route.reviewer.provider && !options.allowDemoRoute) {
    throw new FactoryConfigError(
      "Builder and reviewer must use different providers",
      "$.route.reviewer.provider"
    );
  }
  if (
    route.builder.provider !== "demo" &&
    route.reviewer.provider !== "demo" &&
    canonicalVendor(route.builder.provider) === canonicalVendor(route.reviewer.provider)
  ) {
    throw new FactoryConfigError(
      `Builder (${route.builder.provider}) and reviewer (${route.reviewer.provider}) resolve to the same underlying vendor (${canonicalVendor(route.builder.provider)})`,
      "$.route.reviewer.provider"
    );
  }

  const digestObj = assertObject(root.digest, "$.digest", [
    "cadences",
    "timezone",
    "toEnv",
    "fromEnv",
    "replyToEnv"
  ]);
  if (!Array.isArray(digestObj.cadences) || digestObj.cadences.length === 0) {
    throw new FactoryConfigError("Expected non-empty cadences", "$.digest.cadences");
  }
  const cadences = digestObj.cadences.map((c, idx) => {
    if (c !== "daily" && c !== "weekly") {
      throw new FactoryConfigError('Cadence must be "daily" or "weekly"', `$.digest.cadences[${idx}]`);
    }
    return c;
  });
  const timezone = assertString(digestObj.timezone, "$.digest.timezone");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new FactoryConfigError(`Invalid IANA timezone "${timezone}"`, "$.digest.timezone");
  }
  const toEnv = assertString(digestObj.toEnv, "$.digest.toEnv");
  const fromEnv = assertString(digestObj.fromEnv, "$.digest.fromEnv");
  const replyToEnv =
    digestObj.replyToEnv === null || digestObj.replyToEnv === undefined
      ? null
      : assertString(digestObj.replyToEnv, "$.digest.replyToEnv");

  return {
    schema: "factory.config/v1",
    product: { slug, name, repo, checkout, defaultBranch },
    board,
    github: {
      labelPolicy,
      managedPrefix: "sf",
      labelMap,
      bodyMarkerPrefix: "factory:card="
    },
    rules: {
      maxOpenPrs,
      requirePlanApproval,
      protected: protectedRules,
      denyCommands,
      notes
    },
    verify,
    boards,
    route,
    digest: { cadences, timezone, toEnv, fromEnv, replyToEnv }
  };
}

export function buildDefaultManifest(input: {
  slug: string;
  name: string;
  repo: string;
  checkout: string;
  defaultBranch: string;
}): FactoryManifest {
  return parseManifest({
    schema: "factory.config/v1",
    product: input,
    github: {
      labelPolicy: "read-only",
      managedPrefix: "sf",
      labelMap: {
        column: { intake: null, ready: null, building: null, in_review: null, done: null },
        kind: { bug: null, feature: null, chore: null },
        priority: { none: null, low: null, medium: null, high: null }
      },
      bodyMarkerPrefix: "factory:card="
    },
    rules: {
      maxOpenPrs: 2,
      requirePlanApproval: true,
      protected: [
        { glob: "**/.env", action: "deny", reason: "Secrets stay out of commits." },
        {
          glob: "**/.env.*",
          action: "deny",
          reason: "Secrets stay out of commits.",
          allow: ["**/.env.example"]
        }
      ],
      denyCommands: ["git push", "git push ", "rm -rf", "npm publish"],
      notes: []
    },
    verify: [],
    boards: [
      {
        id: "global",
        name: "Global Board",
        builtin: true,
        filter: { match: "all" },
        verify: []
      }
    ],
    route: {
      planner: { provider: "claude", model: null },
      builder: { provider: "codex", model: null },
      reviewer: { provider: "tfcode", model: null }
    },
    digest: {
      cadences: ["daily", "weekly"],
      timezone: "Australia/Sydney",
      toEnv: "FACTORY_DIGEST_TO",
      fromEnv: "MAIL_FROM",
      replyToEnv: null
    }
  });
}
