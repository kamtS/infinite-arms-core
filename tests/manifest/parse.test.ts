import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FactoryConfigError,
  buildDefaultManifest,
  canonicalVendor,
  cardMatchesBoard,
  parseManifest,
  slugify,
  type BoardDef,
  type Card,
  type ProviderId
} from "@infinite-arms/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function loadJson(relativePath: string): unknown {
  const fullPath = path.join(REPO_ROOT, relativePath);
  return JSON.parse(readFileSync(fullPath, "utf8")) as unknown;
}

function makeValidRawManifest(): Record<string, unknown> {
  return {
    schema: "factory.config/v1",
    product: {
      slug: "acme-app",
      name: "Acme App",
      repo: "acme/app",
      checkout: "/tmp/acme-app",
      defaultBranch: "main"
    },
    github: {
      labelPolicy: "read-only",
      managedPrefix: "sf",
      labelMap: {
        column: {
          intake: null,
          ready: null,
          building: null,
          in_review: null,
          done: null
        },
        kind: { bug: null, feature: null, chore: null },
        priority: { none: null, low: null, medium: null, high: null }
      },
      bodyMarkerPrefix: "factory:card="
    },
    rules: {
      maxOpenPrs: 2,
      requirePlanApproval: true,
      protected: [
        { glob: "**/.env", action: "deny", reason: "No secrets" }
      ],
      denyCommands: ["git push", "rm -rf"],
      notes: []
    },
    verify: [
      {
        id: "unit",
        when: ["src/**"],
        cwd: ".",
        commands: ["npm test"]
      }
    ],
    boards: [
      {
        id: "global",
        name: "Global Board",
        builtin: true,
        filter: { match: "all" },
        verify: ["unit"]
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
  };
}

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    id: "card-1",
    productSlug: "acme-app",
    boardId: "global",
    column: "intake",
    priority: "medium",
    kind: "bug",
    title: "Fix slow health check",
    body: "The /health endpoint hangs when Postgres stalls.",
    paths: [],
    issue: null,
    route: {
      planner: { provider: "claude", model: null },
      builder: { provider: "codex", model: null },
      reviewer: { provider: "tfcode", model: null }
    },
    planApproval: "none",
    prUrl: null,
    labelSync: "read-only",
    latestRunStatus: null,
    latestVerdict: null,
    latestError: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    ...overrides
  };
}

describe("public example manifests", () => {
  it("validates examples/nextjs-app.factory.config.json", () => {
    const raw = loadJson("examples/nextjs-app.factory.config.json");
    const manifest = parseManifest(raw);

    expect(manifest.schema).toBe("factory.config/v1");
    expect(manifest.product.slug).toBe("acme-storefront");
    expect(manifest.product.repo).toBe("acme-org/acme-storefront");
    expect(manifest.board.adapter).toBe("github-issues");
    expect(manifest.board.externalId).toBeNull();
    expect(manifest.board.approvers).toEqual(["founder-handle"]);
    expect(manifest.github.labelPolicy).toBe("read-only");

    const billingRule = manifest.rules.protected.find((r) => r.glob === "src/billing/**");
    expect(billingRule?.action).toBe("plan_only");

    const migrationsRule = manifest.rules.protected.find((r) => r.glob === "db/migrations/**");
    expect(migrationsRule?.action).toBe("plan_only");

    const workflowsRule = manifest.rules.protected.find(
      (r) => r.glob === "**/.github/workflows/**"
    );
    expect(workflowsRule?.action).toBe("deny");

    expect(manifest.rules.denyCommands).toContain("git push");
    expect(manifest.boards.map((b) => b.id)).toEqual(["global", "checkout"]);
    expect(manifest.verify[0]?.commands).toEqual(["npm run lint", "npm run typecheck", "npm test"]);
  });

  it("validates examples/trello-headless.factory.config.json", () => {
    const raw = loadJson("examples/trello-headless.factory.config.json");
    const manifest = parseManifest(raw);

    expect(manifest.schema).toBe("factory.config/v1");
    expect(manifest.product.slug).toBe("northstar-trello");
    expect(manifest.product.repo).toBe("northstar-org/northstar-portal");
    expect(manifest.board.adapter).toBe("trello");
    expect(manifest.board.externalId).toBe("REPLACE_WITH_TRELLO_BOARD_ID");
    expect(manifest.board.columnMap).toEqual({
      intake: "Requests",
      ready: "Approved",
      building: "In Progress",
      in_review: "Ready for Review",
      done: "Shipped"
    });
    expect(manifest.board.approvers).toEqual(["product_owner_trello_username"]);
    expect(manifest.board.pollIntervalSeconds).toBe(60);
    expect(manifest.board.autoPlanIntake).toBe(true);
    expect(manifest.rules.requirePlanApproval).toBe(true);
  });

  it("validates examples/asana-headless.factory.config.json", () => {
    const raw = loadJson("examples/asana-headless.factory.config.json");
    const manifest = parseManifest(raw);

    expect(manifest.schema).toBe("factory.config/v1");
    expect(manifest.product.slug).toBe("harbour-asana");
    expect(manifest.product.repo).toBe("harbour-org/harbour-crm");
    expect(manifest.board.adapter).toBe("asana");
    expect(manifest.board.externalId).toBe("REPLACE_WITH_ASANA_PROJECT_GID");
    expect(manifest.board.columnMap).toEqual({
      intake: "Inbox",
      ready: "Approved",
      building: "Building",
      in_review: "In Review",
      done: "Done"
    });
    expect(manifest.board.approvers).toEqual(["owner@example.com"]);
    expect(manifest.board.pollIntervalSeconds).toBe(90);
    expect(manifest.board.autoPlanIntake).toBe(true);
    expect(manifest.rules.requirePlanApproval).toBe(true);
  });
});

