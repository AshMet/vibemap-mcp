import fetch, { type RequestInit } from "node-fetch";

export interface VibeConfig {
  baseUrl: string;
  apiKey: string;
}

// ─── Error detail rendering ────────────────────────────────────────────────
//
// The backend's API routes put the actionable detail of a validation
// failure in one of two sibling fields next to `error`, depending on which
// helper built the response:
//   - `issues`:  a raw ZodIssue[]
//   - `details`: ZodError.format()'s nested { field: { _errors: [...] } }
//     tree
// Without reading these, a 422 collapses to a bare "Invalid payload" with no
// indication of which field was wrong. Both are rendered into the same
// compact "path: message" form so callers see one shape either way.

function renderZodIssues(issues: unknown): string | undefined {
  if (!Array.isArray(issues) || issues.length === 0) return undefined;
  const parts = issues.slice(0, 10).map((issue) => {
    if (issue && typeof issue === "object") {
      const i = issue as { path?: unknown; message?: unknown };
      const path = Array.isArray(i.path) && i.path.length > 0 ? i.path.join(".") : "(root)";
      const message = typeof i.message === "string" ? i.message : JSON.stringify(i);
      return `${path}: ${message}`;
    }
    return String(issue);
  });
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function renderZodFormatted(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const parts: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj._errors) && obj._errors.length > 0) {
      parts.push(`${path || "(root)"}: ${(obj._errors as unknown[]).join(", ")}`);
    }
    for (const [key, value] of Object.entries(obj)) {
      if (key === "_errors") continue;
      walk(value, path ? `${path}.${key}` : key);
    }
  };
  walk(details, "");
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/** Appends a compact rendering of `issues`/`details` to a base error message,
 * if either is present on the parsed error body. Returns `message` unchanged
 * otherwise. */
function withErrorDetail(message: string, errorBody: Record<string, unknown>): string {
  const detail = renderZodIssues(errorBody.issues) ?? renderZodFormatted(errorBody.details);
  return detail ? `${message} (${detail})` : message;
}

// ─── Plan-upgrade (402) rendering ──────────────────────────────────────────
//
// Plan-gated writes answer 402 with `code: "PLAN_UPGRADE_REQUIRED"`, a short
// `error` label ("Plan upgrade required") and a `message` sentence that names
// the plan needed. Reading only `error` showed agents a bare label with no
// plan and no next step, so the message is preferred and an upgrade pointer is
// added. Other 402s (e.g. an exhausted token budget) carry their own `code` and
// are left to speak for themselves.

const DEFAULT_UPGRADE_URL = "https://vibemap.ai/pricing";

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function buildErrorMessage(
  response: { status: number; statusText: string },
  body: Record<string, unknown>
): string {
  // `detail` carries the sentence on some refusals, beside a short `error` label.
  const primary = asNonEmptyString(body.message) ?? asNonEmptyString(body.error);
  const detail = asNonEmptyString(body.detail);
  const text =
    primary && detail && !primary.includes(detail)
      ? `${primary}: ${detail}`
      : (primary ??
        detail ??
        asNonEmptyString(response.statusText) ??
        `HTTP ${response.status}`);

  const code = asNonEmptyString(body.code);
  const needsUpgrade = code === "PLAN_UPGRADE_REQUIRED" || (response.status === 402 && !code);
  if (!needsUpgrade) return text;

  const required = asNonEmptyString(body.requiredPlan);
  const upgradeUrl = asNonEmptyString(body.upgradeUrl) ?? DEFAULT_UPGRADE_URL;
  const label = asNonEmptyString(body.error) ?? "Plan upgrade required";
  // `message` already names the plan; only repeat the label when it adds context.
  const lead = text === label || text.toLowerCase().includes("upgrade") ? text : `${label}: ${text}`;
  // Join with ". " unless the text already ends a sentence.
  const sentence = /[.!?]$/.test(lead.trimEnd()) ? lead.trimEnd() : `${lead.trimEnd()}.`;
  const need = required && !text.includes(required) ? ` Required plan: ${required}.` : "";
  return `${sentence}${need} Upgrade your plan at ${upgradeUrl} to use this.`;
}

/** A non-2xx answer. `fromApi` is false when the body was not JSON, which is
 * what a route the instance does not have looks like (an HTML 404 page). */
class VibeMapHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fromApi: boolean
  ) {
    super(message);
  }
}

/** Appends the machine-readable `code`, and for a partial write (a body with
 * `updatedFields`) what was saved, so the agent knows what is left to do. */
function withContext(message: string, body: Record<string, unknown>): string {
  let out = message;
  const code = asNonEmptyString(body.code);
  if (code) out = `${out} (code: ${code})`;
  if (Array.isArray(body.updatedFields)) {
    const sentence = /[.!?)]$/.test(out) ? out : `${out}.`;
    out =
      body.updatedFields.length > 0
        ? `${sentence} Saved before the failure: ${body.updatedFields.join(", ")}.`
        : `${sentence} No fields were saved.`;
  }
  return out;
}

// ─── Status types that match the real backend schemas ────────────────────────

export type FeatureStatus = "draft" | "open" | "in_progress" | "completed";
export type StoryStatus = "draft" | "has_criteria" | "open" | "in_progress" | "completed";
export type CriterionStatus =
  | "draft"
  | "ready"
  | "in_progress"
  | "in_review"
  | "passed"
  | "failed"
  | "blocked";
export type KanbanEntityType = "feature" | "story" | "criterion";

export type FeaturePriority = "high" | "medium" | "low";
export type FeatureCategory = "core" | "enhancement" | "infrastructure";
export type FeatureComplexity = "low" | "medium" | "high";
export type FeatureEffort = "xs" | "s" | "m" | "l" | "xl";
export type BusinessValue = "low" | "medium" | "high";

export type StoryPriority = "high" | "medium" | "low";

// ─── DTO types ────────────────────────────────────────────────────────────────

export interface CreateFeatureData {
  project_id: string;
  name: string;
  description?: string;
  priority?: FeaturePriority;
  category?: FeatureCategory;
  complexity?: FeatureComplexity;
  effort?: FeatureEffort;
  business_value?: BusinessValue;
  status?: FeatureStatus;
}

export interface UpdateFeatureData {
  name?: string;
  description?: string;
  priority?: FeaturePriority;
  category?: FeatureCategory;
  complexity?: FeatureComplexity;
  effort?: FeatureEffort;
  business_value?: BusinessValue;
  status?: FeatureStatus;
}

export interface CreateUserStoryData {
  feature_id: string;
  title: string;
  description: string;
  priority?: StoryPriority;
  status?: StoryStatus;
  estimated_effort?: number;
  user_role?: string;
  /** Links the story to this persona; wins over user_role. */
  persona_id?: string;
  i_want_to?: string;
  so_that?: string;
}

export interface UpdateUserStoryData {
  title?: string;
  description?: string;
  priority?: StoryPriority;
  status?: StoryStatus;
  estimated_effort?: number;
  user_role?: string;
  /** Links the story to this persona; wins over user_role. */
  persona_id?: string;
  i_want_to?: string;
  so_that?: string;
}

export interface UpdateCriterionData {
  status?: CriterionStatus;
  given_condition?: string;
  when_action?: string;
  then_outcome?: string;
  description?: string;
  scenario_category?: "happy_path" | "error_scenario" | "edge_case";
}

export interface CreateCriterionData {
  story_id: string;
  given_condition: string;
  when_action: string;
  then_outcome: string;
  description?: string;
  scenario_category?: "happy_path" | "error_scenario" | "edge_case";
  status?: CriterionStatus;
}

