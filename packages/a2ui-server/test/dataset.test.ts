import { describe, expect, test } from "bun:test";
import { createSessionStore } from "../src/session/store";
import { putEntity, putResult, resolveRef } from "../src/dataset/store";

describe("dataset store", () => {
  test("putResult создаёт ключ и дайджест с примерами строк", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const { key, digest } = putResult(s, {
      operationId: "GetPets",
      data: [
        { id: 1, name: "a" },
        { id: 2, name: "b" },
      ],
    });
    expect(key.startsWith("result:GetPets:")).toBe(true);
    expect(digest.count).toBe(2);
    expect(digest.fields.sort()).toEqual(["id", "name"]);
    expect(digest.sample.length).toBe(2);
    expect(resolveRef(s, key)!.data).toHaveLength(2);
  });

  test("большой результат обрезается в дайджесте, но не в датасете", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const rows = Array.from({ length: 500 }, (_, i) => ({ id: i }));
    const { key, digest } = putResult(s, { operationId: "GetPets", data: rows });
    expect(digest.sample.length).toBe(5);
    expect(digest.truncated).toBe(true);
    expect(digest.count).toBe(500);
    expect((resolveRef(s, key)!.data as unknown[]).length).toBe(500);
  });

  test("single object result: count 1, fields from the object, one sample", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const { key, digest } = putResult(s, {
      operationId: "GetPet",
      data: { id: 7, name: "rex", status: "available" },
    });
    expect(digest.count).toBe(1);
    expect(digest.fields).toEqual(["id", "name", "status"]);
    expect(digest.sample).toEqual([{ id: 7, name: "rex", status: "available" }]);
    expect(digest.truncated).toBe(false);
    expect(digest.ref).toBe(key);
    expect(digest.operationId).toBe("GetPet");
  });

  test("two different param sets keep separate datasets", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const first = putResult(s, { operationId: "GetPets", params: { status: "sold" }, data: [] });
    const second = putResult(s, { operationId: "GetPets", params: { status: "available" }, data: [] });
    expect(first.key).not.toBe(second.key);
    expect(s.datasets.size).toBe(2);
  });

  test("the same params hash to the same key and overwrite in place", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const first = putResult(s, { operationId: "GetPets", params: { a: 1, b: 2 }, data: [1] });
    const second = putResult(s, { operationId: "GetPets", params: { b: 2, a: 1 }, data: [1, 2] });
    expect(first.key).toBe(second.key);
    expect(s.datasets.size).toBe(1);
    expect(resolveRef(s, first.key)!.data).toEqual([1, 2]);
  });

  test("etag is kept on the entry when supplied and absent otherwise", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const withEtag = putResult(s, { operationId: "GetPets", data: [], etag: 'W/"1"' });
    const without = putResult(s, { operationId: "GetPets", params: { page: 2 }, data: [] });
    expect(resolveRef(s, withEtag.key)!.etag).toBe('W/"1"');
    expect("etag" in resolveRef(s, without.key)!).toBe(false);
  });

  test("putEntity keys by type and id", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const { key, digest } = putEntity(s, { type: "pet", id: "10", data: { id: 10, name: "bob" } });
    expect(key).toBe("entity:pet:10");
    expect(digest.count).toBe(1);
    expect(digest.fields).toEqual(["id", "name"]);
    expect(resolveRef(s, key)!.data).toEqual({ id: 10, name: "bob" });
  });

  test("resolveRef of an unknown key is undefined", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    expect(resolveRef(s, "result:Nope:00000000")).toBeUndefined();
  });

  test("array rows keep a rows mirror; single objects do not", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const list = putResult(s, { operationId: "GetPets", data: [{ id: 1 }] });
    const one = putResult(s, { operationId: "GetPet", data: { id: 1 } });
    expect(resolveRef(s, list.key)!.rows).toEqual([{ id: 1 }]);
    expect(resolveRef(s, one.key)!.rows).toBeUndefined();
  });

  test("fields union skips non-object rows and sorts deterministically", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const { digest } = putResult(s, {
      operationId: "Mixed",
      data: [{ z: 1 }, "scalar", { a: 2, m: 3 }, null],
    });
    expect(digest.count).toBe(4);
    expect(digest.fields).toEqual(["a", "m", "z"]);
  });

  test("absent params mean the canonical call and refresh it in place", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const first = putResult(s, { operationId: "GetPets", data: [{ id: 1 }] });
    const second = putResult(s, { operationId: "GetPets", data: [{ id: 2 }, { id: 3 }] });
    expect(second.key).toBe(first.key);
    expect(s.datasets.size).toBe(1);
    expect(resolveRef(s, first.key)!.data).toEqual([{ id: 2 }, { id: 3 }]);
    expect(second.digest.count).toBe(2);
  });

  test("fetchedAt comes from the injected clock, not the wall clock", () => {
    const s = createSessionStore().getOrCreate("s1", "petstore");
    const fixed = Date.UTC(2020, 0, 2, 3, 4, 5);
    const result = putResult(s, { operationId: "GetPets", data: [] }, () => fixed);
    const entity = putEntity(s, { type: "pet", id: "1", data: {} }, () => fixed + 1000);
    expect(resolveRef(s, result.key)!.fetchedAt).toBe("2020-01-02T03:04:05.000Z");
    expect(resolveRef(s, entity.key)!.fetchedAt).toBe("2020-01-02T03:04:06.000Z");
  });
});