describe("board adapter config validation", () => {
  it("applies safe defaults when board is omitted", () => {
    const manifest = parseManifest(makeValidRawManifest());
    expect(manifest.board).toEqual({
      adapter: "github-issues",
      externalId: null,
      columnMap: {
        intake: "Intake",
        ready: "Ready",
        building: "Building",
        in_review: "In review",
        done: "Done"
      },
      approvers: [],
      pollIntervalSeconds: 60,
      autoPlanIntake: false
    });
  });

  it("accepts builtin and github-issues adapters without externalId", () => {
    for (const adapter of ["builtin", "github-issues"] as const) {
      const raw = makeValidRawManifest();
      raw.board = { adapter, externalId: null };
      const manifest = parseManifest(raw);
      expect(manifest.board.adapter).toBe(adapter);
      expect(manifest.board.externalId).toBeNull();
    }
  });

  it("requires non-empty externalId for trello and asana adapters", () => {
    for (const adapter of ["trello", "asana"] as const) {
      for (const externalId of [undefined, null, "", "   "]) {
        const raw = makeValidRawManifest();
        raw.board = { adapter, ...(externalId !== undefined ? { externalId } : {}) };
        expect(() => parseManifest(raw)).toThrowError(FactoryConfigError);
      }

      const valid = makeValidRawManifest();
      valid.board = { adapter, externalId: "board-or-project-123" };
      expect(parseManifest(valid).board.externalId).toBe("board-or-project-123");
    }
  });

  it("rejects invalid board adapter values and unknown keys", () => {
    for (const badAdapter of ["jira", "linear", "notion", ""]) {
      const raw = makeValidRawManifest();
      raw.board = { adapter: badAdapter };
      expect(() => parseManifest(raw)).toThrowError(FactoryConfigError);
    }

    const withUnknownKey = makeValidRawManifest();
    withUnknownKey.board = { adapter: "builtin", webhookSecret: "nope" };
    expect(() => parseManifest(withUnknownKey)).toThrowError(FactoryConfigError);
  });

  it("enforces pollIntervalSeconds bounds (integer between 10 and 86400)", () => {
    for (const badInterval of [0, -10, 9, 86401, 30.5, "60"]) {
      const raw = makeValidRawManifest();
      raw.board = { adapter: "builtin", pollIntervalSeconds: badInterval };
      expect(() => parseManifest(raw)).toThrowError(/pollIntervalSeconds/i);
    }

    for (const okInterval of [10, 60, 86400]) {
      const raw = makeValidRawManifest();
      raw.board = { adapter: "builtin", pollIntervalSeconds: okInterval };
      expect(parseManifest(raw).board.pollIntervalSeconds).toBe(okInterval);
    }
  });

  it("validates partial columnMap overrides and rejects invalid keys or autoPlanIntake", () => {
    const partial = makeValidRawManifest();
    partial.board = {
      adapter: "builtin",
      columnMap: { intake: "Backlog", done: "Shipped" },
      autoPlanIntake: true
    };
    const parsed = parseManifest(partial);
    expect(parsed.board.columnMap.intake).toBe("Backlog");
    expect(parsed.board.columnMap.ready).toBe("Ready");
    expect(parsed.board.columnMap.done).toBe("Shipped");
    expect(parsed.board.autoPlanIntake).toBe(true);

    const badColumn = makeValidRawManifest();
    badColumn.board = { adapter: "builtin", columnMap: { archived: "Archive" } };
    expect(() => parseManifest(badColumn)).toThrowError(FactoryConfigError);

    const badAutoPlan = makeValidRawManifest();
    badAutoPlan.board = { adapter: "builtin", autoPlanIntake: "yes" };
    expect(() => parseManifest(badAutoPlan)).toThrowError(/autoPlanIntake/i);
  });
});

