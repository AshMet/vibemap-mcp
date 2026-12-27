#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type CallToolRequest,
  CallToolRequestSchema,
  ErrorCode,
  type GetPromptRequest,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { handleImportTool } from "./import/tools.js";
import { formatPageSourceResponse, type PageRecord } from "./page-source.js";
import {
  PROJECTLESS_PROMPTS,
  PROMPT_DEFINITIONS,
  PROMPT_NAMES,
  renderLocalPrompt,
} from "./prompts/definitions.js";
import { TOOL_DEFINITIONS } from "./tools/definitions.js";
import { buildCodebaseDigest, camelToSnakeDeep, walkDir } from "./utils.js";
import { SERVER_VERSION } from "./version.js";
import {
  type CriterionStatus,
  type FeatureStatus,
  type KanbanEntityType,
  type StoryStatus,
  VibeMapClient,
} from "./vibe-client.js";

// ─── Zod Schemas ─────────────────────────────────────────────────────────────

const ProjectIdSchema = z.object({
  projectId: z.string().min(1, "projectId is required"),
});

// Single source of truth for status enums — types in vibe-client.ts mirror these
const FEATURE_STATUSES = ["draft", "open", "in_progress", "completed"] as const;
const STORY_STATUSES = ["draft", "has_criteria", "open", "in_progress", "completed"] as const;
const CRITERION_STATUSES = [
  "draft",
  "ready",
  "in_progress",
  "in_review",
  "passed",
  "failed",
  "blocked",
] as const;

const FeatureStatusEnum = z.enum(FEATURE_STATUSES);
const StoryStatusEnum = z.enum(STORY_STATUSES);
const CriterionStatusEnum = z.enum(CRITERION_STATUSES);

/** Any 8-4-4-4-12 hex id, as the app accepts (not only RFC version 1-8). */
const Uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be a UUID");

/** An object that refuses unknown keys by name, instead of silently dropping them. */
const strictFields = <T extends z.ZodRawShape>(shape: T) =>
  z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `unknown key ${issue.keys.map((k) => `"${k}"`).join(", ")}; valid keys: ${Object.keys(shape).join(", ")}`
        : undefined,
  });

const CreateProjectSchema = z.object({
  name: z.string().min(3, "Project name must be at least 3 characters").max(100),
  description: z
    .string()
    .min(50, "Description should be at least 50 characters for good AI analysis")
    .max(20000),
});

// The app validates the values; this settles the field names and basic shapes.
// Strict, so a misspelled field is an error rather than silently dropped.
const SummaryText = z.string().optional();
const SummaryList = z.array(z.string()).optional();
const SummaryJson = z
  .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
  .optional();

const UpdateProjectSummarySchema = z.object({
  projectId: Uuid,
  summary: z
    .object({
      projectType: SummaryText,
      executiveSummary: SummaryText,
      coreValueProposition: SummaryText,
      keyDifferentiators: SummaryList,
      targetAudience: SummaryJson,
      businessContext: SummaryJson,
      technicalContext: SummaryJson,
      coreCapabilities: SummaryList,
      userWorkflows: SummaryJson,
      keyInteractions: SummaryList,
      goals: SummaryJson,
      risks: SummaryJson,
      dependencies: SummaryJson,
      assumptions: SummaryJson,
      outOfScope: SummaryList,
      futureConsiderations: SummaryList,
    })
    .strict()
    .refine((s) => Object.keys(s).length > 0, { message: "send at least one summary field" }),
});

// ── Personas & Pages (spec authoring) ───────────────────────────────────────
//
// The MCP surface is uniformly camelCase — including the nested persona blocks.
// The handler converts to the snake_case CRUD body via camelToSnakeDeep, so the
// authoring agent never mixes casing. Block shapes mirror what VibeMap's own
// persona generator produces (lib/prompts/personas.ts) for engine parity.

const StrArr = z.array(z.string());

const PERSONA_SHAPE = {
  name: z.string().min(1, "name is required").describe("Persona's first name"),
  userRole: z
    .string()
    .optional()
    .describe("Canonical role this persona represents (e.g. 'admin', 'diver'); referenced by stories"),
  tagline: z.string().optional().describe("Brief one-line descriptor"),
  avatarDescription: z.string().optional().describe("Brief visual description"),
  demographics: strictFields({
    ageRange: z.string().optional(),
    gender: z.string().optional(),
    location: z.string().optional(),
    education: z.string().optional(),
    incomeLevel: z.string().optional(),
    occupation: z.string().optional(),
    familyStructure: z.string().optional(),
  }).optional(),
  psychographics: strictFields({
    values: StrArr.optional(),
    personalityTraits: StrArr.optional(),
    motivations: StrArr.optional(),
    aspirations: StrArr.optional(),
  }).optional(),
  goalsAndNeeds: strictFields({
    primaryObjectives: StrArr.optional(),
    problemsToSolve: StrArr.optional(),
    functionalNeeds: StrArr.optional(),
    emotionalNeeds: StrArr.optional(),
  }).optional(),
  painPoints: strictFields({
    currentChallenges: StrArr.optional(),
    barriers: StrArr.optional(),
    skillGaps: StrArr.optional(),
  }).optional(),
  productSpecific: strictFields({
    featurePriorities: StrArr.optional(),
    primaryUseCases: StrArr.optional(),
    technicalProficiency: z.string().optional(),
    priceSensitivity: z.string().optional(),
  }).optional(),
  communicationPreferences: strictFields({
    contentPreferences: StrArr.optional(),
    messagingResponse: z.string().optional(),
  }).optional(),
  narrative: strictFields({
    quote: z.string().optional(),
    keyFrustrations: z.string().optional(),
  }).optional(),
};

const CreatePersonaSchema = strictFields({ ...ProjectIdSchema.shape, ...PERSONA_SHAPE });

// Same fields as create, all optional.
const UpdatePersonaSchema = strictFields({
  personaId: Uuid,
  ...PERSONA_SHAPE,
  name: PERSONA_SHAPE.name.optional(),
}).refine(({ personaId: _id, ...content }) => omitEmpty(content) !== undefined, {
  message: "send at least one persona field",
  // Not beside an unknown key: the block it was in then looks empty.
  when: (payload) => payload.issues.length === 0,
});

const CreatePageSchema = ProjectIdSchema.extend({
  name: z.string().min(1, "name is required").describe("Page name (e.g. 'Dashboard')"),
  path: z.string().optional().describe("Route path (e.g. '/dashboard')"),
  description: z.string().optional().describe("What this page is for"),
  status: z.enum(["draft", "confirmed"]).optional().default("draft"),
});

// ── Schema (spec authoring on your own agent) ────────────────────────────────────────
//
// The schema surface is camelCase end-to-end and mirrors VibeMap's SchemaJSON,
// which the server persists via SchemaDatabaseService.saveSchema. Unlike the
// persona/page tools there is NO camelToSnakeDeep conversion — the CRUD body IS
// SchemaJSON. v1 is schema-only (tables → columns → relationships); access rules
// stay with the existing access-rules flow.

const SchemaColumnSchema = strictFields({
  name: z.string().min(1, "column name is required").describe("Column name (snake_case)"),
  type: z.string().min(1, "column type is required").describe("Postgres type, e.g. UUID, TEXT, TIMESTAMPTZ"),
  primaryKey: z.boolean().optional().describe("True for the table's primary key"),
  nullable: z.boolean().optional().describe("Whether NULL is allowed (default true)"),
  unique: z.boolean().optional().describe("Whether a UNIQUE constraint applies"),
  default: z.string().optional().describe("SQL default expression, e.g. now(), gen_random_uuid()"),
  description: z.string().optional(),
  check: z.string().optional().describe("CHECK constraint expression"),
  maxLength: z.string().optional().describe("VARCHAR/CHAR length as a string"),
  foreignKey: strictFields({
      table: z.string().min(1).describe("Referenced table name"),
      column: z.string().min(1).describe("Referenced column (usually 'id')"),
  })
    .optional()
    .describe("FK reference — the relationship is auto-derived from this"),
});