describe("session store", () => {
  test("TTL убирает сессию", () => {
    let now = 0;
    const store = createSessionStore(1000, () => now);
    store.getOrCreate("s1", "petstore");
    now = 2000;
    store.sweep();
    expect(store.get("s1")).toBeUndefined();
  });

  test("a session inside its TTL survives a sweep", () => {
    let now = 0;
    const store = createSessionStore(1000, () => now);
    store.getOrCreate("fresh", "petstore");
    now = 500;
    store.getOrCreate("stale", "petstore");
    now = 1200;
    store.sweep();
    expect(store.get("fresh")).toBeUndefined();
    expect(store.get("stale")).toBeDefined();
    expect(store.size()).toBe(1);
  });

  test("an expired session is invisible to get before sweep", () => {
    let now = 0;
    const store = createSessionStore(1000, () => now);
    store.getOrCreate("s1", "petstore");
    now = 1000;
    expect(store.get("s1")).toBeUndefined();
    expect(store.size()).toBe(1);
    expect(store.sweep()).toEqual(["s1"]);
  });

  test("getOrCreate returns the same session inside the TTL and a new one after", () => {
    let now = 0;
    const store = createSessionStore(1000, () => now);
    const first = store.getOrCreate("s1", "petstore");
    now = 900;
    expect(store.getOrCreate("s1", "petstore")).toBe(first);
    now = 1100;
    const second = store.getOrCreate("s1", "petstore");
    expect(second).not.toBe(first);
    expect(second.targetId).toBe("petstore");
  });

  test("the store key is the session id and targetId is carried through", () => {
    const store = createSessionStore(1000, () => 0);
    const session = store.getOrCreate("abc", "orders");
    expect(session.id).toBe("abc");
    expect(session.targetId).toBe("orders");
    expect(session.datasets).toBeInstanceOf(Map);
    expect(session.proposals).toBeInstanceOf(Map);
  });

  test("datasets are written through the shared SessionState", () => {
    const store = createSessionStore(60_000, () => 0);
    const session = store.getOrCreate("s1", "petstore");
    const { key } = putResult(session, { operationId: "GetPets", data: [{ id: 1 }] });
    expect(store.get("s1")!.datasets.has(key)).toBe(true);
  });

  test("delete removes a session and reports whether it existed", () => {
    const store = createSessionStore(60_000, () => 0);
    store.getOrCreate("s1", "petstore");
    expect(store.delete("s1")).toBe(true);
    expect(store.delete("s1")).toBe(false);
    expect(store.size()).toBe(0);
  });

  test("the default TTL is two hours", () => {
    let now = 0;
    const store = createSessionStore(undefined, () => now);
    store.getOrCreate("s1", "petstore");
    now = 2 * 60 * 60 * 1000 - 1;
    expect(store.get("s1")).toBeDefined();
    now = 2 * 60 * 60 * 1000;
    expect(store.get("s1")).toBeUndefined();
  });
});