describe("parseManifest security & rejection cases", () => {
  it("rejects option-injection patterns in product.checkout", () => {
    for (const badCheckout of ["-rf", "--upload-pack=evil", "-"]) {
      const raw = makeValidRawManifest();
      (raw.product as Record<string, unknown>).checkout = badCheckout;
      expect(() => parseManifest(raw)).toThrowError(/checkout/i);
    }
  });

  it("rejects option-injection, traversal, and whitespace in product.defaultBranch", () => {
    for (const badBranch of [
      "-main",
      "--orphan",
      "main..HEAD",
      "../main",
      "main branch",
      "main\tfoo",
      "main\nbar"
    ]) {
      const raw = makeValidRawManifest();
      (raw.product as Record<string, unknown>).defaultBranch = badBranch;
      expect(() => parseManifest(raw)).toThrowError(/defaultBranch/i);
    }

    for (const okBranch of ["main", "develop", "release/v2.0", "trunk_1"]) {
      const raw = makeValidRawManifest();
      (raw.product as Record<string, unknown>).defaultBranch = okBranch;
      expect(parseManifest(raw).product.defaultBranch).toBe(okBranch);
    }
  });

  it("rejects invalid IANA digest.timezone values", () => {
    for (const badTz of ["Mars/Olympus_Mons", "Not/A_Zone", "Invalid_Timezone"]) {
      const raw = makeValidRawManifest();
      (raw.digest as Record<string, unknown>).timezone = badTz;
      expect(() => parseManifest(raw)).toThrowError(/timezone/i);
    }

    for (const okTz of ["UTC", "Australia/Sydney", "America/New_York", "Europe/London"]) {
      const raw = makeValidRawManifest();
      (raw.digest as Record<string, unknown>).timezone = okTz;
      expect(parseManifest(raw).digest.timezone).toBe(okTz);
    }
  });

  it("rejects unknown root and nested keys", () => {
    const withUnknownRoot = { ...makeValidRawManifest(), extraKey: true };
    expect(() => parseManifest(withUnknownRoot)).toThrowError(FactoryConfigError);

    const withUnknownProductKey = makeValidRawManifest();
    (withUnknownProductKey.product as Record<string, unknown>).region = "ap-southeast-2";
    expect(() => parseManifest(withUnknownProductKey)).toThrowError(FactoryConfigError);
  });

  it("rejects manifests missing the required global board", () => {
    const raw = makeValidRawManifest();
    raw.boards = [
      {
        id: "backend",
        name: "Backend",
        filter: { any: [{ pathPrefix: "src/" }] },
        verify: ["unit"]
      }
    ];
    expect(() => parseManifest(raw)).toThrowError(/global/i);
  });

  it("rejects invalid product slugs", () => {
    for (const badSlug of ["AcmeApp", "acme_app", "acme app", "-acme", "acme-", ""]) {
      const raw = makeValidRawManifest();
      (raw.product as Record<string, unknown>).slug = badSlug;
      expect(() => parseManifest(raw)).toThrowError(FactoryConfigError);
    }
  });

  it("rejects invalid GitHub repo formats", () => {
    for (const badRepo of ["just-a-name", "owner/repo/extra", "owner/", "/repo", "owner repo"]) {
      const raw = makeValidRawManifest();
      (raw.product as Record<string, unknown>).repo = badRepo;
      expect(() => parseManifest(raw)).toThrowError(FactoryConfigError);
    }
  });

  it("rejects builder === reviewer unless allowDemoRoute is set for demo", () => {
    const raw = makeValidRawManifest();
    raw.route = {
      planner: { provider: "claude", model: null },
      builder: { provider: "codex", model: null },
      reviewer: { provider: "codex", model: null }
    };
    expect(() => parseManifest(raw)).toThrowError(/different providers/i);

    const demoRaw = makeValidRawManifest();
    demoRaw.route = {
      planner: { provider: "demo", model: null },
      builder: { provider: "demo", model: null },
      reviewer: { provider: "demo", model: null }
    };
    expect(() => parseManifest(demoRaw)).toThrowError(FactoryConfigError);
    expect(() => parseManifest(demoRaw, { allowDemoRoute: true })).not.toThrow();
  });

  it("rejects a simulated reviewer on a live route", () => {
    const raw = makeValidRawManifest();
    raw.route = {
      planner: { provider: "claude" }, builder: { provider: "codex" }, reviewer: { provider: "demo" }
    };
    expect(() => parseManifest(raw)).toThrow(/demo mode/);
  });

  it("rejects builder and reviewer resolving to the same underlying vendor", () => {
    const sameVendorPairs: Array<[ProviderId, ProviderId]> = [
      ["claude", "anthropic"],
      ["anthropic", "claude"],
      ["codex", "openai"],
      ["openai", "codex"],
      ["tfcode", "toothfairy"],
      ["toothfairy", "tfcode"]
    ];

    for (const [builder, reviewer] of sameVendorPairs) {
      const raw = makeValidRawManifest();
      raw.route = {
        planner: { provider: "antigravity", model: null },
        builder: { provider: builder, model: null },
        reviewer: { provider: reviewer, model: null }
      };
      expect(() => parseManifest(raw)).toThrowError(/same underlying vendor/i);
    }
  });

  it("rejects empty denyCommands", () => {
    const raw = makeValidRawManifest();
    (raw.rules as Record<string, unknown>).denyCommands = [];
    expect(() => parseManifest(raw)).toThrowError(/denyCommands/i);
  });

  it("rejects unknown board verify profile ids", () => {
    const raw = makeValidRawManifest();
    raw.boards = [
      {
        id: "global",
        name: "Global Board",
        builtin: true,
        filter: { match: "all" },
        verify: ["does-not-exist"]
      }
    ];
    expect(() => parseManifest(raw)).toThrowError(/Unknown verify profile/i);
  });
});