const SchemaTableSchema = strictFields({
  name: z.string().min(1, "table name is required").describe("Table name (snake_case, plural)"),
  description: z.string().optional().default(""),
  columns: z.array(SchemaColumnSchema).describe("Ordered column list; include an 'id' primary key"),
});

const SchemaRelationshipSchema = strictFields({
  sourceTable: z.string().min(1),
  sourceColumn: z.string().min(1),
  targetTable: z.string().min(1),
  targetColumn: z.string().min(1),
  sourceCardinality: z.enum(["1", "N"]),
  targetCardinality: z.enum(["1", "N"]),
  onDelete: z.string().optional().describe("ON DELETE action, e.g. CASCADE, SET NULL"),
});

const CreateSchemaSchema = ProjectIdSchema.extend({
  tables: z.array(SchemaTableSchema).min(1, "at least one table is required"),
  relationships: z
    .array(SchemaRelationshipSchema)
    .optional()
    .describe("Optional — FKs on columns auto-derive relationships, so this can be omitted"),
});

const AgentSchema = ProjectIdSchema.extend({
  message: z
    .string()
    .optional()
    .describe(
      "What to ask/tell the agent (e.g. 'what features do I have?', 'add a persona for admins'). Required unless approving a pending operation."
    ),
  model: z.string().optional().describe("Model id for the turn (defaults to the economy model)"),
  sessionId: z
    .string()
    .optional()
    .describe(
      "Conversation thread (uuid). Omit to auto-thread per project; pass the sessionId from a prior reply to continue that thread."
    ),
  approveOperationId: z
    .string()
    .optional()
    .describe("Approve a specific pending operation returned by an earlier confirmationRequired reply"),
  approve: z.boolean().optional().describe("Approve the latest pending operation without quoting its id"),
  refs: z
    .array(
      z
        .object({
          kind: z.enum([
            "project",
            "feature",
            "user_story",
            "acceptance_criterion",
            "page",
            "section",
            "element",
            "persona",
            "schema_table",
            "analytics_event",
            "code_file",
            "code_unit",
          ]),
          id: z.string().optional(),
          path: z.string().optional(),
          nodeId: z.string().optional(),
        })
        .strict()
    )
    .max(20)
    .optional()
    .describe("Things in the project to point the agent at (context only)"),
}).refine((v) => Boolean(v.message) || Boolean(v.approveOperationId) || v.approve === true, {
  message: "message is required unless approving a pending operation (approveOperationId / approve)",
});

const ListFeaturesSchema = ProjectIdSchema.extend({
  status: FeatureStatusEnum.optional().describe("Filter by status"),
  priority: z.enum(["high", "medium", "low"]).optional().describe("Filter by priority"),
  category: z
    .enum(["core", "enhancement", "infrastructure"])
    .optional()
    .describe("Filter by category"),
  search: z.string().optional().describe("Search features by name or description"),
  limit: z.number().int().min(1).max(100).default(50).describe("Max results to return"),
  offset: z.number().int().min(0).default(0).describe("Pagination offset"),
});

const CreateFeatureSchema = ProjectIdSchema.extend({
  name: z.string().min(1).describe("Feature name"),
  description: z.string().optional().describe("Feature description"),
  priority: z.enum(["high", "medium", "low"]).optional().default("medium"),
  category: z.enum(["core", "enhancement", "infrastructure"]).optional().default("core"),
  complexity: z.enum(["low", "medium", "high"]).optional().default("medium"),
  effort: z.enum(["xs", "s", "m", "l", "xl"]).optional().default("m"),
  business_value: z.enum(["low", "medium", "high"]).optional().default("medium"),
});

const UpdateFeatureSchema = z.object({
  featureId: z.string().min(1, "featureId is required"),
  name: z.string().optional(),
  description: z.string().optional(),
  priority: z.enum(["high", "medium", "low"]).optional(),
  category: z.enum(["core", "enhancement", "infrastructure"]).optional(),
  complexity: z.enum(["low", "medium", "high"]).optional(),
  effort: z.enum(["xs", "s", "m", "l", "xl"]).optional(),
  business_value: z.enum(["low", "medium", "high"]).optional(),
  status: FeatureStatusEnum.optional(),
});

