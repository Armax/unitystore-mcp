/**
 * Unity Package Extractor
 *
 * .unitypackage files are tar.gz archives with a specific internal structure:
 * - Each top-level folder is named by its asset GUID
 * - Inside each GUID folder:
 *   - pathname: text file with the asset's Unity project path (first line)
 *   - asset: the raw asset file data
 *   - asset.meta: Unity metadata file (GUID, import settings)
 *   - preview.png: optional preview thumbnail
 */

import { createReadStream } from "node:fs";
import { mkdir, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { join, dirname, extname, basename } from "node:path";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import * as tar from "tar";

export interface ExtractedAsset {
  guid: string;
  pathname: string;
  hasAsset: boolean;
  hasMeta: boolean;
  hasPreview: boolean;
  extension: string;
  category: AssetCategory;
}

export type AssetCategory =
  | "model"
  | "texture"
  | "material"
  | "shader"
  | "script"
  | "audio"
  | "animation"
  | "prefab"
  | "scene"
  | "font"
  | "other";

const MODEL_EXTENSIONS = new Set([
  ".fbx",
  ".obj",
  ".dae",
  ".3ds",
  ".blend",
  ".gltf",
  ".glb",
  ".stl",
  ".ply",
]);
const TEXTURE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".tga",
  ".bmp",
  ".psd",
  ".tiff",
  ".tif",
  ".gif",
  ".hdr",
  ".exr",
]);
const MATERIAL_EXTENSIONS = new Set([".mat"]);
const SHADER_EXTENSIONS = new Set([
  ".shader",
  ".cginc",
  ".hlsl",
  ".glsl",
  ".compute",
  ".shadergraph",
]);
const SCRIPT_EXTENSIONS = new Set([".cs", ".js", ".boo"]);
const AUDIO_EXTENSIONS = new Set([
  ".wav",
  ".mp3",
  ".ogg",
  ".aiff",
  ".aif",
  ".flac",
]);
const ANIMATION_EXTENSIONS = new Set([
  ".anim",
  ".controller",
  ".overrideController",
]);
const PREFAB_EXTENSIONS = new Set([".prefab"]);
const SCENE_EXTENSIONS = new Set([".unity"]);
const FONT_EXTENSIONS = new Set([".ttf", ".otf", ".fnt"]);

function categorizeAsset(ext: string): AssetCategory {
  ext = ext.toLowerCase();
  if (MODEL_EXTENSIONS.has(ext)) return "model";
  if (TEXTURE_EXTENSIONS.has(ext)) return "texture";
  if (MATERIAL_EXTENSIONS.has(ext)) return "material";
  if (SHADER_EXTENSIONS.has(ext)) return "shader";
  if (SCRIPT_EXTENSIONS.has(ext)) return "script";
  if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (ANIMATION_EXTENSIONS.has(ext)) return "animation";
  if (PREFAB_EXTENSIONS.has(ext)) return "prefab";
  if (SCENE_EXTENSIONS.has(ext)) return "scene";
  if (FONT_EXTENSIONS.has(ext)) return "font";
  return "other";
}

/**
 * Extract a .unitypackage file to a temporary directory,
 * then reconstruct the proper file structure.
 */
