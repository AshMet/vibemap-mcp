/**
 * Spec authoring on the user's own agent: the project summary tool and prompt,
 * key-permission errors, tool schemas strict providers accept, and the CLI flags.
 * Runs the real handlers and client against a mocked HTTP API.
 */
import { readFileSync } from "node:fs";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handleCallTool, handleListPrompts, handleListTools, resetVibeClient } from "../src/index";
import { SERVER_VERSION } from "../src/version";

const baseUrl = "http://test-api.vibemap.com";
const projectId = "11111111-2222-3333-4444-555555555555";
const server = setupServer();

beforeAll(() => {
  process.env.VIBEMAP_API_KEY = "test-key";
  process.env.VIBEMAP_BASE_URL = baseUrl;
  resetVibeClient();
  server.listen({ onUnhandledRequest: "error" });
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  delete process.env.VIBEMAP_BASE_URL;
  resetVibeClient();
});

const call = (name: string, args: Record<string, unknown>) =>
  handleCallTool({ method: "tools/call", params: { name, arguments: args } } as any) as Promise<any>;

const tool = async (name: string) => {
  const found = (await handleListTools()).tools.find((t) => t.name === name);
  expect(found, `${name} is listed`).toBeDefined();
  return found as any;
};

const summaryRoute = `${baseUrl}/api/mcp/project-summary`;

describe("vibemap_update_project_summary", () => {
  it("PUTs { projectId, summary } and returns the updated fields", async () => {
    const summary = {
      executiveSummary: "A booking product.",
      coreCapabilities: ["Booking"],
      targetAudience: { primary: ["Member"] },
      userWorkflows: [{ workflowName: "Book", description: "Books a slot", userType: "Member" }],
      // "objects or arrays": the other shape is accepted too
      goals: ["Fill the calendar"],
    };
    let body: unknown;
    server.use(
      http.put(summaryRoute, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ success: true, projectId, updatedFields: Object.keys(summary) });
      })
    );

    const result = await call("vibemap_update_project_summary", { projectId, summary });

    expect(body).toEqual({ projectId, summary });
    expect(JSON.parse(result.content[0].text).updatedFields).toEqual(Object.keys(summary));
  });

  it.each([
    ["no fields", {}],
    ["an unknown field", { executive_summary: "x" }],
    ["a wrong type", { coreCapabilities: "Booking" }],
  ])("rejects %s without calling the app", async (_label, summary) => {
    await expect(call("vibemap_update_project_summary", { projectId, summary })).rejects.toThrow(
      /Invalid parameters/
    );
  });

  it("rejects a projectId that is not a uuid", async () => {
    await expect(
      call("vibemap_update_project_summary", { projectId: "p1", summary: { projectType: "x" } })
    ).rejects.toThrow(/Invalid parameters: projectId/);
  });

  it("says so when the app has no such route (HTML 404)", async () => {
    server.use(
      http.put(summaryRoute, () => new HttpResponse("<html>Not found</html>", { status: 404 }))
    );
    await expect(
      call("vibemap_update_project_summary", { projectId, summary: { projectType: "x" } })
    ).rejects.toThrow(/does not support updating the project summary/);
  });

  it("keeps the app's own message on a JSON 404", async () => {
    server.use(
      http.put(summaryRoute, () =>
        HttpResponse.json({ error: "Project not found or access denied" }, { status: 404 })
      )
    );
    await expect(
      call("vibemap_update_project_summary", { projectId, summary: { projectType: "x" } })
    ).rejects.toThrow("Tool 'vibemap_update_project_summary' failed: Project not found or access denied");
  });

  it("is described as running on the user's own agent, with no VibeMap tokens", async () => {
    const t = await tool("vibemap_update_project_summary");
    expect(t.description).toMatch(/your own (agent|model)/i);
    expect(t.description).toMatch(/no VibeMap tokens/i);
    expect(t.inputSchema.required).toEqual(["projectId", "summary"]);
    expect(Object.keys(t.inputSchema.properties.summary.properties)).toHaveLength(16);
  });
});

