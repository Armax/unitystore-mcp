/**
 * Asset Converter
 *
 * Converts Unity assets to web-compatible formats (primarily glTF/GLB for Three.js).
 *
 * Conversion strategies:
 * - FBX → glTF/GLB using FBX2glTF binary (must be installed)
 * - OBJ → usable directly in Three.js (OBJLoader)
 * - Textures (PNG/JPG/TGA/PSD) → PNG/JPG (web-compatible)
 * - Unity .mat files → JSON material descriptors for Three.js
 *
 * Unity Standard Shader → Three.js MeshStandardMaterial mapping:
 * - _MainTex → map (diffuse/albedo)
 * - _BumpMap → normalMap
 * - _MetallicGlossMap → metalnessMap (R channel = metalness)
 * - _Glossiness/_Smoothness → roughness = 1 - smoothness
 * - _OcclusionMap → aoMap
 * - _EmissionMap → emissiveMap
 * - _EmissionColor → emissive
 * - _Color → color
 */

import { readdir, stat, readFile, mkdir } from "node:fs/promises";
import { join, extname, basename, dirname, relative } from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

export interface ConversionResult {
  inputPath: string;
  outputPath: string;
  format: string;
  success: boolean;
  error?: string;
}

export interface MaterialDefinition {
  name: string;
  type: "MeshStandardMaterial";
  properties: {
    color?: [number, number, number];
    map?: string;
    normalMap?: string;
    normalScale?: number;
    metalnessMap?: string;
    metalness?: number;
    roughness?: number;
    aoMap?: string;
    emissiveMap?: string;
    emissive?: [number, number, number];
    alphaTest?: number;
    transparent?: boolean;
    opacity?: number;
  };
}

export interface ConversionSummary {
  models: ConversionResult[];
  textures: ConversionResult[];
  materials: MaterialDefinition[];
  errors: string[];
}

/**
 * Check if FBX2glTF is available
 */
