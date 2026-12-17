// 設定ストアの純粋実装（node:fs に依存しない。ADR-057）。
// DB（configs 表）を正本として読み書きでき、Node.js 運用ではファイル同期フックを重ねられる。
import { parse, stringify } from "yaml";
import { KindsFile, ProjectConfig, WorkersFile, validateProjectRefs } from "@ringi/core";
import type { KindDef, ProjectConfig as ProjectConfigT, WorkerDef, WorkersFile as WorkersFileT } from "@ringi/core";
import type { Clock } from "../clock.ts";
import { effectiveKinds } from "../delegation/resolve.ts";
import { PlaneError } from "./errors.ts";
import type { SqlDatabase } from "./sql.ts";

export const DEFAULT_KINDS: Record<string, KindDef> = {
  explore: {
    description: "コードベースの調査・構成把握・影響範囲の特定",
    examples: ["既存機能の実装場所を調べる"],
    permissions: "read_only",
    requires: [],
    display_name: { ja: "企画課", en: "Planning Section" },
  },
  implement: {
    description: "コードの変更・新機能の実装・テスト追加",
    examples: ["新機能を追加しテストを通す"],
    permissions: "write_scoped",
    requires: ["scope.paths", "acceptance.test_command"],
    display_name: { ja: "開発課", en: "Development Section" },
  },
  review: {
    description: "実装ブランチのコードレビュー・問題点の洗い出し",
    examples: ["ブランチの差分をレビューする"],
    permissions: "read_only",
    requires: ["target_branch"],
    display_name: { ja: "品質管理課", en: "Quality Control Section" },
  },
  other: {
    description: "上記に当てはまらない補助作業",
    examples: ["ドキュメントの整理"],
    permissions: "read_only",
    requires: [],
    display_name: { ja: "総務課", en: "General Affairs Section" },
  },
};

export const DEFAULT_WORKERS: Record<string, WorkerDef> = {
  "local-qwen": { runner: "opencode", model: "strata/qwen3.8-flash-next-iq3_s", max_parallel: 1, billing: "internal" },
  haiku: { runner: "claude", model: "haiku", max_parallel: 3, billing: "contractor" },
};

export interface ConfigPersistHook {
  writeProject?(cfg: ProjectConfigT): void;
  writeWorkers?(file: WorkersFileT): void;
  writeKinds?(kinds: Record<string, KindDef>): void;
}

function issuesMessage(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map((i) => `${i.path.map((p) => String(p)).join(".")}: ${i.message}`).join("; ");
}

export class ConfigCore {
  protected kindDefs: Record<string, KindDef>;
  protected workerDefs: Record<string, WorkerDef>;
  protected projectsById: Map<string, ProjectConfigT>;
  protected readonly homeDir: string | undefined;
  protected readonly db: SqlDatabase | undefined;
  protected readonly clock: Clock | undefined;
  protected readonly persist: ConfigPersistHook | undefined;

  constructor(opts: {
    kinds: Record<string, KindDef>;
    workers: Record<string, WorkerDef>;
    projects: Map<string, ProjectConfigT>;
    home?: string;
    db?: SqlDatabase;
    clock?: Clock;
    persist?: ConfigPersistHook;
  }) {
    this.kindDefs = opts.kinds;
    this.workerDefs = opts.workers;
    this.projectsById = opts.projects;
    this.homeDir = opts.home;
    this.db = opts.db;
    this.clock = opts.clock;
    this.persist = opts.persist;
  }

