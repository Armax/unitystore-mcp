#!/usr/bin/env bun

/**
 * Unity Asset Store MCP Server
 *
 * Provides tools for Claude Code and other AI agents to:
 * - Authenticate with Unity Asset Store
 * - Browse and search the store
 * - List purchased/owned assets
 * - Download .unitypackage files
 * - Extract package contents
 * - Convert assets to Three.js-compatible formats (glTF/GLB)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { UnityAssetStoreAPI } from "./unity-api.js";
import {
  extractUnityPackage,
  listUnityPackageContents,
  summarizeAssets,
} from "./extractor.js";
import {
  convertExtractedAssets,
  formatConversionReport,
} from "./converter.js";
import { join } from "node:path";
import { mkdir, readdir, stat, readFile } from "node:fs/promises";

// --- State ---
const api = new UnityAssetStoreAPI();
const dataDir =
  process.env.UNITY_MCP_DATA_DIR ||
  join(process.env.HOME || "/tmp", ".unity-mcp");

// Ensure data directory exists
await mkdir(dataDir, { recursive: true });
await mkdir(join(dataDir, "downloads"), { recursive: true });
await mkdir(join(dataDir, "extracted"), { recursive: true });
await mkdir(join(dataDir, "converted"), { recursive: true });

// --- Server ---
const server = new McpServer({
  name: "unity-asset-store",
  version: "1.0.0",
});

// =====================================================
// Tool: configure-auth
// =====================================================
server.tool(
  "configure-auth",
  "Configure Unity Asset Store authentication. You can provide your session token directly (from browser cookies after logging into assetstore.unity.com) or login with credentials. To get your session token: 1) Log into assetstore.unity.com in your browser 2) Open DevTools (F12) 3) Go to Application > Cookies 4) Copy the 'kharma_session' cookie value.",
  {
    method: z
      .enum(["session_token", "credentials", "auto_detect"])
      .describe("Authentication method"),
    sessionToken: z
      .string()
      .optional()
      .describe("Session token from browser cookies (kharma_session value)"),
    username: z.string().optional().describe("Unity account email"),
    password: z.string().optional().describe("Unity account password"),
  },
  async ({ method, sessionToken, username, password }) => {
    try {
      if (method === "session_token") {
        if (!sessionToken) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Error: sessionToken is required when using session_token method.\n\nYou can provide EITHER:\n1. The full Cookie header string from any authenticated request to assetstore.unity.com (copy from DevTools > Network > any request > Cookie header)\n2. A kharma_session cookie value (legacy)",
              },
            ],
          };
        }

        // Detect if this is a full cookie string (contains = and ;) or a simple session ID
        const isFullCookieString =
          sessionToken.includes("=") && sessionToken.includes(";");

        if (isFullCookieString) {
          // New storefront cookie-based auth
          api.setStorefrontCookies(sessionToken);

          // Try to verify by calling a storefront endpoint
          try {
            const cartData = await api.verifyStorefrontAuth();
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Authenticated with Unity Asset Store (storefront cookies).\n${cartData}`,
                },
              ],
            };
          } catch (e: any) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Cookies set, but verification returned: ${e.message}\nThe cookies might still work for listing assets.`,
                },
              ],
            };
          }
        } else {
          // Legacy kharma session ID
          api.setSession(sessionToken);
          try {
            const userInfo = await api.getUserOverview();
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Authenticated successfully!\nUser: ${JSON.stringify(userInfo).substring(0, 200)}`,
                },
              ],
            };
          } catch (e: any) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Session token set, but verification failed: ${e.message}\n\nIf you're using the new assetstore.unity.com site, you need to provide the FULL Cookie header string instead.\n\nHow to get it:\n1) Log into https://assetstore.unity.com\n2) Open DevTools (F12) → Network tab\n3) Click any request to assetstore.unity.com\n4) In the request headers, find "Cookie:" and copy the ENTIRE value`,
                },
              ],
            };
          }
        }
      }

      if (method === "credentials") {
        if (!username || !password) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Error: username and password are required when using credentials method",
              },
            ],
          };
        }
        const session = await api.login(username, password);
        return {
          content: [
            {
              type: "text" as const,
              text: `Login successful! Session: ${session.substring(0, 8)}...`,
            },
          ],
        };
      }

      if (method === "auto_detect") {
        const found = await api.tryLoadLocalSession();
        if (found) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Found and loaded Unity session from local Unity Editor preferences.",
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: "Could not auto-detect Unity session. Please use session_token method.\n\nHow to get your auth cookies:\n1) Log into https://assetstore.unity.com in your browser\n2) Open DevTools (F12) → Network tab\n3) Click any request to assetstore.unity.com\n4) In the request headers, find \"Cookie:\" and copy the ENTIRE value\n5) Use configure-auth with method 'session_token' and paste the full cookie string",
            },
          ],
        };
      }

      return {
        content: [
          { type: "text" as const, text: "Unknown authentication method" },
        ],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Authentication failed: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: search-assets
// =====================================================
server.tool(
  "search-assets",
  "Search the Unity Asset Store for assets. Returns asset names, IDs, publishers, and ratings.",
  {
    query: z.string().describe("Search query"),
    categories: z
      .array(z.string())
      .optional()
      .describe(
        "Filter by categories (e.g., '3D Models', 'Textures & Materials')"
      ),
    limit: z
      .number()
      .optional()
      .default(20)
      .describe("Maximum results to return"),
    offset: z.number().optional().default(0).describe("Results offset"),
  },
  async ({ query, categories, limit, offset }) => {
    try {
      const results = await api.searchAssets(query, {
        categories,
        limit,
        offset,
      });

      if (results.assets.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No assets found for query: "${query}"`,
            },
          ],
        };
      }

      // Enrich with package-level details (fetch overviews in parallel)
      const enriched = await Promise.all(
        results.assets.map((asset) => api.getPackageOverview(asset.id))
      );

      const lines = [
        `Found ${results.total} matching assets (showing ${results.assets.length} packages):`,
        "",
      ];

      for (let i = 0; i < results.assets.length; i++) {
        const overview = enriched[i];
        const fallback = results.assets[i];
        const asset = overview || fallback;

        lines.push(
          `[${asset.id}] ${asset.name}`,
          asset.publisher ? `  Publisher: ${asset.publisher}` : "",
          asset.category ? `  Category: ${asset.category}` : "",
          asset.size ? `  Size: ${asset.size}` : "",
          asset.rating ? `  Rating: ${asset.rating}/5` : "",
          asset.link ? `  Link: ${asset.link}` : "",
          ""
        );
      }

      return {
        content: [{ type: "text" as const, text: lines.filter(Boolean).join("\n") }],
      };
    } catch (e: any) {
      return {
        content: [
          { type: "text" as const, text: `Search failed: ${e.message}` },
        ],
      };
    }
  }
);

// =====================================================
// Tool: get-asset-details
// =====================================================
server.tool(
  "get-asset-details",
  "Get detailed information about specific Unity Asset Store assets by their IDs, including purchase status.",
  {
    assetIds: z
      .array(z.string())
      .describe("Array of asset IDs to look up"),
  },
  async ({ assetIds }) => {
    try {
      const assets = await api.getAssetDetails(assetIds);

      if (assets.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No assets found with the provided IDs.",
            },
          ],
        };
      }

      const lines: string[] = [];
      for (const asset of assets) {
        lines.push(
          `=== ${asset.name} (ID: ${asset.id}) ===`,
          `Publisher: ${asset.publisher}`,
          `Category: ${asset.category}`,
          `Version: ${asset.version}`,
          `Size: ${asset.size}`,
          `Purchased: ${asset.isPurchased ? "Yes" : "No"}`,
          asset.link ? `Link: ${asset.link}` : "",
          asset.description
            ? `Description: ${asset.description.substring(0, 300)}...`
            : "",
          ""
        );
      }

      return {
        content: [{ type: "text" as const, text: lines.filter(Boolean).join("\n") }],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Failed to get asset details: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: list-my-assets
// =====================================================
server.tool(
  "list-my-assets",
  "List your purchased/owned Unity Asset Store packages. Requires authentication via configure-auth first with your full browser Cookie string.",
  {},
  async () => {
    try {
      if (!api.isAuthenticated) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Not authenticated. Use configure-auth first.\n\nHow to get your auth cookies:\n1) Log into https://assetstore.unity.com in your browser\n2) Open DevTools (F12) → Network tab\n3) Click any request to assetstore.unity.com\n4) Find the 'Cookie:' header and copy the ENTIRE value\n5) Use configure-auth with method 'session_token' and paste it as sessionToken",
            },
          ],
        };
      }

      const results = await api.getMyAssets();

      if (results.assets.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No purchased assets found. Make sure you're authenticated with the correct account.",
            },
          ],
        };
      }

      const lines = [
        `Your Assets (${results.assets.length} of ${results.total} total):`,
        "",
      ];

      for (const asset of results.assets) {
        lines.push(
          `[${asset.id}] ${asset.name}`,
          asset.publisher ? `  Publisher: ${asset.publisher}` : "",
          asset.category ? `  Category: ${asset.category}` : "",
          asset.size ? `  Size: ${asset.size}` : "",
          asset.link ? `  Link: ${asset.link}` : "",
          ""
        );
      }

      if (results.total > results.assets.length) {
        lines.push(
          `Showing ${results.assets.length} of ${results.total} total assets.`,
          `Note: The first 25 assets are loaded from the server-rendered page.`
        );
      }

      return {
        content: [
          { type: "text" as const, text: lines.filter(Boolean).join("\n") },
        ],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Failed to list your assets: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: download-asset
// =====================================================
server.tool(
  "download-asset",
  "Download a Unity Asset Store package (.unitypackage) by its package ID. Requires authentication. The package is saved to the local data directory.",
  {
    packageId: z
      .string()
      .describe("The package/asset ID to download"),
  },
  async ({ packageId }) => {
    try {
      if (!api.isAuthenticated) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Not authenticated. Use configure-auth first.",
            },
          ],
        };
      }

      const downloadDir = join(dataDir, "downloads");
      const outputPath = await api.downloadPackage(packageId, downloadDir);

      const file = Bun.file(outputPath);
      const size = file.size;
      const sizeMB = (size / (1024 * 1024)).toFixed(2);

      return {
        content: [
          {
            type: "text" as const,
            text: `Package downloaded successfully!\nPath: ${outputPath}\nSize: ${sizeMB} MB\n\nUse extract-package to extract it, then convert-assets to convert to Three.js formats.`,
          },
        ],
      };
    } catch (e: any) {
      return {
        content: [
          { type: "text" as const, text: `Download failed: ${e.message}` },
        ],
      };
    }
  }
);

// =====================================================
// Tool: list-local-packages
// =====================================================
server.tool(
  "list-local-packages",
  "List Unity packages cached locally by the Unity Editor, plus any packages downloaded through this MCP. These can be extracted and converted without needing to download them again.",
  {},
  async () => {
    try {
      // List packages from Unity Editor cache
      const cachedPackages = await api.listLocalPackages();

      // List packages in our download directory
      const downloadDir = join(dataDir, "downloads");
      const downloadedPackages: {
        path: string;
        name: string;
        size: number;
      }[] = [];

      try {
        const entries = await readdir(downloadDir);
        for (const entry of entries) {
          if (!entry.endsWith(".unitypackage")) continue;
          const fullPath = join(downloadDir, entry);
          const fileStat = await stat(fullPath);
          downloadedPackages.push({
            path: fullPath,
            name: entry.replace(".unitypackage", ""),
            size: fileStat.size,
          });
        }
      } catch {
        // Download directory might not exist yet
      }

      const lines: string[] = [];

      if (cachedPackages.length > 0) {
        lines.push(
          `=== Unity Editor Cached Packages (${cachedPackages.length}) ===`
        );
        for (const pkg of cachedPackages) {
          const sizeMB = (pkg.size / (1024 * 1024)).toFixed(2);
          lines.push(
            `  ${pkg.name} (${pkg.publisher}) - ${sizeMB} MB`,
            `    Path: ${pkg.path}`
          );
        }
        lines.push("");
      }

      if (downloadedPackages.length > 0) {
        lines.push(
          `=== Downloaded Packages (${downloadedPackages.length}) ===`
        );
        for (const pkg of downloadedPackages) {
          const sizeMB = (pkg.size / (1024 * 1024)).toFixed(2);
          lines.push(
            `  ${pkg.name} - ${sizeMB} MB`,
            `    Path: ${pkg.path}`
          );
        }
      }

      if (lines.length === 0) {
        lines.push(
          "No local packages found.",
          "",
          "Unity Editor cache locations checked:",
          "  macOS: ~/Library/Unity/Asset Store-5.x/",
          "  Windows: %APPDATA%/Unity/Asset Store-5.x/",
          "  Linux: ~/.local/share/unity3d/Asset Store-5.x/",
          "",
          "Use download-asset to download packages from the store."
        );
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Failed to list packages: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: inspect-package
// =====================================================
server.tool(
  "inspect-package",
  "List the contents of a .unitypackage file without extracting it. Shows all assets with their types and paths.",
  {
    packagePath: z
      .string()
      .describe("Path to the .unitypackage file"),
  },
  async ({ packagePath }) => {
    try {
      const assets = await listUnityPackageContents(packagePath);
      const summary = summarizeAssets(assets);

      const lines = [
        `=== Package Contents ===`,
        `Total assets: ${summary.total}`,
        "",
        "By category:",
      ];

      for (const [cat, count] of Object.entries(summary.byCategory)) {
        if (count > 0) {
          lines.push(`  ${cat}: ${count}`);
        }
      }

      if (summary.models.length > 0) {
        lines.push("", "3D Models:");
        for (const m of summary.models.slice(0, 50)) {
          lines.push(`  ${m}`);
        }
        if (summary.models.length > 50) {
          lines.push(`  ... and ${summary.models.length - 50} more`);
        }
      }

      if (summary.textures.length > 0) {
        lines.push("", `Textures: ${summary.textures.length} files`);
        for (const t of summary.textures.slice(0, 20)) {
          lines.push(`  ${t}`);
        }
        if (summary.textures.length > 20) {
          lines.push(`  ... and ${summary.textures.length - 20} more`);
        }
      }

      if (summary.materials.length > 0) {
        lines.push("", `Materials: ${summary.materials.length} files`);
        for (const m of summary.materials.slice(0, 20)) {
          lines.push(`  ${m}`);
        }
        if (summary.materials.length > 20) {
          lines.push(`  ... and ${summary.materials.length - 20} more`);
        }
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Failed to inspect package: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: extract-package
// =====================================================
server.tool(
  "extract-package",
  "Extract a .unitypackage file to disk with proper directory structure. Assets are organized by their original Unity project paths.",
  {
    packagePath: z
      .string()
      .describe("Path to the .unitypackage file"),
    outputDir: z
      .string()
      .optional()
      .describe(
        "Output directory (default: auto-generated in data dir)"
      ),
  },
  async ({ packagePath, outputDir }) => {
    try {
      const pkgName = packagePath
        .split("/")
        .pop()
        ?.replace(".unitypackage", "") || "package";
      const extractDir =
        outputDir || join(dataDir, "extracted", `${pkgName}_${Date.now()}`);

      const assets = await extractUnityPackage(packagePath, extractDir);
      const summary = summarizeAssets(assets);

      const lines = [
        `Package extracted successfully!`,
        `Output: ${extractDir}`,
        `Total assets: ${summary.total}`,
        "",
        "By category:",
      ];

      for (const [cat, count] of Object.entries(summary.byCategory)) {
        if (count > 0) {
          lines.push(`  ${cat}: ${count}`);
        }
      }

      lines.push(
        "",
        `Use convert-assets to convert 3D models and textures to Three.js-compatible formats.`,
        `  Input directory: ${extractDir}`
      );

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Extraction failed: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: convert-assets
// =====================================================
server.tool(
  "convert-assets",
  "Convert extracted Unity assets to web-compatible formats for Three.js. Converts FBX→glTF/GLB (requires FBX2glTF), processes textures to PNG/JPG, and parses Unity materials into Three.js MeshStandardMaterial definitions.",
  {
    inputDir: z
      .string()
      .describe("Path to extracted Unity package directory"),
    outputDir: z
      .string()
      .optional()
      .describe("Output directory for converted assets"),
  },
  async ({ inputDir, outputDir }) => {
    try {
      const outDir =
        outputDir ||
        join(
          dataDir,
          "converted",
          `${inputDir.split("/").pop()}_converted_${Date.now()}`
        );

      const summary = await convertExtractedAssets(inputDir, outDir);
      const report = formatConversionReport(summary);

      return {
        content: [
          {
            type: "text" as const,
            text: `Conversion complete!\nOutput: ${outDir}\n\n${report}`,
          },
        ],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Conversion failed: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: list-extracted
// =====================================================
server.tool(
  "list-extracted",
  "List all extracted and converted asset directories.",
  {},
  async () => {
    try {
      const lines: string[] = [];

      // List extracted directories
      const extractedDir = join(dataDir, "extracted");
      try {
        const extracted = await readdir(extractedDir);
        if (extracted.length > 0) {
          lines.push(`=== Extracted Packages ===`);
          for (const dir of extracted) {
            const fullPath = join(extractedDir, dir);
            const dirStat = await stat(fullPath).catch(() => null);
            if (dirStat?.isDirectory()) {
              lines.push(`  ${dir}`);
              lines.push(`    Path: ${fullPath}`);
            }
          }
          lines.push("");
        }
      } catch {
        // Directory might not exist
      }

      // List converted directories
      const convertedDir = join(dataDir, "converted");
      try {
        const converted = await readdir(convertedDir);
        if (converted.length > 0) {
          lines.push(`=== Converted Assets ===`);
          for (const dir of converted) {
            const fullPath = join(convertedDir, dir);
            const dirStat = await stat(fullPath).catch(() => null);
            if (dirStat?.isDirectory()) {
              lines.push(`  ${dir}`);
              lines.push(`    Path: ${fullPath}`);
            }
          }
        }
      } catch {
        // Directory might not exist
      }

      if (lines.length === 0) {
        lines.push(
          "No extracted or converted assets found.",
          `Data directory: ${dataDir}`
        );
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Failed to list: ${e.message}`,
          },
        ],
      };
    }
  }
);

// =====================================================
// Tool: browse-files
// =====================================================
server.tool(
  "browse-files",
  "Browse files in an extracted or converted asset directory. Useful for exploring what's available before using assets in your project.",
  {
    directory: z.string().describe("Directory path to browse"),
    pattern: z
      .string()
      .optional()
      .describe("Glob pattern to filter files (e.g., '**/*.glb', '**/*.png')"),
    maxDepth: z
      .number()
      .optional()
      .default(3)
      .describe("Maximum directory depth to traverse"),
  },
  async ({ directory, pattern, maxDepth }) => {
    try {
      const lines: string[] = [`=== ${directory} ===`, ""];

      if (pattern) {
        const glob = new Bun.Glob(pattern);
        const matches: string[] = [];
        for await (const entry of glob.scan({ cwd: directory })) {
          matches.push(entry);
          if (matches.length > 200) break;
        }
        lines.push(`Files matching "${pattern}":`);
        for (const m of matches) {
          lines.push(`  ${m}`);
        }
        if (matches.length === 0) {
          lines.push("  No matches found.");
        }
      } else {
        // List directory tree up to maxDepth
        await listDirTree(directory, "", 0, maxDepth, lines);
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
      };
    } catch (e: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Failed to browse: ${e.message}`,
          },
        ],
      };
    }
  }
);

async function listDirTree(
  dir: string,
  prefix: string,
  depth: number,
  maxDepth: number,
  lines: string[]
) {
  if (depth >= maxDepth) {
    lines.push(`${prefix}...`);
    return;
  }

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  entries.sort();
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const fullPath = join(dir, entry);
    const entryStat = await stat(fullPath).catch(() => null);
    if (!entryStat) continue;

    if (entryStat.isDirectory()) {
      lines.push(`${prefix}${entry}/`);
      await listDirTree(fullPath, prefix + "  ", depth + 1, maxDepth, lines);
    } else {
      const sizeMB = (entryStat.size / (1024 * 1024)).toFixed(2);
      lines.push(`${prefix}${entry} (${sizeMB} MB)`);
    }
  }
}

// =====================================================
// Start the server
// =====================================================
const transport = new StdioServerTransport();
await server.connect(transport);
