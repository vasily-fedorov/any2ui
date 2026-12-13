import { describe, expect, test } from "bun:test";
import type { A2uiComponent } from "@a2ui/shared-protocol";
import { CATALOG_ID } from "../src/lib/a2ui-config";
import {
  initialWorkspaceState,
  surfaceIdOf,
  workspaceReducer,
  type WorkspaceState,
} from "../src/lib/workspace-state";
import type { ServerDataPart } from "../src/lib/stream-types";

const structure = (components: A2uiComponent[]): ServerDataPart => ({
  type: "data-surface",
  id: "main",
  data: {
    messages: [
      { version: "1.0", createSurface: { surfaceId: "main", catalogId: CATALOG_ID } },
      { version: "1.0", updateComponents: { surfaceId: "main", components } },
    ],
  },
});

const update = (components: A2uiComponent[]): ServerDataPart => ({
  type: "data-surface",
  id: "main",
  data: {
    messages: [{ version: "1.0", updateComponents: { surfaceId: "main", components } }],
  },
});

const dataModel = (key: string): ServerDataPart => ({
  type: "data-surface",
  id: "main:data",
  data: {
    messages: [{ version: "1.0", updateDataModel: { surfaceId: "main", path: "/", value: { key } } }],
  },
});

function apply(parts: readonly ServerDataPart[]): WorkspaceState {
  return parts.reduce(
    (state, part) => workspaceReducer(state, { type: "part", part }),
    initialWorkspaceState,
  );
}

describe("surface id mapping", () => {
  test("the data part belongs to the structure's surface", () => {
    expect(surfaceIdOf("main")).toBe("main");
    expect(surfaceIdOf("main:data")).toBe("main");
    expect(surfaceIdOf(undefined)).toBe("main");
  });
});

describe("surface reducer", () => {
  test("a part carrying the server's createSurface is stored unchanged", () => {
    const state = apply([structure([{ id: "root", component: "Text", text: "hi" }])]);
    const messages = state.surfaces["main"] ?? [];
    expect(messages.filter((message) => "createSurface" in message)).toHaveLength(1);
    expect(messages).toHaveLength(2);
  });

  test("an update for a surface this browser never opened gets one createSurface", () => {
    const state = apply([update([{ id: "root", component: "Text", text: "hi" }])]);
    const messages = state.surfaces["main"] ?? [];
    expect(messages).toHaveLength(2);
    const first = messages[0];
    expect(first !== undefined && "createSurface" in first).toBe(true);
    if (first !== undefined && "createSurface" in first) {
      expect(first.createSurface.catalogId).toBe(CATALOG_ID);
    }
  });

  test("the same part delivered twice applies once", () => {
    const part = structure([{ id: "root", component: "Text", text: "hi" }]);
    const state = apply([part, part]);
    expect(state.surfaces["main"]).toHaveLength(2);
  });

  test("structurally equal parts with distinct identities apply once", () => {
    const state = apply([
      structure([{ id: "root", component: "Text", text: "hi" }]),
      structure([{ id: "root", component: "Text", text: "hi" }]),
    ]);
    expect(state.surfaces["main"]).toHaveLength(2);
  });

  test("a later update appends instead of replacing the createSurface", () => {
    const state = apply([
      structure([{ id: "root", component: "Text", text: "one" }]),
      update([{ id: "root", component: "Text", text: "two" }]),
    ]);
    const messages = state.surfaces["main"] ?? [];
    expect(messages).toHaveLength(3);
    expect(messages.filter((message) => "createSurface" in message)).toHaveLength(1);
  });

  test("the data part appends to the same surface", () => {
    const state = apply([structure([]), dataModel("rows")]);
    expect(state.surfaces["main"]).toHaveLength(3);
  });

  test("goals and health keep the last payload", () => {
    const goals = (active: string): ServerDataPart => ({
      type: "data-goals",
      id: "goals",
      data: { goals: [], activeGoal: active, steps: [] },
    });
    const state = apply([goals("a"), goals("b")]);
    expect(state.goals?.activeGoal).toBe("b");
  });

  test("a notice is dismissible and an identical one does not reset state identity", () => {
    const notice: ServerDataPart = {
      type: "data-notice",
      id: "notice",
      data: { kind: "error", message: "provider failed" },
    };
    const withNotice = apply([notice]);
    expect(withNotice.notice?.message).toBe("provider failed");
    expect(workspaceReducer(withNotice, { type: "part", part: notice })).toBe(withNotice);
    expect(workspaceReducer(withNotice, { type: "dismiss-notice" }).notice).toBeNull();
  });

  test("a dismissed notice stays dismissed when the history replays it", () => {
    const notice: ServerDataPart = {
      type: "data-notice",
      id: "notice",
      data: { kind: "error", message: "provider failed" },
    };
    const dismissed = workspaceReducer(apply([notice]), { type: "dismiss-notice" });
    expect(dismissed.notice).toBeNull();
    // The history effect re-dispatches every part on each `messages` change, so a
    // reducer that remembered only `notice: null` would bring this banner back on
    // the next turn — exactly the failure the brief calls the only visible path.
    expect(
      workspaceReducer(dismissed, { type: "part", part: notice, replay: true }).notice,
    ).toBeNull();
  });

  test("a new live failure is shown even when an identical one was dismissed", () => {
    const notice: ServerDataPart = {
      type: "data-notice",
      id: "notice",
      data: { kind: "error", message: "provider failed" },
    };
    const dismissed = workspaceReducer(apply([notice]), { type: "dismiss-notice" });
    // Same text, new event: the user dismissed the old banner, not this failure.
    expect(workspaceReducer(dismissed, { type: "part", part: notice }).notice?.message).toBe(
      "provider failed",
    );
  });

  test("dismissing the newest notice also silences an older one the session still holds", () => {
    const first: ServerDataPart = {
      type: "data-notice",
      id: "notice",
      data: { kind: "error", message: "turn 1: no answer" },
    };
    const second: ServerDataPart = {
      type: "data-notice",
      id: "notice",
      data: { kind: "error", message: "turn 2: showing the data read so far" },
    };
    // A session can hold both texts (a failing turn with and without a layout), and
    // the user only ever sees the newer one. Recording just that key let the replay
    // resurrect the older banner for good.
    let state = workspaceReducer(apply([first]), { type: "part", part: second });
    state = workspaceReducer(state, { type: "dismiss-notice" });
    state = workspaceReducer(state, { type: "part", part: first, replay: true });
    expect(state.notice).toBeNull();
    state = workspaceReducer(state, { type: "part", part: second, replay: true });
    expect(state.notice).toBeNull();
  });

  test("a different notice still shows after another was dismissed", () => {
    const first: ServerDataPart = {
      type: "data-notice",
      id: "notice",
      data: { kind: "error", message: "provider failed" },
    };
    const second: ServerDataPart = {
      type: "data-notice",
      id: "notice",
      data: { kind: "error", message: "the target refused the action" },
    };
    const dismissed = workspaceReducer(apply([first]), { type: "dismiss-notice" });
    expect(workspaceReducer(dismissed, { type: "part", part: second }).notice?.message).toBe(
      "the target refused the action",
    );
  });
});
