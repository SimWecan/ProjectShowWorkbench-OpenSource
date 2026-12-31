import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { secretIssues } from "../scripts/ci-check.mjs";
import { scanSecretsInText } from "../server/orchestrator/prereview-probe.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC_PATH = path.join(ROOT, "docs/ui-skill-library.md");

const EXPECTED_UPSTREAM_REPOS = [
  "pbakaus/impeccable",
  "emilkowalski/skills",
  "yetone/native-feel-skill",
  "ceorkm/macos-design-skill",
  "Green0408/win11-fluent-ui-skill",
];

function loadManifest() {
  const markdown = fs.readFileSync(DOC_PATH, "utf8");
  const match = markdown.match(
    /<!-- UI_SKILL_LIBRARY_MANIFEST_START -->\s*```json\s*([\s\S]*?)\s*```\s*<!-- UI_SKILL_LIBRARY_MANIFEST_END -->/
  );
  assert.ok(match, "docs/ui-skill-library.md 缺少机器可读的 JSON Manifest 区块");
  return { markdown, manifest: JSON.parse(match[1]) };
}

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === ".DS_Store") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function resolveSharedLibraryPaths() {
  const envLibrary = process.env.TERRAFIN_SKILL_LIBRARY_DIR;
  const envSelection = process.env.TERRAFIN_SKILL_SELECTION_FILE;
  if (envLibrary && envSelection) {
    return { libraryDir: envLibrary, selectionFile: envSelection };
  }
  // ProjectShow 仓库位于 <MCPServer>/repo/ProjectShow（或 .td-worktrees/<run> 下两层）
  let cursor = ROOT;
  for (let i = 0; i < 6; i += 1) {
    const libraryDir = path.join(cursor, "repo", "SkillLibrary");
    const selectionFile = path.join(cursor, "mcp-server", "config", "skill-selection.json");
    if (fs.existsSync(libraryDir) && fs.existsSync(selectionFile)) {
      return { libraryDir, selectionFile };
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

test("T104 清单文档结构完整、锁定五大上游仓库 commit hash 且零凭据泄露", () => {
  assert.equal(fs.existsSync(DOC_PATH), true, "缺少 docs/ui-skill-library.md");
  const { markdown, manifest } = loadManifest();

  assert.deepEqual(secretIssues("docs/ui-skill-library.md", markdown), []);
  assert.equal(manifest.storagePartition, "skilllibrary");
  assert.equal(manifest.auditPolicy?.normativeDocsOnly, true);
  assert.equal(manifest.auditPolicy?.noThirdPartySourceInProjectShow, true);
  assert.equal(manifest.auditPolicy?.noUnauditedScriptsExecuted, true);

  assert.equal(Array.isArray(manifest.skills), true);
  assert.equal(manifest.skills.length, 5);
  assert.deepEqual(
    manifest.skills.map((item) => item.upstreamRepo),
    EXPECTED_UPSTREAM_REPOS
  );

  const skillIds = new Set();
  const coveredPhaseTasks = new Set();
  for (const entry of manifest.skills) {
    assert.match(entry.skill, /^[A-Za-z0-9_-]{1,128}$/, `非法 skill 名称: ${entry.skill}`);
    assert.equal(skillIds.has(entry.skill), false, `重复 skill 名称: ${entry.skill}`);
    skillIds.add(entry.skill);

    assert.equal(entry.upstreamUrl, `https://github.com/${entry.upstreamRepo}`);
    assert.match(entry.commitSha, /^[0-9a-f]{40}$/, `${entry.skill} 必须锁定 40 位十六进制 commit hash`);
    assert.ok(typeof entry.license === "string" && entry.license.length > 0);
    assert.ok(Number.isInteger(entry.retainedFileCount) && entry.retainedFileCount >= 4);
    assert.ok(entry.retainedAssets.includes("SKILL.md"), `${entry.skill} 必须包含 SKILL.md`);
    assert.ok(entry.retainedAssets.includes("PROVENANCE.json"), `${entry.skill} 必须包含 PROVENANCE.json`);
    assert.ok(Array.isArray(entry.excludedAssets) && entry.excludedAssets.length > 0);
    assert.ok(Array.isArray(entry.triggers) && entry.triggers.length >= 8);
    assert.ok(Array.isArray(entry.phaseTasks) && entry.phaseTasks.length > 0);
    for (const taskCode of entry.phaseTasks) coveredPhaseTasks.add(taskCode);
  }

  for (const requiredTask of ["T105", "T106", "T107", "T108"]) {
    assert.equal(coveredPhaseTasks.has(requiredTask), true, `Phase 28 任务 ${requiredTask} 未映射到任何共享 Skill`);
  }
});

test("T104 严守边界：第三方 Skill 源码未复制进 ProjectShow 仓库", () => {
  const { manifest } = loadManifest();
  const forbiddenNames = new Set([
    ...manifest.skills.map((s) => s.skill),
    "impeccable",
    "emilkowalski-skills",
    "native-feel-skill",
    "macos-design-skill",
    "win11-fluent-ui-skill",
  ]);
  for (const parentRel of [".", "docs", "web", "server", "skills"]) {
    const dir = path.join(ROOT, parentRel);
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      assert.equal(
        forbiddenNames.has(ent.name),
        false,
        `禁止把第三方 Skill 目录 ${ent.name} 直接复制到 ProjectShow/${parentRel}`
      );
    }
  }
});

test("T104 TerraFin-MCP 共享 SkillLibrary 实体资产、锁定的 commit hash 与 skill-selection.json 触发词完全一致", (t) => {
  const hostPaths = resolveSharedLibraryPaths();
  if (!hostPaths) {
    t.skip("当前环境未挂载宿主 TerraFin-MCP SkillLibrary，跳过宿主共享库实盘核验");
    return;
  }

  const { manifest } = loadManifest();
  const forbiddenExts = new Set(manifest.auditPolicy.forbiddenExtensions);
  const selection = JSON.parse(fs.readFileSync(hostPaths.selectionFile, "utf8"));
  assert.ok(selection.triggers && typeof selection.triggers === "object");

  for (const entry of manifest.skills) {
    const pkgDir = path.join(hostPaths.libraryDir, entry.skill);
    assert.equal(fs.existsSync(pkgDir), true, `SkillLibrary 缺少已入库包: ${entry.skill}`);
    assert.equal(fs.existsSync(path.join(pkgDir, "SKILL.md")), true, `${entry.skill} 缺少 SKILL.md`);

    const provenancePath = path.join(pkgDir, "PROVENANCE.json");
    assert.equal(fs.existsSync(provenancePath), true, `${entry.skill} 缺少 PROVENANCE.json`);
    const provenance = JSON.parse(fs.readFileSync(provenancePath, "utf8"));
    assert.equal(provenance.skill, entry.skill);
    assert.equal(provenance.upstream_repo, entry.upstreamRepo);
    assert.equal(provenance.commit_sha, entry.commitSha);
    assert.equal(provenance.audit_policy, "normative_docs_only_no_executables");

    const files = walkFiles(pkgDir);
    assert.equal(files.length, entry.retainedFileCount, `${entry.skill} 磁盘文件数与清单不一致`);
    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      assert.equal(forbiddenExts.has(ext), false, `${entry.skill} 包含禁止入库的扩展名 ${ext}: ${file}`);
      const buf = fs.readFileSync(file);
      assert.equal(buf.includes(0), false, `${entry.skill} 包含二进制 NUL 字节: ${file}`);
      assert.deepEqual(scanSecretsInText(buf.toString("utf8")), [], `${entry.skill} 命中敏感凭据扫描: ${file}`);
    }

    const registeredTriggers = selection.triggers[entry.skill];
    assert.ok(Array.isArray(registeredTriggers) && registeredTriggers.length > 0, `skill-selection.json 未注册 ${entry.skill} 触发词`);
    assert.deepEqual(registeredTriggers, entry.triggers, `${entry.skill} 在 skill-selection.json 与清单中的触发词漂移`);
  }
});
