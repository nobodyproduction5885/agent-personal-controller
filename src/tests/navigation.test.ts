import type { AutomationElementSnapshot, Rect } from "../shared/types";
import { elementAtLocalPoint, navigableElements, nextElement, spatialElement, toLocalRect } from "../core/navigation";
import { assert, test } from "./testHarness";

function element(id: string, x: number, y: number, actionable = true): AutomationElementSnapshot {
  return {
    id, name: id, automationId: id, className: "Test", controlType: "Button", controlTypeId: 1,
    bounds: { x, y, width: 80, height: 30 }, depth: 1, enabled: true, offscreen: false,
    keyboardFocusable: true, hasKeyboardFocus: false, isPassword: false,
    patterns: actionable ? ["Invoke"] : [], actionable,
  };
}

const bounds: Rect = { x: 100, y: 200, width: 500, height: 400 };
const elements = [
  element("root", 100, 200, false),
  element("a", 120, 240),
  element("b", 240, 240),
  element("c", 120, 340),
  element("password", 240, 340),
];
elements[4]!.isPassword = true;

test("navigation filters non-actionable and password elements", () => {
  assert.deepEqual(navigableElements(elements).map((item) => item.id), ["a", "b", "c"]);
});

test("navigation cycles next and previous", () => {
  assert.equal(nextElement(elements, "a", 1)?.id, "b");
  assert.equal(nextElement(elements, "a", -1)?.id, "c");
});

test("spatial navigation chooses the closest control in direction", () => {
  assert.equal(spatialElement(elements, "a", "right")?.id, "b");
  assert.equal(spatialElement(elements, "a", "down")?.id, "c");
});

test("coordinate mapping uses target-local points", () => {
  assert.equal(elementAtLocalPoint(elements, bounds, { x: 30, y: 50 })?.id, "a");
  assert.deepEqual(toLocalRect(elements[1]!.bounds, bounds), { x: 20, y: 40, width: 80, height: 30 });
});