export interface ListFeaturesOptions {
  project_id: string;
  status?: FeatureStatus;
  priority?: FeaturePriority;
  category?: FeatureCategory;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface ListStoriesOptions {
  project_id?: string;
  feature_id?: string;
  status?: StoryStatus;
  priority?: StoryPriority;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface ListCriteriaOptions {
  story_id?: string;
  feature_id?: string;
  project_id?: string;
  status?: CriterionStatus;
  limit?: number;
  offset?: number;
}

export interface CreatePageData {
  project_id: string;
  name: string;
  path?: string;
  description?: string;
  status?: "draft" | "confirmed";
}

export interface SubmitTaskData {
  title: string;
  prompt: string;
  projectId: string;
  taskType: string;
  additionalData?: Record<string, unknown>;
}

// ── Schema (bring-your-own-agent database schema) ──────────────────
//
// The schema surface is camelCase end-to-end — it mirrors VibeMap's SchemaJSON,
// which SchemaDatabaseService.saveSchema consumes directly. Unlike personas/pages
// there is NO snake_case conversion here.

export interface SchemaColumnData {
  name: string;
  type: string;
  primaryKey?: boolean;
  nullable?: boolean;
  unique?: boolean;
  default?: string;
  description?: string;
  check?: string;
  maxLength?: string;
  foreignKey?: { table: string; column: string };
}

export interface SchemaTableData {
  name: string;
  description?: string;
  columns: SchemaColumnData[];
}

export interface SchemaRelationshipData {
  sourceTable: string;
  sourceColumn: string;
  targetTable: string;
  targetColumn: string;
  sourceCardinality: "1" | "N";
  targetCardinality: "1" | "N";
  onDelete?: string;
}

export interface CreateSchemaData {
  projectId: string;
  tables: SchemaTableData[];
  relationships?: SchemaRelationshipData[];
}

// ── Agent (VibeMap-hosted conversational agent, metered) ───────────

export interface AgentOptions {
  /** Model id for the turn (server defaults to the economy model). */
  model?: string;
  /**
   * Conversation thread. Omit and the server derives a stable thread per
   * (user, project) so multi-turn history carries across calls; pass the
   * `sessionId` echoed by a prior reply to pin a specific thread.
   */
  sessionId?: string;
  /** Approve a specific pending operation (from a prior confirmationRequired reply). */
  approveOperationId?: string;
  /** Approve the latest pending operation without quoting its id. */
  approve?: boolean;
  /** Entities to point the agent at; context only, never changes the thread. */
  refs?: AgentRef[];
}

export interface AgentRef {
  kind:
    | "project"
    | "feature"
    | "user_story"
    | "acceptance_criterion"
    | "page"
    | "section"
    | "element"
    | "persona"
    | "schema_table"
    | "analytics_event"
    | "code_file"
    | "code_unit";
  /** Entity uuid; not used for code_file / code_unit. */
  id?: string;
  /** code_file: the file path as the project's Code page lists it. */
  path?: string;
  /** code_unit: a node id from the project's code map. */
  nodeId?: string;
}

export interface AgentResult {
  response: string;
  confirmationRequired?: boolean;
  operationId?: string;
  plan?: unknown;
  clarificationNeeded?: unknown;
  executionResults?: unknown;
  generationStarted?: boolean;
  sessionId?: string;
  success?: boolean;
  [key: string]: unknown;
}


// ── Build loop payloads ──────────────────────────────────────────────────────

export type ProgressPhase =
  | "planning"
  | "writing_test"
  | "implementing"
  | "running_tests"
  | "waiting_ci";

export interface ReportProgressData {
  phase: ProgressPhase;
  summary?: string;
  plan?: Array<{ step: string; done: boolean }>;
  files?: string[];
  tests?: { passed: number; failed: number; total: number };
}

export interface SubmittedChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions?: number;
  deletions?: number;
}

export interface SubmittedTest {
  file: string;
  name: string;
  acCodes: string[];
}

export interface SubmitForReviewData {
  gitSha: string;
  diffUrl?: string;
  baseSha?: string;
  specSeq?: number;
  changedFiles: SubmittedChangedFile[];
  tests: SubmittedTest[];
  notes?: string;
}

export type ProposalEntity =
  | "feature"
  | "user_story"
  | "acceptance_criterion"
  | "page"
  | "persona";

export interface ProposeSpecChangeData {
  projectId: string;
  entity: ProposalEntity;
  entityId: string;
  fields: Record<string, unknown>;
  rationale: string;
  evidence?: string;
  criterionId?: string;
}

// ─── Client ──────────────────────────────────────────────────────────────────

export interface ResolveDriftData {
  files?: string[];
  nodeIds?: string[];
  criterionIds?: string[];
}

const IMPORT_TIMEOUT_MS = 300_000;

export class VibeMapClient {
  private config: VibeConfig;

  constructor(config: VibeConfig) {
    this.config = config;
  }

