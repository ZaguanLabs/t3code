import * as Effect from "effect/Effect";

type MigrationRow = { readonly id: number; readonly name: string };

/** Kept for compatibility with callers inspecting migration histories; pure HPQL starts clean at v1. */
export function reconciledV2PreviewHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  return history;
}

export const reconcileV2PreviewMigration = () =>
  Effect.succeed([] as ReadonlyArray<readonly [number, string]>).pipe(
    Effect.withSpan("reconcileV2PreviewMigration"),
  );