describe("domain & manifest helpers", () => {
  it("buildDefaultManifest creates a valid conservative manifest", () => {
    const manifest = buildDefaultManifest({
      slug: "my-product",
      name: "My Product",
      repo: "my-org/my-product",
      checkout: "/workspace/my-product",
      defaultBranch: "main"
    });

    expect(manifest.schema).toBe("factory.config/v1");
    expect(manifest.product.slug).toBe("my-product");
    expect(manifest.board.adapter).toBe("github-issues");
    expect(manifest.board.pollIntervalSeconds).toBe(60);
    expect(manifest.github.labelPolicy).toBe("read-only");
    expect(manifest.rules.maxOpenPrs).toBe(2);
    expect(manifest.rules.requirePlanApproval).toBe(true);
    expect(manifest.rules.denyCommands).toContain("git push");
    expect(manifest.rules.protected.some((r) => r.glob === "**/.env")).toBe(true);
    expect(manifest.boards).toHaveLength(1);
    expect(manifest.boards[0]?.id).toBe("global");
    expect(manifest.boards[0]?.builtin).toBe(true);
    expect(canonicalVendor(manifest.route.builder.provider)).not.toBe(
      canonicalVendor(manifest.route.reviewer.provider)
    );
  });

  it("cardMatchesBoard evaluates global, pathPrefix, label, kind, and titleIncludes clauses", () => {
    const globalBoard: BoardDef = {
      id: "global",
      name: "Global Board",
      builtin: true,
      filter: { match: "all" },
      verify: []
    };
    const pathBoard: BoardDef = {
      id: "api",
      name: "API",
      filter: { any: [{ pathPrefix: "services/api/" }] },
      verify: []
    };
    const labelBoard: BoardDef = {
      id: "brand",
      name: "Brand",
      filter: { any: [{ label: "area:branding" }] },
      verify: []
    };
    const kindBoard: BoardDef = {
      id: "bugs",
      name: "Bugs",
      filter: { any: [{ kind: "bug" }] },
      verify: []
    };
    const titleBoard: BoardDef = {
      id: "payments",
      name: "Payments",
      filter: { any: [{ titleIncludes: "Stripe" }] },
      verify: []
    };

    const baseCard = makeCard({
      kind: "feature",
      title: "Add dark mode",
      body: "Support user theme preference.",
      paths: ["web/src/App.tsx"]
    });

    // global matches every card
    expect(cardMatchesBoard(baseCard, globalBoard)).toBe(true);

    // direct boardId ownership matches even when filter doesn't
    expect(cardMatchesBoard(makeCard({ boardId: "api", paths: [] }), pathBoard)).toBe(true);

    // pathPrefix
    expect(cardMatchesBoard(baseCard, pathBoard)).toBe(false);
    expect(
      cardMatchesBoard(makeCard({ paths: ["services/api/health.ts"] }), pathBoard)
    ).toBe(true);

    // label
    expect(cardMatchesBoard(baseCard, labelBoard)).toBe(false);
    expect(
      cardMatchesBoard(
        makeCard({
          issue: {
            number: 42,
            url: "https://github.com/acme/app/issues/42",
            state: "open",
            labels: ["area:branding"],
            updatedAt: "2026-12-08T00:00:00.000Z"
          }
        }),
        labelBoard
      )
    ).toBe(true);

    // kind
    expect(cardMatchesBoard(baseCard, kindBoard)).toBe(false);
    expect(cardMatchesBoard(makeCard({ kind: "bug" }), kindBoard)).toBe(true);

    // titleIncludes matches case-insensitively in title and body
    expect(cardMatchesBoard(baseCard, titleBoard)).toBe(false);
    expect(
      cardMatchesBoard(makeCard({ title: "Fix stripe webhook retry" }), titleBoard)
    ).toBe(true);
    expect(
      cardMatchesBoard(
        makeCard({ title: "Checkout issue", body: "Fails when STRIPE_KEY is rotated" }),
        titleBoard
      )
    ).toBe(true);
  });

  it("slugify normalizes arbitrary strings into lowercase kebab-case capped at 48 chars", () => {
    expect(slugify("  Acme Storefront V2!  ")).toBe("acme-storefront-v2");
    expect(slugify("Brand & OG / Generation")).toBe("brand-og-generation");
    expect(slugify("---Already-Clean---")).toBe("already-clean");
    const longSlug = slugify("a".repeat(80));
    expect(longSlug).toHaveLength(48);
  });

  it("canonicalVendor maps CLI and API providers to their underlying vendor", () => {
    expect(canonicalVendor("claude")).toBe("anthropic");
    expect(canonicalVendor("anthropic")).toBe("anthropic");
    expect(canonicalVendor("codex")).toBe("openai");
    expect(canonicalVendor("openai")).toBe("openai");
    expect(canonicalVendor("tfcode")).toBe("toothfairy");
    expect(canonicalVendor("toothfairy")).toBe("toothfairy");
    expect(canonicalVendor("cursor")).toBe("cursor");
    expect(canonicalVendor("antigravity")).toBe("google");
    expect(canonicalVendor("openrouter")).toBe("openrouter");
    expect(canonicalVendor("demo")).toBe("demo");
  });
});
