import { AppearanceSettings } from "../models/AppearanceSettings.js";

// This setting controls presentation only. Account restrictions remain in
// accountExperience and must never depend on this switch.
function serializeAppearance(record) {
  // Older records predate this year's switch. Never render two holidays together.
  const showNewYearUi = record?.showNewYearUi ?? true;
  return {
    vimithaThemeEnabled: record?.vimithaThemeEnabled ?? true,
    showNewYearUi,
    showXmasUi: !showNewYearUi && (record?.showXmasUi ?? false),
    updatedAt: record?.updatedAt ?? null,
    updatedBy: record?.updatedBy ?? null,
  };
}

export async function readAppearance() {
  return serializeAppearance(await AppearanceSettings.findById("appearance").lean());
}

export async function updateAppearance(changes, adminEmail) {
  const settings = { ...changes };
  // Clear the previous Christmas default on the first New Year change, too.
  if (settings.showXmasUi === true) settings.showNewYearUi = false;
  else if (settings.showNewYearUi !== undefined) settings.showXmasUi = false;
  const record = await AppearanceSettings.findOneAndUpdate(
    { _id: "appearance" },
    { $set: { ...settings, updatedBy: adminEmail } },
    { upsert: true, returnDocument: "after", runValidators: true },
  ).lean();
  return serializeAppearance(record);
}
