import { aggregateIngredientEstimates, parseExplicitQuantity } from "../lib/nutrition-engine.js";
import { parseTrackCakeFoodLog } from "../lib/food-log-import.js";
import { isCalorieGoalMet } from "../lib/calorie-goal.js";
import {
  addEntry,
  DEFAULT_CALORIE_GOAL,
  deleteEntry,
  getStorageMode,
  loadTrackerData,
  saveGoal as persistGoal,
  updateEntry,
  type FoodEntry,
  type GoalChange,
  type HistoryPage,
  type MealType,
  fetchHistoryPage,
  deleteNutritionRecipe,
  listNutritionRecipes,
  saveNutritionRecipe,
  type NutritionRecipeRecord
} from "../lib/store";

type DraftItem = {
  name: string;
  amount: string;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g?: number | null;
  sugar_g?: number | null;
  saturated_fat_g?: number | null;
  sodium_mg?: number | null;
  nutrition_source?: string;
  nutrition_basis?: string;
  nutrition_source_url?: string;
  nutrition_status?: string;
  nutrition_conflict?: string;
  nutrition_secondary_values?: { source: string; calories: number; protein_g: number; carbs_g: number; fat_g: number; basis?: string; url?: string };
  nutrition_uncertainty?: Record<string, string>;
};

type WebResearchFacts = { values: Record<string, number>; basis: { amount: number; unit: "g" | "ml"; label: string }; sourceTitle?: string; sourceUrl?: string; extractionMethod?: string };
type WebResearchSource = { title: string; url: string; content: string; facts?: WebResearchFacts | null };
type WebResearchResponse = { food?: string; normalized_food?: string; constraints?: string[]; search?: { queries?: string[]; results_found?: number; successful_searches?: number; accepted_sources?: number }; sources?: WebResearchSource[]; error?: string };

type EstimateResponse = { items?: DraftItem[]; error?: string };
type RecipeIngredientResult = {
  name: string; amount: number; unit: "g" | "ml";
  values: { calories_kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g?: number | null; sugar_g?: number | null; saturated_fat_g?: number | null; sodium_mg?: number | null };
  source: string; sourceUrl: string; originalLine: string;
};
type RecipeEstimateResponse = EstimateResponse & { provider?: string; model?: string };

const byId = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing app element: #${id}`);
  return element as T;
};

const entriesList = byId<HTMLDivElement>("history-list");
const emptyState = byId<HTMLDivElement>("history-empty");
const toastElement = byId<HTMLDivElement>("toast");
const quickForm = byId<HTMLFormElement>("quick-add-form");
const quickDescription = byId<HTMLTextAreaElement>("food-description");
const quickMeal = byId<HTMLSelectElement>("quick-meal");
const quickDate = byId<HTMLInputElement>("quick-date");
const quickTime = byId<HTMLInputElement>("quick-time");
const photoInput = byId<HTMLInputElement>("food-photo-input");
const entryDialog = byId<HTMLDialogElement>("entry-dialog");
const entryForm = byId<HTMLFormElement>("entry-form");
const reviewDialog = byId<HTMLDialogElement>("review-dialog");
const reviewForm = byId<HTMLFormElement>("review-form");
const recipeBuilderDialog = byId<HTMLDialogElement>("recipe-builder-dialog");
const recipeBuilderForm = byId<HTMLFormElement>("recipe-builder-form");
let recipeIngredientResults: RecipeIngredientResult[] = [];
let recipeDraft: DraftItem | null = null;
let recipeCalculation: { total: Record<string, number>; perServing: Record<string, number>; servings: number } | null = null;
let recipePendingSave = false;
let editingRecipeId: string | null = null;
let savedRecipeRecords: NutritionRecipeRecord[] = [];
const webResearchDialog = byId<HTMLDialogElement>("web-research-dialog");
let liveResearchSources: WebResearchSource[] = [];
let liveResearchFood = "";
const goalDialog = byId<HTMLDialogElement>("goal-dialog");
const goalForm = byId<HTMLFormElement>("goal-form");
const foodActionDialog = byId<HTMLDialogElement>("food-action-dialog");
let selectedFoodActionId: string | null = null;

let entries: FoodEntry[] = [];
let calorieGoal = DEFAULT_CALORIE_GOAL;
let goalHistory: GoalChange[] = [];
let editingId: string | null = null;
let toastTimer: number | undefined;
let historyEntries: FoodEntry[] = [];
let historyPage = 1;
let historyRequest = 0;
let quickTimeManuallySet = false;
const HISTORY_PAGE_SIZE = 5;

const mealLabels: Record<MealType, string> = {
  breakfast: "Breakfast",
  lunch: "Lunch",
  dinner: "Dinner",
  snack: "Snack"
};

const mealIcons: Record<MealType, string> = {
  breakfast: "☀",
  lunch: "◉",
  dinner: "☾",
  snack: "✳"
};

function numberFormat(value: number): string {
  return Math.round(value).toLocaleString("en-IN");
}

function decimalFormat(value: number): string {
  return Number(value.toFixed(1)).toLocaleString("en-IN");
}

function optionalNutrientSummary(values: { fiber_g?: number | null; sugar_g?: number | null; saturated_fat_g?: number | null; sodium_mg?: number | null }): string {
  return [
    ["Fiber", values.fiber_g, "g"],
    ["Sugar", values.sugar_g, "g"],
    ["Saturated fat", values.saturated_fat_g, "g"],
    ["Sodium", values.sodium_mg, "mg"]
  ].filter((entry) => typeof entry[1] === "number")
    .map(([label, value, unit]) => label + " " + decimalFormat(value as number) + " " + unit)
    .join(" · ");
}

function dateTimeLocalValue(date = new Date()): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function mealForTime(value: string | Date): MealType {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "snack";
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return "breakfast";
  if (hour >= 12 && hour < 17) return "lunch";
  if (hour >= 17 && hour < 22) return "dinner";
  return "snack";
}

function currentMeal(): MealType {
  return mealForTime(new Date());
}

function resolveMeal(selection: string, eatenAt: string): MealType {
  return selection === "auto" ? mealForTime(eatenAt) : selection as MealType;
}

function prepareReviewOptions(): void {
  byId<HTMLSelectElement>("review-meal").value = quickMeal.value;
  byId<HTMLInputElement>("review-time").value = quickTime.value || dateTimeLocalValue();
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character] ?? character);
}

function showToast(message: string, kind: "success" | "error" = "success"): void {
  toastElement.textContent = message;
  toastElement.className = `toast visible ${kind === "error" ? "toast-error" : ""}`;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastElement.className = "toast";
  }, 3600);
}

function openDialog(dialog: HTMLDialogElement): void {
  if (!dialog.open) dialog.showModal();
}

function closeDialog(dialogId: string): void {
  const dialog = document.getElementById(dialogId);
  if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
}


function goalForDate(date: Date): number {
  const dayEnd = new Date(date);
  dayEnd.setHours(23, 59, 59, 999);
  let goal = DEFAULT_CALORIE_GOAL;
  for (const change of goalHistory) {
    if (new Date(change.effective_from).getTime() <= dayEnd.getTime()) goal = change.goal;
    else break;
  }
  return goal;
}

function caloriesForDate(key: string): number {
  return entries.reduce((sum, entry) =>
    localDateKey(entry.eaten_at) === key && new Date(entry.eaten_at).getTime() <= Date.now()
      ? sum + entry.calories : sum, 0);
}

function goalDayStatus(date: Date): "met" | "missed" | "no-log" | "today" {
  const key = localDateKey(date);
  const total = caloriesForDate(key);
  const goal = goalForDate(date);
  const today = key === localDateKey(new Date());
  if (total <= 0) return today ? "today" : "no-log";
  if (isCalorieGoalMet(total, goal)) return today ? "today" : "met";
  return "missed";
}

function calculateGoalStreak(): { current: number; best: number; met: number; missed: number; logged: number } {
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  let current = 0;
  let best = 0;
  let run = 0;
  let met = 0;
  let missed = 0;
  let logged = 0;
  const todayStatus = goalDayStatus(today);
  const startOffset = todayStatus === "today" ? 1 : 0;
  for (let offset = 364; offset >= 0; offset--) {
    const date = new Date(today);
    date.setDate(date.getDate() - offset);
    const status = goalDayStatus(date);
    if (status === "met") { met++; logged++; run++; best = Math.max(best, run); }
    else {
      if (status === "missed") { missed++; logged++; }
      run = 0;
    }
  }
  for (let offset = startOffset; offset < 365; offset++) {
    const date = new Date(today);
    date.setDate(date.getDate() - offset);
    if (goalDayStatus(date) !== "met") break;
    current++;
  }
  return { current, best, met, missed, logged };
}

function renderGoalInsights(): void {
  const stats = calculateGoalStreak();
  const streak = byId<HTMLElement>("calorie-streak");
  streak.textContent = `Streak - ${stats.current}`;
  streak.setAttribute("aria-label", `Current goal streak: ${stats.current} days`);

  const calendar = byId<HTMLElement>("food-streak-calendar");
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const days = Array.from({ length: 30 }, (_, index) => {
    const date = new Date(today);
    date.setDate(date.getDate() - (29 - index));
    const status = goalDayStatus(date);
    const label = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(date);
    const goal = goalForDate(date);
    const total = caloriesForDate(localDateKey(date));
    const statusLabel = status === "met" ? "Goal met" : status === "missed" ? "Streak broken" : status === "today" ? "In progress" : "No food logged";
    return `<span class="food-streak-day is-${status}" title="${label}: ${statusLabel} · ${numberFormat(total)} / ${numberFormat(goal)} kcal" aria-label="${label}: ${statusLabel}"></span>`;
  }).join("");
  calendar.innerHTML = days;

  const recent = Array.from({ length: 30 }, (_, index) => {
    const date = new Date(today); date.setDate(date.getDate() - index);
    return { date, status: goalDayStatus(date), total: caloriesForDate(localDateKey(date)), goal: goalForDate(date) };
  });
  const completed = recent.filter((day) => day.status === "met").length;
  const broken = recent.filter((day) => day.status === "missed").length;
  const logged = completed + broken;
  const adherence = logged ? Math.round(completed / logged * 100) : 0;
  const average = logged ? recent.filter((day) => day.status === "met" || day.status === "missed").reduce((sum, day) => sum + day.total, 0) / logged : 0;
  byId<HTMLElement>("food-chart-details").innerHTML = `
    <div class="food-chart-stat"><span>Current streak</span><strong>${stats.current} days</strong></div>
    <div class="food-chart-stat"><span>Best streak · 365d</span><strong>${stats.best} days</strong></div>
    <div class="food-chart-stat"><span>Goals met · 30d</span><strong>${completed} days</strong></div>
    <div class="food-chart-stat"><span>Streak breaks · 30d</span><strong>${broken} days</strong></div>
    <div class="food-chart-stat"><span>Goal consistency · 30d</span><strong>${adherence}%</strong></div>
    <div class="food-chart-stat"><span>Average logged calories · 30d</span><strong>${numberFormat(average)} kcal</strong></div>`;
  byId<HTMLElement>("food-streak-caption").textContent = "Last 30 days · green = goal met · rose = goal missed · grey = no food logged · today remains in progress until midnight.";
}


function dayTotalsByDate(): Map<string, { calories: number; protein: number; carbs: number; fat: number; foods: number }> {
  const totals = new Map<string, { calories: number; protein: number; carbs: number; fat: number; foods: number }>();
  for (const entry of entries) {
    const timestamp = new Date(entry.eaten_at).getTime();
    if (!Number.isFinite(timestamp) || timestamp > Date.now()) continue;
    const key = localDateKey(entry.eaten_at);
    const day = totals.get(key) ?? { calories: 0, protein: 0, carbs: 0, fat: 0, foods: 0 };
    day.calories += Number(entry.calories) || 0;
    day.protein += Number(entry.protein_g) || 0;
    day.carbs += Number(entry.carbs_g) || 0;
    day.fat += Number(entry.fat_g) || 0;
    day.foods++;
    totals.set(key, day);
  }
  return totals;
}