async function hasFbx2Gltf(): Promise<string | null> {
  const candidates = ["FBX2glTF", "fbx2gltf", "FBX2glTF-linux-x64"];
  for (const cmd of candidates) {
    try {
      await execAsync(`which ${cmd} 2>/dev/null || where ${cmd} 2>nul`);
      return cmd;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Convert FBX file to glTF/GLB
 */
async function convertFbxToGltf(
  inputPath: string,
  outputDir: string
): Promise<ConversionResult> {
  const name = basename(inputPath, extname(inputPath));
  const outputPath = join(outputDir, `${name}.glb`);

  const fbx2gltf = await hasFbx2Gltf();
  if (!fbx2gltf) {
    return {
      inputPath,
      outputPath,
      format: "glb",
      success: false,
      error:
        "FBX2glTF not found. Install it: brew install fbx2gltf (macOS) or download from https://github.com/godotengine/FBX2glTF/releases",
    };
  }

  try {
    await mkdir(outputDir, { recursive: true });
    await execAsync(
      `"${fbx2gltf}" --binary --input "${inputPath}" --output "${outputPath}"`
    );
    return { inputPath, outputPath, format: "glb", success: true };
  } catch (e: any) {
    return {
      inputPath,
      outputPath,
      format: "glb",
      success: false,
      error: `FBX conversion failed: ${e.message}`,
    };
  }
}

/**
 * Convert TGA/PSD textures to PNG
 */
async function convertTexture(
  inputPath: string,
  outputDir: string
): Promise<ConversionResult> {
  const name = basename(inputPath, extname(inputPath));
  const ext = extname(inputPath).toLowerCase();
  const outputPath = join(outputDir, `${name}.png`);

  // PNG and JPG are already web-compatible
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg") {
    await mkdir(outputDir, { recursive: true });
    const data = await Bun.file(inputPath).arrayBuffer();
    await Bun.write(outputPath, data);
    return { inputPath, outputPath: ext === ".png" ? outputPath : join(outputDir, `${name}${ext}`), format: ext.slice(1), success: true };
  }

  // For TGA, PSD, HDR, EXR - try using sips (macOS) or ffmpeg
  if (ext === ".tga" || ext === ".bmp" || ext === ".tiff" || ext === ".tif") {
    try {
      await mkdir(outputDir, { recursive: true });
      // macOS sips can convert many image formats
      await execAsync(
        `sips -s format png "${inputPath}" --out "${outputPath}" 2>/dev/null`
      );
      return { inputPath, outputPath, format: "png", success: true };
    } catch {
      // Try ffmpeg as fallback
      try {
        await execAsync(
          `ffmpeg -y -i "${inputPath}" "${outputPath}" 2>/dev/null`
        );
        return { inputPath, outputPath, format: "png", success: true };
      } catch {
        return {
          inputPath,
          outputPath,
          format: "png",
          success: false,
          error: `Cannot convert ${ext} - install sips (macOS) or ffmpeg`,
        };
      }
    }
  }

  // HDR/EXR need special handling
  if (ext === ".hdr" || ext === ".exr") {
    return {
      inputPath,
      outputPath,
      format: "png",
      success: false,
      error: `${ext.toUpperCase()} conversion requires specialized tools. Use Three.js HDRLoader/EXRLoader directly.`,
    };
  }

  // PSD files
  if (ext === ".psd") {
    try {
      await mkdir(outputDir, { recursive: true });
      await execAsync(
        `sips -s format png "${inputPath}" --out "${outputPath}" 2>/dev/null`
      );
      return { inputPath, outputPath, format: "png", success: true };
    } catch {
      return {
        inputPath,
        outputPath,
        format: "png",
        success: false,
        error: `PSD conversion failed. Use Photoshop or GIMP to export as PNG.`,
      };
    }
  }

  return {
    inputPath,
    outputPath,
    format: "png",
    success: false,
    error: `Unsupported texture format: ${ext}`,
  };
}

/**
 * Parse a Unity .mat file (YAML) and convert to Three.js material definition
 *
 * Unity Standard Shader property mapping:
 * - _Color → color
 * - _MainTex → map (diffuse)
 * - _BumpMap → normalMap
 * - _BumpScale → normalScale
 * - _MetallicGlossMap → metalnessMap
 * - _Metallic → metalness
 * - _Glossiness → roughness (inverted: roughness = 1 - glossiness)
 * - _OcclusionMap → aoMap
 * - _EmissionMap → emissiveMap
 * - _EmissionColor → emissive
 * - _Cutoff → alphaTest
 */
export function parseUnityMaterial(
  content: string,
  textureLookup: Map<string, string>
): MaterialDefinition | null {
  try {
    // Extract material name
    const nameMatch = content.match(/m_Name:\s*(.+)/);
    const name = nameMatch ? nameMatch[1].trim() : "UnnamedMaterial";

    const mat: MaterialDefinition = {
      name,
      type: "MeshStandardMaterial",
      properties: {},
    };

    // Parse _Color
    const colorMatch = content.match(
      /_Color:\s*\{r:\s*([\d.]+),\s*g:\s*([\d.]+),\s*b:\s*([\d.]+),\s*a:\s*([\d.]+)\}/
    );
    if (colorMatch) {
      mat.properties.color = [
        parseFloat(colorMatch[1]),
        parseFloat(colorMatch[2]),
        parseFloat(colorMatch[3]),
      ];
      const alpha = parseFloat(colorMatch[4]);
      if (alpha < 1) {
        mat.properties.transparent = true;
        mat.properties.opacity = alpha;
      }
    }

    // Parse _EmissionColor
    const emissionMatch = content.match(
      /_EmissionColor:\s*\{r:\s*([\d.]+),\s*g:\s*([\d.]+),\s*b:\s*([\d.]+)/
    );
    if (emissionMatch) {
      const r = parseFloat(emissionMatch[1]);
      const g = parseFloat(emissionMatch[2]);
      const b = parseFloat(emissionMatch[3]);
      if (r > 0 || g > 0 || b > 0) {
        mat.properties.emissive = [r, g, b];
      }
    }

    // Parse float properties
    const floatSection = content.match(/m_Floats:([\s\S]*?)(?=m_Colors:|$)/);
    if (floatSection) {
      const metallicMatch = floatSection[1].match(
        /_Metallic:\s*([\d.]+)/
      );
      if (metallicMatch) {
        mat.properties.metalness = parseFloat(metallicMatch[1]);
      }

      const glossMatch = floatSection[1].match(
        /_Glossiness:\s*([\d.]+)/
      );
      if (glossMatch) {
        mat.properties.roughness = 1.0 - parseFloat(glossMatch[1]);
      }

      const bumpScaleMatch = floatSection[1].match(
        /_BumpScale:\s*([\d.]+)/
      );
      if (bumpScaleMatch) {
        mat.properties.normalScale = parseFloat(bumpScaleMatch[1]);
      }

      const cutoffMatch = floatSection[1].match(
        /_Cutoff:\s*([\d.]+)/
      );
      if (cutoffMatch) {
        const cutoff = parseFloat(cutoffMatch[1]);
        if (cutoff > 0) {
          mat.properties.alphaTest = cutoff;
        }
      }
    }

    // Parse texture references
    const texEnvSection = content.match(
      /m_TexEnvs:([\s\S]*?)(?=m_(?:Ints|Floats|Colors):|$)/
    );
    if (texEnvSection) {
      const texEntries = texEnvSection[1].matchAll(
        /-\s*(\w+):\s*\{m_Texture:\s*\{fileID:\s*(\d+),\s*guid:\s*([a-f0-9]+)/g
      );
      for (const match of texEntries) {
        const texName = match[1];
        const fileId = match[2];
        const guid = match[3];

        // Only process if texture is actually assigned (fileID != 0)
        if (fileId === "0") continue;

        const texPath = textureLookup.get(guid);
        if (!texPath) continue;

        switch (texName) {
          case "_MainTex":
            mat.properties.map = texPath;
            break;
          case "_BumpMap":
            mat.properties.normalMap = texPath;
            break;
          case "_MetallicGlossMap":
            mat.properties.metalnessMap = texPath;
            break;
          case "_OcclusionMap":
            mat.properties.aoMap = texPath;
            break;
          case "_EmissionMap":
            mat.properties.emissiveMap = texPath;
            break;
        }
      }
    }

    return mat;
  } catch {
    return null;
  }
}

/**
 * Convert all assets in an extracted Unity package directory to web-compatible formats
 */
export async function convertExtractedAssets(
  extractedDir: string,
  outputDir: string
): Promise<ConversionSummary> {
  await mkdir(outputDir, { recursive: true });

  const summary: ConversionSummary = {
    models: [],
    textures: [],
    materials: [],
    errors: [],
  };

  // Build a GUID → path lookup from .meta files for texture references
  const guidToPath = new Map<string, string>();
  await buildGuidLookup(extractedDir, extractedDir, guidToPath);

  // Recursively find and convert all files
  await processDirectory(
    extractedDir,
    extractedDir,
    outputDir,
    summary,
    guidToPath
  );

  // Write materials manifest
  if (summary.materials.length > 0) {
    const manifestPath = join(outputDir, "materials.json");
    await Bun.write(manifestPath, JSON.stringify(summary.materials, null, 2));
  }

  return summary;
}

async function buildGuidLookup(
  dir: string,
  rootDir: string,
  lookup: Map<string, string>
) {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const fullPath = join(dir, entry);
    const entryStat = await stat(fullPath).catch(() => null);
    if (!entryStat) continue;

    if (entryStat.isDirectory()) {
      await buildGuidLookup(fullPath, rootDir, lookup);
    } else if (entry.endsWith(".meta")) {
      try {
        const content = await readFile(fullPath, "utf-8");
        const guidMatch = content.match(/guid:\s*([a-f0-9]+)/);
        if (guidMatch) {
          const assetPath = fullPath.replace(/\.meta$/, "");
          const relPath = relative(rootDir, assetPath);
          lookup.set(guidMatch[1], relPath);
        }
      } catch {
        // Skip unreadable meta files
      }
    }
  }
}

async function processDirectory(
  dir: string,
  rootDir: string,
  outputDir: string,
  summary: ConversionSummary,
  guidToPath: Map<string, string>
) {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const fullPath = join(dir, entry);
    const entryStat = await stat(fullPath).catch(() => null);
    if (!entryStat) continue;

    if (entryStat.isDirectory()) {
      await processDirectory(fullPath, rootDir, outputDir, summary, guidToPath);
      continue;
    }

    const ext = extname(entry).toLowerCase();
    const relPath = relative(rootDir, fullPath);
    const outSubDir = join(outputDir, dirname(relPath));

    // Process 3D models
    if (ext === ".fbx") {
      const result = await convertFbxToGltf(fullPath, outSubDir);
      summary.models.push(result);
    } else if (ext === ".obj" || ext === ".gltf" || ext === ".glb") {
      // Copy directly - these formats work in Three.js
      await mkdir(outSubDir, { recursive: true });
      const data = await Bun.file(fullPath).arrayBuffer();
      const outPath = join(outSubDir, entry);
      await Bun.write(outPath, data);
      summary.models.push({
        inputPath: fullPath,
        outputPath: outPath,
        format: ext.slice(1),
        success: true,
      });
    }
    // Process textures
    else if (
      [
        ".png",
        ".jpg",
        ".jpeg",
        ".tga",
        ".psd",
        ".bmp",
        ".tiff",
        ".tif",
        ".hdr",
        ".exr",
      ].includes(ext)
    ) {
      const result = await convertTexture(fullPath, outSubDir);
      summary.textures.push(result);
    }
    // Process materials
    else if (ext === ".mat") {
      try {
        const content = await readFile(fullPath, "utf-8");
        const matDef = parseUnityMaterial(content, guidToPath);
        if (matDef) {
          summary.materials.push(matDef);
        }
      } catch (e: any) {
        summary.errors.push(`Failed to parse material ${relPath}: ${e.message}`);
      }
    }
    // Copy other useful files (audio, fonts)
    else if (
      [".wav", ".mp3", ".ogg", ".ttf", ".otf", ".json", ".xml", ".txt"].includes(
        ext
      )
    ) {
      await mkdir(outSubDir, { recursive: true });
      const data = await Bun.file(fullPath).arrayBuffer();
      await Bun.write(join(outSubDir, entry), data);
    }
  }
}

/**
 * Get a formatted report of conversion results
 */
export function formatConversionReport(summary: ConversionSummary): string {
  const lines: string[] = [];

  lines.push("=== Conversion Report ===\n");

  // Models
  const successModels = summary.models.filter((m) => m.success);
  const failedModels = summary.models.filter((m) => !m.success);
  lines.push(`Models: ${successModels.length} converted, ${failedModels.length} failed`);
  for (const m of successModels) {
    lines.push(`  [OK] ${basename(m.inputPath)} → ${basename(m.outputPath)}`);
  }
  for (const m of failedModels) {
    lines.push(`  [FAIL] ${basename(m.inputPath)}: ${m.error}`);
  }

  // Textures
  const successTex = summary.textures.filter((t) => t.success);
  const failedTex = summary.textures.filter((t) => !t.success);
  lines.push(
    `\nTextures: ${successTex.length} converted, ${failedTex.length} failed`
  );
  for (const t of failedTex) {
    lines.push(`  [FAIL] ${basename(t.inputPath)}: ${t.error}`);
  }

  // Materials
  lines.push(`\nMaterials: ${summary.materials.length} parsed`);
  for (const m of summary.materials) {
    lines.push(`  ${m.name} (${Object.keys(m.properties).length} properties)`);
  }

  // Errors
  if (summary.errors.length > 0) {
    lines.push(`\nErrors:`);
    for (const e of summary.errors) {
      lines.push(`  ${e}`);
    }
  }

  return lines.join("\n");
}
