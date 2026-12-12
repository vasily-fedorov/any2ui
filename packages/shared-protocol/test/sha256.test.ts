import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sha256Hex, utf8Bytes } from "../src/openapi/sha256";

/**
 * The source program has no Node types, so `src/sha256.ts` is hand-written.
 * This test is the oracle: `node:crypto` is available only here (the test
 * program opts into `bun-types`), and every padding boundary is covered so a
 * length-dependent bug cannot hide.
 */
describe("sha256Hex", () => {
  const cases: Array<[string, string]> = [
    ["", "empty"],
    ["abc", "one block, no padding edge"],
    ["Привет", "multi-byte UTF-8"],
    ["a".repeat(55), "55 bytes: longest single-block message before the length word"],
    ["a".repeat(56), "56 bytes: forces a second block"],
    ["a".repeat(63), "63 bytes"],
    ["a".repeat(64), "64 bytes: exact block"],
    ["a".repeat(65), "65 bytes: one byte into block two"],
    ["a".repeat(1000), "many blocks"],
    ["🙂🎉".repeat(37), "surrogate pairs across block boundaries"],
  ];

  for (const [input, label] of cases) {
    test(`совпадает с node:crypto (${label})`, () => {
      const expected = createHash("sha256").update(input, "utf8").digest("hex");
      expect(sha256Hex(input)).toBe(expected);
    });
  }

  test("hex-вывод всегда 64 символа нижнего регистра", () => {
    for (const input of ["", "x", "Привет"]) {
      expect(sha256Hex(input)).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("utf8Bytes", () => {
  test("кодирует границы кодовых точек", () => {
    expect(utf8Bytes("A")).toEqual([0x41]);
    expect(utf8Bytes("é")).toEqual([0xc3, 0xa9]);
    expect(utf8Bytes("€")).toEqual([0xe2, 0x82, 0xac]);
    expect(utf8Bytes("🙂")).toEqual([0xf0, 0x9f, 0x99, 0x82]);
  });

  test("совпадает с Buffer.from для смешанной строки", () => {
    const sample = "aé€🙂z";
    expect(utf8Bytes(sample)).toEqual([...Buffer.from(sample, "utf8")]);
  });
});
