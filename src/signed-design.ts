/**
 * The signed-design tools: put the page design a person signed off into the repository, and check
 * what was built against it.
 *
 * The files are written and read here, on this machine, so the design is copied byte for byte
 * instead of being retyped by a model. Writing never replaces a file that is already there, and
 * never leaves the repository. The check sends the page's own UI files to VibeMap, which compares
 * them and stores only the result.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { resolveRepoDir } from "./import/tools.js";
import type { SignedDesign, SignedDesignFile, VibeMapClient } from "./vibe-client.js";

export const SIGNED_DESIGN_TOOL_NAMES = [
  "vibemap_get_signed_design",
  "vibemap_check_design",
] as const;

/** Tools that place code, so only the kinds of file a design is made of. */
const DESIGN_FILE = /\.(tsx|ts|css)$/;
const ROUTE_FILE = /\.(tsx|ts|jsx|js)$/;
const MAX_FILE_BYTES = 400_000;

type DesignClient = Pick<VibeMapClient, "getSignedDesign" | "checkDesign">;

const Uuid = (name: string) =>
  z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, `${name} must be a UUID`);
const LocalPath = z.string().trim().min(1).optional();
const RelPath = z.string().trim().min(1).max(500);

const GetSchema = z.object({
  pageId: Uuid("pageId"),
  localPath: LocalPath,
  write: z.boolean().default(true),
});
const CheckSchema = z.object({
  pageId: Uuid("pageId"),
  localPath: LocalPath,
  routeFile: RelPath.optional(),
  files: z.record(z.string().min(1).max(200), RelPath).optional(),
  criterionIds: z.array(Uuid("criterionIds")).max(50).optional(),
  gitSha: z.string().min(7).max(64).optional(),
});

const invalid = (message: string) => new McpError(ErrorCode.InvalidParams, message);

/**
 * A path inside the repository, as an absolute path. Follows links, so neither `..` nor a linked
 * folder can lead outside.
 */
export function insideRepo(root: string, relative: string, allowed: RegExp): string {
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(realRoot, relative);
  const inside = (p: string) => p.startsWith(realRoot + path.sep);
  if (path.isAbsolute(relative) || !inside(target)) {
    throw invalid(`${relative} is outside the repository`);
  }
  if (!allowed.test(target)) throw invalid(`${relative} is not a UI source file`);

  // lstat, so that a link whose target does not exist yet still counts as existing.
  let existing = target;
  while (!fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
  let real: string;
  try {
    real = fs.realpathSync(existing);
  } catch {
    throw invalid(`${relative} is a link to something that does not exist`);
  }
  if (real !== realRoot && !inside(real)) throw invalid(`${relative} is outside the repository`);
  return target;
}

/** Next.js projects keep `app` and `components` either at the root or under `src`. */
export function sourcePrefix(root: string): string {
  const has = (dir: string) => fs.existsSync(path.join(root, dir));
  return has("src/app") && !has("app") ? "src/" : "";
}

function readUiFile(root: string, relative: string, allowed = DESIGN_FILE): string | null {
  const file = insideRepo(root, relative, allowed);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw invalid(`${relative} is not a file`);
  if (stat.size > MAX_FILE_BYTES) throw invalid(`${relative} is too large to check`);
  return fs.readFileSync(file, "utf8");
}

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

async function getSignedDesign(client: DesignClient, args: unknown) {
  const { pageId, localPath, write } = GetSchema.parse(args ?? {});
  const root = resolveRepoDir(localPath);
  const signed = await client.getSignedDesign(pageId);
  const prefix = sourcePrefix(root);
  const { files, ...rest } = signed;

  // Every path is checked before the first file is written.
  const placed = files.map((f) => {
    const relative = prefix + f.path;
    return { file: f, relative, target: insideRepo(root, relative, DESIGN_FILE) };
  });
  const list = (f: SignedDesignFile, relative: string) => ({
    key: f.key,
    name: f.name,
    path: relative,
  });
  if (!write) {
    return text({
      ...rest,
      localPath: root,
      files: placed.map(({ file, relative }) => ({ ...list(file, relative), source: file.source })),
    });
  }

  const written: ReturnType<typeof list>[] = [];
  const already: ReturnType<typeof list>[] = [];
  const kept: (ReturnType<typeof list> & { signed_source: string })[] = [];
  for (const { file, relative, target } of placed) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      // `wx` creates the file or fails: it cannot replace one.
      fs.writeFileSync(target, file.source, { flag: "wx" });
      written.push(list(file, relative));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (readUiFile(root, relative) === file.source) already.push(list(file, relative));
      else kept.push({ ...list(file, relative), signed_source: file.source });
    }
  }
  return text({
    ...rest,
    localPath: root,
    written,
    already_there: already,
    ...(kept.length > 0
      ? {
          kept,
          kept_note:
            "These files already existed with other contents, so they were left alone. For a page, section, header, sidebar, footer or theme file, bring yours in line with signed_source and keep any behaviour you added. If another page uses a different header, sidebar or footer under the same name, save this one under a new name and give vibemap_check_design its path with files. For a support file (components/ui, components/studio), the project's own version may look different from the one the design was signed with: compare them.",
        }
      : {}),
  });
}

