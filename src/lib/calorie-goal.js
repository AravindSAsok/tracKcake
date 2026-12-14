/** A calorie goal is a maximum daily limit, not a target band. */
export function isCalorieGoalMet(totalCalories, calorieLimit) {
  return Number.isFinite(totalCalories)
    && Number.isFinite(calorieLimit)
    && totalCalories > 0
    && calorieLimit > 0
    && totalCalories <= calorieLimit;
}
