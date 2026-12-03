import assert from "node:assert/strict";
import test from "node:test";
import { layoutRadarApplications, radarPosition } from "./radarLayout.js";

const plotDiameter = 440;
const minimumSpacing = 50;

function createCollidingApplications(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: Array.from({ length: 6 }, (_, bit) => (index >> bit) & 1 ? "BB" : "Aa").join(""),
    role: `Role ${index}`,
    company: "Test Company",
    status: "applied",
    created_at: "2025-01-01",
  }));
}

function pointInPixels(position, diameter = plotDiameter) {
  return {
    x: Number.parseFloat(position.left) * diameter / 100,
    y: Number.parseFloat(position.top) * diameter / 100,
  };
}

function assertLayoutGeometry(layout, diameter) {
  const points = layout.map(({ point }) => pointInPixels(point, diameter));
  const center = diameter / 2;
  const maximumRadius = center - 28;
  for (let left = 0; left < points.length; left += 1) {
    assert.ok(Math.hypot(points[left].x - center, points[left].y - center) <= maximumRadius + 1e-8);
    for (let right = left + 1; right < points.length; right += 1) {
      assert.ok(Math.hypot(points[left].x - points[right].x, points[left].y - points[right].y) >= minimumSpacing - 1e-8);
    }
  }
}

test("separates colliding radar coordinates with deterministic clickable spacing", () => {
  const applications = createCollidingApplications(8);
  assert.deepEqual(radarPosition(applications[0]), radarPosition(applications[1]));

  const layout = layoutRadarApplications(applications, plotDiameter);
  assert.deepEqual(layout, layoutRadarApplications(applications, plotDiameter));
  assert.equal(layout.length, applications.length);
  assert.ok(layout.every((placement) => placement.type === "application"));
  assertLayoutGeometry(layout, plotDiameter);

  const compactLayout = layoutRadarApplications(applications, 240);
  assert.ok(compactLayout.some((placement) => placement.type === "cluster"));
  assertLayoutGeometry(compactLayout, 240);
});

test("clusters dense contacts without dropping any selectable applications", () => {
  const applications = createCollidingApplications(32);
  const layout = layoutRadarApplications(applications, plotDiameter);
  const representedIds = layout.flatMap((placement) => placement.type === "cluster"
    ? placement.applications.map(({ id }) => id)
    : [placement.application.id]);

  assert.ok(layout.some((placement) => placement.type === "cluster"));
  assert.deepEqual(new Set(representedIds), new Set(applications.map(({ id }) => id)));
  assertLayoutGeometry(layout, plotDiameter);
});
