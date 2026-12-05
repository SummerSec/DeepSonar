import assert from "node:assert/strict";
import test from "node:test";
import { filterSelectOptions, optionTitle, readMultiSearchParam, selectKeyAction, toggleMultiValue, writeMultiSearchParam } from "./searchable-select-model";

const options = [
  { value: "critical", label: "严重", keywords: ["p0"] },
  { value: "medium", label: "中危" },
  { value: "low", label: "低危" },
  { value: "oh-audit", label: "DeepSonar OpenHarmony Audit", hint: "专项", keywords: ["openharmony"] },
];

test("searchable select matches labels values and keywords", () => {
  assert.deepEqual(filterSelectOptions(options, "中").map((option) => option.value), ["medium"]);
  assert.deepEqual(filterSelectOptions(options, "LOW").map((option) => option.value), ["low"]);
  assert.deepEqual(filterSelectOptions(options, "p0").map((option) => option.value), ["critical"]);
  assert.deepEqual(filterSelectOptions(options, "专项").map((option) => option.value), ["oh-audit"]);
  assert.equal(optionTitle(options[3]!), "DeepSonar OpenHarmony Audit · 专项");
});

test("select keys move and choose without a search box", () => {
  assert.deepEqual(selectKeyAction("ArrowDown", options, 0), { type: "move", index: 1 });
  assert.deepEqual(selectKeyAction("ArrowUp", options, 0), { type: "move", index: options.length - 1 });
  assert.deepEqual(selectKeyAction("Enter", options, 1), { type: "choose", value: "medium" });
  assert.equal(selectKeyAction("Enter", [{ value: "x", label: "停用", disabled: true }], 0), null);
  assert.equal(selectKeyAction("Escape", options, 0), null);
});

test("multi-select toggle preserves option order and removes selected values", () => {
  assert.deepEqual(toggleMultiValue(["high"], "medium"), ["high", "medium"]);
  assert.deepEqual(toggleMultiValue(["high", "medium"], "high"), ["medium"]);
});

test("multi-select URL params accept repeated and comma-separated values", () => {
  const params = new URLSearchParams("status=running,failed&status=timeout");
  assert.deepEqual(readMultiSearchParam(params, "status"), ["running", "failed", "timeout"]);
  writeMultiSearchParam(params, "status", ["failed", "failed", "running"]);
  assert.equal(params.get("status"), "failed,running");
  assert.deepEqual(params.getAll("status"), ["failed,running"]);
});