describe("prompts", () => {
  it("lists author_summary before author_personas, with a required projectId", async () => {
    const { prompts } = await handleListPrompts();
    const names = prompts.map((p) => p.name);
    expect(names.indexOf("author_summary")).toBeGreaterThan(-1);
    expect(names.indexOf("author_summary")).toBeLessThan(names.indexOf("author_personas"));
    expect(prompts.find((p) => p.name === "author_summary")?.arguments).toEqual([
      expect.objectContaining({ name: "projectId", required: true }),
    ]);
  });

  it("describes what new_project now does", async () => {
    const { prompts } = await handleListPrompts();
    const d = prompts.find((p) => p.name === "new_project")?.description ?? "";
    expect(d).toMatch(/summary/i);
    expect(d).toMatch(/one starter persona per role/i);
    expect(d).toMatch(/pauses for review/i);
  });

  it("asks for coverage, not a quota, in author_criteria", async () => {
    const { prompts } = await handleListPrompts();
    const d = prompts.find((p) => p.name === "author_criteria")?.description ?? "";
    expect(d).toMatch(/genuinely distinct scenario/i);
    expect(d).not.toMatch(/at minimum/i);
  });
});

describe("metering and key permission", () => {
  it("says vibemap_analyze_codebase is metered and names the free path", async () => {
    const d = (await tool("vibemap_analyze_codebase")).description;
    expect(d).toContain("METERED");
    expect(d).toContain("author_spec");
    expect(d).toMatch(/VibeMap AI turned on/);
  });

  it("says the same about the key permission on the agent and gen_* prompts", async () => {
    expect((await tool("vibemap_agent")).description).toMatch(/VibeMap AI turned on/);
    const { prompts } = await handleListPrompts();
    for (const p of prompts.filter((x) => x.name.startsWith("gen_"))) {
      expect(p.description).toMatch(/VibeMap AI turned on/);
    }
  });

  it("does not send new projects to the metered analysis", async () => {
    expect((await tool("vibemap_create_project")).description).toContain("author_spec");
  });

  it.each(["message", "error"])(
    "passes a HOSTED_AI_NOT_ALLOWED refusal through intact (%s field)",
    async (field) => {
      const message = "This API key cannot use VibeMap AI. Turn it on for the key, or author with your own agent.";
      server.use(
        http.post(`${baseUrl}/api/mcp/agent`, () =>
          HttpResponse.json({ code: "HOSTED_AI_NOT_ALLOWED", [field]: message }, { status: 403 })
        )
      );
      await expect(call("vibemap_agent", { projectId, message: "hi" })).rejects.toThrow(
        `Tool 'vibemap_agent' failed: ${message}`
      );
    }
  );
});

describe("user stories", () => {
  it("tells the agent to use an existing persona's exact role", async () => {
    const t = await tool("vibemap_create_user_story");
    expect(t.inputSchema.properties.userRole.description).toMatch(/exact.*existing persona/i);
  });

  it("passes through a warning in the response", async () => {
    server.use(
      http.post(`${baseUrl}/api/crud/user-stories`, () =>
        HttpResponse.json({ id: "s1", warning: "No persona has the role 'x'." })
      )
    );
    const result = await call("vibemap_create_user_story", {
      featureId: "f1",
      title: "t",
      description: "d",
      userRole: "x",
    });
    expect(JSON.parse(result.content[0].text).warning).toBe("No persona has the role 'x'.");
  });
});

describe("user story roles and quotas", () => {
  const created = () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.post(`${baseUrl}/api/crud/user-stories`, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ id: "s1" });
      })
    );
    return bodies;
  };

  it("sends no user_role when the agent gives none", async () => {
    const bodies = created();
    await call("vibemap_create_user_story", { featureId: "f1", title: "t", description: "d" });
    expect(bodies[0]).not.toHaveProperty("user_role");
  });

  it("gives update the same persona-role hint as create", async () => {
    const create = await tool("vibemap_create_user_story");
    const update = await tool("vibemap_update_user_story");
    expect(update.inputSchema.properties.userRole.description).toBe(
      create.inputSchema.properties.userRole.description
    );
  });

  it("passes through a warning on update", async () => {
    server.use(
      http.put(`${baseUrl}/api/crud/user-stories`, () =>
        HttpResponse.json({ id: "s1", warning: "No persona has the role 'x'." })
      )
    );
    const result = await call("vibemap_update_user_story", { storyId: "s1", userRole: "x" });
    expect(JSON.parse(result.content[0].text).warning).toBe("No persona has the role 'x'.");
  });

  it("sets no story or criterion quota in any prompt or tool description", async () => {
    const texts = [
      ...(await handleListPrompts()).prompts.map((p) => p.description ?? ""),
      ...(await handleListTools()).tools.map((t) => t.description ?? ""),
    ];
    const quota = /\d+(-\d+)?\+? (or more )?(stories|criteria|per (feature|story|persona))|at (least|minimum)[^.]*(path|scenario|stor)/i;
    expect(texts.filter((t) => quota.test(t))).toEqual([]);
    const { prompts } = await handleListPrompts();
    expect(prompts.find((p) => p.name === "author_stories")?.description).toMatch(/no quota/);
  });
});