function renderMonthlyGoalCalendar(): void {
  const picker = byId<HTMLInputElement>("goal-month-picker");
  const today = new Date();
  const currentMonth = today.getFullYear() + "-" + String(today.getMonth() + 1).padStart(2, "0");
  if (!picker.value) picker.value = currentMonth;
  const [year, month] = picker.value.split("-").map(Number);
  if (!year || !month || month < 1 || month > 12) return;
  const first = new Date(year, month - 1, 1);
  const daysInMonth = new Date(year, month, 0).getDate();
  const todayKey = localDateKey(today);
  const isFutureMonth = first.getTime() > new Date(today.getFullYear(), today.getMonth(), 1).getTime();
  const calendar = byId<HTMLElement>("monthly-goal-calendar");
  const cells: string[] = [];
  for (let blank = 0; blank < first.getDay(); blank++) cells.push('<span class="monthly-goal-empty" aria-hidden="true"></span>');
  let met = 0, missed = 0, noLog = 0, assessed = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(year, month - 1, day, 12);
    const key = localDateKey(date);
    const future = key > todayKey;
    const status = future ? "future" : goalDayStatus(date);
    const total = caloriesForDate(key);
    const goal = goalForDate(date);
    if (!future) {
      if (status === "met") { met++; assessed++; }
      else if (status === "missed") { missed++; assessed++; }
      else if (status === "no-log") noLog++;
    }
    const label = status === "met" ? "Goal achieved" : status === "missed" ? "Goal missed" : status === "today" ? "Today in progress" : status === "future" ? "Future day" : "No food logged";
    cells.push(`<span class="monthly-goal-day is-${status}" title="${key}: ${label}${future ? "" : " · " + numberFormat(total) + " / " + numberFormat(goal) + " kcal"}"><strong>${day}</strong>${status === "met" ? '<small>✓</small>' : status === "missed" ? '<small>×</small>' : status === "today" ? '<small>•</small>' : ""}</span>`);
  }
  calendar.innerHTML = cells.join("");
  const monthName = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric" }).format(first);
  const rate = assessed ? Math.round(met / assessed * 100) : 0;
  byId<HTMLElement>("monthly-calendar-summary").innerHTML = `
    <div><strong>${met}</strong><span>Goals met</span></div>
    <div><strong>${missed}</strong><span>Missed</span></div>
    <div><strong>${noLog}</strong><span>No log</span></div>
    <div><strong>${assessed ? rate + "%" : "—"}</strong><span>Consistency</span></div>`;
  byId<HTMLElement>("monthly-progress-title").textContent = monthName + " goal calendar";
  byId<HTMLButtonElement>("goal-month-next").disabled = picker.value >= currentMonth;
  void isFutureMonth;
}

function renderPersonalRecords(): void {
  const totals = dayTotalsByDate();
  const days = [...totals.entries()].map(([date, values]) => ({ date, ...values }));
  const dateLabel = (key: string) => new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" }).format(new Date(key + "T12:00:00"));
  const bestProtein = [...days].sort((a, b) => b.protein - a.protein)[0];
  const bestFoodDay = [...days].sort((a, b) => b.foods - a.foods)[0];
  const bestBalancedDay = [...days].filter((day) => day.calories > 0).sort((a, b) => {
    const score = (day: typeof a) => Math.abs(day.calories - goalForDate(new Date(day.date + "T12:00:00"))) / Math.max(1, goalForDate(new Date(day.date + "T12:00:00")));
    return score(a) - score(b);
  })[0];

  const monthMap = new Map<string, { met: number; assessed: number }>();
  for (const day of days) {
    const date = new Date(day.date + "T12:00:00");
    const monthKey = day.date.slice(0, 7);
    const status = goalDayStatus(date);
    if (status !== "met" && status !== "missed") continue;
    const record = monthMap.get(monthKey) ?? { met: 0, assessed: 0 };
    record.assessed++;
    if (status === "met") record.met++;
    monthMap.set(monthKey, record);
  }
  const bestMonth = [...monthMap.entries()]
    .filter(([, value]) => value.assessed >= 5)
    .sort((a, b) => b[1].met / b[1].assessed - a[1].met / a[1].assessed || b[1].met - a[1].met)[0];
  const monthLabel = bestMonth ? new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric" }).format(new Date(bestMonth[0] + "-01T12:00:00")) : "Not enough data";
  const records = [
    { label: "Best protein day", value: bestProtein ? decimalFormat(bestProtein.protein) + " g" : "—", detail: bestProtein ? dateLabel(bestProtein.date) : "Log meals to set a record", icon: "✦" },
    { label: "Most consistent month", value: bestMonth ? Math.round(bestMonth[1].met / bestMonth[1].assessed * 100) + "%" : "—", detail: bestMonth ? monthLabel + " · " + bestMonth[1].met + "/" + bestMonth[1].assessed + " days" : "Needs 5+ assessed days", icon: "◎" },
    { label: "Most foods in a day", value: bestFoodDay ? String(bestFoodDay.foods) : "—", detail: bestFoodDay ? dateLabel(bestFoodDay.date) : "No logged days yet", icon: "＋" },
    { label: "Closest calorie-goal day", value: bestBalancedDay ? numberFormat(bestBalancedDay.calories) + " kcal" : "—", detail: bestBalancedDay ? dateLabel(bestBalancedDay.date) + " · " + numberFormat(goalForDate(new Date(bestBalancedDay.date + "T12:00:00"))) + " kcal goal" : "No calorie data yet", icon: "♡" }
  ];
  byId<HTMLElement>("personal-records-grid").innerHTML = records.map((record) => `
    <article class="personal-record-card"><span class="personal-record-icon" aria-hidden="true">${record.icon}</span><div><span class="personal-record-label">${record.label}</span><strong>${record.value}</strong><small>${record.detail}</small></div></article>`).join("");
}

function todayEntries(): FoodEntry[] {
  const today = localDateKey(new Date());
  const now = Date.now();
  return entries
    .filter((entry) => {
      const timestamp = new Date(entry.eaten_at).getTime();
      return Number.isFinite(timestamp) && timestamp <= now && localDateKey(entry.eaten_at) === today;
    })
    .sort((a, b) => new Date(b.eaten_at).getTime() - new Date(a.eaten_at).getTime());
}

function render(): void {
  const recent = todayEntries();
  const totalCalories = recent.reduce((sum, entry) => sum + entry.calories, 0);
  const protein = recent.reduce((sum, entry) => sum + entry.protein_g, 0);
  const carbs = recent.reduce((sum, entry) => sum + entry.carbs_g, 0);
  const fat = recent.reduce((sum, entry) => sum + entry.fat_g, 0);
  const progress = calorieGoal > 0 ? Math.min(1, totalCalories / calorieGoal) : 0;

  byId<HTMLElement>("current-date").textContent = new Intl.DateTimeFormat("en-IN", {
    weekday: "long",
    day: "numeric",
    month: "long"
  }).format(new Date());

  byId<HTMLElement>("calories-total").textContent = numberFormat(totalCalories);
  byId<HTMLElement>("remaining-value").textContent = numberFormat(Math.max(0, calorieGoal - totalCalories));
  byId<HTMLElement>("goal-label").textContent = `${numberFormat(calorieGoal)} kcal goal`;
  const overGoal = totalCalories > calorieGoal;
  byId<HTMLElement>("remaining-value").textContent = numberFormat(overGoal ? totalCalories - calorieGoal : calorieGoal - totalCalories);
  byId<HTMLElement>("remaining-unit").textContent = overGoal ? "kcal over" : "kcal left";
  byId<HTMLElement>("progress-caption").textContent = overGoal
    ? `${numberFormat(totalCalories - calorieGoal)} kcal above your daily goal`
    : totalCalories === 0
      ? "Start logging to see your progress."
      : `${Math.round(progress * 100)}% of today's goal used`;
  const guidance = totalCalories === 0
    ? "Log your first meal to start tracking today."
    : overGoal
      ? "You're over today's target. That's okay — one day doesn't define your progress."
      : totalCalories >= calorieGoal * 0.9
        ? "You're close to your daily target. Keep listening to your hunger and energy."
        : `You're on track. ${numberFormat(calorieGoal - totalCalories)} kcal remain for today.`;
  byId<HTMLElement>("daily-guidance").textContent = guidance;

  byId<HTMLElement>("calorie-ring").style.setProperty("--progress", `${progress * 360}deg`);
  byId<HTMLElement>("progress-fill").style.width = `${progress * 100}%`;
  byId<HTMLElement>("side-goal").textContent = numberFormat(calorieGoal);
  byId<HTMLElement>("side-consumed").textContent = `${numberFormat(totalCalories)} kcal`;
  byId<HTMLElement>("side-target").textContent = `${numberFormat(calorieGoal)} kcal`;
  byId<HTMLElement>("protein-total").textContent = `${decimalFormat(protein)} g`;
  byId<HTMLElement>("carbs-total").textContent = `${decimalFormat(carbs)} g`;
  byId<HTMLElement>("fat-total").textContent = `${decimalFormat(fat)} g`;

  const mealTotals: Record<MealType, number> = { breakfast: 0, lunch: 0, dinner: 0, snack: 0 };
  for (const entry of recent) mealTotals[entry.meal_type] += entry.calories;
  for (const meal of Object.keys(mealTotals) as MealType[]) {
    byId<HTMLElement>(`meal-${meal}`).textContent = `${numberFormat(mealTotals[meal])} kcal`;
  }

  const weekDays = Array.from({ length: 7 }, (_, index) => {
    const day = new Date();
    day.setHours(12, 0, 0, 0);
    day.setDate(day.getDate() - (6 - index));
    const key = localDateKey(day);
    const dayTotal = entries.reduce((sum, entry) =>
      localDateKey(entry.eaten_at) === key && new Date(entry.eaten_at).getTime() <= Date.now()
        ? sum + entry.calories : sum, 0);
    const isToday = key === localDateKey(new Date());
    const dailyGoal = goalForDate(day);
    const onTrack = !isToday && isCalorieGoalMet(dayTotal, dailyGoal);
    const inProgress = isToday && dayTotal > 0 && dayTotal <= dailyGoal;
    return { day, dayTotal, dailyGoal, onTrack, inProgress, isToday };
  });
  const onTrackDays = weekDays.filter((day) => day.onTrack).length;
  const completedDays = weekDays.filter((day) => !day.isToday && day.dayTotal > 0).length;
  const todayInProgress = weekDays.some((day) => day.inProgress);
  byId<HTMLElement>("week-summary").textContent = `${onTrackDays} of ${completedDays} logged days within goal${todayInProgress ? " · today in progress" : ""}`;
  byId<HTMLElement>("week-days").innerHTML = weekDays.map(({ day, dayTotal, dailyGoal, onTrack, inProgress }) => {
    const height = dayTotal > 0 ? Math.max(8, Math.min(100, dayTotal / Math.max(1, dailyGoal) * 100)) : 4;
    const label = new Intl.DateTimeFormat("en-IN", { weekday: "short" }).format(day);
    const statusLabel = onTrack ? " · within goal" : inProgress ? " · in progress" : dayTotal > dailyGoal ? " · over limit" : "";
    const title = `${label}: ${numberFormat(dayTotal)} / ${numberFormat(dailyGoal)} kcal${statusLabel}`;
    return `<div class="week-day" title="${title}"><span class="week-bar${onTrack ? " is-on-track" : ""}" style="height:${height}%"></span><span>${label.slice(0, 1)}</span></div>`;
  }).join("");

  const dayTimeline = byId<HTMLDivElement>("day-timeline-list");
  const dayTotal = byId<HTMLElement>("day-timeline-total");
  dayTotal.textContent = `${numberFormat(totalCalories)} kcal · ${recent.length} ${recent.length === 1 ? "food" : "foods"}`;
  dayTimeline.innerHTML = recent.length
    ? recent.map((entry) => {
        const time = new Intl.DateTimeFormat("en-IN", {
          hour: "numeric",
          minute: "2-digit",
          hour12: true
        }).format(new Date(entry.eaten_at));
        const meal = mealLabels[entry.meal_type] ?? "Snack";
        const icon = mealIcons[entry.meal_type] ?? "✳";
        return `
          <article class="day-timeline-item" data-entry-id="${escapeHtml(entry.id)}" tabindex="0" role="button" aria-label="Food options for ${escapeHtml(entry.name)}">
            <time class="day-timeline-time" datetime="${escapeHtml(entry.eaten_at)}">${time}</time>
            <span class="day-timeline-icon" aria-hidden="true">${icon}</span>
            <div class="day-timeline-food">
              <strong>${escapeHtml(entry.name)}</strong>
              <span>${escapeHtml(entry.amount)} · ${meal}</span>
            </div>
            <strong class="day-timeline-calories">${numberFormat(entry.calories)} <small>kcal</small></strong>
          </article>
        `;
      }).join("")
    : '<p class="day-timeline-empty">Nothing logged yet today. Add your first food and it will appear here.</p>';

  const macroCalories = [protein * 4, carbs * 4, fat * 9];
  const macroScale = Math.max(1, ...macroCalories);
  byId<HTMLElement>("protein-bar").style.width = `${(protein * 4 / macroScale) * 100}%`;
  byId<HTMLElement>("carbs-bar").style.width = `${(carbs * 4 / macroScale) * 100}%`;
  byId<HTMLElement>("fat-bar").style.width = `${(fat * 9 / macroScale) * 100}%`;

  byId<HTMLElement>("diary-count").textContent = `${recent.length} ${recent.length === 1 ? "entry" : "entries"}`;
  byId<HTMLElement>("range-total").textContent = `${numberFormat(totalCalories)} kcal logged`;
  renderFoodChart();
  renderGoalInsights();
  renderMonthlyGoalCalendar();
  renderPersonalRecords();

  void renderHistory();
  renderStorageStatus();
}

