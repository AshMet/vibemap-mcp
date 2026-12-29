import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultRouteFile, handleSignedDesignTool } from "../src/signed-design.js";

const PAGE = "11111111-1111-4111-8111-111111111111";
const AC = "22222222-2222-4222-8222-222222222222";
const HASH = "a".repeat(64);
const file = (key: string, kind: string, p: string, source: string) => ({
  key,
  kind,
  name: key,
  path: p,
  source,
});
const signed = () => ({
  page: { id: PAGE, name: "Dive", path: "/dives/:id" as string | null },
  design: { state: "signed", design_hash: HASH as string | null, instruction: "Build it" },
  files: [
    file("page", "page", "components/sections/dives/PageDesign.tsx", "export default 1;\n"),
    file("section:s1", "section", "components/sections/dives/Hero.tsx", "// Tschüss\r\n<h1/>"),
    file("theme", "theme", "app/vibemap-theme.css", ":root{}"),
    file("support:b", "support", "components/ui/button.tsx", "signed button"),
  ],
  tailwind: 3,
  packages: ["lucide-react"],
  missing: [],
  form_rules: [{ section_id: "s1" }],
});

const client = { getSignedDesign: vi.fn(), checkDesign: vi.fn() };
let repo: string;
let outside: string;
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await handleSignedDesignTool(
    name,
    { pageId: PAGE, localPath: repo, ...args },
    () => client as never
  );
  return JSON.parse(result?.content[0].text ?? "null");
};
const get = (args?: Record<string, unknown>) => call("vibemap_get_signed_design", args);
const check = (args?: Record<string, unknown>) => call("vibemap_check_design", args);
const put = (p: string, source: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
  fs.writeFileSync(path.join(repo, p), source);
};
const read = (p: string) => fs.readFileSync(path.join(repo, p), "utf8");

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "signed-design-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
  client.getSignedDesign.mockReset().mockResolvedValue(signed());
  client.checkDesign.mockReset().mockResolvedValue({ ok: true, total: 0, not_checked: ["Fonts"] });
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("vibemap_get_signed_design", () => {
  it("writes every file byte for byte and passes the rest on", async () => {
    const result = await get();
    for (const f of signed().files) expect(read(f.path)).toBe(f.source);
    expect(result.written).toHaveLength(4);
    expect(result).toMatchObject({ packages: ["lucide-react"], form_rules: [{ section_id: "s1" }] });
    expect(result.kept).toBeUndefined();
    // The sources are on disk; the answer stays small.
    expect(JSON.stringify(result)).not.toContain("signed button");
  });

  it("never replaces a file, and returns the signed version to reconcile", async () => {
    put("components/ui/button.tsx", "my button");
    const result = await get();
    expect(read("components/ui/button.tsx")).toBe("my button");
    expect(result.kept).toEqual([
      {
        key: "support:b",
        name: "support:b",
        path: "components/ui/button.tsx",
        signed_source: "signed button",
      },
    ]);
    const again = await get();
    expect([again.written, again.already_there.length]).toEqual([[], 3]);
  });

  it("uses src/ when that is where the app is", async () => {
    fs.mkdirSync(path.join(repo, "src/app"), { recursive: true });
    await get();
    expect(read("src/components/ui/button.tsx")).toBe("signed button");
    expect(fs.existsSync(path.join(repo, "components"))).toBe(false);
  });

  it("writes nothing for a design that is not signed, or with write off", async () => {
    client.getSignedDesign.mockResolvedValueOnce({
      ...signed(),
      design: { state: "reopened", design_hash: null },
      files: [],
    });
    expect(await get()).toMatchObject({ design: { state: "reopened" }, written: [] });
    expect((await get({ write: false })).files[3].source).toBe("signed button");
    expect(fs.readdirSync(repo)).toEqual([]);
  });

  it.each([
    ["a parent folder", "../evil.tsx"],
    ["an absolute path", "/tmp/evil.tsx"],
    ["another kind of file", ".github/workflows/x.yml"],
  ])("refuses %s before writing anything", async (_label, bad) => {
    const design = signed();
    design.files.push(file("x", "support", bad, "x"));
    client.getSignedDesign.mockResolvedValueOnce(design);
    await expect(get()).rejects.toThrow(/outside the repository|not a UI source file/);
    expect(fs.readdirSync(repo)).toEqual([]);
  });

  it("does not follow a link out of the repository", async () => {
    fs.symlinkSync(outside, path.join(repo, "components"));
    await expect(get()).rejects.toThrow(/outside the repository/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("does not write through a link to a file that does not exist yet", async () => {
    fs.mkdirSync(path.join(repo, "app"));
    fs.symlinkSync(path.join(outside, "new.css"), path.join(repo, "app/vibemap-theme.css"));
    await expect(get()).rejects.toThrow(/link to something/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe("vibemap_check_design", () => {
  it("sends what is on disk, never the support files, and records it on the criteria", async () => {
    await get();
    put("components/sections/dives/Hero.tsx", "edited");
    put("app/dives/[id]/page.tsx", "route");
    const result = await check({ criterionIds: [AC], gitSha: "abc1234" });
    const [pageId, sent] = client.checkDesign.mock.calls[0];
    expect(pageId).toBe(PAGE);
    expect(sent).toMatchObject({ designHash: HASH, criterionIds: [AC], gitSha: "abc1234" });
    expect(sent.files.map((f: { key: string }) => f.key)).toEqual([
      "page",
      "section:s1",
      "theme",
      "route",
    ]);
    expect(sent.files[1].source).toBe("edited");
    expect(result).toMatchObject({ checked: true, ok: true, not_checked: ["Fonts"] });
  });

  it("says when a component the design imports is the project's own", async () => {
    put("components/ui/button.tsx", "my button");
    await get();
    expect((await check()).not_checked).toEqual([
      "Fonts",
      expect.stringContaining("components/ui/button.tsx is missing or differs"),
    ]);
  });

  it("follows files that were moved, and leaves missing ones for the check to report", async () => {
    put("ui/Hero.tsx", "moved");
    put("app/(main)/d/page.tsx", "route");
    await check({ files: { "section:s1": "ui/Hero.tsx" }, routeFile: "app/(main)/d/page.tsx" });
    expect(client.checkDesign.mock.calls[0][1].files).toEqual([
      { key: "section:s1", path: "ui/Hero.tsx", source: "moved" },
      { key: "route", path: "app/(main)/d/page.tsx", source: "route" },
    ]);
  });

  it("does not check a design that is not signed", async () => {
    client.getSignedDesign.mockResolvedValueOnce({
      ...signed(),
      design: { state: "never", design_hash: null },
      files: [],
    });
    expect(await check()).toMatchObject({ checked: false, reason: "not_signed_off" });
    expect(client.checkDesign).not.toHaveBeenCalled();
  });

  it("refuses unknown keys, files outside the repository, and an empty repository", async () => {
    await expect(check({ files: { nope: "a.tsx" } })).rejects.toThrow(/keys are: page, section:s1/);
    await expect(check({ files: { page: "../a.tsx" } })).rejects.toThrow(/outside the repository/);
    await expect(check({ files: { page: ".env" } })).rejects.toThrow(/not a UI source file/);
    await expect(check({ routeFile: "app/x/page.tsx" })).rejects.toThrow(/does not exist/);
    await expect(check()).rejects.toThrow(/none of the design's files/);
    expect(client.checkDesign).not.toHaveBeenCalled();
  });
});

describe("the files around the page", () => {
  const sent = () =>
    client.checkDesign.mock.calls[0][1].files
      .map((f: { key: string }) => f.key)
      .filter((k: string) => k.startsWith("around:"));

  it("sends the layouts that load a part of the design, however deep, and no others", async () => {
    await get();
    put("app/dives/[id]/page.tsx", 'import P from "@/components/sections/dives/PageDesign";');
    put("app/dives/layout.tsx", 'import { Shell } from "@/components/shell";');
    put("components/shell/index.tsx", 'import H from "../sections/dives/Hero";');
    put("app/layout.tsx", 'import "./globals.css";\nimport "server-only";');
    put("app/globals.css", '@import "tailwindcss";\n@import "./vibemap-theme.css";');
    put("app/other/layout.tsx", 'import "../vibemap-theme.css";');
    await check();
    expect(sent().sort()).toEqual(["around:app/globals.css", "around:components/shell/index.tsx"]);
  });

  it("sends the file that loads a font, even when it shows no part of the design", async () => {
    await get();
    put("app/dives/[id]/page.tsx", 'import P from "@/components/sections/dives/PageDesign";');
    put("app/dives/layout.tsx", 'import "../vibemap-theme.css";');
    put("app/layout.tsx", 'import { Geist } from "next/font/google";');
    await check();
    expect(sent().sort()).toEqual(["around:app/dives/layout.tsx", "around:app/layout.tsx"]);
  });

  it("does not follow an import out of the repository", async () => {
    await get();
    fs.writeFileSync(path.join(outside, "x.tsx"), 'import "./vibemap-theme.css"');
    put("app/dives/[id]/page.tsx", `import "../../../../${path.basename(outside)}/x";`);
    await check();
    expect(sent()).toEqual([]);
  });

  it("warns when the project uses another Tailwind than the design", async () => {
    await get();
    put("package.json", '{"devDependencies":{"tailwindcss":"^4.1.0"}}');
    expect((await check()).not_checked.join()).toContain("uses Tailwind 4");
    put("package.json", '{"dependencies":{"tailwindcss":"3.4.1"}}');
    expect((await check()).not_checked.join()).not.toContain("uses Tailwind");
  });

  it("warns the other way round when the design is the newer one", async () => {
    client.getSignedDesign.mockResolvedValue({ ...signed(), tailwind: 4 });
    expect(await get()).not.toHaveProperty("tailwind_note");
    put("package.json", '{"dependencies":{"tailwindcss":"3.4.1"}}');
    expect((await get()).tailwind_note).toContain("its theme file needs 4");
    expect((await check()).not_checked.join()).toContain("its theme file needs 4");
  });
});

it("names the route file as Next.js does", () => {
  expect(defaultRouteFile("", "/")).toBe("app/page.tsx");
  expect(defaultRouteFile("src/", "/a/:id/edit")).toBe("src/app/a/[id]/edit/page.tsx");
  expect(defaultRouteFile("", null)).toBeNull();
});
