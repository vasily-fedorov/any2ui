import { describe, expect, test } from "bun:test";
import {
  findOffenders,
  formatReport,
  isReferenceTypesDirective,
  packageSourceDirs,
  scanForOffenders,
} from "./check-src-guards";

describe("isReferenceTypesDirective", () => {
  test("matches a bun-types reference", () => {
    expect(isReferenceTypesDirective('/// <reference types="bun-types" />')).toBe(true);
  });

  test("matches with leading whitespace and an unquoted value", () => {
    expect(isReferenceTypesDirective('   /// <reference types=node />')).toBe(true);
  });

  test("does not match lib or path references (they add no host globals)", () => {
    expect(isReferenceTypesDirective('/// <reference lib="es2022" />')).toBe(false);
    expect(isReferenceTypesDirective('/// <reference path="./x.d.ts" />')).toBe(false);
  });

  test("does not match a normal comment or a mid-line mention", () => {
    expect(isReferenceTypesDirective("// a normal comment")).toBe(false);
    expect(isReferenceTypesDirective("const s = '/// <reference types=\"x\" />';")).toBe(false);
  });
});

describe("findOffenders", () => {
  test("reports each directive with its 1-based line number", () => {
    const text = [
      "// header",
      '/// <reference types="bun-types" />',
      "const x = 1;",
      '/// <reference types="node" />',
    ].join("\n");
    expect(findOffenders("src/x.ts", text)).toEqual([
      { file: "src/x.ts", line: 2, text: '/// <reference types="bun-types" />' },
      { file: "src/x.ts", line: 4, text: '/// <reference types="node" />' },
    ]);
  });

  test("a clean file yields nothing", () => {
    expect(findOffenders("src/x.ts", "export const x = 1;\n")).toEqual([]);
  });
});

describe("formatReport", () => {
  test("names the file, line and directive", () => {
    const report = formatReport([
      { file: "packages/a/src/__bad.ts", line: 1, text: '/// <reference types="bun-types" />' },
    ]);
    expect(report).toContain("packages/a/src/__bad.ts:1:");
    expect(report).toContain('/// <reference types="bun-types" />');
    expect(report).toContain("1 forbidden");
  });
});

describe("scanForOffenders on the real tree", () => {
  test("finds the package src trees and reports them clean", () => {
    const root = `${import.meta.dir}/..`;
    expect(packageSourceDirs(root).length).toBeGreaterThanOrEqual(2);
    expect(scanForOffenders(root)).toEqual([]);
  });
});