function renderFoodChart(): void {
  const visual = document.getElementById("food-chart-visual");
  if (!visual) return;
  const period = byId<HTMLSelectElement>("food-chart-period").value;
  const metric = byId<HTMLSelectElement>("food-chart-metric").value;
  const chartType = byId<HTMLSelectElement>("food-chart-type").value;
  const dateInput = byId<HTMLInputElement>("food-chart-date");
  if (!dateInput.value) dateInput.value = localDateKey(new Date());
  const anchor = new Date(dateInput.value + "T12:00:00");
  if (Number.isNaN(anchor.getTime())) return;

  const metricConfig: Record<string, { key: "calories" | "protein_g" | "carbs_g" | "fat_g"; label: string; unit: string }> = {
    calories: { key: "calories", label: "Calories", unit: "kcal" },
    protein: { key: "protein_g", label: "Protein", unit: "g" },
    carbs: { key: "carbs_g", label: "Carbs", unit: "g" },
    fat: { key: "fat_g", label: "Fat", unit: "g" }
  };
  const config = metricConfig[metric] ?? metricConfig.calories;
  const buckets: { key: string; label: string; value: number }[] = [];
  let start: Date;
  let end: Date;
  if (period === "day") {
    start = new Date(anchor); start.setHours(0, 0, 0, 0);
    end = new Date(start); end.setDate(end.getDate() + 1);
    for (let hour = 0; hour < 24; hour++) buckets.push({ key: String(hour), label: hour % 3 === 0 ? String(hour).padStart(2, "0") : "", value: 0 });
  } else if (period === "week") {
    start = new Date(anchor); start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); start.setHours(0, 0, 0, 0);
    end = new Date(start); end.setDate(end.getDate() + 7);
    for (let day = 0; day < 7; day++) { const date = new Date(start); date.setDate(date.getDate() + day); buckets.push({ key: localDateKey(date), label: new Intl.DateTimeFormat("en-IN", { weekday: "short" }).format(date), value: 0 }); }
  } else if (period === "month") {
    start = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    end = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1);
    for (let day = 1; day <= new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate(); day++) buckets.push({ key: String(day), label: day === 1 || day % 5 === 0 ? String(day) : "", value: 0 });
  } else {
    start = new Date(anchor.getFullYear(), 0, 1);
    end = new Date(anchor.getFullYear() + 1, 0, 1);
    for (let month = 0; month < 12; month++) buckets.push({ key: String(month), label: new Intl.DateTimeFormat("en-IN", { month: "short" }).format(new Date(anchor.getFullYear(), month, 1)), value: 0 });
  }
  const inRange = entries.filter((entry) => {
    const time = new Date(entry.eaten_at);
    return Number.isFinite(time.getTime()) && time >= start && time < end;
  });
  for (const entry of inRange) {
    const time = new Date(entry.eaten_at);
    let index = -1;
    if (period === "day") index = time.getHours();
    else if (period === "week") index = buckets.findIndex((bucket) => bucket.key === localDateKey(time));
    else if (period === "month") index = time.getDate() - 1;
    else index = time.getMonth();
    if (index >= 0 && buckets[index]) buckets[index].value += Number(entry[config.key]) || 0;
  }
  const total = buckets.reduce((sum, bucket) => sum + bucket.value, 0);
  byId<HTMLElement>("food-chart-total").textContent = decimalFormat(total) + " " + config.unit;
  const width = 620, height = 176, left = 34, right = 10, top = 12, bottom = 28;
  const plotWidth = width - left - right, plotHeight = height - top - bottom;
  const max = Math.max(1, ...buckets.map((bucket) => bucket.value)) * 1.15;
  const step = plotWidth / Math.max(1, buckets.length);
  const points = buckets.map((bucket, index) => {
    let goalStatus: "met" | "missed" | "neutral" = "neutral";
    if (period === "day") {
      const status = goalDayStatus(anchor);
      goalStatus = status === "met" ? "met" : status === "missed" ? "missed" : "neutral";
    } else if (period === "week") {
      const status = goalDayStatus(new Date(bucket.key + "T12:00:00"));
      goalStatus = status === "met" ? "met" : status === "missed" ? "missed" : "neutral";
    } else if (period === "month") {
      const date = new Date(anchor.getFullYear(), anchor.getMonth(), index + 1, 12);
      const status = goalDayStatus(date);
      goalStatus = status === "met" ? "met" : status === "missed" ? "missed" : "neutral";
    } else {
      const daysInMonth = new Date(anchor.getFullYear(), index + 1, 0).getDate();
      let metDays = 0, missedDays = 0;
      for (let day = 1; day <= daysInMonth; day++) {
        const status = goalDayStatus(new Date(anchor.getFullYear(), index, day, 12));
        if (status === "met") metDays++;
        else if (status === "missed") missedDays++;
      }
      goalStatus = metDays > missedDays ? "met" : missedDays > metDays ? "missed" : "neutral";
    }
    return {
      x: left + step * (index + .5),
      y: top + plotHeight - (bucket.value / max) * plotHeight,
      value: bucket.value,
      label: bucket.label,
      goalStatus
    };
  });
  const grid = [0, .5, 1].map((fraction) => {
    const y = top + plotHeight * fraction;
    return '<line x1="' + left + '" y1="' + y + '" x2="' + (width-right) + '" y2="' + y + '" class="food-chart-grid"/>';
  }).join("");
  let marks = "";
  if (chartType === "line") {
    const path = points.map((point, index) => (index ? "L" : "M") + point.x.toFixed(1) + " " + point.y.toFixed(1)).join(" ");
    marks = '<path d="' + path + '" class="food-chart-line"/>' + points.map((point) => '<circle cx="' + point.x + '" cy="' + point.y + '" r="3" class="food-chart-point"><title>' + point.label + ': ' + decimalFormat(point.value) + ' ' + config.unit + '</title></circle>').join("");
  } else {
    const barWidth = Math.max(3, Math.min(24, step * .58));
    marks = points.map((point) => {
      const barHeight = Math.max(0, top + plotHeight - point.y);
      return '<rect x="' + (point.x - barWidth/2) + '" y="' + point.y + '" width="' + barWidth + '" height="' + barHeight + '" rx="3" class="food-chart-bar is-' + point.goalStatus + '"><title>' + point.label + ': ' + decimalFormat(point.value) + ' ' + config.unit + '</title></rect>';
    }).join("");
  }
  const labels = points.map((point) => point.label ? '<text x="' + point.x + '" y="' + (height - 7) + '" text-anchor="middle" class="food-chart-axis-label">' + point.label + '</text>' : "").join("");
  visual.innerHTML = '<svg viewBox="0 0 ' + width + ' ' + height + '" preserveAspectRatio="none" aria-hidden="true">' + grid + marks + labels + '</svg>';
  const periodLabel = period === "day" ? dateInput.value : period === "week" ? "week of " + localDateKey(start) : period === "month" ? new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric" }).format(anchor) : String(anchor.getFullYear());
  const average = buckets.length ? total / buckets.length : 0;
  const peak = buckets.reduce((best, bucket) => bucket.value > best.value ? bucket : best, { key: "", label: "—", value: 0 });
  const activeDays = new Set(inRange.filter((entry) => entry.calories > 0).map((entry) => localDateKey(entry.eaten_at))).size;
  byId<HTMLElement>("food-chart-caption").textContent = config.label + " by " + (period === "day" ? "hour" : period === "year" ? "month" : "day") + " · " + periodLabel + " · " + inRange.length + " food entries · " + activeDays + " logged days · average " + decimalFormat(average) + " " + config.unit + " per bucket · peak " + decimalFormat(peak.value) + " " + config.unit;
}

function renderStorageStatus(): void {
  const status = byId<HTMLDivElement>("storage-status");
  const label = byId<HTMLSpanElement>("storage-label");
  const cloud = getStorageMode() === "cloud";
  document.documentElement.dataset.storage = cloud ? "cloud" : "local";

  status.classList.toggle("is-cloud", cloud);
  label.textContent = cloud ? "Cloud synced" : "On this device";
  status.title = cloud
    ? "Your diary is saved to your private Supabase account."
    : "Your diary is saved in this browser. Add Supabase credentials for cloud sync.";
}

const DAILY_RECAP_DISMISSED_KEY = "trackcake.daily-recap.dismissed.v1";

function showYesterdayRecap(): void {
  const todayKey = localDateKey(new Date());
  try {
    if (localStorage.getItem(DAILY_RECAP_DISMISSED_KEY) === todayKey) return;
  } catch {
    // The recap can still be shown when browser storage is unavailable.
  }

  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(12, 0, 0, 0);
  const yesterdayKey = localDateKey(yesterday);
  const recapEntries = entries.filter((entry) => localDateKey(entry.eaten_at) === yesterdayKey);
  const totals = recapEntries.reduce((sum, entry) => ({
    calories: sum.calories + entry.calories,
    protein: sum.protein + entry.protein_g,
    carbs: sum.carbs + entry.carbs_g,
    fat: sum.fat + entry.fat_g
  }), { calories: 0, protein: 0, carbs: 0, fat: 0 });
  const yesterdayGoal = goalForDate(yesterday);
  const goalMet = recapEntries.length > 0 && isCalorieGoalMet(totals.calories, yesterdayGoal);
  const dialog = byId<HTMLDialogElement>("daily-recap-dialog");
  const dateLabel = new Intl.DateTimeFormat("en-IN", {
    weekday: "long", day: "numeric", month: "long"
  }).format(yesterday);

  dialog.dataset.tone = goalMet ? "success" : "gentle";
  byId<HTMLElement>("daily-recap-kicker").textContent = goalMet ? "A LITTLE WIN WORTH CELEBRATING" : "A FRESH DAY, A FRESH START";
  byId<HTMLElement>("daily-recap-title").textContent = goalMet ? "You showed up for yourself." : "Today is another chance.";
  byId<HTMLElement>("daily-recap-message").textContent = goalMet
    ? "You stayed within your calorie goal yesterday. That counts as a win. Celebrate the consistency, and keep listening to your body."
    : recapEntries.length
      ? "You went over your calorie goal yesterday, and that's okay. One day doesn't define your progress. You can make a fresh start today."
      : "No foods were logged yesterday. That's okay. Start fresh today, one mindful meal at a time.";
  const motivationQuotes = [
    "Small steps every day add up to meaningful change.",
    "You don't have to be perfect. Just keep showing up.",
    "Every sunrise is another chance to care for yourself.",
    "Progress isn't always loud. Sometimes it's simply trying again.",
    "Be patient with yourself. Good habits grow one choice at a time.",
    "One day doesn't define you. Your next choice is a fresh start."
  ];
  const quote = byId<HTMLElement>("daily-recap-quote");
  quote.hidden = goalMet;
  quote.textContent = goalMet ? "" : `“${motivationQuotes[Math.floor(Math.random() * motivationQuotes.length)]}”`;
  byId<HTMLElement>("daily-recap-date").textContent = dateLabel;
  byId<HTMLElement>("daily-recap-calories").textContent = numberFormat(totals.calories);
  byId<HTMLElement>("daily-recap-goal").textContent = `of ${numberFormat(calorieGoal)} kcal goal`;
  byId<HTMLElement>("daily-recap-protein").textContent = `${decimalFormat(totals.protein)} g`;
  byId<HTMLElement>("daily-recap-carbs").textContent = `${decimalFormat(totals.carbs)} g`;
  byId<HTMLElement>("daily-recap-fat").textContent = `${decimalFormat(totals.fat)} g`;
  byId<HTMLElement>("daily-recap-food-count").textContent = `${recapEntries.length} ${recapEntries.length === 1 ? "food logged" : "foods logged"}`;

  const macroEnergy = {
    protein: totals.protein * 4,
    carbs: totals.carbs * 4,
    fat: totals.fat * 9
  };
  const macroEnergyTotal = macroEnergy.protein + macroEnergy.carbs + macroEnergy.fat;
  const chart = byId<HTMLElement>("daily-recap-chart");
  const chartEmpty = byId<HTMLElement>("daily-recap-chart-empty");
  chart.hidden = macroEnergyTotal <= 0;
  chartEmpty.hidden = macroEnergyTotal > 0;
  for (const [key, value] of Object.entries(macroEnergy)) {
    const segment = byId<HTMLElement>(`daily-recap-${key}-segment`);
    segment.style.width = macroEnergyTotal > 0 ? `${value / macroEnergyTotal * 100}%` : "0%";
  }
  byId<HTMLElement>("daily-recap-chart-caption").textContent = macroEnergyTotal > 0
    ? `Estimated energy split · ${numberFormat(macroEnergyTotal)} kcal from macros`
    : "Macro chart appears once nutrition details are available.";

  if (!dialog.open) dialog.showModal();
}

