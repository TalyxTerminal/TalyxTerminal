import { expect, it } from "vitest";
import type { Json, WorkspaceSaved } from "@talyx/sdk";
import { WorkspaceContextRuntime } from "./workspaceContext";

it("after a save, each module's hook gets its own panels' states as its captureState gave them", async () => {
  const runtime = new WorkspaceContextRuntime();
  const seen: Json[][] = [];
  runtime.onSaved("chart", async (saved: WorkspaceSaved) => { seen.push(saved.panels); });
  const envelope = (panelType: string, state: Json) => ({ linkageVersion: 1, panelType, stateVersion: 1, state });
  await runtime.saved({ workspaceId: "ws", contextId: "ctx", panels: [
    { kind: "module:chart", state: envelope("chart.main", { version: 1, revisions: { "chart-1": 3 } }) },
    { kind: "module:market", state: envelope("market.main", { tab: "sources" }) },
  ] } as unknown as Parameters<WorkspaceContextRuntime["saved"]>[0]);
  expect(seen).toEqual([[{ version: 1, revisions: { "chart-1": 3 } }]]);
});

it("times out a hung module save hook without deadlocking and still runs remaining hooks", async () => {
  const runtime = new WorkspaceContextRuntime(40);
  const savedOwners: string[] = [];

  runtime.onSaved("chart", () => new Promise<void>(() => {}));
  runtime.onSaved("market", async (saved) => {
    savedOwners.push(`${saved.workspaceId}:${saved.panels.length}`);
  });

  await expect(
    runtime.saved(
      {
        workspaceId: "ws-1",
        snapshotId: "snap-1",
        panels: [
          { kind: "module:chart", state: { state: { id: "c1" } } },
          { kind: "module:market", state: { state: { id: "m1" } } },
        ],
      },
      (owner) => owner.toUpperCase(),
    ),
  ).rejects.toThrow(/CHART: Save timed out after 40 ms/);

  expect(savedOwners).toEqual(["ws-1:1"]);
});

it("supports binding an identity and clearing back to null via bind(null) or clear()", () => {
  const runtime = new WorkspaceContextRuntime();
  const seen: Array<{ workspaceId: string; snapshotId: string | null } | null> = [];
  const ctx = runtime.context(
    "agent",
    source => source,
    release => release,
  );
  const unwatch = ctx.identity.watch(value => seen.push(value));
  expect(ctx.identity.get()).toBeNull();
  seen.length = 0;

  runtime.bind({ workspaceId: "ws-1", snapshotId: "snap-1" });
  expect(ctx.identity.get()).toEqual({ workspaceId: "ws-1", snapshotId: "snap-1" });

  runtime.bind(null);
  expect(ctx.identity.get()).toBeNull();

  runtime.bind({ workspaceId: "ws-2", snapshotId: null });
  runtime.clear();
  expect(ctx.identity.get()).toBeNull();
  expect(seen).toEqual([
    { workspaceId: "ws-1", snapshotId: "snap-1" },
    null,
    { workspaceId: "ws-2", snapshotId: null },
    null,
  ]);
  unwatch();
});
