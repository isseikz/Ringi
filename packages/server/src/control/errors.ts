// コントロールプレーンの共通エラー。HTTP 層で status に写す
export type PlaneErrorCode = "not_found" | "conflict" | "invalid" | "forbidden";

export class PlaneError extends Error {
  readonly code: PlaneErrorCode;
  constructor(code: PlaneErrorCode, message: string) {
    super(message);
    this.name = "PlaneError";
    this.code = code;
  }
}

/** MCP ツールが PM に返すエラー（mcp-tools.ts が { ok:false, error, message, detail } に変える） */
export class ToolError extends Error {
  readonly code: string;
  readonly detail?: unknown;
  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.detail = detail;
  }
}