function localDateKey(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 10);
}

async function renderHistory(): Promise<void> {
  const dateInput = document.getElementById("history-date") as HTMLInputElement | null;
  const searchInput = document.getElementById("history-search") as HTMLInputElement | null;
  const selectedDate = dateInput?.value ?? "";
  const search = (searchInput?.value ?? "").trim();
  const loading = document.getElementById("history-loading") as HTMLElement | null;
  const errorState = document.getElementById("history-error") as HTMLElement | null;
  const pagination = document.getElementById("history-pagination") as HTMLElement | null;
  const pageLabel = document.getElementById("history-page-label") as HTMLElement | null;
  const previous = document.getElementById("history-previous") as HTMLButtonElement | null;
  const next = document.getElementById("history-next") as HTMLButtonElement | null;
  const request = ++historyRequest;

  if (loading) loading.hidden = false;
  if (errorState) errorState.hidden = true;
  if (pagination) pagination.hidden = false;

  try {
    const result: HistoryPage = await fetchHistoryPage({
      page: historyPage,
      pageSize: HISTORY_PAGE_SIZE,
      date: selectedDate,
      search
    });
    if (request !== historyRequest) return;

    if (result.entries.length === 0 && result.total > 0 && historyPage > 1) {
      historyPage = Math.max(1, historyPage - 1);
      return void renderHistory();
    }

    historyEntries = result.entries;
    const totalPages = Math.max(1, Math.ceil(result.total / HISTORY_PAGE_SIZE));
    emptyState.hidden = result.entries.length > 0;
    entriesList.hidden = result.entries.length === 0;
    byId<HTMLElement>("diary-count").textContent = `${result.total} ${result.total === 1 ? "entry" : "entries"}`;
    byId<HTMLElement>("range-total").textContent = `${numberFormat(result.entries.reduce((sum, entry) => sum + entry.calories, 0))} kcal on this page`;

    if (result.entries.length === 0) {
      entriesList.innerHTML = "";
      const title = emptyState.querySelector("h3");
      const copy = emptyState.querySelector("p");
      if (title) title.textContent = search || selectedDate ? "No matching food found." : "Your diary starts with a bite.";
      if (copy) copy.textContent = search || selectedDate ? "Try another date or a different search." : "Log your first meal above and it will show up here.";
    } else {
      entriesList.innerHTML = result.entries.map((entry) => {
        const meal = mealLabels[entry.meal_type] ?? "Snack";
        const icon = mealIcons[entry.meal_type] ?? "✳";
        const time = new Intl.DateTimeFormat("en-IN", {
          day: "numeric",
          month: "short",
          hour: "numeric",
          minute: "2-digit"
        }).format(new Date(entry.eaten_at));

        return `
          <article class="food-row" data-entry-id="${escapeHtml(entry.id)}" tabindex="0" role="button" aria-label="Food options for ${escapeHtml(entry.name)}">
            <div class="food-icon food-${entry.meal_type}" aria-hidden="true">${icon}</div>
            <div class="food-details">
              <div class="food-title-line">
                <h3>${escapeHtml(entry.name)}</h3>
                <span class="meal-chip">${meal}</span>
                ${entry.source === "ai" ? '<span class="ai-chip">AI estimate</span>' : ""}
              </div>
              <p>${escapeHtml(entry.amount)} <span>·</span> ${time}</p>
            </div>
            <div class="food-nutrition">
              <strong>${numberFormat(entry.calories)} <small>kcal</small></strong>
              <span>P ${decimalFormat(entry.protein_g)} · C ${decimalFormat(entry.carbs_g)} · F ${decimalFormat(entry.fat_g)}</span>
            </div>
          </article>
        `;
      }).join("");
    }

    if (pageLabel) pageLabel.textContent = `Page ${historyPage} of ${totalPages} · ${result.total} total`;
    if (previous) previous.disabled = historyPage <= 1;
    if (next) next.disabled = historyPage >= totalPages;
    if (pagination) pagination.hidden = result.total === 0;
  } catch (error) {
    if (request !== historyRequest) return;
    entriesList.innerHTML = "";
    entriesList.hidden = true;
    emptyState.hidden = true;
    if (errorState) {
      errorState.textContent = error instanceof Error ? error.message : "Food history could not be loaded. Please try again.";
      errorState.hidden = false;
    }
    if (pagination) pagination.hidden = true;
  } finally {
    if (request === historyRequest && loading) loading.hidden = true;
  }
}

function setQuickDefaults(): void {
  quickMeal.value = "auto";
  quickTime.value = dateTimeLocalValue();
  quickDate.value = quickTime.value.slice(0, 10);
  quickDate.max = quickDate.value;
  quickTimeManuallySet = false;
}

function openManualEntry(entry?: FoodEntry): void {
  if (!entry && !quickTimeManuallySet) { quickTime.value = dateTimeLocalValue(); quickDate.value = quickTime.value.slice(0, 10); }
  editingId = entry?.id ?? null;
  byId<HTMLElement>("entry-heading").textContent = entry ? "Edit food" : "Add a food";
  byId<HTMLInputElement>("entry-name").value = entry?.name ?? "";
  byId<HTMLInputElement>("entry-amount").value = entry?.amount ?? "";
  byId<HTMLInputElement>("entry-calories").value = entry ? String(entry.calories) : "";
  byId<HTMLInputElement>("entry-protein").value = entry ? String(entry.protein_g) : "0";
  byId<HTMLInputElement>("entry-carbs").value = entry ? String(entry.carbs_g) : "0";
  byId<HTMLInputElement>("entry-fat").value = entry ? String(entry.fat_g) : "0";
  byId<HTMLSelectElement>("entry-meal").value = entry?.meal_type ?? quickMeal.value;
  byId<HTMLInputElement>("entry-time").value = entry
    ? dateTimeLocalValue(new Date(entry.eaten_at))
    : quickTime.value || dateTimeLocalValue();
  byId<HTMLButtonElement>("entry-save").textContent = entry ? "Save changes" : "Save food";
  openDialog(entryDialog);
  window.setTimeout(() => byId<HTMLInputElement>("entry-name").focus(), 0);
}

function toISOStringFromInput(value: string): string {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) {
    throw new Error("Choose when you ate this food.");
  }
  return date.toISOString();
}

function formNumber(id: string): number {
  return Math.max(0, Number(byId<HTMLInputElement>(id).value) || 0);
}

async function saveManualEntry(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const name = byId<HTMLInputElement>("entry-name").value.trim();
  const amount = byId<HTMLInputElement>("entry-amount").value.trim();
  const calories = formNumber("entry-calories");

  if (!name || !amount) {
    showToast("Add a food name and portion first.", "error");
    return;
  }
  if (calories <= 0) {
    showToast("Add a calorie value greater than zero.", "error");
    return;
  }

  const entryTimeValue = byId<HTMLInputElement>("entry-time").value;
  let eatenAt: string;
  try {
    eatenAt = toISOStringFromInput(entryTimeValue);
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Choose a valid time.", "error");
    return;
  }

  const existing = editingId ? (historyEntries.find((entry) => entry.id === editingId) ?? entries.find((entry) => entry.id === editingId)) : undefined;
  const entry: FoodEntry = {
    id: existing?.id ?? crypto.randomUUID(),
    name,
    amount,
    calories,
    protein_g: formNumber("entry-protein"),
    carbs_g: formNumber("entry-carbs"),
    fat_g: formNumber("entry-fat"),
    meal_type: resolveMeal(byId<HTMLSelectElement>("entry-meal").value, entryTimeValue),
    eaten_at: eatenAt,
    source: existing?.source ?? "manual"
  };

  try {
    const warning = existing ? await updateEntry(entry) : await addEntry(entry);
    if (existing) entries = entries.map((current) => current.id === entry.id ? entry : current);
    else entries.unshift(entry);
    render();
    closeDialog("entry-dialog");
    if (!existing) {
      quickTime.value = dateTimeLocalValue();
      quickDate.value = quickTime.value.slice(0, 10);
      quickTimeManuallySet = false;
    }
    showToast(warning ?? (existing ? "Food entry updated." : "Food added to your diary."), warning ? "error" : "success");
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not save this food.", "error");
  }
}

function renderReviewItems(items: DraftItem[]): void {
  const container = byId<HTMLDivElement>("review-items");
  container.innerHTML = items.map((item, index) => `
    <article class="review-item">
      <div class="review-item-heading">
        <span class="review-item-number">0${index + 1}</span>
        <strong>Food item</strong>
        ${item.nutrition_source ? `<span class="review-source">${escapeHtml(item.nutrition_status || "Source checked")} · ${escapeHtml(item.nutrition_source)} · ${escapeHtml(item.nutrition_basis || "")}${item.nutrition_source_url ? ` · <a href="${escapeHtml(item.nutrition_source_url)}" target="_blank" rel="noopener noreferrer">source</a>` : ""}${item.nutrition_conflict ? `<br><strong>Source conflict:</strong> ${escapeHtml(item.nutrition_conflict)}` : ""}${item.nutrition_secondary_values ? `<br><small>Comparison (${escapeHtml(item.nutrition_secondary_values.source)}): ${numberFormat(item.nutrition_secondary_values.calories)} kcal · P ${decimalFormat(item.nutrition_secondary_values.protein_g)} · C ${decimalFormat(item.nutrition_secondary_values.carbs_g)} · F ${decimalFormat(item.nutrition_secondary_values.fat_g)}${item.nutrition_secondary_values.url ? ` · <a href="${escapeHtml(item.nutrition_secondary_values.url)}" target="_blank" rel="noopener noreferrer">compare source</a>` : ""}</small>` : ""}${optionalNutrientSummary(item) ? `<br><small>Optional nutrients: ${escapeHtml(optionalNutrientSummary(item))}</small>` : ""}${item.nutrition_uncertainty ? `<br><small>Field uncertainty: ${Object.entries(item.nutrition_uncertainty).map(([field, note]) => escapeHtml(field + ": " + note)).join(" · ")}</small>` : ""}</span>` : `<span class="review-source review-source-estimate">AI estimate · no verified nutrition match</span>`}
        <button class="remove-review-item" type="button" data-remove-review="${index}" aria-label="Remove food item">×</button>
      </div>
      <div class="review-grid">
        <label class="field review-name">Food name<input data-review-field="name" value="${escapeHtml(item.name)}" maxlength="90" required /></label>
        <label class="field review-amount">Amount<input data-review-field="amount" value="${escapeHtml(item.amount)}" maxlength="90" required /></label>
        <label class="field">Calories<input data-review-field="calories" type="number" min="1" max="10000" step="1" value="${item.calories}" required /></label>
        <label class="field">Protein g<input data-review-field="protein_g" type="number" min="0" max="1000" step="0.1" value="${item.protein_g}" /></label>
        <label class="field">Carbs g<input data-review-field="carbs_g" type="number" min="0" max="1000" step="0.1" value="${item.carbs_g}" /></label>
        <label class="field">Fat g<input data-review-field="fat_g" type="number" min="0" max="1000" step="0.1" value="${item.fat_g}" /></label>
      </div>
    </article>
  `).join("");
  updateReviewTotal();
}