describe("error text", () => {
  const agentFails = async (status: number, body: Record<string, unknown>) => {
    server.use(http.post(`${baseUrl}/api/mcp/agent`, () => HttpResponse.json(body, { status })));
    return call("vibemap_agent", { projectId, message: "hi" }).then(
      () => expect.unreachable(),
      (e: Error) => e.message.split("failed: ")[1]
    );
  };

  it("keeps the detail of an insufficient_scope refusal", async () => {
    expect(await agentFails(403, { error: "insufficient_scope", detail: "Needs write scope." })).toBe(
      "insufficient_scope: Needs write scope."
    );
  });

  it("uses detail when there is nothing else", async () => {
    expect(await agentFails(403, { detail: "Needs write scope." })).toBe("Needs write scope.");
  });

  it("includes the code", async () => {
    expect(await agentFails(403, { code: "HOSTED_AI_NOT_ALLOWED", message: "Not allowed." })).toBe(
      "Not allowed. (code: HOSTED_AI_NOT_ALLOWED)"
    );
  });

  it.each([
    [["projectType", "goals"], "Saved before the failure: projectType, goals."],
    [[], "No fields were saved."],
  ])("names what a partial summary save kept (%j)", async (updatedFields, note) => {
    server.use(
      http.put(summaryRoute, () =>
        HttpResponse.json(
          { error: "Some summary fields could not be saved", updatedFields },
          { status: 500 }
        )
      )
    );
    await expect(
      call("vibemap_update_project_summary", { projectId, summary: { projectType: "x" } })
    ).rejects.toThrow(`Some summary fields could not be saved. ${note}`);
  });
});

describe("reading the summary back", () => {
  const context = async (project: Record<string, unknown>) => {
    server.use(http.get(`${baseUrl}/api/crud/projects`, () => HttpResponse.json(project)));
    const result = await call("vibemap_get_project_context", {
      projectId,
      includeFeatures: false,
      includeStories: false,
      includePersonas: false,
      includePages: false,
      includeSchema: false,
    });
    return JSON.parse(result.content[0].text).project;
  };

  it("returns every saved summary field and no heavy internals", async () => {
    const summary = {
      project_type: "Web Application",
      executive_summary: "A booking product.",
      core_value_proposition: "No double bookings",
      key_differentiators: ["Fast"],
      target_audience: { primary: ["Member"], secondary: ["Admin"] },
      business_context: { marketDemand: "high" },
      technical_context: { integrationPoints: { apis: ["payments"] } },
      core_capabilities: ["Booking"],
      user_workflows: [{ workflowName: "Book" }],
      key_interactions: ["Pick a slot"],
      goals: { businessGoals: ["Grow"] },
      risks: { technical: [{ risk: "Load" }] },
      dependencies: { external: ["Email"] },
      assumptions: { user: ["Has a phone"] },
      out_of_scope: ["Payroll"],
      future_considerations: ["Mobile app"],
    };
    const project = await context({
      id: projectId,
      ...summary,
      app_architecture: { big: true },
      embedding: "[1]",
    });
    expect(project).toEqual({ id: projectId, ...summary });
  });

  it("omits fields that have no content, so the empty ones are visible", async () => {
    const project = await context({
      id: projectId,
      name: "P",
      project_type: null,
      executive_summary: "",
      key_differentiators: [],
      target_audience: { primary: ["Member"], secondary: [] },
      business_context: {},
      risks: { technical: [], business: [{ risk: "", mitigation: null }] },
      goals: { businessGoals: ["Grow"], userGoals: [] },
      constraints: { budget: "1", timeline: "soon" },
    });
    expect(project).toEqual({
      id: projectId,
      name: "P",
      target_audience: { primary: ["Member"] },
      goals: { businessGoals: ["Grow"] },
    });
  });

  it("says in the tool description that the summary comes back", async () => {
    const d = (await tool("vibemap_get_project_context")).description;
    expect(d).toMatch(/summary/i);
    expect(d).toMatch(/empty fields are left out/i);
  });
});

