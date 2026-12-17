import type { Graph } from "./model.ts"

export const example: Graph = {
  format: 1,
  name: "파일 읽기와 테스트",
  entry: "read",
  resources: { project: "write" },
  inputs: { expected: { type: "text", default: "ready" } },
  nodes: [
    { id: "read", type: "read", resource: "project", params: { path: "sample.txt" } },
    { id: "test", type: "test", params: {} },
    { id: "branch", type: "condition", params: {} },
    { id: "success", type: "save", resource: "project", params: { path: "success.txt" } },
    { id: "failure", type: "save", resource: "project", params: { path: "failure.txt" } },
  ],
  layout: { read: [60, 200], test: [320, 200], branch: [580, 200], success: [850, 90], failure: [850, 310] },
  edges: [
    { from: "read", to: "test", when: "always" },
    { from: "test", to: "branch", when: "always" },
    { from: "branch", to: "success", when: "pass" },
    { from: "branch", to: "failure", when: "fail" },
  ],
  bindings: [
    { from: "read", out: "text", to: "test", in: "text" },
    { from: "$input", out: "expected", to: "test", in: "contains" },
    { from: "test", out: "passed", to: "branch", in: "value" },
    { from: "test", out: "summary", to: "success", in: "text" },
    { from: "test", out: "summary", to: "failure", in: "text" },
  ],
}