export async function extractUnityPackage(
  packagePath: string,
  outputDir: string
): Promise<ExtractedAsset[]> {
  // Phase 1: Extract the tar.gz to a temp directory
  const tempDir = join(outputDir, ".temp_extract");
  await mkdir(tempDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });

  // Extract the tar.gz archive
  await tar.extract({
    file: packagePath,
    cwd: tempDir,
    gzip: true,
  });

  // Phase 2: Parse the GUID folder structure and reconstruct paths
  const assets: ExtractedAsset[] = [];
  let entries: string[];

  try {
    entries = await readdir(tempDir);
  } catch {
    throw new Error(`Failed to read extracted contents at ${tempDir}`);
  }

  for (const guidFolder of entries) {
    if (guidFolder.startsWith(".")) continue;

    const guidPath = join(tempDir, guidFolder);
    const guidStat = await stat(guidPath).catch(() => null);
    if (!guidStat?.isDirectory()) continue;

    // Read the pathname file to get the asset's Unity path
    const pathnamePath = join(guidPath, "pathname");
    let pathname: string;
    try {
      const pathnameContent = await readFile(pathnamePath, "utf-8");
      pathname = pathnameContent.split("\n")[0].trim();
    } catch {
      // No pathname file, skip this entry
      continue;
    }

    if (!pathname) continue;

    // Check which files exist in this GUID folder
    const assetPath = join(guidPath, "asset");
    const metaPath = join(guidPath, "asset.meta");
    const previewPath = join(guidPath, "preview.png");

    const hasAsset = await Bun.file(assetPath).exists();
    const hasMeta = await Bun.file(metaPath).exists();
    const hasPreview = await Bun.file(previewPath).exists();

    const ext = extname(pathname).toLowerCase();
    const category = categorizeAsset(ext);

    assets.push({
      guid: guidFolder,
      pathname,
      hasAsset,
      hasMeta,
      hasPreview,
      extension: ext,
      category,
    });

    // Copy the asset file to the proper path in the output directory
    if (hasAsset) {
      const destPath = join(outputDir, pathname);
      await mkdir(dirname(destPath), { recursive: true });
      const assetData = await Bun.file(assetPath).arrayBuffer();
      await Bun.write(destPath, assetData);
    }

    // Also copy the meta file
    if (hasMeta) {
      const metaDest = join(outputDir, pathname + ".meta");
      await mkdir(dirname(metaDest), { recursive: true });
      const metaData = await Bun.file(metaPath).arrayBuffer();
      await Bun.write(metaDest, metaData);
    }

    // Copy preview if it exists
    if (hasPreview) {
      const previewDir = join(outputDir, ".previews");
      await mkdir(previewDir, { recursive: true });
      const previewDest = join(
        previewDir,
        `${guidFolder}_${basename(pathname, ext)}.png`
      );
      const previewData = await Bun.file(previewPath).arrayBuffer();
      await Bun.write(previewDest, previewData);
    }
  }

  // Cleanup temp directory
  try {
    const { rm } = await import("node:fs/promises");
    await rm(tempDir, { recursive: true, force: true });
  } catch {
    // Best effort cleanup
  }

  return assets;
}

/**
 * List the contents of a .unitypackage without extracting
 */
export async function listUnityPackageContents(
  packagePath: string
): Promise<ExtractedAsset[]> {
  const tempDir = join(dirname(packagePath), `.temp_list_${Date.now()}`);
  await mkdir(tempDir, { recursive: true });

  try {
    // Extract just the pathname files to read the structure
    await tar.extract({
      file: packagePath,
      cwd: tempDir,
      gzip: true,
      filter: (path) => {
        return path.endsWith("/pathname") || path.endsWith("\\pathname");
      },
    });

    const assets: ExtractedAsset[] = [];
    const entries = await readdir(tempDir);

    for (const guidFolder of entries) {
      if (guidFolder.startsWith(".")) continue;
      const guidPath = join(tempDir, guidFolder);
      const guidStat = await stat(guidPath).catch(() => null);
      if (!guidStat?.isDirectory()) continue;

      const pathnamePath = join(guidPath, "pathname");
      try {
        const pathnameContent = await readFile(pathnamePath, "utf-8");
        const pathname = pathnameContent.split("\n")[0].trim();
        if (!pathname) continue;

        const ext = extname(pathname).toLowerCase();
        assets.push({
          guid: guidFolder,
          pathname,
          hasAsset: true, // Assumed
          hasMeta: true, // Assumed
          hasPreview: false,
          extension: ext,
          category: categorizeAsset(ext),
        });
      } catch {
        continue;
      }
    }

    return assets;
  } finally {
    try {
      const { rm } = await import("node:fs/promises");
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup
    }
  }
}

/**
 * Get a summary of an extracted package's contents
 */
export function summarizeAssets(assets: ExtractedAsset[]): {
  total: number;
  byCategory: Record<AssetCategory, number>;
  models: string[];
  textures: string[];
  materials: string[];
} {
  const byCategory: Record<AssetCategory, number> = {
    model: 0,
    texture: 0,
    material: 0,
    shader: 0,
    script: 0,
    audio: 0,
    animation: 0,
    prefab: 0,
    scene: 0,
    font: 0,
    other: 0,
  };

  const models: string[] = [];
  const textures: string[] = [];
  const materials: string[] = [];

  for (const asset of assets) {
    byCategory[asset.category]++;
    if (asset.category === "model") models.push(asset.pathname);
    if (asset.category === "texture") textures.push(asset.pathname);
    if (asset.category === "material") materials.push(asset.pathname);
  }

  return {
    total: assets.length,
    byCategory,
    models,
    textures,
    materials,
  };
}
