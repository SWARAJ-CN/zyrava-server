import { AppearanceSettings } from "../models/AppearanceSettings.js";

// This setting controls presentation only. Account restrictions remain in
// accountExperience and must never depend on this switch.
function serializeAppearance(record) {
  return {
    vimithaThemeEnabled: record?.vimithaThemeEnabled ?? true,
    showXmasUi: record?.showXmasUi ?? true,
    updatedAt: record?.updatedAt ?? null,
    updatedBy: record?.updatedBy ?? null,
  };
}

export async function readAppearance() {
  return serializeAppearance(await AppearanceSettings.findById("appearance").lean());
}

export async function updateAppearance(changes, adminEmail) {
  const record = await AppearanceSettings.findOneAndUpdate(
    { _id: "appearance" },
    { $set: { ...changes, updatedBy: adminEmail } },
    { upsert: true, new: true, runValidators: true },
  ).lean();
  return serializeAppearance(record);
}
