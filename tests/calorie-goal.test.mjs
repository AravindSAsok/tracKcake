import test from "node:test";
import assert from "node:assert/strict";
import { isCalorieGoalMet } from "../src/lib/calorie-goal.js";

test("treats the calorie goal as a maximum inclusive limit", () => {
  assert.equal(isCalorieGoalMet(2800, 3000), true);
  assert.equal(isCalorieGoalMet(3000, 3000), true);
  assert.equal(isCalorieGoalMet(3001, 3000), false);
  assert.equal(isCalorieGoalMet(3400, 3000), false);
});

test("does not count empty or invalid values as a completed goal", () => {
  assert.equal(isCalorieGoalMet(0, 3000), false);
  assert.equal(isCalorieGoalMet(-10, 3000), false);
  assert.equal(isCalorieGoalMet(100, 0), false);
  assert.equal(isCalorieGoalMet(Number.NaN, 3000), false);
  assert.equal(isCalorieGoalMet(100, Number.NaN), false);
});

test("supports different effective-dated calorie limits", () => {
  assert.equal(isCalorieGoalMet(2500, 2500), true);
  assert.equal(isCalorieGoalMet(2501, 2500), false);
  assert.equal(isCalorieGoalMet(3000, 3200), true);
});
