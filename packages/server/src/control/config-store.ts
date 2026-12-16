// Node.js 向け設定ストア（~/.ringi の kinds.yaml・workers.yaml・projects/*.yaml の読み書き）。
// 純粋な本体は ConfigCore（config-core.ts）にあり、こちらはファイルシステム入出力を重ねる。
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { KindsFile, ProjectConfig, WorkersFile, validateProjectRefs } from "@ringi/core";
import type { KindDef, ProjectConfig as ProjectConfigT, WorkerDef, WorkersFile as WorkersFileT } from "@ringi/core";
import type { Clock } from "../clock.ts";
import { ConfigCore, type ConfigPersistHook } from "./config-core.ts";
import type { SqlDatabase } from "./sql.ts";

type Issue = { file: string; path: (string | number)[]; message: string };

export class ConfigError extends Error {
  readonly issues: Issue[];
  constructor(issues: Issue[]) {
    super(issues.map((i) => `${i.file}: ${i.path.join(".")}: ${i.message}`).join("\n"));
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** 同ディレクトリの一時ファイルに書いて rename（途中経過を見せない） */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

function fsHook(home: string | undefined): ConfigPersistHook | undefined {
  if (!home) return undefined;
  return {
    writeProject(cfg: ProjectConfigT) {
      const dir = join(home, "projects");
      mkdirSync(dir, { recursive: true });
      writeFileAtomic(join(dir, `${cfg.project}.yaml`), stringify(cfg));
    },
    writeWorkers(file: WorkersFileT) {
      writeFileAtomic(join(home, "workers.yaml"), stringify(file));
    },
  };
}

export class ConfigStore extends ConfigCore {
  /** home 配下から読み、問題（パースエラー・参照の食い違い・ファイル名と project の不一致）は全部まとめて ConfigError */
  static load(home: string, opts?: { db?: SqlDatabase; clock?: Clock }): ConfigStore {
    const issues: Issue[] = [];
    const addZod = (err: { issues: { path: PropertyKey[]; message: string }[] }, file: string) => {
      for (const i of err.issues) issues.push({ file, path: i.path.map((p) => String(p)), message: i.message });
    };
    const readYaml = (abs: string, rel: string): unknown => {
      try {
        return parse(readFileSync(abs, "utf8"));
      } catch (e) {
        issues.push({ file: rel, path: [], message: e instanceof Error ? e.message : String(e) });
        return undefined;
      }
    };

    let kinds: Record<string, KindDef> = {};
    const kindsRaw = readYaml(join(home, "kinds.yaml"), "kinds.yaml");
    if (kindsRaw !== undefined) {
      const r = KindsFile.safeParse(kindsRaw);
      if (r.success) kinds = r.data.kinds;
      else addZod(r.error, "kinds.yaml");
    }

    let workers: Record<string, WorkerDef> = {};
    const workersRaw = readYaml(join(home, "workers.yaml"), "workers.yaml");
    if (workersRaw !== undefined) {
      const r = WorkersFile.safeParse(workersRaw);
      if (r.success) workers = r.data.workers;
      else addZod(r.error, "workers.yaml");
    }

    const projects = new Map<string, ProjectConfigT>();
    const projectsDir = join(home, "projects");
    let files: string[] = [];
    try {
      files = readdirSync(projectsDir).filter((f) => f.endsWith(".yaml")).sort();
    } catch {
      issues.push({ file: "projects", path: [], message: "projects directory not found" });
    }
    for (const f of files) {
      const rel = `projects/${f}`;
      const raw = readYaml(join(projectsDir, f), rel);
      if (raw === undefined) continue;
      const r = ProjectConfig.safeParse(raw);
      if (!r.success) {
        addZod(r.error, rel);
        continue;
      }
      const cfg = r.data;
      const name = f.slice(0, -".yaml".length);
      if (cfg.project !== name) {
        issues.push({ file: rel, path: ["project"], message: "project id must match file name" });
      }
      for (const i of validateProjectRefs(cfg, workers)) issues.push({ file: rel, ...i });
      projects.set(cfg.project, cfg);
    }

    if (issues.length) throw new ConfigError(issues);
    return new ConfigStore({
      kinds,
      workers,
      projects,
      home,
      db: opts?.db,
      clock: opts?.clock,
      persist: fsHook(home),
    });
  }

  /** 検証なしでそのまま持つ（テスト用）。home がなければ put* はファイルに書かない */
  static fromObjects(o: {
    kinds: Record<string, KindDef>;
    workers: Record<string, WorkerDef>;
    projects: ProjectConfigT[];
    home?: string;
    db?: SqlDatabase;
    clock?: Clock;
  }): ConfigStore {
    return new ConfigStore({
      kinds: o.kinds,
      workers: o.workers,
      projects: new Map(o.projects.map((p) => [p.project, p])),
      home: o.home,
      db: o.db,
      clock: o.clock,
      persist: fsHook(o.home),
    });
  }
}
