import { describe, it, expect } from "vitest";
import { activeInstancesLabel, terminalStates, referencedNames } from "../../src/runtime/definition-executability.js";
import type { WorkflowDefinition } from "../../src/types/definition.js";

const definition: WorkflowDefinition = {
  name: "wf",
  initialState: "a",
  states: {
    a: { events: { Go: { targetState: "b", guard: { name: "g1" }, commands: [{ name: "c1" }, { name: "c2" }] } } },
    b: { onEnter: { targetState: "c", commands: [{ name: "c3" }, { name: "c1" }] } },
    c: {},
    d: { events: {} },
  },
};

describe("terminalStates", () => {
  it("returns every state with no events, whether or not it has an onEnter", () => {
    // onEnter runs only on entry, within the transition, so an instance resting in an
    // event-less state never executes this version again.
    expect(terminalStates(definition)).toEqual(["b", "c", "d"]);
  });
});

describe("referencedNames", () => {
  it("collects each command and guard once, in definition order", () => {
    expect(referencedNames(definition)).toEqual({ commands: ["c1", "c2", "c3"], guards: ["g1"] });
  });
});

describe("on malformed stored definitions", () => {
  const malformed = (json: unknown) => json as WorkflowDefinition;

  it("terminalStates returns no states when states is missing or not an object", () => {
    expect(terminalStates(malformed({ name: "wf", initialState: "a" }))).toEqual([]);
    expect(terminalStates(malformed({ name: "wf", initialState: "a", states: null }))).toEqual([]);
    expect(terminalStates(malformed({ name: "wf", initialState: "a", states: [{}] }))).toEqual([]);
  });

  it("terminalStates never treats a malformed state as terminal", () => {
    const json = malformed({ name: "wf", initialState: "a", states: { a: null, b: 5, c: {}, d: { events: null } } });
    expect(terminalStates(json)).toEqual(["c", "d"]);
  });

  it("referencedNames skips malformed states, events, command lists and references", () => {
    const json = malformed({
      name: "wf",
      initialState: "a",
      states: {
        a: null,
        b: {
          events: { x: null, y: { commands: { name: "c0" }, guard: null }, z: { commands: [null, { name: "c1" }] } },
        },
        c: { events: 5, onEnter: { commands: "c2" } },
        d: { onEnter: null, events: { w: { guard: { name: "g1" }, commands: [{ name: 7 }] } } },
      },
    });
    expect(referencedNames(json)).toEqual({ commands: ["c1"], guards: ["g1"] });
    expect(referencedNames(malformed({ name: "wf", initialState: "a" }))).toEqual({ commands: [], guards: [] });
  });
});

describe("activeInstancesLabel", () => {
  it("pluralizes the instance count", () => {
    expect(activeInstancesLabel(1)).toBe("1 active instance");
    expect(activeInstancesLabel(0)).toBe("0 active instances");
    expect(activeInstancesLabel(12)).toBe("12 active instances");
  });
});