  // Default 30s covers CRUD calls. The agent tool drives a full LLM turn
  // (classify → plan → impact), so it passes a longer budget.
  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    timeoutMs = 30000
  ): Promise<T> {
    const url = `${this.config.baseUrl}${endpoint}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal as AbortSignal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
          ...options.headers,
        },
      });

      if (!response.ok) {
        let fromApi = true;
        const errorBody = await response.json().catch(() => {
          fromApi = false;
          return { error: response.statusText };
        });
        const body = errorBody as Record<string, unknown>;
        const fullMessage = withContext(
          withErrorDetail(buildErrorMessage(response, body), body),
          body
        );
        // A bare "Unauthorized" is the most confusing failure this server can
        // produce: it names neither the host that rejected the key nor the reason.
        // Tokens are per-instance, so a key issued by a local VibeMap fails against
        // vibemap.ai (and vice versa) — as does a project id from the other one.
        if (response.status === 401) {
          throw new Error(
            `${fullMessage} — ${this.config.baseUrl} rejected this VIBEMAP_API_KEY. ` +
              `Keys are only valid on the VibeMap instance that issued them: confirm this key ` +
              `came from ${this.config.baseUrl} (Account -> Developer) and was not revoked, and ` +
              `that VIBEMAP_BASE_URL points at that same instance.`
          );
        }
        throw new VibeMapHttpError(fullMessage, response.status, fromApi);
      }

      return response.json() as Promise<T>;
    } finally {
      clearTimeout(timeout);
    }
  }

  private buildQuery(params: Record<string, string | number | boolean | undefined>): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") {
        qs.set(k, String(v));
      }
    }
    const str = qs.toString();
    return str ? `?${str}` : "";
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  async listProjects(): Promise<unknown[]> {
    return this.request<unknown[]>("/api/crud/projects");
  }

  async getProject(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/crud/projects${this.buildQuery({ id, includeAnalysis: true })}`
    );
  }

  async getAtomicBlueprint(projectId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/atomic-blueprint${this.buildQuery({ projectId })}`
    );
  }

  async getReviewPlan(projectId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/review-plan${this.buildQuery({ projectId })}`
    );
  }

  async getAnalyticsPlan(projectId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/analytics-plan${this.buildQuery({ projectId })}`
    );
  }

  async listAccessRules(projectId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/access-rules${this.buildQuery({ projectId })}`
    );
  }

  async submitCodeMap(
    projectId: string,
    map: Record<string, unknown>,
    anchor?: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/mcp/code-map", {
      method: "POST",
      body: JSON.stringify({ projectId, map, anchor }),
    });
  }

  async getCodeMap(projectId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/code-map${this.buildQuery({ projectId })}`
    );
  }

  async reportDriftChanges(
    projectId: string,
    changedFiles: string[],
    headSha?: string,
    diffExcerpt?: string
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/mcp/code-map", {
      method: "PATCH",
      body: JSON.stringify({ projectId, action: "report_drift", changedFiles, headSha, diffExcerpt }),
    });
  }

  async resolveDrift(projectId: string, data: ResolveDriftData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/mcp/code-map", {
      method: "PATCH",
      body: JSON.stringify({
        projectId,
        action: "resolve_drift",
        files: data.files ?? [],
        nodeIds: data.nodeIds ?? [],
        criterionIds: data.criterionIds ?? [],
      }),
    });
  }

  async resolveCodeDriftProposal(
    projectId: string,
    proposalId: string,
    decision: "apply" | "dismiss"
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/mcp/code-map", {
      method: "PATCH",
      body: JSON.stringify({ projectId, action: "resolve_code_drift_proposal", proposalId, decision }),
    });
  }

  // ── Import (repository facts → spec) ──────────────────────────────────────
  // A large repository's facts can take a while to land, so these get the
  // server's full request budget rather than the 30s CRUD default.

  async importFacts(projectId: string, facts: unknown): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "/api/import/facts",
      { method: "POST", body: JSON.stringify({ projectId, facts }) },
      IMPORT_TIMEOUT_MS
    );
  }

  async importSemantic(projectId: string, features: unknown[]): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "/api/import/semantic",
      { method: "POST", body: JSON.stringify({ projectId, features }) },
      IMPORT_TIMEOUT_MS
    );
  }

  async finalizeImport(projectId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "/api/import/finalize",
      { method: "POST", body: JSON.stringify({ projectId }) },
      IMPORT_TIMEOUT_MS
    );
  }

  async resyncImport(projectId: string, facts: unknown): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "/api/import/resync",
      { method: "POST", body: JSON.stringify({ projectId, facts }) },
      IMPORT_TIMEOUT_MS
    );
  }

  async listChangesets(
    projectId: string,
    opts: { limit?: number; includeOps?: boolean; sinceSeq?: number } = {}
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/changesets${this.buildQuery({
        projectId,
        limit: opts.limit,
        includeOps: opts.includeOps,
        since_seq: opts.sinceSeq,
      })}`
    );
  }

  /** Write project summary fields. Only the fields sent are changed. */
  async updateProjectSummary(
    projectId: string,
    summary: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    try {
      return await this.request<Record<string, unknown>>("/api/mcp/project-summary", {
        method: "PUT",
        body: JSON.stringify({ projectId, summary }),
      });
    } catch (err) {
      if (err instanceof VibeMapHttpError && err.status === 404 && !err.fromApi) {
        throw new Error(
          `${this.config.baseUrl} does not support updating the project summary yet ` +
            "(PUT /api/mcp/project-summary returned 404). Edit the summary in VibeMap instead."
        );
      }
      throw err;
    }
  }

  // ── Pages ────────────────────────────────────────────────────────────────

  /**
   * Fetch a single page with its sections (via includeRelationships). The
   * returned object includes the page's own fields (id, name, path,
   * source_code, project_id) plus `relationships.sections`.
   */
  async getPageWithSections(pageId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/crud/pages${this.buildQuery({ id: pageId, includeRelationships: true })}`
    );
  }

  async createProject(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/projects", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async createPage(data: CreatePageData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/pages", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ── Schema ───────────────────────────────────────────────────────────────

  /**
   * Persist a project's database schema (tables → columns → relationships). The
   * body is already camelCase (it mirrors VibeMap's SchemaJSON), so no case
   * conversion happens — the server keyed-reconciles it, so re-running is
   * idempotent.
   */
  async createSchema(data: CreateSchemaData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/schema", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  // ── Agent (hosted conversational agent) ──────────────────────────

  /**
   * Drive the full VibeMap conversational agent for one turn. Metered (uses
   * VibeMap tokens). A destructive/sensitive turn replies with
   * `confirmationRequired` + an `operationId`; approve it in a second call
   * (`approveOperationId`). Long generations run in the background — the reply
   * says so and you poll `getTaskStatus`. Uses a longer timeout than CRUD
   * calls because the turn drives an LLM plan/impact pass.
   */
  async agent(projectId: string, message: string, opts: AgentOptions = {}): Promise<AgentResult> {
    return this.request<AgentResult>(
      "/api/mcp/agent",
      {
        method: "POST",
        body: JSON.stringify({
          projectId,
          message,
          model: opts.model,
          sessionId: opts.sessionId,
          approveOperationId: opts.approveOperationId,
          approve: opts.approve,
          refs: opts.refs,
        }),
      },
      120000
    );
  }

  // ── Personas ──────────────────────────────────────────────────────────────

  /**
   * Create a persona. The body is already snake_case (the handler converts the
   * camelCase MCP args via camelToSnakeDeep and assembles persona_data), so this
   * stays loosely typed like createProject — the server re-validates the shape.
   */
  async createPersona(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/personas", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  /** The app merges what an API key sends with what is stored. */
  async updatePersona(id: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/personas", {
      method: "PUT",
      body: JSON.stringify({ id, ...data }),
    });
  }

  // ── Features ─────────────────────────────────────────────────────────────

  async listFeatures(opts: ListFeaturesOptions): Promise<{ features: unknown[]; meta: unknown }> {
    const { project_id, ...rest } = opts;
    return this.request(`/api/crud/features${this.buildQuery({ project_id, ...rest })}`);
  }

  async getFeature(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/crud/features${this.buildQuery({ id, includeRelationships: true })}`
    );
  }

  async createFeature(data: CreateFeatureData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/features", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateFeature(id: string, data: UpdateFeatureData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/features", {
      method: "PUT",
      body: JSON.stringify({ id, ...data }),
    });
  }

  // ── User Stories ──────────────────────────────────────────────────────────

  async listUserStories(
    opts: ListStoriesOptions
  ): Promise<{ user_stories: unknown[]; meta: unknown }> {
    return this.request(
      `/api/crud/user-stories${this.buildQuery(opts as Record<string, string | number | boolean | undefined>)}`
    );
  }

  async getUserStory(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/crud/user-stories${this.buildQuery({ id, includeRelationships: true })}`
    );
  }

  async createUserStory(data: CreateUserStoryData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/user-stories", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateUserStory(id: string, data: UpdateUserStoryData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/user-stories", {
      method: "PUT",
      body: JSON.stringify({ id, ...data }),
    });
  }

  // ── Acceptance Criteria ───────────────────────────────────────────────────

  async listAcceptanceCriteria(
    opts: ListCriteriaOptions
  ): Promise<{ acceptance_criteria: unknown[]; meta: unknown }> {
    return this.request(
      `/api/crud/acceptance-criteria${this.buildQuery(opts as Record<string, string | number | boolean | undefined>)}`
    );
  }

  async getCriterion(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/crud/acceptance-criteria${this.buildQuery({ id })}`
    );
  }

  async createAcceptanceCriterion(data: CreateCriterionData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/acceptance-criteria", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async updateAcceptanceCriterion(
    id: string,
    data: UpdateCriterionData
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/crud/acceptance-criteria", {
      method: "PUT",
      body: JSON.stringify({ id, ...data }),
    });
  }

  // ── Prompts (server-expanded slash commands) ───────────────────────────────

  /**
   * Fetch a server-expanded prompt body by name. The prompt text is single-
   * sourced in the VibeMap app and returned as plain text; this server wraps it
   * into an MCP GetPromptResult.
   *
   * `projectId` is optional because the bootstrap prompt (`new_project`) has no
   * project yet — `buildQuery` drops undefined params, so it is simply absent
   * from the query string rather than sent empty.
   */
  async getPrompt(
    name: string,
    opts: { projectId?: string; localPath?: string }
  ): Promise<string> {
    const res = await this.request<{ name: string; text: string }>(
      `/api/mcp/prompts${this.buildQuery({ name, projectId: opts.projectId, localPath: opts.localPath })}`
    );
    return res.text;
  }

  // ── Tasks (AI Generation) ─────────────────────────────────────────────────

  async submitTask(data: SubmitTaskData): Promise<{ sessionId: string }> {
    return this.request<{ sessionId: string }>("/api/tasks/submit", {
      method: "POST",
      body: JSON.stringify(data),
    });
  }

  async getTaskStatus(sessionId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/tasks/${sessionId}/status`);
  }

  // ── Kanban Tracker (typed transitions) ────────────────────────────────────

  async getNextReadyCriterion(
    projectId: string,
    releaseId?: string
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/projects/${projectId}/next-ready${this.buildQuery({ release_id: releaseId })}`
    );
  }

  async claimCriterion(criterionId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/mcp/kanban/criterion/${criterionId}/claim`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  async reportProgress(criterionId: string, data: ReportProgressData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/criterion/${criterionId}/progress`,
      {
        method: "POST",
        body: JSON.stringify({
          phase: data.phase,
          summary: data.summary,
          plan: data.plan,
          files: data.files,
          tests: data.tests,
        }),
      }
    );
  }

  async submitForReview(
    criterionId: string,
    data: SubmitForReviewData
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/criterion/${criterionId}/submit-for-review`,
      {
        method: "POST",
        body: JSON.stringify({
          git_sha: data.gitSha,
          diff_url: data.diffUrl,
          base_sha: data.baseSha,
          spec_seq: data.specSeq,
          changed_files: data.changedFiles.map((f) => ({
            path: f.path,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
          })),
          tests: data.tests.map((t) => ({ file: t.file, name: t.name, ac_codes: t.acCodes })),
          notes: data.notes,
        }),
      }
    );
  }

  async resolveReview(
    criterionId: string,
    outcome: "passed" | "failed",
    testRunUrl?: string,
    notes?: string
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/criterion/${criterionId}/resolve-review`,
      { method: "POST", body: JSON.stringify({ outcome, test_run_url: testRunUrl, notes }) }
    );
  }

  async blockCriterion(
    criterionId: string,
    category: "spec_unclear" | "missing_dep" | "external_blocker" | "other",
    reason: string,
    question?: { question: string; options?: string[] }
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/mcp/kanban/criterion/${criterionId}/block`, {
      method: "POST",
      body: JSON.stringify({
        category,
        reason,
        ...(question ? { question: question.question, options: question.options } : {}),
      }),
    });
  }

  async unblockCriterion(
    criterionId: string,
    resolution: string
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/criterion/${criterionId}/unblock`,
      { method: "POST", body: JSON.stringify({ resolution }) }
    );
  }

  async listKanbanEvents(
    projectId: string,
    since?: string,
    limit = 200
  ): Promise<Record<string, unknown>> {
    const qp = new URLSearchParams();
    if (since) qp.set("since", since);
    qp.set("limit", String(limit));
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/projects/${projectId}/events?${qp.toString()}`
    );
  }

  // ── Build loop: context, story claim, plan, rework, questions ─────────────

  /** The per-criterion context pack (small, ticket-scoped). */
  async getCriterionContext(
    criterionId: string,
    includeSource = false
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/criterion/${criterionId}/context${this.buildQuery({
        include: includeSource ? "source" : undefined,
      })}`
    );
  }

  /** Claim every claimable criterion of a story; the response embeds a context pack for each. */
  async claimStory(storyId: string, includeSource = false): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/story/${storyId}/claim${this.buildQuery({
        include: includeSource ? "source" : undefined,
      })}`,
      { method: "POST", body: JSON.stringify({}) }
    );
  }

  async getExecutionPlan(projectId: string, releaseId?: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/projects/${projectId}/execution-plan${this.buildQuery({
        release_id: releaseId,
      })}`
    );
  }

  /** Move a rejected criterion back to ready so it can be reclaimed. */
  async reworkCriterion(criterionId: string, plan?: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/mcp/kanban/criterion/${criterionId}/rework`, {
      method: "POST",
      body: JSON.stringify(plan === undefined ? {} : { plan }),
    });
  }

  /** Every submission attempt for a criterion: files, tests and verdict, newest first. */
  async getCriterionEvidence(criterionId: string, limit?: number): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/kanban/criterion/${criterionId}/evidence${this.buildQuery({ limit })}`
    );
  }

  /**
   * The questions asked about a criterion and the answers a person gave, read
   * from the criterion's own questions (newest 50). `since` keeps only answers
   * given after that timestamp. `waiting` is true while a question is open.
   */
  async getAnswers(
    criterionId: string,
    since?: string
  ): Promise<{ answers: Array<Record<string, unknown>>; waiting: boolean }> {
    const res = await this.request<{
      waiting?: boolean;
      questions?: Array<Record<string, unknown>>;
    }>(`/api/mcp/kanban/criterion/${criterionId}/questions${this.buildQuery({ limit: 50 })}`);
    const sinceMs = since ? Date.parse(since) : Number.NaN;
    const answers = (res.questions ?? [])
      .filter((q) => q.status === "answered" && typeof q.answer === "string")
      .filter((q) => Number.isNaN(sinceMs) || Date.parse(String(q.answered_at)) > sinceMs)
      .map((q) => ({
        question_id: q.id,
        question: q.question,
        answer: q.answer,
        decision_id: q.decision_id,
        answered_at: q.answered_at,
      }));
    return { answers, waiting: res.waiting === true };
  }

  /** What changed in the spec after a given sequence number, and which criteria that touches. */
  async getSpecDelta(
    projectId: string,
    sinceSeq: number,
    limit?: number
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/spec-delta${this.buildQuery({ projectId, since_seq: sinceSeq, limit })}`
    );
  }

  /** Find spec entities by code, name or meaning within one project. */
  async searchSpec(
    projectId: string,
    query: string,
    types?: string[],
    limit?: number
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/mcp/spec-search${this.buildQuery({
        projectId,
        query,
        types: types && types.length > 0 ? types.join(",") : undefined,
        limit,
      })}`
    );
  }

  async getReleaseWorkList(releaseId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/mcp/releases/${releaseId}/work-list`);
  }

  async getReleaseDiff(releaseId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/mcp/releases/${releaseId}/diff`);
  }

  /** Stage a proposed spec change for a person to review. Never edits the spec. */
  async proposeSpecChange(data: ProposeSpecChangeData): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/mcp/spec-proposals", {
      method: "POST",
      body: JSON.stringify({
        projectId: data.projectId,
        entity: data.entity,
        entityId: data.entityId,
        fields: data.fields,
        rationale: data.rationale,
        evidence: data.evidence,
        criterionId: data.criterionId,
      }),
    });
  }
}