  /** DB（configs 表）から設定を読み込む。未登録の kinds/workers は既定値で初期化する */
  static fromDb(
    db: SqlDatabase,
    clock: Clock,
    defaults?: { kinds?: Record<string, KindDef>; workers?: Record<string, WorkerDef> },
  ): ConfigCore {
    const rows = db.prepare("SELECT key, yaml_content FROM configs").all() as { key: string; yaml_content: string }[];
    let kinds: Record<string, KindDef> | undefined;
    let workers: Record<string, WorkerDef> | undefined;
    const projects = new Map<string, ProjectConfigT>();

    for (const r of rows) {
      const parsed = parse(r.yaml_content);
      if (r.key === "kinds") {
        const res = KindsFile.safeParse(parsed);
        if (res.success) kinds = res.data.kinds;
      } else if (r.key === "workers") {
        const res = WorkersFile.safeParse(parsed);
        if (res.success) workers = res.data.workers;
      } else if (r.key.startsWith("project:")) {
        const res = ProjectConfig.safeParse(parsed);
        if (res.success) projects.set(res.data.project, res.data);
      }
    }

    const now = clock.now();
    if (!kinds) {
      kinds = defaults?.kinds ?? DEFAULT_KINDS;
      db.prepare("INSERT OR REPLACE INTO configs (key, yaml_content, updated_at) VALUES (?, ?, ?)").run(
        "kinds", stringify({ kinds }), now,
      );
    }
    if (!workers) {
      workers = defaults?.workers ?? DEFAULT_WORKERS;
      db.prepare("INSERT OR REPLACE INTO configs (key, yaml_content, updated_at) VALUES (?, ?, ?)").run(
        "workers", stringify({ workers }), now,
      );
    }

    return new ConfigCore({ kinds, workers, projects, db, clock });
  }

  /** 設定を読み書きする home（クラウド・DB正本モードでは undefined） */
  get home(): string | undefined {
    return this.homeDir;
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

  /** 検証してメモリ・DB・ファイル（設定時）を置き換える。新しい部の追加も可 */
  putProject(cfg: ProjectConfigT): void {
    const p = ProjectConfig.safeParse(cfg);
    if (!p.success) throw new PlaneError("invalid", issuesMessage(p.error.issues));
    const refs = validateProjectRefs(p.data, this.workerDefs);
    if (refs.length) throw new PlaneError("invalid", issuesMessage(refs));
    this.persist?.writeProject?.(p.data);
    if (this.db) {
      const now = this.clock?.now() ?? new Date().toISOString();
      this.db.prepare("INSERT OR REPLACE INTO configs (key, yaml_content, updated_at) VALUES (?, ?, ?)").run(
        `project:${p.data.project}`, stringify(p.data), now,
      );
    }
    this.projectsById.set(p.data.project, p.data);
  }

  /** 全部の部の参照を検証してから差し替える。問題があれば何も変えない */
  putWorkers(file: WorkersFileT): void {
    const p = WorkersFile.safeParse(file);
    if (!p.success) throw new PlaneError("invalid", issuesMessage(p.error.issues));
    const problems = [...this.projectsById.values()].flatMap((cfg) => validateProjectRefs(cfg, p.data.workers));
    if (problems.length) throw new PlaneError("invalid", issuesMessage(problems));
    this.persist?.writeWorkers?.(p.data);
    if (this.db) {
      const now = this.clock?.now() ?? new Date().toISOString();
      this.db.prepare("INSERT OR REPLACE INTO configs (key, yaml_content, updated_at) VALUES (?, ?, ?)").run(
        "workers", stringify(p.data), now,
      );
    }
    this.workerDefs = p.data.workers;
  }

  /** Runner 向けの設定同期ペイロードをまとめて返す */
  exportAll(): { kinds: Record<string, KindDef>; workers: Record<string, WorkerDef>; projects: ProjectConfigT[] } {
    return {
      kinds: this.kindDefs,
      workers: this.workerDefs,
      projects: this.projectIds().flatMap((id) => this.projectsById.get(id) ?? []),
    };
  }

  /** クラウドから降ってきた設定でメモリ上を丸ごと置き換える（Local Runner 用） */
  replaceAll(data: { kinds: Record<string, KindDef>; workers: Record<string, WorkerDef>; projects: ProjectConfigT[] }): void {
    this.kindDefs = data.kinds;
    this.workerDefs = data.workers;
    this.projectsById = new Map(data.projects.map((p) => [p.project, p]));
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
