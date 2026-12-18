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
import type { MaxPlanSize } from "./plan-card.js";
import {
  SUPPORT_BRANDING_MODES,
  SUPPORT_EFFORTS,
  SUPPORT_IMPACTS,
  SUPPORT_SINK_KINDS,
  SUPPORT_TRIAGE_MODES,
  SUPPORT_TRIGGER_MODES,
  SUPPORT_WIDGET_POSITIONS,
  SUPPORT_WIDGET_THEMES,
  defaultSupportConfig,
  type SupportBrandingMode,
  type SupportConfig,
  type SupportEffort,
  type SupportImpact,
  type SupportSinkKind,
  type SupportTriageMode,
  type SupportTriggerMode,
  type SupportWidgetPosition,
  type SupportWidgetTheme
} from "./support.js";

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
    /** Largest plan size that may be approved or built (default M; L always needs splitting). */
    maxPlanSize?: MaxPlanSize;
    protected: ProtectedRule[];
    denyCommands: string[];
    notes: string[];
  };
  verify: VerifyProfile[];
  boards: BoardDef[];
  route: RouteConfig;
  digest: DigestConfig;
  support: SupportConfig;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LABEL_POLICIES: readonly LabelPolicy[] = ["read-only", "sync-existing", "manage"];
const ROUTE_ROLES: readonly RouteRole[] = ["planner", "builder", "reviewer"];
const ACCENT_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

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

