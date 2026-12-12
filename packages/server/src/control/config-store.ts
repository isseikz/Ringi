// 設定ストア（~/.ringi の kinds.yaml・workers.yaml・projects/*.yaml の読み書き）。
// 正本は YAML。メモリ上は load 時のコピーで、put* はファイルとメモリを同時に更新する。
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { KindsFile, ProjectConfig, WorkersFile, validateProjectRefs } from "@ringi/core";
import type { KindDef, ProjectConfig as ProjectConfigT, WorkerDef, WorkersFile as WorkersFileT } from "@ringi/core";
import { effectiveKinds } from "../delegation/resolve.ts";
import { PlaneError } from "./errors.ts";

type Issue = { file: string; path: (string | number)[]; message: string };

export class ConfigError extends Error {
  readonly issues: Issue[];
  constructor(issues: Issue[]) {
    super(issues.map((i) => `${i.file}: ${i.path.join(".")}: ${i.message}`).join("\n"));
    this.name = "ConfigError";
    this.issues = issues;
  }
}

function issuesMessage(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.map((p) => String(p)).join(".")}: ${i.message}`).join("; ");
}

/** 同ディレクトリの一時ファイルに書いて rename（途中経過を見せない） */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export class ConfigStore {
  private kindDefs: Record<string, KindDef>;
  private workerDefs: Record<string, WorkerDef>;
  private projectsById: Map<string, ProjectConfigT>;
  private readonly homeDir: string | undefined;

  private constructor(
    kinds: Record<string, KindDef>,
    workers: Record<string, WorkerDef>,
    projects: Map<string, ProjectConfigT>,
    home: string | undefined,
  ) {
    this.kindDefs = kinds;
    this.workerDefs = workers;
    this.projectsById = projects;
    this.homeDir = home;
  }

  /** 設定を読み書きする home（fromObjects で省いたときは undefined） */
  get home(): string | undefined {
    return this.homeDir;
  }

  /** home 配下から読み、問題（パースエラー・参照の食い違い・ファイル名と project の不一致）は全部まとめて ConfigError */
  static load(home: string): ConfigStore {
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
    return new ConfigStore(kinds, workers, projects, home);
  }

  /** 検証なしでそのまま持つ（テスト用）。home がなければ put* はファイルに書かない */
  static fromObjects(o: {
    kinds: Record<string, KindDef>;
    workers: Record<string, WorkerDef>;
    projects: ProjectConfigT[];
    home?: string;
  }): ConfigStore {
    return new ConfigStore(o.kinds, o.workers, new Map(o.projects.map((p) => [p.project, p])), o.home);
  }

  kinds(): Record<string, KindDef> {
    return this.kindDefs;
  }

  /** 部ごとの実効の種類定義。部がなければ not_found */
  effectiveKinds(projectId: string): Record<string, KindDef> {
    const cfg = this.projectsById.get(projectId);
    if (!cfg) throw new PlaneError("not_found", `project not found: ${projectId}`);
    return effectiveKinds(this.kindDefs, cfg);
  }

  workers(): Record<string, WorkerDef> {
    return this.workerDefs;
  }

  worker(id: string): WorkerDef | undefined {
    return this.workerDefs[id];
  }

  project(id: string): ProjectConfigT | undefined {
    return this.projectsById.get(id);
  }

  projectIds(): string[] {
    return [...this.projectsById.keys()].sort();
  }

  /** 検証してメモリとファイル（home がある場合）を置き換える。新しい部の追加も可 */
  putProject(cfg: ProjectConfigT): void {
    const p = ProjectConfig.safeParse(cfg);
    if (!p.success) throw new PlaneError("invalid", issuesMessage(p.error.issues));
    const refs = validateProjectRefs(p.data, this.workerDefs);
    if (refs.length) throw new PlaneError("invalid", issuesMessage(refs));
    // ファイルの書き込みに失敗したときメモリだけ変わらないよう、書いてから置き換える
    if (this.homeDir) {
      const dir = join(this.homeDir, "projects");
      mkdirSync(dir, { recursive: true });
      writeFileAtomic(join(dir, `${p.data.project}.yaml`), stringify(p.data));
    }
    this.projectsById.set(p.data.project, p.data);
  }

  /** 全部の部の参照を検証してから差し替える。問題があれば何も変えない */
  putWorkers(file: WorkersFileT): void {
    const p = WorkersFile.safeParse(file);
    if (!p.success) throw new PlaneError("invalid", issuesMessage(p.error.issues));
    const problems = [...this.projectsById.values()].flatMap((cfg) => validateProjectRefs(cfg, p.data.workers));
    if (problems.length) throw new PlaneError("invalid", issuesMessage(problems));
    if (this.homeDir) writeFileAtomic(join(this.homeDir, "workers.yaml"), stringify(p.data));
    this.workerDefs = p.data.workers;
  }

  /** 割り当てを決める3つ（実効の種類定義・ワーカー定義・部の設定）を1つの YAML にまとめた文字列 */
  snapshotYaml(projectId: string): string {
    return stringify({
      kinds: this.effectiveKinds(projectId),
      workers: this.workerDefs,
      project: this.projectsById.get(projectId),
    });
  }
}