function readReviewDrafts(): DraftItem[] {
  return [...byId<HTMLDivElement>("review-items").querySelectorAll<HTMLElement>(".review-item")].map((row) => {
    const value = (field: string) =>
      row.querySelector<HTMLInputElement>(`[data-review-field="${field}"]`)?.value ?? "";
    return {
      name: value("name").trim(),
      amount: value("amount").trim(),
      calories: Math.max(0, Number(value("calories")) || 0),
      protein_g: Math.max(0, Number(value("protein_g")) || 0),
      carbs_g: Math.max(0, Number(value("carbs_g")) || 0),
      fat_g: Math.max(0, Number(value("fat_g")) || 0)
    };
  });
}

function updateReviewTotal(): void {
  const total = readReviewDrafts().reduce((sum, item) => sum + item.calories, 0);
  byId<HTMLElement>("review-total").textContent = `${numberFormat(total)} kcal`;
}

async function compressFoodPhoto(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Your browser could not prepare this photo.");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (!blob) throw new Error("Your browser could not compress this photo.");
    if (blob.size > 2.7 * 1024 * 1024) throw new Error("This photo is still too large after compression. Please choose a smaller image.");
    return blob;
  } finally {
    bitmap.close();
  }
}

type PhotoStreamEvent = {
  type?: "progress" | "result" | "error";
  stage?: string;
  provider?: string;
  model?: string;
  message?: string;
  attempt?: number;
  total?: number;
  items?: DraftItem[];
  error?: string;
  detail?: string;
};

function photoProgressDialog(): HTMLDialogElement {
  let dialog = document.getElementById("photo-progress-dialog") as HTMLDialogElement | null;
  if (dialog) return dialog;
  dialog = document.createElement("dialog");
  dialog.id = "photo-progress-dialog";
  dialog.className = "app-dialog photo-progress-dialog";
  dialog.setAttribute("aria-labelledby", "photo-progress-title");
  dialog.innerHTML = `
    <div class="dialog-form photo-progress-content">
      <div class="photo-progress-orb" aria-hidden="true"><span>✳</span></div>
      <p class="card-kicker">TRACKCAKE PHOTO ANALYSIS</p>
      <h2 id="photo-progress-title">Reading your plate</h2>
      <p class="dialog-subtitle" id="photo-progress-message" aria-live="polite">Preparing your photo…</p>
      <div class="photo-progress-track"><span id="photo-progress-fill"></span></div>
      <div class="photo-progress-meta"><span id="photo-progress-step">Preparing image</span><span id="photo-progress-count">0%</span></div>
      <ol class="photo-progress-steps" id="photo-progress-steps">
        <li class="is-active" data-progress-step="prepare"><span></span><div><strong>Prepare photo</strong><small>Compressing securely on this device</small></div></li>
        <li data-progress-step="providers"><span></span><div><strong>Try AI providers</strong><small>Switch automatically if one cannot analyse it</small></div></li>
        <li data-progress-step="review"><span></span><div><strong>Build food estimates</strong><small>You'll review everything before saving</small></div></li>
      </ol>
      <button class="secondary-button photo-progress-cancel" id="photo-progress-cancel" type="button">Cancel</button>
    </div>`;
  document.body.append(dialog);
  const style = document.createElement("style");
  style.textContent = `
    .photo-progress-dialog{width:min(440px,calc(100vw - 28px));border:1px solid #e7ede3;border-radius:24px;padding:0;box-shadow:0 24px 90px rgba(24,48,32,.22)}
    .photo-progress-dialog::backdrop{background:rgba(20,37,27,.48);backdrop-filter:blur(5px)}
    .photo-progress-content{text-align:center;padding:30px 28px 24px}
    .photo-progress-orb{width:58px;height:58px;margin:0 auto 18px;border-radius:20px;background:#edf4e8;color:#527c4b;display:grid;place-items:center;font-size:28px;animation:photoPulse 1.8s ease-in-out infinite}
    @keyframes photoPulse{50%{transform:scale(1.07);box-shadow:0 0 0 9px rgba(133,174,112,.12)}}
    .photo-progress-content h2{margin:7px 0 5px;font:800 23px Manrope, sans-serif;color:#20382c}
    .photo-progress-content .dialog-subtitle{margin:0 auto 18px;min-height:22px}
    .photo-progress-track{height:7px;border-radius:20px;background:#edf1e9;overflow:hidden}
    .photo-progress-track span{display:block;width:8%;height:100%;border-radius:20px;background:linear-gradient(90deg,#8baa70,#c4d99c);transition:width .35s ease}
    .photo-progress-meta{display:flex;justify-content:space-between;margin:8px 0 18px;color:#819080;font-size:11px;font-weight:700}
    .photo-progress-steps{list-style:none;text-align:left;padding:0;margin:0 0 18px;display:grid;gap:12px}
    .photo-progress-steps li{display:flex;align-items:center;gap:11px;color:#a0a99e}
    .photo-progress-steps li>span{width:10px;height:10px;border:2px solid #d7dfd2;border-radius:50%;flex:none}
    .photo-progress-steps li.is-active{color:#34543c}
    .photo-progress-steps li.is-active>span{border-color:#83a76d;background:#83a76d;box-shadow:0 0 0 4px #edf4e8}
    .photo-progress-steps li.is-done>span{border-color:#6d9a65;background:#6d9a65}
    .photo-progress-steps strong,.photo-progress-steps small{display:block}
    .photo-progress-steps strong{font-size:12px}
    .photo-progress-steps small{margin-top:2px;font-size:10px;color:#929d91}
    .photo-progress-cancel{width:100%;justify-content:center}
    @media(prefers-reduced-motion:reduce){.photo-progress-orb{animation:none}.photo-progress-track span{transition:none}}
  `;
  document.head.append(style);
  return dialog;
}

function updatePhotoProgress(event: PhotoStreamEvent): void {
  const dialog = photoProgressDialog();
  const message = dialog.querySelector<HTMLElement>("#photo-progress-message");
  const step = dialog.querySelector<HTMLElement>("#photo-progress-step");
  const count = dialog.querySelector<HTMLElement>("#photo-progress-count");
  const fill = dialog.querySelector<HTMLElement>("#photo-progress-fill");
  const steps = dialog.querySelectorAll<HTMLElement>("[data-progress-step]");
  if (message) message.textContent = event.message || "Analysing your food photo…";
  const percent = event.stage === "prepared" ? 16
    : event.stage === "trying" ? Math.min(82, 20 + Math.round(((event.attempt || 1) / Math.max(1, event.total || 1)) * 58))
      : event.stage === "fallback" ? Math.min(86, 24 + Math.round(((event.attempt || 1) / Math.max(1, event.total || 1)) * 58))
        : event.stage === "researching" ? 88
          : event.stage === "success" ? 94 : 10;
  if (fill) fill.style.width = percent + "%";
  if (count) count.textContent = percent + "%";
  if (step) step.textContent = event.stage === "prepared" ? "Photo prepared"
    : event.stage === "trying" ? `Trying ${event.provider || "AI"}`
      : event.stage === "fallback" ? "Switching provider"
        : event.stage === "researching" ? "Checking nutrition sources"
      : event.stage === "success" ? "Analysis complete" : "Working";
  steps.forEach((item) => {
    const name = item.dataset.progressStep;
    item.classList.toggle("is-active", name === (event.stage === "prepared" ? "providers" : event.stage === "researching" || event.stage === "success" ? "review" : "providers"));
    item.classList.toggle("is-done", name === "prepare" || (name === "providers" && (event.stage === "researching" || event.stage === "success")));
  });
}

async function estimatePhoto(): Promise<void> {
  recipePendingSave=false;
  if (!quickTimeManuallySet) { quickTime.value = dateTimeLocalValue(); quickDate.value = quickTime.value.slice(0, 10); }
  const file = photoInput.files?.[0];
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    showToast("Choose a photo from your camera or gallery.", "error");
    photoInput.value = "";
    return;
  }
  if (file.size > 12 * 1024 * 1024) {
    showToast("Please choose a photo smaller than 12 MB.", "error");
    photoInput.value = "";
    return;
  }

  const button = byId<HTMLButtonElement>("photo-add");
  const progressDialog = photoProgressDialog();
  const cancelButton = progressDialog.querySelector<HTMLButtonElement>("#photo-progress-cancel")!;
  const controller = new AbortController();
  button.disabled = true;
  button.textContent = "Analysing photo…";
  cancelButton.onclick = () => controller.abort();
  updatePhotoProgress({ stage: "prepared", message: "Preparing your photo on this device…" });
  if (!progressDialog.open) progressDialog.showModal();

  try {
    const compressed = await compressFoodPhoto(file);
    const imageData = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        if (comma < 0) reject(new Error("Your browser could not read this photo."));
        else resolve(result.slice(comma + 1));
      };
      reader.onerror = () => reject(new Error("Your browser could not read this photo."));
      reader.readAsDataURL(compressed);
    });
    updatePhotoProgress({ stage: "prepared", message: "Photo compressed. Checking your available AI providers…" });
    const response = await fetch("/api/food-image", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image: imageData,
        description: quickDescription.value.trim(),
        provider: byId<HTMLSelectElement>("quick-provider").value || "auto",
        model: byId<HTMLSelectElement>("quick-model").value || undefined
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string; detail?: string };
      throw new Error(body.detail ? (body.error || "Photo analysis failed.") + " " + body.detail : body.error || `Photo service failed (HTTP ${response.status}).`);
    }
    if (!response.body) throw new Error("Your browser could not receive the analysis progress.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: PhotoStreamEvent | undefined;
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as PhotoStreamEvent;
        if (event.type === "progress") updatePhotoProgress(event);
        else if (event.type === "result" || event.type === "error") result = event;
      }
      if (done) break;
    }
    if (buffer.trim()) {
      const event = JSON.parse(buffer) as PhotoStreamEvent;
      if (event.type === "progress") updatePhotoProgress(event);
      else if (event.type === "result" || event.type === "error") result = event;
    }
    if (!result) throw new Error("The photo analysis ended without a result. Please retry.");
    if (result.type === "error") {
      throw new Error(result.detail ? (result.error || "Photo analysis failed.") + " " + result.detail : result.error || "No provider could analyse this photo.");
    }
    if (!Array.isArray(result.items) || result.items.length === 0) {
      throw new Error("No food was identified. Try a clearer photo with the food visible.");
    }
    updatePhotoProgress({ stage: "success", message: `Success! ${result.provider || "AI"} analysed your meal. Preparing your review…` });
    const drafts = result.items.map((item) => ({
      name: String(item.name ?? "").slice(0, 90),
      amount: String(item.amount ?? "").slice(0, 90),
      calories: Math.max(0, Number(item.calories) || 0),
      protein_g: Math.max(0, Number(item.protein_g) || 0),
      carbs_g: Math.max(0, Number(item.carbs_g) || 0),
      fat_g: Math.max(0, Number(item.fat_g) || 0),
      nutrition_source: item.nutrition_source,
      nutrition_basis: item.nutrition_basis,
      nutrition_source_url: item.nutrition_source_url,
      nutrition_status: item.nutrition_status,
      nutrition_conflict: item.nutrition_conflict,
      nutrition_secondary_values: item.nutrition_secondary_values,
      fiber_g: item.fiber_g, sugar_g: item.sugar_g, saturated_fat_g: item.saturated_fat_g, sodium_mg: item.sodium_mg,
      nutrition_uncertainty: item.nutrition_uncertainty
    }));
    renderReviewItems(drafts);
    prepareReviewOptions();
    const attribution = document.getElementById("estimate-attribution");
    if (attribution) attribution.textContent = "Photo estimate · " + (result.provider || "AI") + " · " + (result.model || "vision model");
    progressDialog.close();
    openDialog(reviewDialog);
  } catch (error) {
    if (progressDialog.open) progressDialog.close();
    showToast(error instanceof Error ? error.message : "Could not analyse this photo.", "error");
  } finally {
    button.disabled = false;
    button.innerHTML = '<span aria-hidden="true">▧</span> Photo entry';
    photoInput.value = "";
  }
}