const ListStoriesSchema = z
  .object({
    projectId: z.string().optional().describe("Filter by project ID"),
    featureId: z.string().optional().describe("Filter by feature ID (overrides projectId)"),
    status: StoryStatusEnum.optional().describe("Filter by status"),
    priority: z.enum(["high", "medium", "low"]).optional().describe("Filter by priority"),
    search: z.string().optional(),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .refine((d) => d.projectId || d.featureId, {
    message: "Either projectId or featureId must be provided",
  });

const CreateStorySchema = z.object({
  featureId: z.string().min(1, "featureId is required"),
  title: z.string().min(1, "title is required"),
  description: z.string().min(1, "description is required"),
  priority: z.enum(["high", "medium", "low"]).optional().default("medium"),
  userRole: z.string().optional().describe("Exact role of an existing persona"),
  personaId: Uuid.optional(),
  iWantTo: z.string().optional().describe("The 'I want to' part of the user story"),
  soThat: z.string().optional().describe("The 'so that' part of the user story"),
  estimatedEffort: z.number().int().min(0).optional().default(0),
});

const UpdateStorySchema = z.object({
  storyId: z.string().min(1, "storyId is required"),
  title: z.string().optional(),
  description: z.string().optional(),
  priority: z.enum(["high", "medium", "low"]).optional(),
  status: StoryStatusEnum.optional(),
  estimatedEffort: z.number().int().min(0).optional(),
  userRole: z.string().optional(),
  personaId: Uuid.optional(),
  iWantTo: z.string().optional(),
  soThat: z.string().optional(),
});

const ListCriteriaSchema = z
  .object({
    storyId: z.string().optional().describe("Filter by user story ID"),
    featureId: z.string().optional().describe("Filter by feature ID"),
    projectId: z.string().optional().describe("Filter by project ID"),
    status: CriterionStatusEnum.optional(),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .refine((d) => d.storyId || d.featureId || d.projectId, {
    message: "At least one of storyId, featureId, or projectId must be provided",
  });

const UpdateCriterionSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  givenCondition: z.string().optional().describe("Given condition (BDD format)"),
  whenAction: z.string().optional().describe("When action (BDD format)"),
  thenOutcome: z.string().optional().describe("Expected outcome (BDD format)"),
  description: z.string().optional(),
  scenarioCategory: z.enum(["happy_path", "error_scenario", "edge_case"]).optional(),
});

const CreateCriterionSchema = z.object({
  storyId: z.string().min(1, "storyId is required"),
  givenCondition: z
    .string()
    .min(1, "givenCondition is required")
    .describe("Given precondition (BDD: 'Given …')"),
  whenAction: z
    .string()
    .min(1, "whenAction is required")
    .describe("Action being tested (BDD: 'When …')"),
  thenOutcome: z
    .string()
    .min(1, "thenOutcome is required")
    .describe("Expected result (BDD: 'Then …')"),
  description: z.string().optional().describe("Optional human-readable description"),
  scenarioCategory: z
    .enum(["happy_path", "error_scenario", "edge_case"])
    .optional()
    .default("happy_path"),
});

// Kanban status tool
const KanbanEntityTypeEnum = z.enum(["feature", "story", "criterion"]);

const UpdateKanbanStatusSchema = z.object({
  entityType: KanbanEntityTypeEnum.describe("Type of entity: 'feature', 'story', or 'criterion'"),
  entityId: z.string().min(1, "entityId is required"),
  newStatus: z.string().min(1, "newStatus is required"),
  notes: z.string().optional().describe("Optional notes about this status change"),
});

const GetKanbanBoardSchema = ProjectIdSchema.extend({
  includeCriteria: z.boolean().default(false).describe("Also fetch acceptance criteria per story"),
});

const GetProjectContextSchema = ProjectIdSchema.extend({
  includeFeatures: z.boolean().default(true),
  includeStories: z.boolean().default(true),
  includePersonas: z.boolean().default(true),
  includePages: z.boolean().default(true),
  includeSchema: z.boolean().default(true),
});

const GetAtomicBlueprintSchema = ProjectIdSchema;

const ListAccessRulesSchema = ProjectIdSchema;
const GetAnalyticsPlanSchema = ProjectIdSchema;
const GetReviewPlanSchema = ProjectIdSchema;

const ListChangesetsSchema = ProjectIdSchema.extend({
  limit: z.number().int().min(1).max(200).optional(),
  includeOps: z.boolean().optional(),
  sinceSeq: z.number().int().min(0).optional(),
});

const GetPageSourceSchema = ProjectIdSchema.extend({
  pageId: z.string().min(1, "pageId is required"),
});

const ScanCodebaseSchema = z.object({
  localPath: z
    .string()
    .min(1, "localPath is required")
    .describe("Absolute path to the local codebase directory"),
  depth: z.number().int().min(1).max(8).default(4).describe("Max directory traversal depth"),
});

const AnalyzeCodebaseSchema = z.object({
  projectId: z.string().min(1, "projectId is required"),
  localPath: z
    .string()
    .min(1, "localPath is required")
    .describe("Absolute path to the local codebase directory"),
  depth: z.number().int().min(1).max(8).default(4),
  taskTitle: z
    .string()
    .optional()
    .default("Reverse Engineer Codebase")
    .describe("Title for the generation task"),
});

const GetGenerationStatusSchema = z.object({
  sessionId: z
    .string()
    .min(1, "sessionId is required")
    .describe("Session ID returned by vibemap_analyze_codebase"),
});

// Values are validated by the app, so they stay permissive here and its rich
// error messages come back. The app drops unknown keys, so those are refused here.
const any = z.unknown();
const SubmitCodeMapSchema = z.object({
  projectId: z.string().min(1).describe("VibeMap project id"),
  map: strictFields({
    nodes: z.array(
      strictFields({
        id: any,
        label: any,
        kind: any,
        path: any,
        layer: any,
        summary: any,
        hidden: any,
      })
    ),
    edges: z.array(strictFields({ source: any, target: any, kind: any })),
    stats: strictFields({ totalFiles: any, scannedAt: any }).optional(),
  }),
  anchor: strictFields({ commitSha: any, scannedAt: any }).optional(),
});

const GetCodeMapSchema = z.object({
  projectId: z.string().min(1).describe("VibeMap project id"),
});

const SyncChangesSchema = z.object({
  projectId: z.string().min(1).describe("VibeMap project id"),
  changedFiles: z
    .array(z.string())
    .max(2000)
    .describe("Repo-relative paths changed since anchor.commitSha"),
  headSha: z.string().optional().describe("Current HEAD commit sha"),
  diffExcerpt: z.string().max(20000).optional().describe("Optional excerpt of the diff"),
});

// ── Kanban Tracker (typed transitions) schemas ──────────────────────────────

const GetNextReadyCriterionSchema = ProjectIdSchema.extend({
  releaseId: z.string().min(1).optional(),
});

const ClaimCriterionSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
});

const ProgressPhaseEnum = z.enum([
  "planning",
  "writing_test",
  "implementing",
  "running_tests",
  "waiting_ci",
]);

const ReportProgressSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  phase: ProgressPhaseEnum,
  summary: z.string().min(1).max(2000, "summary must be 1-2000 chars").optional(),
  plan: z
    .array(strictFields({ step: z.string().min(1).max(500), done: z.boolean() }))
    .max(50)
    .optional(),
  files: z.array(z.string().min(1).max(500)).max(200).optional(),
  tests: strictFields({
      passed: z.number().int().min(0),
      failed: z.number().int().min(0),
      total: z.number().int().min(0),
    })
    .refine((t) => t.passed + t.failed <= t.total, {
      message: "passed + failed cannot exceed total",
    })
    .optional(),
});

const AcCodeSchema = z.string().regex(/^AC-[0-9]{3,}$/, "expected a criterion code like AC-042");

const SubmitForReviewSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  gitSha: z.string().min(7, "gitSha must be at least 7 chars"),
  baseSha: z.string().min(7, "baseSha must be at least 7 chars").optional(),
  specSeq: z.number().int().min(0).optional(),
  diffUrl: z.string().url("diffUrl must be a valid URL").optional(),
  changedFiles: z
    .array(
      strictFields({
        path: z.string().min(1).max(500),
        status: z.enum(["added", "modified", "deleted", "renamed"]),
        additions: z.number().int().min(0).optional(),
        deletions: z.number().int().min(0).optional(),
      })
    )
    .min(1, "changedFiles needs at least one file")
    .max(1000),
  tests: z
    .array(
      strictFields({
        file: z.string().min(1).max(500),
        name: z.string().min(1).max(500),
        acCodes: z.array(AcCodeSchema).min(1).max(50),
      })
    )
    .min(1, "tests needs at least one named test")
    .max(200),
  notes: z.string().max(2000).optional(),
});

const ClaimStorySchema = z.object({
  storyId: z.string().min(1, "storyId is required"),
  includeSource: z.boolean().optional(),
});

const GetCriterionContextSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  includeSource: z.boolean().optional(),
});

const GetExecutionPlanSchema = ProjectIdSchema.extend({
  releaseId: z.string().min(1).optional(),
});

const ReworkCriterionSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  plan: z.string().max(2000).optional(),
});

const GetCriterionEvidenceSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  limit: z.number().int().min(1).max(50).optional(),
});

const AskUserSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  question: z.string().trim().min(1).max(2000, "question must be 1-2000 chars"),
  options: z.array(z.string().trim().min(1).max(500)).min(1).max(10).optional(),
  reason: z.string().min(1).max(2000).optional(),
});

const GetAnswersSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  since: z.string().optional(),
});

const GetSpecDeltaSchema = ProjectIdSchema.extend({
  sinceSeq: z.number().int().min(0),
  limit: z.number().int().min(1).max(200).optional(),
});

const SearchSpecSchema = ProjectIdSchema.extend({
  query: z.string().trim().min(1).max(200),
  types: z
    .array(z.enum(["feature", "user_story", "acceptance_criterion", "page", "schema_table"]))
    .min(1)
    .optional(),
  limit: z.number().int().min(1).max(25).optional(),
});

const ReleaseIdSchema = z.object({
  releaseId: z.string().min(1, "releaseId is required"),
});

const ProposeSpecChangeSchema = ProjectIdSchema.extend({
  entity: z.enum(["feature", "user_story", "acceptance_criterion", "page", "persona"]),
  entityId: z.string().min(1, "entityId is required"),
  fields: z
    .record(z.string(), z.unknown())
    .refine((f) => Object.keys(f).length > 0, { message: "fields cannot be empty" })
    .refine((f) => Object.keys(f).length <= 20, { message: "at most 20 fields" }),
  rationale: z.string().trim().min(1).max(2000, "rationale must be 1-2000 chars"),
  evidence: z.string().max(2000).optional(),
  criterionId: z.string().min(1).optional(),
});

const ResolveReviewSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  outcome: z.enum(["passed", "failed"]),
  testRunUrl: z.string().url("testRunUrl must be a valid URL").optional(),
  notes: z.string().max(2000).optional(),
});

const BlockCriterionSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  category: z.enum(["spec_unclear", "missing_dep", "external_blocker", "other"]),
  reason: z.string().min(1).max(2000, "reason must be 1-2000 chars"),
});

const UnblockCriterionSchema = z.object({
  criterionId: z.string().min(1, "criterionId is required"),
  resolution: z.string().min(1).max(2000, "resolution must be 1-2000 chars"),
});

const ListKanbanEventsSchema = ProjectIdSchema.extend({
  since: z
    .string()
    .optional()
    .describe("ISO timestamp; only events strictly after this are returned"),
  limit: z.number().int().min(1).max(1000).default(200),
});

// ─── Kanban transition validation ─────────────────────────────────────────────

const FEATURE_TRANSITIONS: Record<FeatureStatus, FeatureStatus[]> = {
  draft: ["open"],
  open: ["in_progress", "draft"],
  in_progress: ["completed", "open"],
  completed: ["in_progress"],
};

const STORY_TRANSITIONS: Record<StoryStatus, StoryStatus[]> = {
  draft: ["open", "has_criteria"],
  has_criteria: ["open", "draft"],
  open: ["in_progress", "has_criteria", "draft"],
  in_progress: ["completed", "open"],
  completed: ["in_progress"],
};

// Canonical lifecycle, mirroring the DB enum + lib/kanban/transitions.ts
// criterionRules (actor gating is enforced server-side; this is the client-side
// shape guard). 'passed' is terminal.
const CRITERION_TRANSITIONS: Record<CriterionStatus, CriterionStatus[]> = {
  draft: ["ready"],
  ready: ["in_progress", "blocked"],
  in_progress: ["in_review", "ready", "blocked"],
  in_review: ["passed", "failed", "blocked"],
  passed: [],
  failed: ["ready"],
  blocked: ["ready", "in_progress", "in_review"],
};

function validateKanbanTransition(
  entityType: KanbanEntityType,
  currentStatus: string,
  newStatus: string
): { valid: boolean; error?: string } {
  const transitions =
    entityType === "feature"
      ? FEATURE_TRANSITIONS
      : entityType === "story"
        ? STORY_TRANSITIONS
        : CRITERION_TRANSITIONS;

  const allowed = transitions[currentStatus as keyof typeof transitions];
  if (!allowed) {
    return { valid: false, error: `Unknown current status '${currentStatus}' for ${entityType}` };
  }
  if (!allowed.includes(newStatus as never)) {
    return {
      valid: false,
      error: `Invalid transition: ${entityType} cannot move from '${currentStatus}' to '${newStatus}'. Allowed next statuses: [${allowed.join(", ")}]`,
    };
  }
  return { valid: true };
}

/**
 * If a status change is included in an update call, fetch current status and validate
 * the transition. Returns an error response if invalid, or null if OK to proceed.
 */
async function guardStatusTransition(
  client: VibeMapClient,
  entityType: KanbanEntityType,
  entityId: string,
  newStatus: string | undefined
): Promise<{ isError: true; content: Array<{ type: string; text: string }> } | null> {
  if (!newStatus) return null;

  let currentStatus: string;
  if (entityType === "feature") {
    const entity = (await client.getFeature(entityId)) as Record<string, unknown>;
    currentStatus = entity.status as string;
  } else if (entityType === "story") {
    const entity = (await client.getUserStory(entityId)) as Record<string, unknown>;
    currentStatus = entity.status as string;
  } else {
    const entity = await client.getCriterion(entityId);
    currentStatus = (entity?.status as string) ?? "draft";
  }

  // Same status = no transition needed
  if (currentStatus === newStatus) return null;

  const validation = validateKanbanTransition(entityType, currentStatus, newStatus);
  if (!validation.valid) {
    return {
      isError: true,
      content: [{ type: "text", text: `Kanban transition error: ${validation.error}` }],
    };
  }
  return null;
}

// ─── Field stripping for token efficiency ─────────────────────────────────────

function stripFields(data: unknown, remove: string[]): unknown {
  if (!data || typeof data !== "object") return data;
  if (Array.isArray(data)) return data.map((i) => stripFields(i, remove));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (remove.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Drops null, "", [] and {} at any depth; undefined when nothing is left. */
function omitEmpty(value: unknown): unknown {
  if (value === null || value === "") return undefined;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const items = value.map(omitEmpty).filter((v) => v !== undefined);
    return items.length > 0 ? items : undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => [k, omitEmpty(v)] as const)
    .filter(([, v]) => v !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Criterion status is not a field an agent writes. It moves through the typed
 * transition tools, which the server checks and records; a verdict of passed or
 * failed comes from CI or a human reviewer. Returned instead of silently
 * dropping a `status` argument, so the agent knows its request did nothing.
 */
const CRITERION_STATUS_NOT_WRITABLE =
  "Criterion status cannot be set directly. Use vibemap_claim_criterion to start work, " +
  "vibemap_report_progress to record progress, and vibemap_submit_for_review when your code " +
  "satisfies the criterion. CI or a human reviewer then marks it passed or failed.";

function criterionStatusRefusal() {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: CRITERION_STATUS_NOT_WRITABLE }],
  };
}

// `app_architecture` is the full architecture config; it can run past 100k
// characters and no tool contract reads it.
const GLOBAL_STRIP = [
  "slug",
  "embedding",
  "created_at",
  "updated_at",
  "original_prompt",
  "app_architecture",
];

// Entity-specific strip lists for read/context surfaces. These drop planning
// metadata (priority, status, effort, etc.) that bloats the context window but
// is not needed by an external coding agent consuming the spec. Kanban status
// is read for column grouping *before* stripping, so dropping it from the row
// is safe — the board column already encodes it.
const FEATURE_STRIP = [
  ...GLOBAL_STRIP,
  "priority",
  "category",
  "complexity",
  "effort",
  "business_value",
  "status",
];
const STORY_STRIP = [
  ...GLOBAL_STRIP,
  "persona_id",
  "features",
  "priority",
  "estimated_effort",
  "status",
];
const AC_STRIP = [...GLOBAL_STRIP, "title", "description"];

// ─── Server setup ─────────────────────────────────────────────────────────────

export const server = new Server(
  {
    name: "vibemap-mcp-server",
    // Derived from package.json, never copied — this is the version the server
    // advertises to MCP clients in the initialize handshake.
    version: SERVER_VERSION,
  },
  {
    capabilities: { tools: {}, prompts: {} },
  }
);

let _vibeClient: VibeMapClient | null = null;

/** Reset the cached client (for testing only). */
export function resetVibeClient() {
  _vibeClient = null;
}

/** How the user actually fixes a missing key, by install route. The plugin route
 * is the one that bites: Claude Code lists the tools whether or not the plugin's
 * optional API-key option was filled in, so the first symptom of a blank key is a
 * tool call failing — with no hint that a plugin option is what's missing. */
const MISSING_KEY_HELP = [
  "VIBEMAP_API_KEY is not set, so VibeMap cannot authenticate.",
  "Installed via the Claude Code plugin? Run /plugin, open VibeMap, paste your key into 'VibeMap API key', then restart Claude Code.",
  "Configured MCP by hand? Add VIBEMAP_API_KEY to the vibemap server's env in your MCP config and restart your IDE.",
  "Get a key at https://vibemap.ai/account?tab=developer (available on every plan, including Free; some tools need a higher plan: pages and schema need Starter, the build loop and import need Pro). A key is only valid on the VibeMap instance that issued it.",
].join(" ");

/** An unexpanded `${...}` placeholder means the client never substituted the
 * value (e.g. a plugin option left blank, or a config written for a different
 * client's templating). Treat it as absent rather than sending it upstream, where
 * it would surface as an opaque 401. */
const isUnresolvedPlaceholder = (value: string) => /^\$\{.*\}$/.test(value.trim());