function parseSupportConfig(v: unknown, path: string): SupportConfig {
  const defaults = defaultSupportConfig();
  if (v === undefined) return defaults;
  const obj = assertObject(v, path, [
    "enabled",
    "sink",
    "sourceLabel",
    "requireIdentity",
    "triage",
    "widget"
  ]);
  const enabled =
    obj.enabled === undefined
      ? defaults.enabled
      : typeof obj.enabled === "boolean"
        ? obj.enabled
        : (() => {
            throw new FactoryConfigError("enabled must be boolean", `${path}.enabled`);
          })();
  const sink =
    obj.sink === undefined
      ? defaults.sink
      : (assertString(obj.sink, `${path}.sink`) as SupportSinkKind);
  if (!SUPPORT_SINK_KINDS.includes(sink)) {
    throw new FactoryConfigError(`Invalid support sink "${sink}"`, `${path}.sink`);
  }
  const sourceLabel =
    obj.sourceLabel === undefined
      ? defaults.sourceLabel
      : assertString(obj.sourceLabel, `${path}.sourceLabel`).trim();
  if (sourceLabel.length > 50 || /\s/.test(sourceLabel)) {
    throw new FactoryConfigError("sourceLabel must be a single token up to 50 chars", `${path}.sourceLabel`);
  }
  const requireIdentity =
    obj.requireIdentity === undefined
      ? defaults.requireIdentity
      : typeof obj.requireIdentity === "boolean"
        ? obj.requireIdentity
        : (() => {
            throw new FactoryConfigError("requireIdentity must be boolean", `${path}.requireIdentity`);
          })();

  const triage = { ...defaults.triage };
  if (obj.triage !== undefined) {
    const tObj = assertObject(obj.triage, `${path}.triage`, [
      "mode",
      "minImpactForAutoPlan",
      "maxEffortForAutoPlan",
      "minReportsForAutoPlan",
      "maxAutoPlansPerHour",
      "similarityThreshold"
    ]);
    if (tObj.mode !== undefined) {
      const mode = assertString(tObj.mode, `${path}.triage.mode`) as SupportTriageMode;
      if (!SUPPORT_TRIAGE_MODES.includes(mode)) {
        throw new FactoryConfigError(`Invalid triage mode "${mode}"`, `${path}.triage.mode`);
      }
      triage.mode = mode;
    }
    if (tObj.minImpactForAutoPlan !== undefined) {
      const impact = assertString(tObj.minImpactForAutoPlan, `${path}.triage.minImpactForAutoPlan`) as SupportImpact;
      if (!SUPPORT_IMPACTS.includes(impact)) {
        throw new FactoryConfigError(`Invalid impact "${impact}"`, `${path}.triage.minImpactForAutoPlan`);
      }
      triage.minImpactForAutoPlan = impact;
    }
    if (tObj.maxEffortForAutoPlan !== undefined) {
      const effort = assertString(tObj.maxEffortForAutoPlan, `${path}.triage.maxEffortForAutoPlan`) as SupportEffort;
      if (!SUPPORT_EFFORTS.includes(effort)) {
        throw new FactoryConfigError(`Invalid effort "${effort}"`, `${path}.triage.maxEffortForAutoPlan`);
      }
      triage.maxEffortForAutoPlan = effort;
    }
    if (tObj.minReportsForAutoPlan !== undefined) {
      if (
        typeof tObj.minReportsForAutoPlan !== "number" ||
        !Number.isInteger(tObj.minReportsForAutoPlan) ||
        tObj.minReportsForAutoPlan < 1 ||
        tObj.minReportsForAutoPlan > 100
      ) {
        throw new FactoryConfigError(
          "minReportsForAutoPlan must be an integer between 1 and 100",
          `${path}.triage.minReportsForAutoPlan`
        );
      }
      triage.minReportsForAutoPlan = tObj.minReportsForAutoPlan;
    }
    if (tObj.maxAutoPlansPerHour !== undefined) {
      if (
        typeof tObj.maxAutoPlansPerHour !== "number" ||
        !Number.isInteger(tObj.maxAutoPlansPerHour) ||
        tObj.maxAutoPlansPerHour < 0 ||
        tObj.maxAutoPlansPerHour > 100
      ) {
        throw new FactoryConfigError(
          "maxAutoPlansPerHour must be an integer between 0 and 100",
          `${path}.triage.maxAutoPlansPerHour`
        );
      }
      triage.maxAutoPlansPerHour = tObj.maxAutoPlansPerHour;
    }
    if (tObj.similarityThreshold !== undefined) {
      if (
        typeof tObj.similarityThreshold !== "number" ||
        !Number.isFinite(tObj.similarityThreshold) ||
        tObj.similarityThreshold < 0.1 ||
        tObj.similarityThreshold > 0.95
      ) {
        throw new FactoryConfigError(
          "similarityThreshold must be a number between 0.1 and 0.95",
          `${path}.triage.similarityThreshold`
        );
      }
      triage.similarityThreshold = tObj.similarityThreshold;
    }
  }

  const widget = { ...defaults.widget };
  if (obj.widget !== undefined) {
    const wObj = assertObject(obj.widget, `${path}.widget`, [
      "trigger",
      "position",
      "branding",
      "theme",
      "inheritFonts",
      "label",
      "accentColor"
    ]);
    if (wObj.trigger !== undefined) {
      const trigger = assertString(wObj.trigger, `${path}.widget.trigger`) as SupportTriggerMode;
      if (!SUPPORT_TRIGGER_MODES.includes(trigger)) {
        throw new FactoryConfigError(`Invalid widget trigger "${trigger}"`, `${path}.widget.trigger`);
      }
      widget.trigger = trigger;
    }
    if (wObj.position !== undefined) {
      const position = assertString(wObj.position, `${path}.widget.position`) as SupportWidgetPosition;
      if (!SUPPORT_WIDGET_POSITIONS.includes(position)) {
        throw new FactoryConfigError(`Invalid widget position "${position}"`, `${path}.widget.position`);
      }
      widget.position = position;
    }
    if (wObj.branding !== undefined) {
      const branding = assertString(wObj.branding, `${path}.widget.branding`) as SupportBrandingMode;
      if (!SUPPORT_BRANDING_MODES.includes(branding)) {
        throw new FactoryConfigError(`Invalid widget branding "${branding}"`, `${path}.widget.branding`);
      }
      widget.branding = branding;
    }
    if (wObj.theme !== undefined) {
      const theme = assertString(wObj.theme, `${path}.widget.theme`) as SupportWidgetTheme;
      if (!SUPPORT_WIDGET_THEMES.includes(theme)) {
        throw new FactoryConfigError(`Invalid widget theme "${theme}"`, `${path}.widget.theme`);
      }
      widget.theme = theme;
    }
    if (wObj.inheritFonts !== undefined) {
      if (typeof wObj.inheritFonts !== "boolean") {
        throw new FactoryConfigError("inheritFonts must be boolean", `${path}.widget.inheritFonts`);
      }
      widget.inheritFonts = wObj.inheritFonts;
    }
    if (wObj.label !== undefined) {
      const label = assertString(wObj.label, `${path}.widget.label`).trim();
      if (label.length > 32) {
        throw new FactoryConfigError("label must be at most 32 characters", `${path}.widget.label`);
      }
      widget.label = label;
    }
    if (wObj.accentColor !== undefined) {
      if (wObj.accentColor === null || wObj.accentColor === "") {
        widget.accentColor = null;
      } else {
        const color = assertString(wObj.accentColor, `${path}.widget.accentColor`).trim();
        if (!ACCENT_COLOR_RE.test(color)) {
          throw new FactoryConfigError("accentColor must be a hex color like #1f4d3a", `${path}.widget.accentColor`);
        }
        widget.accentColor = color;
      }
    }
  }

  return { enabled, sink, sourceLabel, requireIdentity, triage, widget };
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
    "digest",
    "support"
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
    "maxPlanSize",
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

  const maxPlanSize =
    rulesObj.maxPlanSize === undefined
      ? undefined
      : rulesObj.maxPlanSize === "S" || rulesObj.maxPlanSize === "M"
        ? rulesObj.maxPlanSize
        : (() => {
            throw new FactoryConfigError('maxPlanSize must be "S" or "M"', "$.rules.maxPlanSize");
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

  const support = parseSupportConfig(root.support, "$.support");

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
      ...(maxPlanSize ? { maxPlanSize } : {}),
      protected: protectedRules,
      denyCommands,
      notes
    },
    verify,
    boards,
    route,
    digest: { cadences, timezone, toEnv, fromEnv, replyToEnv },
    support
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
