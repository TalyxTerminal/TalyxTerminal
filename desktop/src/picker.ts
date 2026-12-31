import path from "node:path";
import { dialog, type BrowserWindow } from "electron";
import { buildOpenDialogOptions, buildSaveDialogOptions, normalizePickOptions } from "./pickOptions";

export { normalizePickOptions, type NormalizedPickOptions, type PickMode } from "./pickOptions";

/** Open a native file, folder, or save-file dialog on Windows or macOS. */
export async function pickPath(rawOptions: unknown, owner?: BrowserWindow): Promise<string | null> {
  const options = normalizePickOptions(rawOptions);

  if (options.mode === "save_file") {
    const dialogOpts = buildSaveDialogOptions(options, process.platform);
    const result = owner
      ? await dialog.showSaveDialog(owner, dialogOpts)
      : await dialog.showSaveDialog(dialogOpts);
    if (result.canceled || !result.filePath) return null;
    let chosen = result.filePath;
    if (options.defaultExtension && !path.extname(chosen)) {
      chosen = `${chosen}.${options.defaultExtension}`;
    }
    return chosen;
  }

  const openOpts = buildOpenDialogOptions(options, process.platform);
  const result = owner
    ? await dialog.showOpenDialog(owner, openOpts)
    : await dialog.showOpenDialog(openOpts);
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0] ?? null;
}