async function searchLiveFood(): Promise<void> {
  const food = quickDescription.value.trim();
  if (!food) {
    showToast("Enter a food name, brand or product first.", "error");
    quickDescription.focus();
    return;
  }
  const button = byId<HTMLButtonElement>("live-search-button");
  button.disabled = true;
  button.textContent = "Searching live web…";
  byId<HTMLElement>("web-research-status").textContent = "Understanding your food description, refining search queries and checking live nutrition sources…";
  byId<HTMLDivElement>("web-research-sources").replaceChildren();
  try {
    const response = await fetch("/api/web-research", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ food })
    });
    const payload = await response.json() as WebResearchResponse;
    if (!response.ok) throw new Error(payload.error || "Live food search failed.");
    if (!Array.isArray(payload.sources) || !payload.sources.length) throw new Error("No readable food information was found.");
    liveResearchFood = food;
    liveResearchSources = payload.sources;
    const container = byId<HTMLDivElement>("web-research-sources");
    container.innerHTML = payload.sources.map((source, index) => `
      <details class="web-research-source" ${index === 0 ? "open" : ""}>
        <summary><span>${escapeHtml(source.title || "Web source")}</span><a href="${escapeHtml(source.url)}" target="_blank" rel="noopener noreferrer">Open source ↗</a></summary>
        <pre>${escapeHtml(source.content)}</pre>
      </details>
    `).join("");
    const interpreted = payload.normalized_food && payload.normalized_food.toLowerCase() !== food.toLowerCase()
      ? " Interpreted as: " + payload.normalized_food + "." : "";
    const constraints = payload.constraints?.length ? " Preserved constraints: " + payload.constraints.join(", ") + "." : "";
    const queryCount = payload.search?.successful_searches ?? payload.search?.queries?.length ?? 0;
    const resultCount = payload.search?.results_found ?? payload.sources.length;
    byId<HTMLElement>("web-research-status").textContent =
      "Found " + payload.sources.length + " nutrition evidence source(s). Searched " + queryCount + " query variants and reviewed " + resultCount + " pages." + interpreted + constraints + " Verify the serving and source before saving.";
    openDialog(webResearchDialog);
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not search live food sources.", "error");
  } finally {
    button.disabled = false;
    button.innerHTML = '<span aria-hidden="true">⌕</span> Live web search';
  }
}

async function structureLiveResearch(): Promise<void> {
  if (!liveResearchSources.length) return;

  // Use a complete, same-basis deterministic extraction before spending an AI request.
  const completeSources = liveResearchSources.filter((source) => {
    const facts = source.facts;
    const values = facts?.values;
    const basis = facts?.basis;
    return Boolean(values && basis && Number.isFinite(basis.amount) && basis.amount > 0 &&
      (basis.unit === "g" || basis.unit === "ml") &&
      ["calories_kcal", "protein_g", "carbs_g", "fat_g"].every((key) =>
        Number.isFinite(values[key]) && values[key] >= 0
      ));
  });
  const firstFacts = completeSources[0]?.facts;
  const sourceConflict = firstFacts ? completeSources.slice(1).some((source) => {
    const otherFacts = source.facts;
    if (!otherFacts) return false;
    return ["calories_kcal", "protein_g", "carbs_g", "fat_g"].some((key) => {
      const first = Number(firstFacts.values[key]);
      const other = Number(otherFacts.values[key]);
      return Math.abs(first - other) > Math.max(1, Math.abs(first) * 0.15);
    });
  }) : false;
  const deterministic = sourceConflict ? undefined : completeSources[0];
  if (sourceConflict) {
    byId<HTMLElement>("web-research-status").textContent =
      "Sources disagree on one or more nutrition values. Use AI only to inspect the reviewed evidence, then verify the result manually.";
  }
  if (deterministic?.facts) {
    const facts = deterministic.facts;
    const values = facts.values;
    const amount = facts.basis.amount + " " + facts.basis.unit;
    const draft: DraftItem = {
      name: liveResearchFood.slice(0, 90),
      amount,
      calories: Math.round(values.calories_kcal),
      protein_g: values.protein_g,
      carbs_g: values.carbs_g,
      fat_g: values.fat_g,
      nutrition_source: (deterministic.title || "Reviewed web source") + " · deterministic extraction · Needs review",
      nutrition_basis: facts.basis.label,
      nutrition_source_url: deterministic.url
    };
    closeDialog("web-research-dialog");
    renderReviewItems([draft]);
    prepareReviewOptions();
    const attribution = document.getElementById("estimate-attribution");
    if (attribution) attribution.textContent = "Nutrition values extracted deterministically from the reviewed source. Check the serving basis and edit before saving.";
    openDialog(reviewDialog);
    return;
  }

  const button = byId<HTMLButtonElement>("web-research-structure");
  button.disabled = true;
  button.textContent = "Structuring with AI…";
  try {
    const sourceText = liveResearchSources.map((source, index) =>
      "SOURCE " + (index + 1) + "\nTITLE: " + source.title + "\nURL: " + source.url + "\nNUTRITION-FOCUSED EXCERPT:\n" + source.content.slice(0, 4200)
    ).join("\n\n--- NEXT SOURCE ---\n\n").slice(0, 9000);
    const response = await fetch("/api/estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "Requested food: " + liveResearchFood + "\n\n" + sourceText,
        provider: byId<HTMLSelectElement>("quick-provider").value || "auto",
        model: byId<HTMLSelectElement>("quick-model").value || undefined,
        researchOnly: true,
        sourceUrls: liveResearchSources.map((source) => source.url)
      })
    });
    if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
      const payload = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(payload.error || "AI could not structure the scraped data.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const streamResult: { value: (EstimateResponse & { provider?: string; model?: string }) | null } = { value: null };
    let streamError = "";
    const handleBlock = (block: string) => {
      const event = block.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
      const dataLine = block.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
      if (!dataLine) return;
      const data = JSON.parse(dataLine) as Record<string, unknown>;
      if (event === "progress" && typeof data.message === "string") {
        byId<HTMLElement>("web-research-status").textContent = data.message;
      }
      if (event === "complete") streamResult.value = data as EstimateResponse & { provider?: string; model?: string };
      if (event === "error") streamError = typeof data.error === "string" ? data.error : "AI structuring failed.";
    };
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      blocks.forEach(handleBlock);
      if (done) break;
    }
    if (buffer.trim()) handleBlock(buffer);
    if (streamError) throw new Error(streamError);
    const completed = streamResult.value;
    if (!completed || !Array.isArray(completed.items) || !completed.items.length) {
      throw new Error("AI found no complete nutrition records in the scraped pages. Try another source or a more specific search.");
    }
    const drafts = completed.items.map((item) => ({
      name: String(item.name ?? "").slice(0, 90),
      amount: String(item.amount ?? "").slice(0, 90),
      calories: Math.max(0, Number(item.calories) || 0),
      protein_g: Math.max(0, Number(item.protein_g) || 0),
      carbs_g: Math.max(0, Number(item.carbs_g) || 0),
      fat_g: Math.max(0, Number(item.fat_g) || 0),
      nutrition_source: item.nutrition_source || "Live web research · AI structured",
      nutrition_basis: item.nutrition_basis || "Extracted from the reviewed scraped source",
      nutrition_source_url: item.nutrition_source_url,
      nutrition_status: item.nutrition_status,
      nutrition_conflict: item.nutrition_conflict,
      nutrition_secondary_values: item.nutrition_secondary_values,
      fiber_g: item.fiber_g, sugar_g: item.sugar_g, saturated_fat_g: item.saturated_fat_g, sodium_mg: item.sodium_mg,
      nutrition_uncertainty: item.nutrition_uncertainty
    }));
    closeDialog("web-research-dialog");
    renderReviewItems(drafts);
    prepareReviewOptions();
    const attribution = document.getElementById("estimate-attribution");
    if (attribution) attribution.textContent = "Structured from live web research with " + (completed.provider || "AI") + " · " + (completed.model || "selected model");
    openDialog(reviewDialog);
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not structure scraped food data.", "error");
  } finally {
    button.disabled = false;
    button.textContent = "Use nutrition data";
  }
}


async function requestRecipeIngredientEstimate(description: string): Promise<DraftItem> {
  const response = await fetch("/api/estimate", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body:JSON.stringify({description,provider:byId<HTMLSelectElement>("quick-provider").value||"auto",
      model:byId<HTMLSelectElement>("quick-model").value||undefined})
  });
  let payload: RecipeEstimateResponse;
  if (response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
    const reader=response.body.getReader(), decoder=new TextDecoder();
    let buffer="", completed:RecipeEstimateResponse|null=null, streamError="";
    const handle=(block:string)=>{
      const event=block.split("\n").find(line=>line.startsWith("event:"))?.slice(6).trim();
      const dataLine=block.split("\n").find(line=>line.startsWith("data:"))?.slice(5).trim();
      if(!dataLine)return;
      const data=JSON.parse(dataLine) as RecipeEstimateResponse;
      if(event==="complete")completed=data;
      if(event==="error")streamError=data.error||"Ingredient estimate failed.";
    };
    try {
      while(true) {
        const {value,done}=await reader.read();
        buffer+=decoder.decode(value||new Uint8Array(),{stream:!done});
        const blocks=buffer.split("\n\n"); buffer=blocks.pop()||"";
        blocks.forEach(handle); if(done)break;
      }
      if(buffer.trim())handle(buffer);
    } finally { reader.releaseLock(); }
    if(streamError)throw new Error(streamError);
    if(!completed)throw new Error("Ingredient estimate ended before a result was returned.");
    payload=completed;
  } else {
    payload=await response.json() as RecipeEstimateResponse;
    if(!response.ok)throw new Error(payload.error||"Ingredient estimate failed.");
  }
  if(!response.ok)throw new Error(payload.error||"Ingredient estimate failed.");
  if(!Array.isArray(payload.items)||payload.items.length!==1)
    throw new Error("Each ingredient must resolve to exactly one food. Split mixed ingredients into separate lines.");
  const item=payload.items[0];
  const values={calories_kcal:Number(item.calories),protein_g:Number(item.protein_g),carbs_g:Number(item.carbs_g),fat_g:Number(item.fat_g)};
  if(!item.name||!Object.values(values).every(value=>Number.isFinite(value)&&value>=0)||values.calories_kcal<=0)
    throw new Error("The ingredient result is incomplete. Clarify its quantity or description and retry.");
  return {name:String(item.name).slice(0,90),amount:String(item.amount||description).slice(0,90),
    calories:values.calories_kcal,protein_g:values.protein_g,carbs_g:values.carbs_g,fat_g:values.fat_g,
    nutrition_source:item.nutrition_source,nutrition_basis:item.nutrition_basis,nutrition_source_url:item.nutrition_source_url};
}