describe("personaId on user stories", () => {
  const personaId = "99999999-8888-7777-6666-555555555555";
  const create = { featureId: "f1", title: "t", description: "d" };

  it.each([
    ["vibemap_create_user_story", "post", create],
    ["vibemap_update_user_story", "put", { storyId: "s1" }],
  ] as const)("%s sends personaId as persona_id", async (name, method, args) => {
    let body: any;
    server.use(
      http[method](`${baseUrl}/api/crud/user-stories`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ id: "s1" });
      })
    );
    await call(name, { ...args, userRole: "member", personaId });
    expect(body.persona_id).toBe(personaId);
  });

  it.each(["vibemap_create_user_story", "vibemap_update_user_story"])(
    "%s describes it and rejects a non-uuid",
    async (name) => {
      const prop = (await tool(name)).inputSchema.properties.personaId;
      expect(prop.description).toMatch(/several personas share a role/);
      expect(prop.description).toMatch(/wins over userRole/);
      await expect(call(name, { ...create, storyId: "s1", personaId: "nope" })).rejects.toThrow(
        /Invalid parameters: personaId/
      );
    }
  );
});

describe("vibemap_update_persona", () => {
  const personaId = "99999999-8888-7777-6666-555555555555";
  const route = `${baseUrl}/api/crud/personas`;

  it("PUTs only the supplied fields, mirrored into persona_data", async () => {
    let body: unknown;
    server.use(
      http.put(route, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ id: personaId, name: "Sam", embedding: "[1]" });
      })
    );

    const result = await call("vibemap_update_persona", {
      personaId,
      avatarDescription: "Short hair",
      goalsAndNeeds: { primaryObjectives: ["Book fast"] },
    });

    const content = {
      avatar_description: "Short hair",
      goals_and_needs: { primary_objectives: ["Book fast"] },
    };
    expect(body).toEqual({ id: personaId, ...content, persona_data: content });
    expect(JSON.parse(result.content[0].text)).toEqual({ id: personaId, name: "Sam" });
  });

  it.each([
    ["no fields", {}],
    ["only empty content", { demographics: {} }],
    ["an unknown field", { goals: ["x"] }],
  ])("rejects %s without calling the app", async (_label, fields) => {
    await expect(call("vibemap_update_persona", { personaId, ...fields })).rejects.toThrow(
      /Invalid parameters/
    );
  });

  it("rejects a personaId that is not a uuid", async () => {
    await expect(
      call("vibemap_update_persona", { personaId: "p1", tagline: "x" })
    ).rejects.toThrow(/Invalid parameters: personaId/);
  });

  it("takes every field create takes, and only requires personaId", async () => {
    const create = (await tool("vibemap_create_persona")).inputSchema.properties;
    const update = await tool("vibemap_update_persona");
    const { projectId: _p, ...fields } = create;
    const { personaId: _id, ...updatable } = update.inputSchema.properties;
    expect(updatable).toEqual(fields);
    expect(update.inputSchema.required).toEqual(["personaId"]);
    expect(update.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    expect(update.description).toMatch(/your own (agent|model)/i);
    expect(update.description).toMatch(/no VibeMap tokens/i);
  });

  it("can be planned from project context: ids and empty_fields pass through", async () => {
    const personas = [
      { id: personaId, name: "Sam", user_role: "member", empty_fields: ["narrative"] },
      { id: "p2", name: "Older app", user_role: "admin" },
    ];
    server.use(
      http.get(`${baseUrl}/api/crud/projects`, () =>
        HttpResponse.json({ id: projectId, analysis: { personas } })
      )
    );
    const result = await call("vibemap_get_project_context", {
      projectId,
      includeFeatures: false,
      includeStories: false,
      includePages: false,
      includeSchema: false,
    });
    expect(JSON.parse(result.content[0].text).personas).toEqual(personas);
    const d = (await tool("vibemap_get_project_context")).description;
    expect(d).toContain("empty_fields");
    expect(d).toContain("fields with no content yet, fill these with vibemap_update_persona");
  });
});

