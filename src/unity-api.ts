/**
 * Unity Asset Store API Client
 *
 * Based on reverse-engineered endpoints from Unity's internal AssetStoreClient.cs
 * Base URL: https://kharma.unity3d.com
 *
 * Authentication uses X-Unity-Session header with session ID.
 * Sessions can be obtained by logging in with Unity credentials or
 * by reusing a saved session from the Unity Editor.
 */

const ASSET_STORE_BASE = "https://kharma.unity3d.com";
const STOREFRONT_BASE = "https://assetstore.unity.com";
const UNAUTHENTICATED_SESSION = "26c4202eb475d02864b40827dfff11a14657aa41";
const UNITY_VERSION = "2022.3.0f1"; // Default version for API compat

export interface AssetInfo {
  id: string;
  name: string;
  description: string;
  publisher: string;
  category: string;
  version: string;
  size: string;
  icon: string;
  link: string;
  rating?: number;
  isPurchased?: boolean;
}

export interface DownloadInfo {
  url: string;
  key: string;
  filename: string;
}

export interface UserInfo {
  username: string;
  email: string;
  accessToken?: string;
}

export interface SearchResult {
  total: number;
  assets: AssetInfo[];
}

export class UnityAssetStoreAPI {
  private sessionId: string = "";
  private token: string = "";
  private storefrontCookies: string = "";
  private csrfToken: string = "";
  private genesisAccessToken: string = "";
  private kharmaSession: string = "";

  constructor() {}

  get isAuthenticated(): boolean {
    return this.sessionId.length > 0 || this.storefrontCookies.length > 0;
  }

  get hasStorefrontAuth(): boolean {
    return this.storefrontCookies.length > 0;
  }

  /**
   * Set the session ID directly (old kharma method)
   */
  setSession(sessionId: string, token: string = "") {
    this.sessionId = sessionId;
    this.token = token;
  }

  /**
   * Set storefront auth using cookies from the new assetstore.unity.com site.
   * Accepts the full cookie string from any authenticated request.
   */
  setStorefrontCookies(cookies: string) {
    this.storefrontCookies = cookies;

    // Extract CSRF token if present
    const csrfMatch = cookies.match(/_csrf=([^;]+)/);
    if (csrfMatch) {
      this.csrfToken = csrfMatch[1];
    }
  }

  /**
   * Fetch the genesis access token from the storefront session.
   */
  async fetchGenesisToken(): Promise<string> {
    if (this.genesisAccessToken) return this.genesisAccessToken;

    const data = await this.storefrontGet("/api/auth/session");
    const token = data?.accessToken?.genesis_access_token;
    if (token) {
      this.genesisAccessToken = token;
      return token;
    }
    throw new Error("Could not get genesis access token from session.");
  }

  /**
   * Exchange the genesis access token for a kharma session token.
   * This is required for authenticated kharma API calls (e.g. downloads).
   * The kharma login endpoint accepts the genesis token via user_access_token param
   * and returns an authenticated kharma session string.
   */
  async fetchKharmaSession(): Promise<string> {
    if (this.kharmaSession) return this.kharmaSession;

    const genesisToken = await this.fetchGenesisToken();
    const url = `${ASSET_STORE_BASE}/login?user_access_token=${encodeURIComponent(genesisToken)}`;
    const response = await fetch(url);
    const text = await response.text();

    if (!response.ok || !text || text === UNAUTHENTICATED_SESSION) {
      throw new Error("Failed to exchange genesis token for kharma session.");
    }

    this.kharmaSession = text.trim();
    return this.kharmaSession;
  }

  /**
   * Verify storefront auth by calling a simple authenticated endpoint
   * and also establish kharma session for downloads.
   */
  async verifyStorefrontAuth(): Promise<string> {
    const data = await this.storefrontGet("/api/carts/user");

    // Establish kharma session for downloads (genesis token → kharma session)
    try {
      await this.fetchKharmaSession();
    } catch {
      // Not critical for verification
    }

    return `Storefront auth verified. Cart data: ${JSON.stringify(data).substring(0, 200)}`;
  }