async function checkDesign(client: DesignClient, args: unknown) {
  const { pageId, localPath, routeFile, files: moved = {}, criterionIds, gitSha } =
    CheckSchema.parse(args ?? {});
  const root = resolveRepoDir(localPath);
  const signed = await client.getSignedDesign(pageId);
  if (signed.design.state !== "signed" || !signed.design.design_hash) {
    return text({ checked: false, reason: "not_signed_off", design: signed.design });
  }
  const unknown = Object.keys(moved).filter((key) => !signed.files.some((f) => f.key === key));
  if (unknown.length > 0) {
    throw invalid(
      `files has keys the signed design does not have: ${unknown.join(", ")}. Its keys are: ${signed.files.map((f) => f.key).join(", ")}`
    );
  }

  const prefix = sourcePrefix(root);
  const built: { key: string; path: string; source: string }[] = [];
  const support: string[] = [];
  for (const f of signed.files) {
    const relative = moved[f.key] ?? prefix + f.path;
    const source = readUiFile(root, relative);
    // The server does not compare support files; this machine can still see that one differs.
    if (f.kind === "support") {
      if (source !== f.source) support.push(relative);
    } else if (source !== null) built.push({ key: f.key, path: relative, source });
  }
  const route = routeFile ?? defaultRouteFile(prefix, signed.page.path);
  const routeSource = route ? readUiFile(root, route, ROUTE_FILE) : null;
  if (routeFile && routeSource === null) throw invalid(`${routeFile} does not exist`);
  if (route && routeSource !== null) built.push({ key: "route", path: route, source: routeSource });
  if (built.length === 0) {
    throw invalid(
      `none of the design's files are in ${root}. Call vibemap_get_signed_design first, or say where they are with files.`
    );
  }

  const report = await client.checkDesign(pageId, {
    designHash: signed.design.design_hash,
    files: built,
    criterionIds,
    gitSha,
  });
  const notChecked = Array.isArray(report.not_checked) ? report.not_checked : [];
  return text({
    checked: true,
    ...report,
    not_checked: [
      ...notChecked,
      ...support.map((p) => `${p} is missing or differs from the one the design was signed with`),
    ],
  });
}

/** `/dives/:id` as Next.js names it; a route group or another router needs `routeFile`. */
export function defaultRouteFile(prefix: string, pagePath: string | null): string | null {
  if (!pagePath?.startsWith("/")) return null;
  const parts = pagePath
    .split("/")
    .filter(Boolean)
    .map((p) => (p.startsWith(":") ? `[${p.slice(1)}]` : p));
  return `${prefix}${["app", ...parts, "page.tsx"].join("/")}`;
}

export async function handleSignedDesignTool(
  name: string,
  args: unknown,
  getClient: () => DesignClient
): Promise<ReturnType<typeof text> | null> {
  if (name === "vibemap_get_signed_design") return getSignedDesign(getClient(), args);
  if (name === "vibemap_check_design") return checkDesign(getClient(), args);
  return null;
}