describe("unknown keys in nested objects are errors, not silent drops", () => {
  const personaId = "99999999-8888-7777-6666-555555555555";
  const rejects = async (name: string, args: Record<string, unknown>) => {
    // Any request would fail on the unhandled-request guard with a different message.
    return call(name, args).then(
      () => expect.unreachable(),
      (e: Error) => e.message
    );
  };

  const blocks = [
    ["demographics", "ageRange, gender, location, education, incomeLevel, occupation, familyStructure"],
    ["psychographics", "values, personalityTraits, motivations, aspirations"],
    ["goalsAndNeeds", "primaryObjectives, problemsToSolve, functionalNeeds, emotionalNeeds"],
    ["painPoints", "currentChallenges, barriers, skillGaps"],
    ["productSpecific", "featurePriorities, primaryUseCases, technicalProficiency, priceSensitivity"],
    ["communicationPreferences", "contentPreferences, messagingResponse"],
    ["narrative", "quote, keyFrustrations"],
  ];

  describe.each([
    ["vibemap_create_persona", { projectId, name: "Sam" }],
    ["vibemap_update_persona", { personaId }],
  ])("%s", (name, base) => {
    it.each(blocks)("names the unknown key in %s and the valid ones", async (block, valid) => {
      const message = await rejects(name, { ...base, [block]: { frustrations: ["x"] } });
      expect(message).toContain(`${block}: unknown key "frustrations"; valid keys: ${valid}`);
      expect(message).not.toContain("at least one");
    });

    it("names an unknown top-level field", async () => {
      const message = await rejects(name, { ...base, goals: ["x"] });
      expect(message).toMatch(/unknown key "goals"; valid keys: .*goalsAndNeeds/);
    });
  });

  const column = { name: "id", type: "UUID" };
  const relationship = {
    sourceTable: "a",
    sourceColumn: "b",
    targetTable: "c",
    targetColumn: "id",
    sourceCardinality: "N",
    targetCardinality: "1",
  };
  const schema = (table: object, rest: object = {}) => ({
    projectId,
    tables: [{ name: "t", columns: [column], ...table }],
    ...rest,
  });
  const review = {
    criterionId: "c1",
    gitSha: "abcdef1",
    changedFiles: [{ path: "a.ts", status: "added" }],
    tests: [{ file: "a.test.ts", name: "[AC-001] x", acCodes: ["AC-001"] }],
  };
  const map = {
    nodes: [{ id: "a", label: "a", kind: "page", path: "a", layer: "ui" }],
    edges: [{ source: "a", target: "a", kind: "imports" }],
  };

  it.each([
    ["vibemap_create_schema", "tables.0", schema({ indexes: [] })],
    ["vibemap_create_schema", "tables.0.columns.0", schema({ columns: [{ ...column, pk: true }] })],
    [
      "vibemap_create_schema",
      "tables.0.columns.0.foreignKey",
      schema({ columns: [{ ...column, foreignKey: { table: "u", column: "id", onDelete: "x" } }] }),
    ],
    ["vibemap_create_schema", "relationships.0", schema({}, { relationships: [{ ...relationship, on_delete: "x" }] })],
    ["vibemap_report_progress", "plan.0", { criterionId: "c1", phase: "planning", plan: [{ step: "s", done: true, note: "n" }] }],
    ["vibemap_report_progress", "tests", { criterionId: "c1", phase: "planning", tests: { passed: 1, failed: 0, total: 1, skipped: 2 } }],
    ["vibemap_submit_for_review", "changedFiles.0", { ...review, changedFiles: [{ ...review.changedFiles[0], lines: 1 }] }],
    ["vibemap_submit_for_review", "tests.0", { ...review, tests: [{ ...review.tests[0], passed: true }] }],
    ["vibemap_submit_code_map", "map", { projectId, map: { ...map, groups: [] } }],
    ["vibemap_submit_code_map", "map.nodes.0", { projectId, map: { ...map, nodes: [{ ...map.nodes[0], description: "d" }] } }],
    ["vibemap_submit_code_map", "map.edges.0", { projectId, map: { ...map, edges: [{ ...map.edges[0], label: "l" }] } }],
    ["vibemap_submit_code_map", "map.stats", { projectId, map: { ...map, stats: { files: 1 } } }],
    ["vibemap_submit_code_map", "anchor", { projectId, map, anchor: { commit_sha: "abc" } }],
  ])("%s rejects an unknown key in %s", async (name, path, args) => {
    const message = await rejects(name, args);
    expect(message).toContain(`${path}: unknown key "`);
    expect(message).toContain("valid keys: ");
  });

  it("still lets free-form summary blocks through", async () => {
    let body: any;
    server.use(
      http.put(summaryRoute, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ success: true });
      })
    );
    await call("vibemap_update_project_summary", {
      projectId,
      summary: { goals: { anythingElse: ["x"] } },
    });
    expect(body.summary.goals).toEqual({ anythingElse: ["x"] });
  });
});