const getVibeClient = () => {
  if (_vibeClient) return _vibeClient;
  const rawKey = process.env.VIBEMAP_API_KEY?.trim();
  const apiKey = rawKey && !isUnresolvedPlaceholder(rawKey) ? rawKey : undefined;
  // Production-first default: IDE users following the docs only set
  // VIBEMAP_API_KEY. Local development against a dev server sets
  // VIBEMAP_BASE_URL=http://localhost:3000 explicitly.
  const baseUrl = process.env.VIBEMAP_BASE_URL || "https://vibemap.ai";
  if (!apiKey) {
    throw new McpError(ErrorCode.InternalError, MISSING_KEY_HELP);
  }
  _vibeClient = new VibeMapClient({ baseUrl, apiKey });
  return _vibeClient;
};

// ─── Tool definitions ─────────────────────────────────────────────────────────

export async function handleListTools() {
  return { tools: TOOL_DEFINITIONS };
}

// ─── Prompt handlers (server-expanded slash commands) ─────────────────────────

export async function handleListPrompts() {
  return { prompts: PROMPT_DEFINITIONS };
}

export async function handleGetPrompt(request: GetPromptRequest) {
  const { name, arguments: args } = request.params;
  if (!PROMPT_NAMES.has(name)) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${name}`);
  }
  const projectId = (args?.projectId ?? "").trim();
  // `new_project` creates the project, so it cannot be handed one. Every other
  // prompt is project-scoped and the server re-checks ownership before expanding.
  if (!projectId && !PROJECTLESS_PROMPTS.has(name)) {
    throw new McpError(ErrorCode.InvalidParams, `Prompt '${name}' requires a projectId argument`);
  }
  const localPath = args?.localPath?.trim() || undefined;

  // Crew role prompts ship their bodies in this package: no server round trip.
  const text =
    renderLocalPrompt(name, projectId) ??
    (await getVibeClient().getPrompt(name, { projectId: projectId || undefined, localPath }));

  const def = PROMPT_DEFINITIONS.find((p) => p.name === name);
  return {
    description: def?.description,
    messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
  };
}

// ─── Tool call handler ────────────────────────────────────────────────────────

function log(msg: string) {
  process.stderr.write(`[vibemap-mcp] ${msg}\n`);
}

export async function handleCallTool(request: CallToolRequest) {
  const { name, arguments: args } = request.params;
  const start = Date.now();
  log(`${name} called`);

  try {
    switch (name) {
      // ── vibemap_list_projects ──────────────────────────────────────────────
      case "vibemap_list_projects": {
        const client = getVibeClient();
        const projects = await client.listProjects();
        const clean = stripFields(projects, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_create_project ────────────────────────────────────────────
      case "vibemap_create_project": {
        const parsed = CreateProjectSchema.parse(args);
        const client = getVibeClient();
        const project = await client.createProject({
          name: parsed.name,
          original_prompt: parsed.description,
          current_prompt: parsed.description,
          status: "draft",
        });
        const clean = stripFields(project, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_update_project_summary ─────────────────────────────────────
      case "vibemap_update_project_summary": {
        const parsed = UpdateProjectSummarySchema.parse(args);
        const client = getVibeClient();
        const result = await client.updateProjectSummary(parsed.projectId, parsed.summary);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_create_persona ─────────────────────────────────────────────
      case "vibemap_create_persona": {
        const parsed = CreatePersonaSchema.parse(args);
        const client = getVibeClient();
        const { projectId, ...contentCamel } = parsed;
        // MCP args are camelCase; /api/crud/personas wants snake_case. Convert
        // once, then mirror the hosted agent by persisting the full content as
        // persona_data (the embedding writer indexes that column).
        const content = camelToSnakeDeep(contentCamel) as Record<string, unknown>;
        const persona = await client.createPersona({
          project_id: projectId,
          ...content,
          persona_data: content,
        });
        const clean = stripFields(persona, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_update_persona ─────────────────────────────────────────────
      case "vibemap_update_persona": {
        const { personaId, ...contentCamel } = UpdatePersonaSchema.parse(args);
        const client = getVibeClient();
        // Only what was supplied, mirrored into persona_data like create; the
        // app merges it with what is stored.
        const content = camelToSnakeDeep(contentCamel) as Record<string, unknown>;
        const persona = await client.updatePersona(personaId, {
          ...content,
          persona_data: content,
        });
        const clean = stripFields(persona, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_create_page ────────────────────────────────────────────────
      case "vibemap_create_page": {
        const parsed = CreatePageSchema.parse(args);
        const client = getVibeClient();
        const page = await client.createPage({
          project_id: parsed.projectId,
          name: parsed.name,
          path: parsed.path,
          description: parsed.description,
          status: parsed.status,
        });
        const clean = stripFields(page, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_create_schema ──────────────────────────────────────────────
      case "vibemap_create_schema": {
        const parsed = CreateSchemaSchema.parse(args);
        const client = getVibeClient();
        // Body IS SchemaJSON (camelCase) — no case conversion. The server keyed-
        // reconciles, so re-running the same schema is idempotent.
        const result = await client.createSchema({
          projectId: parsed.projectId,
          tables: parsed.tables,
          relationships: parsed.relationships,
        });
        const clean = stripFields(result, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_agent ──────────────────────────────────────────────────────
      case "vibemap_agent": {
        const parsed = AgentSchema.parse(args);
        const client = getVibeClient();
        // Drives VibeMap's hosted conversational agent (metered). A
        // destructive turn returns confirmationRequired + operationId → approve
        // in a second call. Async work returns generationStarted → poll
        // vibemap_get_generation_status.
        const result = await client.agent(parsed.projectId, parsed.message ?? "", {
          model: parsed.model,
          sessionId: parsed.sessionId,
          approveOperationId: parsed.approveOperationId,
          approve: parsed.approve,
          refs: parsed.refs,
        });
        const clean = stripFields(result, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_get_project_context ────────────────────────────────────────
      case "vibemap_get_project_context": {
        const parsed = GetProjectContextSchema.parse(args);
        const client = getVibeClient();

        const project = await client.getProject(parsed.projectId);
        const analysis = (project.analysis as Record<string, unknown>) || {};

        // The project row carries its summary. The full architecture config can run
        // to 100k+ characters and nothing in this tool's contract reads it.
        const cleanProject = stripFields(project, [
          ...GLOBAL_STRIP,
          "app_architecture_prefs",
          "app_architecture",
          "analysis",
        ]) as Record<string, unknown>;

        // Strip budget/timeline from constraints
        if (cleanProject.constraints && typeof cleanProject.constraints === "object") {
          const {
            budget: _b,
            timeline: _t,
            regulatory: _r,
            ...rest
          } = cleanProject.constraints as Record<string, unknown>;
          cleanProject.constraints = rest;
        }

        const response: Record<string, unknown> = { project: omitEmpty(cleanProject) };

        if (parsed.includeFeatures) {
          let features = (analysis.features as unknown[]) || [];
          if (features.length === 0) {
            const result = await client.listFeatures({ project_id: parsed.projectId, limit: 100 });
            features = (result as { features: unknown[] }).features || [];
          }
          response.features = stripFields(features, FEATURE_STRIP);
        }

        if (parsed.includeStories) {
          let stories = (analysis.user_stories as unknown[]) || [];
          if (stories.length === 0) {
            const result = await client.listUserStories({
              project_id: parsed.projectId,
              limit: 100,
            });
            stories = (result as { user_stories: unknown[] }).user_stories || [];
          }
          response.stories = stripFields(stories, STORY_STRIP);
        }

        if (parsed.includePersonas) {
          const personas = (analysis.personas as unknown[]) || [];
          response.personas = (personas as Record<string, unknown>[]).map((p) => ({
            id: p.id,
            name: p.name,
            user_role: p.user_role,
            tagline: p.tagline,
            avatar_description: p.avatar_description,
            // Absent from older apps; undefined is left out of the JSON.
            empty_fields: p.empty_fields,
          }));
        }

        if (parsed.includePages) {
          const pages = (analysis.pages as unknown[]) || [];
          response.pages = (pages as Record<string, unknown>[]).map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description,
            path: p.path,
            prompt: p.prompt,
          }));
          const sections = (analysis.sections as unknown[]) || [];
          response.sections = (sections as Record<string, unknown>[]).map((s) => ({
            id: s.id,
            page_id: s.page_id,
            name: s.name,
            description: s.description,
          }));
        }

        if (parsed.includeSchema) {
          response.dbSchema = analysis.dbSchema || null;
        }

        return { content: [{ type: "text", text: JSON.stringify(response, null, 2) }] };
      }

      // ── vibemap_get_atomic_blueprint ───────────────────────────────────────
      case "vibemap_get_atomic_blueprint": {
        const parsed = GetAtomicBlueprintSchema.parse(args);
        const client = getVibeClient();
        const blueprint = await client.getAtomicBlueprint(parsed.projectId);
        return { content: [{ type: "text", text: JSON.stringify(blueprint, null, 2) }] };
      }

      // ── vibemap_list_access_rules ──────────────────────────────────────────
      case "vibemap_list_access_rules": {
        const parsed = ListAccessRulesSchema.parse(args);
        const client = getVibeClient();
        const rules = await client.listAccessRules(parsed.projectId);
        return { content: [{ type: "text", text: JSON.stringify(rules, null, 2) }] };
      }

      // ── vibemap_get_analytics_plan ─────────────────────────────────────────
      case "vibemap_get_analytics_plan": {
        const parsed = GetAnalyticsPlanSchema.parse(args);
        const client = getVibeClient();
        const plan = await client.getAnalyticsPlan(parsed.projectId);
        return { content: [{ type: "text", text: JSON.stringify(plan, null, 2) }] };
      }

      // ── vibemap_get_review_plan ────────────────────────────────────────────
      case "vibemap_get_review_plan": {
        const parsed = GetReviewPlanSchema.parse(args);
        const client = getVibeClient();
        const plan = await client.getReviewPlan(parsed.projectId);
        return { content: [{ type: "text", text: JSON.stringify(plan, null, 2) }] };
      }

      // ── vibemap_list_changesets ────────────────────────────────────────────
      case "vibemap_list_changesets": {
        const parsed = ListChangesetsSchema.parse(args);
        const client = getVibeClient();
        const changesets = await client.listChangesets(parsed.projectId, {
          limit: parsed.limit,
          includeOps: parsed.includeOps,
          sinceSeq: parsed.sinceSeq,
        });
        return { content: [{ type: "text", text: JSON.stringify(changesets, null, 2) }] };
      }

      // ── vibemap_get_page_source ────────────────────────────────────────────
      case "vibemap_get_page_source": {
        const parsed = GetPageSourceSchema.parse(args);
        const client = getVibeClient();

        let page: PageRecord;
        try {
          page = (await client.getPageWithSections(parsed.pageId)) as PageRecord;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Graceful "not found" — return error content instead of throwing.
          if (/not found/i.test(msg)) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Page not found: no page with id '${parsed.pageId}' in project '${parsed.projectId}'.`,
                },
              ],
            };
          }
          throw err;
        }

        // Guard: ensure the page belongs to the requested project.
        if (page.project_id && page.project_id !== parsed.projectId) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Page '${parsed.pageId}' does not belong to project '${parsed.projectId}'.`,
              },
            ],
          };
        }

        const sections =
          (page.relationships?.sections as unknown[] | undefined) ?? ([] as unknown[]);
        const response = formatPageSourceResponse(page, sections);
        return { content: [{ type: "text", text: JSON.stringify(response, null, 2) }] };
      }

      // ── vibemap_list_features ──────────────────────────────────────────────
      case "vibemap_list_features": {
        const parsed = ListFeaturesSchema.parse(args);
        const client = getVibeClient();
        const result = (await client.listFeatures({
          project_id: parsed.projectId,
          status: parsed.status,
          priority: parsed.priority,
          category: parsed.category,
          search: parsed.search,
          limit: parsed.limit,
          offset: parsed.offset,
        })) as { features: unknown[]; meta: unknown };
        const clean = { ...result, features: stripFields(result.features, FEATURE_STRIP) };
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_create_feature ─────────────────────────────────────────────
      case "vibemap_create_feature": {
        const parsed = CreateFeatureSchema.parse(args);
        const client = getVibeClient();
        const feature = await client.createFeature({
          project_id: parsed.projectId,
          name: parsed.name,
          description: parsed.description,
          priority: parsed.priority,
          category: parsed.category,
          complexity: parsed.complexity,
          effort: parsed.effort,
          business_value: parsed.business_value,
        });
        const clean = stripFields(feature, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_update_feature ─────────────────────────────────────────────
      case "vibemap_update_feature": {
        const parsed = UpdateFeatureSchema.parse(args);
        const { featureId, ...updateData } = parsed;
        const client = getVibeClient();
        const guard = await guardStatusTransition(client, "feature", featureId, updateData.status);
        if (guard) return guard;
        const result = await client.updateFeature(featureId, updateData);
        const clean = stripFields(result, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_list_user_stories ──────────────────────────────────────────
      case "vibemap_list_user_stories": {
        const parsed = ListStoriesSchema.parse(args);
        const client = getVibeClient();
        const result = (await client.listUserStories({
          project_id: parsed.projectId,
          feature_id: parsed.featureId,
          status: parsed.status,
          priority: parsed.priority,
          search: parsed.search,
          limit: parsed.limit,
          offset: parsed.offset,
        })) as { user_stories: unknown[]; meta: unknown };
        const clean = { ...result, user_stories: stripFields(result.user_stories, STORY_STRIP) };
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_create_user_story ──────────────────────────────────────────
      case "vibemap_create_user_story": {
        const parsed = CreateStorySchema.parse(args);
        const client = getVibeClient();
        const story = await client.createUserStory({
          feature_id: parsed.featureId,
          title: parsed.title,
          description: parsed.description,
          priority: parsed.priority,
          user_role: parsed.userRole,
          persona_id: parsed.personaId,
          i_want_to: parsed.iWantTo,
          so_that: parsed.soThat,
          estimated_effort: parsed.estimatedEffort,
        });
        const clean = stripFields(story, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_update_user_story ──────────────────────────────────────────
      case "vibemap_update_user_story": {
        const parsed = UpdateStorySchema.parse(args);
        const { storyId, ...rest } = parsed;
        const client = getVibeClient();
        const guard = await guardStatusTransition(client, "story", storyId, rest.status);
        if (guard) return guard;
        const result = await client.updateUserStory(storyId, {
          title: rest.title,
          description: rest.description,
          priority: rest.priority,
          status: rest.status,
          estimated_effort: rest.estimatedEffort,
          user_role: rest.userRole,
          persona_id: rest.personaId,
          i_want_to: rest.iWantTo,
          so_that: rest.soThat,
        });
        const clean = stripFields(result, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_list_acceptance_criteria ──────────────────────────────────
      case "vibemap_list_acceptance_criteria": {
        const parsed = ListCriteriaSchema.parse(args);
        const client = getVibeClient();
        const result = (await client.listAcceptanceCriteria({
          story_id: parsed.storyId,
          feature_id: parsed.featureId,
          project_id: parsed.projectId,
          status: parsed.status,
          limit: parsed.limit,
          offset: parsed.offset,
        })) as { acceptance_criteria: unknown[]; meta: unknown };
        const clean = {
          ...result,
          acceptance_criteria: stripFields(result.acceptance_criteria, AC_STRIP),
        };
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_create_acceptance_criterion ───────────────────────────────
      case "vibemap_create_acceptance_criterion": {
        const requestedStatus = (args as { status?: unknown } | undefined)?.status;
        if (requestedStatus !== undefined && requestedStatus !== "draft") {
          return criterionStatusRefusal();
        }
        const parsed = CreateCriterionSchema.parse(args);
        const { storyId, givenCondition, whenAction, thenOutcome, ...rest } = parsed;
        const client = getVibeClient();
        const result = await client.createAcceptanceCriterion({
          story_id: storyId,
          given_condition: givenCondition,
          when_action: whenAction,
          then_outcome: thenOutcome,
          description: rest.description,
          scenario_category: rest.scenarioCategory,
        });
        const clean = stripFields(result, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_update_acceptance_criterion ───────────────────────────────
      case "vibemap_update_acceptance_criterion": {
        const parsed = UpdateCriterionSchema.parse(args);
        if ((args as { status?: unknown } | undefined)?.status !== undefined) {
          return criterionStatusRefusal();
        }
        const { criterionId, givenCondition, whenAction, thenOutcome, ...rest } = parsed;
        const client = getVibeClient();
        const result = await client.updateAcceptanceCriterion(criterionId, {
          ...rest,
          given_condition: givenCondition,
          when_action: whenAction,
          then_outcome: thenOutcome,
        });
        const clean = stripFields(result, GLOBAL_STRIP);
        return { content: [{ type: "text", text: JSON.stringify(clean, null, 2) }] };
      }

      // ── vibemap_update_kanban_status ───────────────────────────────────────
      case "vibemap_update_kanban_status": {
        const parsed = UpdateKanbanStatusSchema.parse(args);
        const { entityType, entityId, newStatus, notes } = parsed;
        if (entityType === "criterion") return criterionStatusRefusal();
        const client = getVibeClient();

        // Fetch current status
        let currentStatus: string;
        if (entityType === "feature") {
          const feature = (await client.getFeature(entityId)) as Record<string, unknown>;
          currentStatus = feature.status as string;
        } else {
          const story = (await client.getUserStory(entityId)) as Record<string, unknown>;
          currentStatus = story.status as string;
        }

        // Validate transition
        const validation = validateKanbanTransition(
          entityType as KanbanEntityType,
          currentStatus,
          newStatus
        );
        if (!validation.valid) {
          return {
            isError: true,
            content: [{ type: "text", text: `Kanban transition error: ${validation.error}` }],
          };
        }

        // Perform update
        let updated: unknown;
        if (entityType === "feature") {
          updated = await client.updateFeature(entityId, { status: newStatus as FeatureStatus });
        } else {
          updated = await client.updateUserStory(entityId, { status: newStatus as StoryStatus });
        }

        const noteStr = notes ? ` Note: ${notes}` : "";
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: true,
                  entityType,
                  entityId,
                  previousStatus: currentStatus,
                  newStatus,
                  notes: noteStr || undefined,
                  updated: stripFields(updated, GLOBAL_STRIP),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      // ── vibemap_get_kanban_board ───────────────────────────────────────────
      case "vibemap_get_kanban_board": {
        const parsed = GetKanbanBoardSchema.parse(args);
        const client = getVibeClient();

        const FEATURE_LIMIT = 200;
        const STORY_LIMIT = 500;

        const [featuresResult, storiesResult] = await Promise.all([
          client.listFeatures({ project_id: parsed.projectId, limit: FEATURE_LIMIT }),
          client.listUserStories({ project_id: parsed.projectId, limit: STORY_LIMIT }),
        ]);

        const features = (featuresResult as { features: Record<string, unknown>[] }).features || [];
        const stories =
          (storiesResult as { user_stories: Record<string, unknown>[] }).user_stories || [];

        const truncated = features.length >= FEATURE_LIMIT || stories.length >= STORY_LIMIT;

        // Build feature → stories map
        const storyByFeature = new Map<string, Record<string, unknown>[]>();
        for (const story of stories) {
          const fid = story.feature_id as string;
          if (!storyByFeature.has(fid)) storyByFeature.set(fid, []);
          storyByFeature.get(fid)!.push(story);
        }

        // Group features by kanban column
        const board: Record<string, unknown[]> = {
          draft: [],
          open: [],
          in_progress: [],
          completed: [],
        };

        for (const feature of features) {
          const status = (feature.status as string) || "draft";
          const featureStories = storyByFeature.get(feature.id as string) || [];

          // Group stories by status for this feature
          const storyBoard: Record<string, unknown[]> = {
            draft: [],
            has_criteria: [],
            open: [],
            in_progress: [],
            completed: [],
          };
          for (const s of featureStories) {
            const ss = (s.status as string) || "draft";
            storyBoard[ss]?.push(stripFields(s, STORY_STRIP) as unknown);
          }

          const entry = {
            ...(stripFields(feature, [...FEATURE_STRIP, "projects"]) as object),
            _stories: storyBoard,
            _storyCount: featureStories.length,
            _completedStories: featureStories.filter((s) => s.status === "completed").length,
          };

          board[status]?.push(entry);
        }

        const summary: Record<string, unknown> = {
          projectId: parsed.projectId,
          board,
          _totals: {
            features: features.length,
            stories: stories.length,
            featuresByStatus: Object.fromEntries(
              Object.entries(board).map(([k, v]) => [k, v.length])
            ),
          },
        };

        if (truncated) {
          summary._warning = `Results may be truncated (limits: ${FEATURE_LIMIT} features, ${STORY_LIMIT} stories). Use vibemap_list_features or vibemap_list_user_stories with pagination for full data.`;
        }

        return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
      }

      // ── vibemap_get_next_ready_criterion ───────────────────────────────────
      case "vibemap_get_next_ready_criterion": {
        const parsed = GetNextReadyCriterionSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getNextReadyCriterion(parsed.projectId, parsed.releaseId);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_claim_criterion ────────────────────────────────────────────
      case "vibemap_claim_criterion": {
        const parsed = ClaimCriterionSchema.parse(args);
        const client = getVibeClient();
        const result = await client.claimCriterion(parsed.criterionId);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_report_progress ────────────────────────────────────────────
      case "vibemap_report_progress": {
        const parsed = ReportProgressSchema.parse(args);
        const client = getVibeClient();
        const { criterionId, ...progress } = parsed;
        const result = await client.reportProgress(criterionId, progress);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_submit_for_review ──────────────────────────────────────────
      case "vibemap_submit_for_review": {
        const parsed = SubmitForReviewSchema.parse(args);
        const client = getVibeClient();
        const { criterionId, ...submission } = parsed;
        const result = await client.submitForReview(criterionId, submission);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_claim_story ────────────────────────────────────────────────
      case "vibemap_claim_story": {
        const parsed = ClaimStorySchema.parse(args);
        const client = getVibeClient();
        const result = await client.claimStory(parsed.storyId, parsed.includeSource);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_criterion_context ──────────────────────────────────────
      case "vibemap_get_criterion_context": {
        const parsed = GetCriterionContextSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getCriterionContext(parsed.criterionId, parsed.includeSource);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_execution_plan ─────────────────────────────────────────
      case "vibemap_get_execution_plan": {
        const parsed = GetExecutionPlanSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getExecutionPlan(parsed.projectId, parsed.releaseId);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_rework_criterion ───────────────────────────────────────────
      case "vibemap_rework_criterion": {
        const parsed = ReworkCriterionSchema.parse(args);
        const client = getVibeClient();
        const result = await client.reworkCriterion(parsed.criterionId, parsed.plan);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_criterion_evidence ─────────────────────────────────────
      case "vibemap_get_criterion_evidence": {
        const parsed = GetCriterionEvidenceSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getCriterionEvidence(parsed.criterionId, parsed.limit);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_ask_user ───────────────────────────────────────────────────
      case "vibemap_ask_user": {
        const parsed = AskUserSchema.parse(args);
        const client = getVibeClient();
        const result = await client.blockCriterion(
          parsed.criterionId,
          "spec_unclear",
          parsed.reason ?? parsed.question,
          { question: parsed.question, options: parsed.options }
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_answers ────────────────────────────────────────────────
      case "vibemap_get_answers": {
        const parsed = GetAnswersSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getAnswers(parsed.criterionId, parsed.since);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_spec_delta ─────────────────────────────────────────────
      case "vibemap_get_spec_delta": {
        const parsed = GetSpecDeltaSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getSpecDelta(parsed.projectId, parsed.sinceSeq, parsed.limit);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_search_spec ────────────────────────────────────────────────
      case "vibemap_search_spec": {
        const parsed = SearchSpecSchema.parse(args);
        const client = getVibeClient();
        const result = await client.searchSpec(
          parsed.projectId,
          parsed.query,
          parsed.types,
          parsed.limit
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_release_work_list / vibemap_get_release_diff ───────────
      case "vibemap_get_release_work_list": {
        const parsed = ReleaseIdSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getReleaseWorkList(parsed.releaseId);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }
      case "vibemap_get_release_diff": {
        const parsed = ReleaseIdSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getReleaseDiff(parsed.releaseId);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_propose_spec_change ────────────────────────────────────────
      case "vibemap_propose_spec_change": {
        const parsed = ProposeSpecChangeSchema.parse(args);
        const client = getVibeClient();
        const result = await client.proposeSpecChange(parsed);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_resolve_review ─────────────────────────────────────────────
      case "vibemap_resolve_review": {
        const parsed = ResolveReviewSchema.parse(args);
        const client = getVibeClient();
        const result = await client.resolveReview(
          parsed.criterionId,
          parsed.outcome,
          parsed.testRunUrl,
          parsed.notes
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_block_criterion ────────────────────────────────────────────
      case "vibemap_block_criterion": {
        const parsed = BlockCriterionSchema.parse(args);
        const client = getVibeClient();
        const result = await client.blockCriterion(
          parsed.criterionId,
          parsed.category,
          parsed.reason
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_unblock_criterion ──────────────────────────────────────────
      case "vibemap_unblock_criterion": {
        const parsed = UnblockCriterionSchema.parse(args);
        const client = getVibeClient();
        const result = await client.unblockCriterion(parsed.criterionId, parsed.resolution);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_list_kanban_events ─────────────────────────────────────────
      case "vibemap_list_kanban_events": {
        const parsed = ListKanbanEventsSchema.parse(args);
        const client = getVibeClient();
        const result = await client.listKanbanEvents(parsed.projectId, parsed.since, parsed.limit);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_scan_codebase ──────────────────────────────────────────────
      case "vibemap_scan_codebase": {
        const parsed = ScanCodebaseSchema.parse(args);
        const tree = await walkDir(parsed.localPath, parsed.depth);
        return {
          content: [
            {
              type: "text",
              text: `Directory tree for: ${parsed.localPath}\n\n${tree}`,
            },
          ],
        };
      }

      // ── vibemap_analyze_codebase ───────────────────────────────────────────
      case "vibemap_analyze_codebase": {
        const parsed = AnalyzeCodebaseSchema.parse(args);
        const client = getVibeClient();

        // Build rich digest
        const digest = await buildCodebaseDigest(parsed.localPath, parsed.depth);

        // Format key files for the prompt, respecting a rough token budget
        const MAX_PROMPT_CHARS = 80000; // ~20k tokens
        let keyFilesText = "";
        let charBudget = MAX_PROMPT_CHARS;
        for (const f of digest.keyFiles) {
          const block = `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\`\n\n`;
          if (charBudget - block.length < 0) break;
          keyFilesText += block;
          charBudget -= block.length;
        }

        const prompt = `
Analyze this existing codebase and generate comprehensive VibeMap product assets.

## Codebase: ${parsed.localPath}

### Statistics
- Total files: ${digest.stats.totalFiles}
- Total directories: ${digest.stats.totalDirs}  
- Estimated size: ${digest.stats.estimatedSizeKb} KB
- By extension: ${JSON.stringify(digest.stats.byExtension)}

### Directory Tree
\`\`\`
${digest.tree}
\`\`\`

### Key Source Files
${keyFilesText}

## Instructions
Identify the main features and capabilities this codebase implements. For each
feature provide: name, description (what it does and for whom, grounded in the
actual code), category, priority, complexity, effort, and business value.
Cover every user-facing capability and significant backend subsystem you can
see evidence for — do not invent features the code does not support.
`.trim();

        const task = await client.submitTask({
          title: parsed.taskTitle,
          prompt,
          projectId: parsed.projectId,
          taskType: "features",
          additionalData: { sourceCodeStats: digest.stats },
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: true,
                  message:
                    "Codebase submitted to VibeMap for AI feature extraction. Poll vibemap_get_generation_status with the sessionId. When it completes, features will exist in the project — then create user stories (vibemap_create_user_story) and acceptance criteria (vibemap_create_acceptance_criterion) for each feature using your direct codebase knowledge, or run those generations in the VibeMap app.",
                  sessionId: task.sessionId,
                  projectId: parsed.projectId,
                  localPath: parsed.localPath,
                  filesAnalyzed: digest.stats.totalFiles,
                  keyFilesIncluded: digest.keyFiles.length,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      // ── vibemap_submit_code_map ────────────────────────────────────────────
      case "vibemap_submit_code_map": {
        const parsed = SubmitCodeMapSchema.parse(args);
        const client = getVibeClient();
        const result = await client.submitCodeMap(parsed.projectId, parsed.map, parsed.anchor);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_code_map ───────────────────────────────────────────────
      case "vibemap_get_code_map": {
        const parsed = GetCodeMapSchema.parse(args);
        const client = getVibeClient();
        const result = await client.getCodeMap(parsed.projectId);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_sync_changes ───────────────────────────────────────────────
      case "vibemap_sync_changes": {
        const parsed = SyncChangesSchema.parse(args);
        const client = getVibeClient();
        const result = await client.reportDriftChanges(
          parsed.projectId,
          parsed.changedFiles,
          parsed.headSha,
          parsed.diffExcerpt
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      }

      // ── vibemap_get_generation_status ──────────────────────────────────────
      case "vibemap_get_generation_status": {
        const parsed = GetGenerationStatusSchema.parse(args);
        const client = getVibeClient();
        const status = await client.getTaskStatus(parsed.sessionId);
        return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] };
      }

      default: {
        const imported = await handleImportTool(name, args, getVibeClient);
        if (imported) return imported;
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
      }
    }
  } catch (error) {
    const duration = Date.now() - start;
    const errMsg = error instanceof Error ? error.message : String(error);
    log(`${name} FAILED (${duration}ms): ${errMsg}`);

    if (error instanceof z.ZodError) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid parameters: ${error.issues.map((issue: z.ZodIssue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`
      );
    }
    if (error instanceof McpError) throw error;
    throw new McpError(ErrorCode.InternalError, `Tool '${name}' failed: ${errMsg}`);
  }
}

// ─── Wire up handlers ─────────────────────────────────────────────────────────

server.setRequestHandler(ListToolsRequestSchema, handleListTools);
server.setRequestHandler(CallToolRequestSchema, handleCallTool);
server.setRequestHandler(ListPromptsRequestSchema, handleListPrompts);
server.setRequestHandler(GetPromptRequestSchema, handleGetPrompt);

// ─── Entrypoint ───────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`VibeMap MCP Server v${SERVER_VERSION} running on stdio\n`);
}

if (process.env.NODE_ENV !== "test") {
  main().catch((error) => {
    process.stderr.write(`Server error: ${error}\n`);
    process.exit(1);
  });
}