async function calculateRecipeFromIngredients(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const lines=byId<HTMLTextAreaElement>("recipe-ingredients").value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const servings=Number(byId<HTMLInputElement>("recipe-servings").value);
  const recipeName=byId<HTMLInputElement>("recipe-name").value.trim();
  if(!recipeName||lines.length<2||lines.length>8){showToast("Enter a recipe name and between 2 and 8 ingredients.","error");return;}
  if(!Number.isInteger(servings)||servings<1||servings>50){showToast("Choose between 1 and 50 servings.","error");return;}
  if(lines.some(line=>!parseExplicitQuantity(line))){showToast("Every ingredient needs an explicit gram or millilitre amount. Household units are not guessed.","error");return;}
  const calculateButton=byId<HTMLButtonElement>("recipe-calculate");
  const reviewButton=byId<HTMLButtonElement>("recipe-review");
  const status=byId<HTMLElement>("recipe-status");
  const breakdown=byId<HTMLDivElement>("recipe-breakdown");
  calculateButton.disabled=true; reviewButton.disabled=true; recipeDraft=null; recipeCalculation=null; recipePendingSave=false; recipeIngredientResults=[];
  breakdown.hidden=true; breakdown.replaceChildren();
  try {
    for(let index=0;index<lines.length;index+=1) {
      status.textContent="Estimating ingredient "+(index+1)+" of "+lines.length+": "+lines[index];
      const quantity=parseExplicitQuantity(lines[index]);
      if(!quantity)throw new Error("Could not read the quantity for: "+lines[index]);
      const item=await requestRecipeIngredientEstimate(lines[index]);
      recipeIngredientResults.push({name:item.name,amount:quantity.value,unit:quantity.unit,
        values:{calories_kcal:item.calories,protein_g:item.protein_g,carbs_g:item.carbs_g,fat_g:item.fat_g,
          fiber_g:item.fiber_g??null,sugar_g:item.sugar_g??null,saturated_fat_g:item.saturated_fat_g??null,sodium_mg:item.sodium_mg??null},
        source:item.nutrition_source||"AI estimate · needs review",sourceUrl:item.nutrition_source_url||"",originalLine:lines[index]});
    }
    const aggregate=aggregateIngredientEstimates(recipeIngredientResults.map(item=>({name:item.name,amount:item.amount,unit:item.unit,
      values:{calories_kcal:item.values.calories_kcal,protein_g:item.values.protein_g,carbs_g:item.values.carbs_g,fat_g:item.values.fat_g},
      source:item.source,sourceUrl:item.sourceUrl})),servings);
    if(!aggregate)throw new Error("Ingredient values could not be combined safely. Check each amount and result.");
    recipeCalculation=aggregate;
    const values=aggregate.perServing;
    recipeDraft={name:recipeName.slice(0,90),amount:"1 serving ("+servings+" servings in recipe)",
      calories:Math.round(values.calories_kcal),protein_g:values.protein_g,carbs_g:values.carbs_g,fat_g:values.fat_g,
      nutrition_source:"Ingredient calculation · needs review",nutrition_basis:"Per serving · "+servings+" recipe serving(s)"};
    breakdown.innerHTML=recipeIngredientResults.map(item=>
      '<div class="recipe-breakdown-row"><span>'+escapeHtml(item.name)+' · '+escapeHtml(item.originalLine)+
      '<br><small>'+escapeHtml(item.source)+'</small>'+
      (optionalNutrientSummary(item.values) ? '<br><small>Optional nutrients: '+escapeHtml(optionalNutrientSummary(item.values))+'</small>' : '')+
      '</span><span>'+numberFormat(item.values.calories_kcal)+' kcal</span></div>'
    ).join("")+'<div class="recipe-breakdown-row"><strong>Per serving</strong><strong>'+
      numberFormat(values.calories_kcal)+' kcal · P '+decimalFormat(values.protein_g)+' g · C '+
      decimalFormat(values.carbs_g)+' g · F '+decimalFormat(values.fat_g)+' g</strong></div>';
    breakdown.hidden=false; reviewButton.disabled=false;
    status.textContent="Ingredient estimates combined. Values are estimates, not laboratory-verified. Review before saving.";
  } catch(error) {
    status.textContent=error instanceof Error?error.message:"Could not calculate this recipe.";
    showToast(status.textContent,"error");
  } finally { calculateButton.disabled=false; }
}

async function renderRecipeHistory(): Promise<void> {
  const container=byId<HTMLDivElement>("recipe-history-list");
  container.textContent="Loading saved recipes…";
  try {
    savedRecipeRecords=await listNutritionRecipes();
    if(!savedRecipeRecords.length){container.textContent="No saved recipes yet. Calculated recipes appear here after you save them to your diary.";return;}
    container.innerHTML=savedRecipeRecords.map(record=>
      '<article class="recipe-history-item"><div><strong>'+escapeHtml(record.recipe_name)+'</strong><p>'+
      record.servings+' servings · '+record.ingredients.length+' ingredients · '+
      numberFormat(record.per_serving_nutrition.calories_kcal)+' kcal per serving</p></div>'+
      '<div class="recipe-history-actions"><button type="button" data-recipe-edit="'+escapeHtml(record.id)+'">Edit / recalculate</button>'+
      '<button type="button" data-recipe-delete="'+escapeHtml(record.id)+'" aria-label="Delete '+escapeHtml(record.recipe_name)+'">Delete</button></div></article>'
    ).join("");
  } catch(error) {
    container.textContent=error instanceof Error?error.message:"Could not load recipe history.";
  }
}

function reviewCalculatedRecipe(): void {
  if(!recipeDraft||recipeIngredientResults.length<2||!recipeCalculation)return;
  recipePendingSave=true;
  renderReviewItems([recipeDraft]); prepareReviewOptions();
  const attribution=document.getElementById("estimate-attribution");
  if(attribution)attribution.textContent="Combined "+recipeIngredientResults.length+
    " separately estimated ingredients into one serving. Review and edit the total before saving.";
  closeDialog("recipe-builder-dialog"); openDialog(reviewDialog);
}

async function importTrackCakeJson(raw: string): Promise<boolean> {
  const foodLog = parseTrackCakeFoodLog(raw);
  if (!foodLog) return false;
  const [year, month, day] = foodLog.date.split("-").map(Number);
  const created: FoodEntry[] = foodLog.entries.map((item) => {
    const [hour, minute] = item.time.split(":").map(Number);
    return { id: crypto.randomUUID(), name: item.name, amount: item.amount, calories: item.calories,
      protein_g: item.protein_g, carbs_g: item.carbs_g, fat_g: item.fat_g, meal_type: item.meal_type,
      eaten_at: new Date(year, month - 1, day, hour, minute, 0, 0).toISOString(), source: "manual" };
  });
  const button = byId<HTMLButtonElement>("estimate-button");
  button.disabled = true;
  const label = button.querySelector("span");
  if (label) label.textContent = "Importing…";
  let saved = 0;
  const warnings: string[] = [];
  try {
    for (const entry of created) {
      const warning = await addEntry(entry);
      entries.unshift(entry);
      saved += 1;
      if (warning) warnings.push(warning);
    }
    render();
    quickDescription.value = "";
    quickTime.value = dateTimeLocalValue();
    quickDate.value = quickTime.value.slice(0, 10);
    quickTimeManuallySet = false;
    quickMeal.value = "auto";
    const dateLabel = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" }).format(new Date(year, month - 1, day, 12));
    showToast(warnings[0] ?? `${saved} food ${saved === 1 ? "entry" : "entries"} imported for ${dateLabel}.`, warnings.length ? "error" : "success");
  } catch (error) {
    render();
    showToast(saved ? `${saved} of ${created.length} entries imported. Remaining entries failed: ${error instanceof Error ? error.message : "storage error"}` : error instanceof Error ? error.message : "Could not import this food log.", "error");
  } finally {
    button.disabled = false;
    if (label) label.textContent = "Estimate with AI";
  }
  return true;
}

async function estimateFood(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  recipePendingSave=false;
  const description = quickDescription.value.trim();
  if (!description) {
    showToast("Describe what you ate first.", "error");
    quickDescription.focus();
    return;
  }
  try {
    if (await importTrackCakeJson(description)) return;
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Invalid TrackCake JSON.", "error");
    return;
  }
  if (!quickTimeManuallySet) quickTime.value = dateTimeLocalValue();

  const button = byId<HTMLButtonElement>("estimate-button");
  const buttonLabel = button.querySelector("span");
  button.disabled = true;
  if (buttonLabel) buttonLabel.textContent = "Estimating…";

  try {
    const response = await fetch("/api/estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description, provider: byId<HTMLSelectElement>("quick-provider").value || "auto" })
    });
    let payload: EstimateResponse & { provider?: string; model?: string };
    if (response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let completed: (EstimateResponse & { provider?: string; model?: string }) | null = null;
      let streamError = "";
      const handleEvent = (block: string) => {
        const event = block.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
        const dataLine = block.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
        if (!dataLine) return;
        const data = JSON.parse(dataLine) as Record<string, unknown>;
        const status = document.getElementById("quick-model-status");
        if (event === "progress" && status && typeof data.message === "string") status.textContent = data.message;
        if (event === "complete") completed = data as EstimateResponse & { provider?: string; model?: string };
        if (event === "error") streamError = typeof data.error === "string" ? data.error : "All available AI models failed.";
      };
      try {
        while (true) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop() || "";
          for (const block of blocks) handleEvent(block);
          if (done) break;
        }
        if (buffer.trim()) handleEvent(buffer);
      } finally {
        reader.releaseLock();
      }
      if (streamError) throw new Error(streamError);
      if (!completed) throw new Error("The model fallback connection ended before an estimate was returned. Please try again.");
      payload = completed;
    } else {
      payload = await response.json() as EstimateResponse & { provider?: string; model?: string };
      if (!response.ok) throw new Error(payload.error || "The food estimate could not be completed.");
    }
    if (!response.ok) throw new Error(payload.error || "The food estimate could not be completed.");
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new Error("No food items were returned. Try describing your portions more clearly.");
    }

    const drafts = payload.items.map((item) => ({
      name: String(item.name ?? "").slice(0, 90),
      amount: String(item.amount ?? "").slice(0, 90),
      calories: Math.max(0, Number(item.calories) || 0),
      protein_g: Math.max(0, Number(item.protein_g) || 0),
      carbs_g: Math.max(0, Number(item.carbs_g) || 0),
      fat_g: Math.max(0, Number(item.fat_g) || 0),
      nutrition_source: item.nutrition_source,
      nutrition_basis: item.nutrition_basis,
      nutrition_source_url: item.nutrition_source_url,
      nutrition_status: item.nutrition_status,
      nutrition_conflict: item.nutrition_conflict,
      nutrition_secondary_values: item.nutrition_secondary_values,
      fiber_g: item.fiber_g, sugar_g: item.sugar_g, saturated_fat_g: item.saturated_fat_g, sodium_mg: item.sodium_mg,
      nutrition_uncertainty: item.nutrition_uncertainty
    }));
    const attribution = document.getElementById("estimate-attribution");
    const modelStatus = document.getElementById("quick-model-status");
    if (attribution && payload.provider && payload.model) {
      attribution.textContent = "Estimated with " + payload.provider + " · " + payload.model;
    }
    if (modelStatus && payload.provider && payload.model) {
      modelStatus.textContent = "Estimated with " + payload.provider + " · " + payload.model + ". Your saved preference is unchanged.";
    }
    renderReviewItems(drafts);
    prepareReviewOptions();
    openDialog(reviewDialog);
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not estimate this meal.", "error");
  } finally {
    button.disabled = false;
    if (buttonLabel) buttonLabel.textContent = "Estimate with AI";
  }
}

async function saveReview(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const items = readReviewDrafts();

  if (items.length === 0 || items.some((item) => !item.name || !item.amount || item.calories <= 0)) {
    showToast("Check each food name, portion and calorie value.", "error");
    return;
  }

  const reviewTimeValue = byId<HTMLInputElement>("review-time").value;
  let eatenAt: string;
  try {
    eatenAt = toISOStringFromInput(reviewTimeValue);
  } catch {
    eatenAt = new Date().toISOString();
  }

  const meal = resolveMeal(byId<HTMLSelectElement>("review-meal").value, reviewTimeValue);
  const saveButton = reviewForm.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (saveButton) {
    saveButton.disabled = true;
    saveButton.textContent = "Saving…";
  }

  try {
    const created: FoodEntry[] = items.map((item) => ({
      id: crypto.randomUUID(),
      ...item,
      meal_type: meal,
      eaten_at: eatenAt,
      source: "ai"
    }));

    const warnings: string[] = [];
    let savedDiaryEntryId: string | null = null;
    if (recipePendingSave && recipeCalculation && recipeIngredientResults.length >= 2 && created.length === 1) {
      const recipeEntry = created[0];
      const existingRecipe = editingRecipeId ? savedRecipeRecords.find(record=>record.id===editingRecipeId) : undefined;
      const existingDiaryEntry = existingRecipe?.diary_entry_id
        ? entries.find(entry=>entry.id===existingRecipe.diary_entry_id) ?? historyEntries.find(entry=>entry.id===existingRecipe.diary_entry_id)
        : undefined;
      if(existingDiaryEntry){
        const updatedEntry:FoodEntry={...existingDiaryEntry,name:recipeEntry.name,amount:recipeEntry.amount,
          calories:recipeEntry.calories,protein_g:recipeEntry.protein_g,carbs_g:recipeEntry.carbs_g,fat_g:recipeEntry.fat_g};
        const warning=await updateEntry(updatedEntry);if(warning)warnings.push(warning);
        entries=entries.map(entry=>entry.id===updatedEntry.id?updatedEntry:entry);
        savedDiaryEntryId=updatedEntry.id;
      }else{
        const warning=await addEntry(recipeEntry);if(warning)warnings.push(warning);
        entries=[recipeEntry,...entries];savedDiaryEntryId=recipeEntry.id;
      }
      const recipeRecord:NutritionRecipeRecord={
        id:editingRecipeId||crypto.randomUUID(),recipe_name:recipeEntry.name,servings:recipeCalculation.servings,
        ingredients:recipeIngredientResults.map(item=>({name:item.name,amount:item.amount,unit:item.unit,values:item.values,
          source:item.source,sourceUrl:item.sourceUrl,originalLine:item.originalLine})),
        total_nutrition:recipeCalculation.total as NutritionRecipeRecord["total_nutrition"],
        per_serving_nutrition:recipeCalculation.perServing as NutritionRecipeRecord["per_serving_nutrition"],
        diary_entry_id:savedDiaryEntryId,created_at:existingRecipe?.created_at||new Date().toISOString()
      };
      const recipeWarning=await saveNutritionRecipe(recipeRecord);if(recipeWarning)warnings.push(recipeWarning);
      recipePendingSave=false;editingRecipeId=null;
    } else {
      for (const entry of created) {
        const warning = await addEntry(entry);
        if (warning) warnings.push(warning);
      }
      entries = [...created, ...entries];
    }
    render();
    closeDialog("review-dialog");
    quickDescription.value = "";
    quickTime.value = dateTimeLocalValue();
    quickTimeManuallySet = false;
    quickMeal.value = byId<HTMLSelectElement>("review-meal").value;
    showToast(warnings[0] ?? `${created.length} ${created.length === 1 ? "food" : "foods"} added to your diary.`, warnings.length ? "error" : "success");
    if(recipeCalculation){await renderRecipeHistory();recipeCalculation=null;recipeIngredientResults=[];recipeDraft=null;}
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not save the estimate.", "error");
  } finally {
    if (saveButton) {
      saveButton.disabled = false;
      saveButton.textContent = "Save to diary";
    }
  }
}