describe("missing API key message", () => {
  it("says keys are on every plan and names the tools that need a higher one", async () => {
    const key = process.env.VIBEMAP_API_KEY;
    delete process.env.VIBEMAP_API_KEY;
    resetVibeClient();
    try {
      const error = await call("vibemap_list_projects", {}).catch((e: Error) => e);
      expect(error.message).toContain("every plan, including Free");
      expect(error.message).toContain("pages and schema need Starter");
      expect(error.message).toContain("build loop and import need Pro");
      expect(error.message).not.toContain("Pro plan or higher");
    } finally {
      process.env.VIBEMAP_API_KEY = key;
      resetVibeClient();
    }
  });
});

describe("docs", () => {
  const doc = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

  it("README says server-side reverse-engineering is metered and names the free route", () => {
    const inbound = doc("README.md").split("\n").find((l) => l.startsWith("**Inbound")) ?? "";
    expect(inbound).toContain("METERED");
    expect(inbound).toContain("author_spec");
  });

  it("TESTING.md names no missing folder or unprefixed tool", () => {
    const text = doc("TESTING.md");
    expect(text).not.toContain("cd mcp-server");
    expect(text).not.toMatch(/`(list_projects|get_project_context|scan_codebase)`/);
  });
});

describe("tool input schemas are accepted by strict providers", () => {
  // Content fields whose names depend on the entity being changed.
  const FREE_FORM = new Set(["vibemap_propose_spec_change.fields"]);
  const UNSUPPORTED = ["$ref", "anyOf", "oneOf", "allOf", "not", "additionalProperties"];

  function problems(node: any, path: string): string[] {
    const out: string[] = [];
    for (const key of UNSUPPORTED) if (key in node) out.push(`${path}: uses ${key}`);
    if (typeof node.type !== "string") out.push(`${path}: type must be one string`);
    if (node.enum && node.type !== "string") out.push(`${path}: enum on a non-string`);
    if (node.type === "array") {
      if (!node.items) out.push(`${path}: array without items`);
      else out.push(...problems(node.items, `${path}[]`));
    }
    if (node.type === "object") {
      const props = node.properties;
      // A top-level empty object is how a tool with no arguments is declared.
      if (path.includes(".") && !FREE_FORM.has(path) && !Object.keys(props ?? {}).length) {
        out.push(`${path}: object without properties`);
      }
      for (const r of node.required ?? []) {
        if (!props?.[r]) out.push(`${path}: required '${r}' is not a property`);
      }
      for (const [k, v] of Object.entries(props ?? {})) out.push(...problems(v, `${path}.${k}`));
    }
    return out;
  }

  it("has no shape they reject, in any tool", async () => {
    const { tools } = await handleListTools();
    expect(tools.flatMap((t) => problems(t.inputSchema, t.name))).toEqual([]);
  });

  it("describes code map nodes and edges as the app validates them", async () => {
    const map = (await tool("vibemap_submit_code_map")).inputSchema.properties.map;
    const node = map.properties.nodes.items;
    expect(node.required).toEqual(["id", "label", "kind", "path", "layer"]);
    expect(node.properties.kind.enum).toEqual(["page", "api", "model", "service", "module", "config"]);
    expect(node.properties.layer.enum).toEqual(["ui", "api", "data", "services", "shared"]);
    const edge = map.properties.edges.items;
    expect(edge.required).toEqual(["source", "target", "kind"]);
    expect(edge.properties.kind.enum).toEqual(["imports", "routes", "reads", "writes"]);
  });
});

describe("command line", () => {
  it("--version prints the package version and exits without a key", async () => {
    const argv = process.argv;
    const key = process.env.VIBEMAP_API_KEY;
    delete process.env.VIBEMAP_API_KEY;
    process.argv = ["node", "cli.js", "--version"];
    const written: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => {
      written.push(s);
      return true;
    }) as any);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as any);
    try {
      await expect(import("../src/cli")).rejects.toThrow("exit 0");
      expect(written.join("")).toBe(`${SERVER_VERSION}\n`);
    } finally {
      out.mockRestore();
      exit.mockRestore();
      process.argv = argv;
      process.env.VIBEMAP_API_KEY = key;
    }
  });

  it("the startup banner prints the real version", () => {
    const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(src).toContain("VibeMap MCP Server v${SERVER_VERSION} running");
  });
});
