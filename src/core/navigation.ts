import type { AutomationElementSnapshot, NavigationDirection, Point, Rect } from "../shared/types";
import { containsPoint, isElementVisible, rectArea, rectCenter } from "../shared/utils";

export function navigableElements(elements: AutomationElementSnapshot[]): AutomationElementSnapshot[] {
  return elements
    .filter((element) => element.actionable && element.enabled && isElementVisible(element) && !element.isPassword)
    .sort((left, right) => {
      const rowDifference = left.bounds.y - right.bounds.y;
      if (Math.abs(rowDifference) > 8) {
        return rowDifference;
      }
      const columnDifference = left.bounds.x - right.bounds.x;
      if (columnDifference !== 0) {
        return columnDifference;
      }
      return left.depth - right.depth;
    });
}

export function nextElement(
  elements: AutomationElementSnapshot[],
  selectedElementId: string | undefined,
  offset: 1 | -1,
): AutomationElementSnapshot | undefined {
  const candidates = navigableElements(elements);
  if (candidates.length === 0) {
    return undefined;
  }
  const currentIndex = selectedElementId ? candidates.findIndex((element) => element.id === selectedElementId) : -1;
  if (currentIndex < 0) {
    return offset === 1 ? candidates[0] : candidates[candidates.length - 1];
  }
  const nextIndex = (currentIndex + offset + candidates.length) % candidates.length;
  return candidates[nextIndex];
}

export function edgeElement(
  elements: AutomationElementSnapshot[],
  edge: "first" | "last",
): AutomationElementSnapshot | undefined {
  const candidates = navigableElements(elements);
  return edge === "first" ? candidates[0] : candidates[candidates.length - 1];
}

function directionEligible(origin: Point, candidate: Point, direction: NavigationDirection): boolean {
  switch (direction) {
    case "up":
      return candidate.y < origin.y - 1;
    case "down":
      return candidate.y > origin.y + 1;
    case "left":
      return candidate.x < origin.x - 1;
    case "right":
      return candidate.x > origin.x + 1;
  }
}

function spatialScore(origin: Point, candidate: Point, direction: NavigationDirection): number {
  const dx = candidate.x - origin.x;
  const dy = candidate.y - origin.y;
  const primary = direction === "left" || direction === "right" ? Math.abs(dx) : Math.abs(dy);
  const secondary = direction === "left" || direction === "right" ? Math.abs(dy) : Math.abs(dx);
  return primary + secondary * 2.5;
}

export function spatialElement(
  elements: AutomationElementSnapshot[],
  selectedElementId: string | undefined,
  direction: NavigationDirection,
): AutomationElementSnapshot | undefined {
  const candidates = navigableElements(elements);
  if (candidates.length === 0) {
    return undefined;
  }
  const current = candidates.find((element) => element.id === selectedElementId) ?? candidates[0];
  if (!current) {
    return undefined;
  }
  const origin = rectCenter(current.bounds);
  return candidates
    .filter((candidate) => candidate.id !== current.id)
    .map((candidate) => ({ candidate, center: rectCenter(candidate.bounds) }))
    .filter(({ center }) => directionEligible(origin, center, direction))
    .sort((left, right) => spatialScore(origin, left.center, direction) - spatialScore(origin, right.center, direction))[0]
    ?.candidate;
}

export function elementAtLocalPoint(
  elements: AutomationElementSnapshot[],
  targetBounds: Rect,
  localPoint: Point,
): AutomationElementSnapshot | undefined {
  const screenPoint = { x: targetBounds.x + localPoint.x, y: targetBounds.y + localPoint.y };
  return elements
    .filter((element) => element.enabled && isElementVisible(element) && containsPoint(element.bounds, screenPoint))
    .sort((left, right) => {
      if (left.actionable !== right.actionable) {
        return left.actionable ? -1 : 1;
      }
      const areaDifference = rectArea(left.bounds) - rectArea(right.bounds);
      if (areaDifference !== 0) {
        return areaDifference;
      }
      return right.depth - left.depth;
    })[0];
}

export function toLocalRect(rect: Rect, targetBounds: Rect): Rect {
  return {
    x: rect.x - targetBounds.x,
    y: rect.y - targetBounds.y,
    width: rect.width,
    height: rect.height,
  };
}