async function removeFood(id: string): Promise<void> {
  const entry = historyEntries.find((item) => item.id === id) ?? entries.find((item) => item.id === id);
  if (!entry) return;
  if (!window.confirm(`Delete "${entry.name}" from your diary?`)) return;

  try {
    const warning = await deleteEntry(id);
    entries = entries.filter((item) => item.id !== id);
    render();
    showToast(warning ?? "Food entry deleted.", warning ? "error" : "success");
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not delete this food.", "error");
  }
}

function openGoalDialog(): void {
  byId<HTMLInputElement>("goal-input").value = String(calorieGoal);
  openDialog(goalDialog);
  window.setTimeout(() => byId<HTMLInputElement>("goal-input").focus(), 0);
}

async function saveGoal(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const goal = Number(byId<HTMLInputElement>("goal-input").value);
  if (!Number.isInteger(goal) || goal < 500 || goal > 10000) {
    showToast("Choose a goal between 500 and 10,000 kcal.", "error");
    return;
  }

  try {
    const warning = await persistGoal(goal);
    if (goalHistory[goalHistory.length - 1]?.goal !== goal) {
      goalHistory = [...goalHistory, { goal, effective_from: new Date().toISOString() }];
    }
    calorieGoal = goal;
    render();
    closeDialog("goal-dialog");
    showToast(warning ?? "Daily calorie goal updated.", warning ? "error" : "success");
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not save your goal.", "error");
  }
}

function bindEvents(): void {
  quickDate.addEventListener("change", () => {
    if (!quickDate.value) return;
    const time = quickTime.value.slice(11, 16) || "12:00";
    quickTime.value = `${quickDate.value}T${time}`;
    quickTimeManuallySet = true;
  });
  quickTime.addEventListener("input", () => {
    quickTimeManuallySet = true;
    if (quickTime.value) quickDate.value = quickTime.value.slice(0, 10);
  });
  quickForm.addEventListener("submit", (event) => void estimateFood(event));
  byId<HTMLButtonElement>("live-search-button").addEventListener("click", () => void searchLiveFood());
  byId<HTMLButtonElement>("recipe-builder-open").addEventListener("click", () => {
    recipeIngredientResults=[]; recipeDraft=null; recipeCalculation=null; recipePendingSave=false; editingRecipeId=null;
    byId<HTMLDivElement>("recipe-breakdown").replaceChildren();
    byId<HTMLDivElement>("recipe-breakdown").hidden=true;
    byId<HTMLElement>("recipe-status").textContent="Use 2–8 ingredients with explicit g or ml quantities. Each ingredient is estimated separately.";
    byId<HTMLButtonElement>("recipe-review").disabled=true;
    openDialog(recipeBuilderDialog);
    void renderRecipeHistory();
  });
  recipeBuilderForm.addEventListener("submit",event=>void calculateRecipeFromIngredients(event));
  byId<HTMLButtonElement>("recipe-review").addEventListener("click",reviewCalculatedRecipe);
  byId<HTMLDivElement>("recipe-history-list").addEventListener("click",event=>{
    const target=event.target;
    if(!(target instanceof HTMLElement))return;
    const editButton=target.closest<HTMLButtonElement>("[data-recipe-edit]");
    const deleteButton=target.closest<HTMLButtonElement>("[data-recipe-delete]");
    if(editButton){
      const record=savedRecipeRecords.find(item=>item.id===editButton.dataset.recipeEdit);
      if(!record)return;
      editingRecipeId=record.id; recipePendingSave=false; recipeCalculation=null; recipeDraft=null;
      byId<HTMLInputElement>("recipe-name").value=record.recipe_name;
      byId<HTMLInputElement>("recipe-servings").value=String(record.servings);
      byId<HTMLTextAreaElement>("recipe-ingredients").value=record.ingredients.map(item=>item.originalLine).join("\\n");
      byId<HTMLElement>("recipe-status").textContent="Edit the ingredient lines, then calculate again. Saving updates the existing recipe diary entry.";
      byId<HTMLButtonElement>("recipe-review").disabled=true;
      byId<HTMLDivElement>("recipe-breakdown").hidden=true;
      byId<HTMLTextAreaElement>("recipe-ingredients").focus();
      return;
    }
    if(deleteButton){
      const id=deleteButton.dataset.recipeDelete;
      if(id)void (async()=>{
        if(!window.confirm("Delete this saved recipe and its ingredient history? The diary entry will remain unchanged."))return;
        try{const warning=await deleteNutritionRecipe(id);await renderRecipeHistory();showToast(warning||"Recipe history deleted. The diary entry is unchanged.",warning?"error":"success");}
        catch(error){showToast(error instanceof Error?error.message:"Could not delete recipe.","error");}
      })();
    }
  });
  byId<HTMLButtonElement>("web-research-structure").addEventListener("click", () => void structureLiveResearch());
  entryForm.addEventListener("submit", (event) => void saveManualEntry(event));
  reviewForm.addEventListener("submit", (event) => void saveReview(event));
  goalForm.addEventListener("submit", (event) => void saveGoal(event));

  byId<HTMLButtonElement>("manual-add").addEventListener("click", () => openManualEntry());
  byId<HTMLButtonElement>("photo-add").addEventListener("click", () => photoInput.click());
  photoInput.addEventListener("change", () => void estimatePhoto());
  const historyDate = document.getElementById("history-date") as HTMLInputElement | null;
  const historySearch = document.getElementById("history-search") as HTMLInputElement | null;
  const historyClear = document.getElementById("history-clear") as HTMLButtonElement | null;
  historyDate?.addEventListener("change", () => { historyPage = 1; void renderHistory(); });
  let historySearchTimer: number | undefined;
  historySearch?.addEventListener("input", () => {
    window.clearTimeout(historySearchTimer);
    historySearchTimer = window.setTimeout(() => { historyPage = 1; void renderHistory(); }, 250);
  });
  historyClear?.addEventListener("click", () => {
    if (historyDate) historyDate.value = "";
    if (historySearch) historySearch.value = "";
    historyPage = 1;
    void renderHistory();
  });
  byId<HTMLButtonElement>("history-previous").addEventListener("click", () => {
    if (historyPage > 1) { historyPage -= 1; void renderHistory(); }
  });
  byId<HTMLButtonElement>("history-next").addEventListener("click", () => {
    historyPage += 1;
    void renderHistory();
  });
  byId<HTMLButtonElement>("empty-add").addEventListener("click", () => openManualEntry());
  byId<HTMLButtonElement>("goal-shortcut").addEventListener("click", openGoalDialog);
  byId<HTMLButtonElement>("edit-goal").addEventListener("click", openGoalDialog);
  byId<HTMLButtonElement>("goal-edit-small").addEventListener("click", openGoalDialog);
  byId<HTMLButtonElement>("daily-recap-close").addEventListener("click", () => {
    try { localStorage.setItem(DAILY_RECAP_DISMISSED_KEY, localDateKey(new Date())); } catch { /* no-op */ }
    closeDialog("daily-recap-dialog");
  });

  byId<HTMLButtonElement>("review-add-item").addEventListener("click", () => {
    const next = [...readReviewDrafts(), {
      name: "",
      amount: "",
      calories: 0,
      protein_g: 0,
      carbs_g: 0,
      fat_g: 0
    }];
    renderReviewItems(next);
    byId<HTMLDivElement>("review-items").querySelector<HTMLInputElement>(".review-item:last-child [data-review-field='name']")?.focus();
  });

  const openFoodActionMenu = (id: string) => {
    const entry = historyEntries.find((item) => item.id === id) ?? entries.find((item) => item.id === id);
    if (!entry) return;
    selectedFoodActionId = id;
    byId<HTMLElement>("food-action-name").textContent = entry.name;
    openDialog(foodActionDialog);
  };

  const bindFoodRowActions = (container: HTMLElement) => {
    container.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const row = target.closest<HTMLElement>("[data-entry-id]");
      if (row?.dataset.entryId) openFoodActionMenu(row.dataset.entryId);
    });
    container.addEventListener("keydown", (event) => {
      if (!(event instanceof KeyboardEvent) || (event.key !== "Enter" && event.key !== " ")) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const row = target.closest<HTMLElement>("[data-entry-id]");
      if (!row?.dataset.entryId) return;
      event.preventDefault();
      openFoodActionMenu(row.dataset.entryId);
    });
  };

  bindFoodRowActions(byId<HTMLDivElement>("day-timeline-list"));
  bindFoodRowActions(entriesList);

  foodActionDialog.querySelectorAll<HTMLButtonElement>("[data-food-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = selectedFoodActionId;
      const action = button.dataset.foodAction;
      if (!id) return;
      closeDialog("food-action-dialog");
      if (action === "edit") {
        const entry = historyEntries.find((item) => item.id === id) ?? entries.find((item) => item.id === id);
        if (entry) openManualEntry(entry);
      } else if (action === "delete") {
        void removeFood(id);
      }
      selectedFoodActionId = null;
    });
  });

  byId<HTMLDivElement>("review-items").addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const removeButton = target.closest<HTMLElement>("[data-remove-review]");
    if (!removeButton) return;
    const index = Number(removeButton.dataset.removeReview);
    renderReviewItems(readReviewDrafts().filter((_, itemIndex) => itemIndex !== index));
  });

  byId<HTMLDivElement>("review-items").addEventListener("input", updateReviewTotal);


  (["food-chart-period", "food-chart-metric", "food-chart-type", "food-chart-date"] as const).forEach((id) => {
    byId<HTMLElement>(id).addEventListener("change", renderFoodChart);
  });

  byId<HTMLInputElement>("goal-month-picker").addEventListener("change", renderMonthlyGoalCalendar);
  byId<HTMLButtonElement>("goal-month-previous").addEventListener("click", () => {
    const picker = byId<HTMLInputElement>("goal-month-picker");
    const date = new Date(picker.value + "-01T12:00:00");
    date.setMonth(date.getMonth() - 1);
    picker.value = date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0");
    renderMonthlyGoalCalendar();
  });
  byId<HTMLButtonElement>("goal-month-next").addEventListener("click", () => {
    const picker = byId<HTMLInputElement>("goal-month-picker");
    const date = new Date(picker.value + "-01T12:00:00");
    date.setMonth(date.getMonth() + 1);
    picker.value = date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0");
    renderMonthlyGoalCalendar();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-close]").forEach((button) => {
    button.addEventListener("click", () => {
      const dialogId = button.dataset.close;
      if (dialogId) closeDialog(dialogId);
    });
  });

  [entryDialog, reviewDialog, goalDialog, webResearchDialog, recipeBuilderDialog].forEach((dialog) => {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
  });
}

async function initialize(): Promise<void> {
  setQuickDefaults();
  bindEvents();

  try {
    const data = await loadTrackerData();
    entries = data.entries;
    calorieGoal = data.goal;
    goalHistory = data.goalHistory ?? [];
    render();
    window.setTimeout(showYesterdayRecap, 250);
    if (data.message) showToast(data.message, "error");
  } catch (error) {
    render();
    showToast(error instanceof Error ? error.message : "Your diary could not be loaded.", "error");
  }
}

void initialize();