  /**
   * Try to find Unity Editor session from local prefs
   * On macOS: ~/Library/Unity/Asset Store-5.x/ contains cached packages
   * The session is stored in Unity's EditorPrefs
   */
  async tryLoadLocalSession(): Promise<boolean> {
    const home = process.env.HOME || process.env.USERPROFILE || "";

    // Try to read Unity's editor prefs for the kharma session
    const possiblePaths = [
      `${home}/Library/Preferences/com.unity3d.UnityEditor5.x.plist`,
      `${home}/.local/share/unity3d/prefs`,
      `${home}/AppData/Roaming/Unity/Editor-5.x/Preferences/EditorPrefs`,
    ];

    for (const path of possiblePaths) {
      try {
        const file = Bun.file(path);
        if (await file.exists()) {
          const content = await file.text();
          // Look for kharma.sessionid in the prefs
          const match = content.match(
            /kharma\.sessionid[^a-f0-9]*([a-f0-9]{40})/i
          );
          if (match) {
            this.sessionId = match[1];
            return true;
          }
        }
      } catch {
        // Continue to next path
      }
    }
    return false;
  }

  /**
   * Login with Unity credentials
   */
  async login(username: string, password: string): Promise<string> {
    const url = `${ASSET_STORE_BASE}/login?skip_terms=1`;
    const sessionHeader = `${UNAUTHENTICATED_SESSION}${this.token}`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "X-Unity-Session": sessionHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: `user=${encodeURIComponent(username)}&pass=${encodeURIComponent(password)}`,
    });

    const text = await response.text();

    if (text.startsWith("<!DOCTYPE")) {
      throw new Error("Login failed: received HTML instead of session token");
    }

    // Check if the response contains an error
    try {
      const json = JSON.parse(text);
      if (json.error) {
        throw new Error(`Login failed: ${json.error}`);
      }
      // Successful login returns session info
      if (json.xunitysession) {
        this.sessionId = json.xunitysession;
        return this.sessionId;
      }
    } catch (e) {
      if (e instanceof SyntaxError) {
        // Response might be the session ID itself
        if (/^[a-f0-9]{40}$/i.test(text.trim())) {
          this.sessionId = text.trim();
          return this.sessionId;
        }
      }
      throw e;
    }

    // If we get an email back, it means the existing session is valid
    if (text.includes("@")) {
      return this.sessionId;
    }

    // Otherwise the response is the new session ID
    this.sessionId = text.trim();
    return this.sessionId;
  }

  /**
   * Try to reuse a saved session
   */
  async reuseSession(savedSessionId: string): Promise<boolean> {
    const url = `${ASSET_STORE_BASE}/login?skip_terms=1&reuse_session=${savedSessionId}`;
    const sessionHeader = `${UNAUTHENTICATED_SESSION}${this.token}`;

    try {
      const response = await fetch(url, {
        headers: {
          "X-Unity-Session": sessionHeader,
        },
      });

      const text = await response.text();
      if (text.startsWith("<!DOCTYPE")) return false;

      // If response contains an email, session is valid
      if (text.includes("@")) {
        this.sessionId = savedSessionId;
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private buildApiUrl(path: string): string {
    return `${ASSET_STORE_BASE}/api${path}.json?unityversion=${UNITY_VERSION}&skip_terms=1`;
  }

  private buildSearchUrl(path: string): string {
    return `${ASSET_STORE_BASE}/public-api${path}.json?unityversion=${UNITY_VERSION}&skip_terms=1`;
  }

  private getHeaders(): Record<string, string> {
    // If we have an authenticated kharma session (from genesis token exchange), use it
    if (this.kharmaSession) {
      return {
        "X-Unity-Session": this.kharmaSession,
        Accept: "application/json",
      };
    }
    // Otherwise fall back to legacy X-Unity-Session with session ID + token
    const session = this.sessionId || UNAUTHENTICATED_SESSION;
    return {
      "X-Unity-Session": `${session}${this.token}`,
      Accept: "application/json",
    };
  }

  private async apiGet(url: string): Promise<any> {
    const response = await fetch(url, {
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(
        `API request failed: ${response.status} ${response.statusText}`
      );
    }

    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON response: ${text.substring(0, 200)}`);
    }
  }

  /**
   * Make authenticated request to the new storefront API (assetstore.unity.com)
   */
  private async storefrontGet(path: string): Promise<any> {
    if (!this.storefrontCookies) {
      throw new Error("Storefront auth required. Use configure-auth with your browser cookies.");
    }

    const url = `${STOREFRONT_BASE}${path}`;
    const response = await fetch(url, {
      headers: {
        Cookie: this.storefrontCookies,
        Accept: "application/json",
        Referer: `${STOREFRONT_BASE}/`,
      },
    });

    if (!response.ok) {
      throw new Error(
        `Storefront API request failed: ${response.status} ${response.statusText}`
      );
    }

    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON response from storefront: ${text.substring(0, 200)}`);
    }
  }

  /**
   * Get user overview / account info
   */
  async getUserOverview(): Promise<any> {
    return this.apiGet(this.buildApiUrl("/user/overview"));
  }

  /**
   * Search assets on the store
   *
   * The kharma search API returns results grouped by category (free/paid).
   * Each group contains individual asset file matches (FBX, prefab, etc).
   * We deduplicate by package_id to return unique packages.
   */
  async searchAssets(
    query: string,
    options: {
      categories?: string[];
      labels?: string[];
      offset?: number;
      limit?: number;
    } = {}
  ): Promise<SearchResult> {
    let url = this.buildSearchUrl("/search/assets");
    url += `&q=${encodeURIComponent(query)}`;

    if (options.categories?.length) {
      url += `&c=${encodeURIComponent(options.categories.join(","))}`;
    }
    if (options.labels?.length) {
      url += `&l=${encodeURIComponent(options.labels.join(","))}`;
    }
    if (options.offset !== undefined) {
      url += `&O=${options.offset}`;
    }
    if (options.limit !== undefined) {
      url += `&N=${options.limit}`;
    }

    const data = await this.apiGet(url);

    // The search API returns: { groups: [{ matches: [...], label, total_found }] }
    // Each match has: name, id, package_id, static_preview_url
    // We deduplicate by package_id to show unique packages
    const seenPackages = new Map<
      number,
      { packageId: number; assetNames: string[]; groupLabel: string; previewUrl: string }
    >();
    let totalFound = 0;

    if (data.groups) {
      for (const group of data.groups) {
        totalFound += group.total_found || 0;
        if (group.matches) {
          for (const match of group.matches) {
            const pkgId = match.package_id;
            if (!seenPackages.has(pkgId)) {
              seenPackages.set(pkgId, {
                packageId: pkgId,
                assetNames: [match.name],
                groupLabel: group.label || group.name || "",
                previewUrl: match.static_preview_url || "",
              });
            } else {
              seenPackages.get(pkgId)!.assetNames.push(match.name);
            }
          }
        }
      }
    }

    const limit = options.limit || 20;
    const packages = Array.from(seenPackages.values()).slice(0, limit);

    const assets: AssetInfo[] = packages.map((pkg) => ({
      id: String(pkg.packageId),
      name: pkg.assetNames[0],
      description:
        pkg.assetNames.length > 1
          ? `Contains: ${pkg.assetNames.slice(0, 5).join(", ")}${pkg.assetNames.length > 5 ? ` and ${pkg.assetNames.length - 5} more` : ""}`
          : "",
      publisher: "",
      category: pkg.groupLabel,
      version: "",
      size: "",
      icon: pkg.previewUrl,
      link: `https://assetstore.unity.com/packages/slug/${pkg.packageId}`,
      rating: undefined,
    }));

    return {
      total: totalFound,
      assets,
    };
  }

  /**
   * Get detailed information about a single package using content/overview endpoint
   */
  async getPackageOverview(packageId: string): Promise<AssetInfo | null> {
    try {
      const url = this.buildApiUrl(`/en-US/content/overview/${packageId}`);
      const data = await this.apiGet(url);

      if (!data.content) return null;

      const c = data.content;
      // Strip HTML from description
      const descText = (c.optional_description || "")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      return {
        id: String(c.id),
        name: c.title || c.slug || "",
        description: descText.substring(0, 500),
        publisher: c.publisher?.label || "",
        category: c.category?.label || "",
        version: c.version || "",
        size: c.sizetext || "",
        icon: c.icon || "",
        link: c.slug
          ? `https://assetstore.unity.com/packages/${c.slug}`
          : `https://assetstore.unity.com/packages/slug/${c.id}`,
        rating: c.rating?.average ? parseFloat(c.rating.average) : undefined,
        isPurchased: c.purchased === true || c.purchased === "true",
      };
    } catch {
      return null;
    }
  }

  /**
   * Get details for specific assets by ID
   * Uses content/overview for each package to get rich details.
   * Also tries assets/list if authenticated for purchase status.
   */
  async getAssetDetails(assetIds: string[]): Promise<AssetInfo[]> {
    // Fetch package overviews in parallel
    const overviews = await Promise.all(
      assetIds.map((id) => this.getPackageOverview(id))
    );

    // If authenticated, also try assets/list for purchase status
    if (this.isAuthenticated) {
      try {
        const idParams = assetIds.map((id) => `id=${id}`).join("&");
        const url = this.buildApiUrl("/assets/list") + `&${idParams}`;
        const data = await this.apiGet(url);

        if (data.results) {
          const purchaseMap = new Map<string, boolean>();
          for (const result of data.results) {
            purchaseMap.set(
              String(result.id),
              result.purchased === true || result.purchased === "true"
            );
          }
          for (const overview of overviews) {
            if (overview && purchaseMap.has(overview.id)) {
              overview.isPurchased = purchaseMap.get(overview.id);
            }
          }
        }
      } catch {
        // assets/list may fail without auth, that's fine
      }
    }

    return overviews.filter((o): o is AssetInfo => o !== null);
  }

  /**
   * Get download URL for a package
   */
  async getDownloadUrl(packageId: string): Promise<DownloadInfo> {
    // Ensure we have an authenticated kharma session for downloads
    if (this.hasStorefrontAuth && !this.kharmaSession) {
      await this.fetchKharmaSession();
    }

    const url = this.buildApiUrl(`/content/download/${packageId}`);
    const data = await this.apiGet(url);

    if (data.result?.download) {
      return {
        url: data.result.download.url,
        key: data.result.download.key || "",
        filename:
          data.result.download.filename_safe_package_name ||
          `${packageId}.unitypackage`,
      };
    }

    if (data.download) {
      return {
        url: data.download.url,
        key: data.download.key || "",
        filename:
          data.download.filename_safe_package_name ||
          `${packageId}.unitypackage`,
      };
    }

    throw new Error(
      `Could not get download URL for package ${packageId}: ${JSON.stringify(data).substring(0, 500)}`
    );
  }

  /**
   * Download a .unitypackage file to disk using streaming to handle large files (>2GB).
   * Unity Asset Store serves packages as AES-256-CBC encrypted blobs.
   * The file is streamed to disk and then decrypted in-place if a key is provided.
   */
  async downloadPackage(
    packageId: string,
    outputDir: string
  ): Promise<string> {
    const downloadInfo = await this.getDownloadUrl(packageId);

    const response = await fetch(downloadInfo.url, {
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(
        `Download failed: ${response.status} ${response.statusText}`
      );
    }

    const filename = downloadInfo.filename.endsWith(".unitypackage")
      ? downloadInfo.filename
      : `${downloadInfo.filename}.unitypackage`;
    const outputPath = `${outputDir}/${filename}`;

    if (downloadInfo.key) {
      // Stream download → decrypt → write using child process for >2GB support
      const { execSync } = require("child_process");
      const encPath = `${outputPath}.encrypted`;

      // Stream to disk using curl (handles >2GB properly)
      const curlCmd = `curl -sL -o "${encPath}" "${downloadInfo.url}"`;
      execSync(curlCmd, { maxBuffer: 10 * 1024 * 1024, timeout: 600000 });

      // Decrypt with openssl
      const hexKey = downloadInfo.key;
      const aesKey = hexKey.substring(0, 64);
      const iv = hexKey.substring(64, 96);
      const decryptCmd = `openssl enc -d -aes-256-cbc -K "${aesKey}" -iv "${iv}" -in "${encPath}" -out "${outputPath}"`;
      execSync(decryptCmd, { timeout: 300000 });

      // Remove encrypted temp file
      const fs = require("fs");
      fs.unlinkSync(encPath);
    } else {
      // No encryption key — stream directly to file
      const file = Bun.file(outputPath);
      const writer = file.writer();
      const reader = response.body?.getReader();
      if (!reader) throw new Error("No response body");
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        writer.write(value);
      }
      await writer.end();
    }

    return outputPath;
  }

  /**
   * List the user's purchased/downloaded assets from their Unity account.
   * Fetches the account/assets page and parses the server-rendered React data.
   * The page embeds all asset data in a ReactDOMrender() call.
   */
  async getMyAssets(
    options: { offset?: number; limit?: number } = {}
  ): Promise<SearchResult> {
    if (!this.hasStorefrontAuth) {
      throw new Error(
        "Storefront cookie auth required. Use configure-auth with your browser cookies."
      );
    }

    // Fetch the account/assets page (server-rendered with embedded data)
    const url = `${STOREFRONT_BASE}/account/assets`;
    const response = await fetch(url, {
      headers: {
        Cookie: this.storefrontCookies,
        Accept: "text/html",
        Referer: `${STOREFRONT_BASE}/`,
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch account assets page: ${response.status} ${response.statusText}`
      );
    }

    const html = await response.text();

    // Extract the React data from ReactDOMrender({...}, document...)
    const match = html.match(
      /ReactDOMrender\((\{.*?\})\s*,\s*document/s
    );
    if (!match) {
      throw new Error(
        "Could not parse account assets page. The page structure may have changed."
      );
    }

    let pageData: any;
    try {
      pageData = JSON.parse(match[1]);
    } catch {
      throw new Error("Failed to parse embedded page data as JSON.");
    }

    const myAssets = pageData?.data?.myAssets;
    if (!myAssets) {
      throw new Error("No myAssets data found in page.");
    }

    const entities = pageData?.data?.ENTITY || {};
    const products = entities.Product || {};
    const publishers = entities.ProductPublisher || {};

    const total = myAssets.total || 0;
    const rawAssets: any[] = myAssets.assets || [];
    const assets: AssetInfo[] = [];

    for (const asset of rawAssets) {
      const product = asset.product || {};
      const pkgId = String(product.id || "");
      const name = product.name || "";

      // Get full product details from ENTITY store
      const fullProduct = products[pkgId] || {};
      let publisherName = "";
      const publisherRef = fullProduct.publisher;
      if (publisherRef?.id && Array.isArray(publisherRef.id) && publisherRef.id.length > 1) {
        const pubData = publishers[publisherRef.id[1]] || {};
        publisherName = pubData.name || "";
      }

      const category = fullProduct.firstCategory;
      const catName = category?.name || "";
      const size = fullProduct.sizeText || "";
      const slug = fullProduct.slug || "";
      const version = fullProduct.currentVersion?.name || "";
      const icon = fullProduct.mainImage?.icon || fullProduct.mainImage?.icon75 || "";

      assets.push({
        id: pkgId,
        name,
        description: "",
        publisher: publisherName,
        category: catName,
        version,
        size,
        icon: icon.startsWith("//") ? `https:${icon}` : icon,
        link: slug
          ? `https://assetstore.unity.com/packages/${slug}`
          : `https://assetstore.unity.com/packages/slug/${pkgId}`,
        isPurchased: true,
      });
    }

    return { total, assets };
  }

  /**
   * List locally cached Unity packages (from Unity Editor downloads)
   */
  async listLocalPackages(): Promise<
    { path: string; name: string; publisher: string; size: number }[]
  > {
    const home = process.env.HOME || process.env.USERPROFILE || "";
    const cacheDirs = [
      `${home}/Library/Unity/Asset Store-5.x`,
      `${home}/AppData/Roaming/Unity/Asset Store-5.x`,
      `${home}/.local/share/unity3d/Asset Store-5.x`,
    ];

    const packages: {
      path: string;
      name: string;
      publisher: string;
      size: number;
    }[] = [];

    for (const cacheDir of cacheDirs) {
      try {
        const dir = Bun.file(cacheDir);
        // Check if directory exists by trying to read it
        const glob = new Bun.Glob("**/*.unitypackage");
        for await (const entry of glob.scan({ cwd: cacheDir })) {
          const fullPath = `${cacheDir}/${entry}`;
          const parts = entry.split("/");
          const publisher = parts.length > 1 ? parts[0] : "Unknown";
          const name = parts[parts.length - 1].replace(".unitypackage", "");
          const file = Bun.file(fullPath);
          packages.push({
            path: fullPath,
            name,
            publisher,
            size: file.size,
          });
        }
      } catch {
        // Cache directory doesn't exist, continue
      }
    }

    return packages;
  }
}
