/**
 * An answer a tool gives on purpose (not found, refused). Kept apart from `tools.ts` so the report
 * builders can throw it without importing the tool table.
 */
export class ToolRefusal extends Error {
  constructor(
    readonly error: string,
    message: string,
  ) {
    super(message);
    this.name = 'ToolRefusal';
  }
}
