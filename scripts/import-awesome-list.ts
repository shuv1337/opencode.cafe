/**
 * Script to import extensions from the awesome-opencode YAML data source.
 * Run with: bun run scripts/import-awesome-list.ts
 *
 * Options:
 *   --repo <owner/repo>
 *   --ref <git ref>
 *   --output <path>
 *   --convex (output Convex import-ready documents)
 *   --status <approved|pending|rejected>
 *
 * Environment:
 *   AWESOME_OPENCODE_REPO
 *   AWESOME_OPENCODE_REF
 *   AWESOME_IMPORT_AUTHOR_ID
 *   AWESOME_IMPORT_AUTHOR_NAME
 *   AWESOME_IMPORT_AUTHOR_EMAIL
 *   GITHUB_TOKEN
 */

import fs from "node:fs/promises";
import { parse } from "yaml";

const DEFAULT_AWESOME_REPO = "awesome-opencode/awesome-opencode";
const DEFAULT_AWESOME_REF = "main";
const AWESOME_GITHUB_API = "https://api.github.com";
const AWESOME_GITHUB_RAW = "https://raw.githubusercontent.com";
const DATA_DIRECTORIES = ["agents", "plugins", "projects", "resources", "themes"] as const;

// Map awesome-opencode categories to our extension types
const CATEGORY_TO_TYPE: Record<(typeof DATA_DIRECTORIES)[number], string> = {
  agents: "plugin",
  plugins: "plugin",
  projects: "tool",
  resources: "tool",
  themes: "theme",
};

const CATEGORY_TAGS: Record<(typeof DATA_DIRECTORIES)[number], string[]> = {
  agents: ["agent"],
  plugins: [],
  projects: ["project"],
  resources: ["resource"],
  themes: [],
};

type AwesomeCategory = (typeof DATA_DIRECTORIES)[number];

interface AwesomeEntry {
  name: string;
  repo: string;
  tagline: string;
  description: string;
  homepage?: string;
  tags?: string[];
  installation?: string;
  min_version?: string;
  scope?: string[];
}

interface ParsedEntry {
  category: AwesomeCategory;
  sourcePath: string;
  data: AwesomeEntry;
}

interface ImportableExtension {
  productId: string;
  type: string;
  displayName: string;
  description: string;
  repoUrl: string;
  homepageUrl?: string;
  tags: string[];
  installation: string;
}

interface ConvexExtensionDocument extends ImportableExtension {
  author: {
    userId: string;
    name: string;
    email: string;
  };
  status: "approved" | "pending" | "rejected";
  createdAt: number;
  updatedAt: number;
}

interface GitTreeItem {
  path: string;
  type: "blob" | "tree";
}

interface GitTreeResponse {
  tree: GitTreeItem[];
  truncated?: boolean;
}

interface DuplicateRepoEntry {
  repoKey: string;
  first: ParsedEntry;
  duplicate: ParsedEntry;
}

function generateProductId(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

function extractRepoName(repoUrl: string): string | null {
  const match = repoUrl.match(/github\.com\/[^\/]+\/([^\/#?]+)(?:\.git)?/i);
  return match?.[1] ? match[1].replace(/\/$/, "") : null;
}

function normalizeRepoKey(repoUrl: string): string {
  const cleaned = repoUrl.trim();
  const githubMatch = cleaned.match(/github\.com[:/]+([^/]+)\/([^/#?]+)(?:\.git)?/i);
  if (githubMatch) {
    const owner = githubMatch[1]?.toLowerCase();
    const repo = githubMatch[2]?.replace(/\.git$/i, "").toLowerCase();
    if (owner && repo) {
      return `${owner}/${repo}`;
    }
  }
  return cleaned.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
}

function buildHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "opencode.cafe import-awesome-list",
    Accept: "application/vnd.github+json",
  };

  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }

  return headers;
}

function buildTags(entry: AwesomeEntry, category: AwesomeCategory): string[] {
  const normalized = (entry.tags ?? [])
    .map((tag) => tag.trim())
    .filter(Boolean);

  const extra = CATEGORY_TAGS[category];
  for (const tag of extra) {
    if (!normalized.includes(tag)) {
      normalized.push(tag);
    }
  }

  return Array.from(new Set(normalized));
}

function buildDescription(entry: AwesomeEntry): string {
  if (entry.tagline && entry.tagline.trim()) {
    return entry.tagline.trim();
  }
  if (entry.description && entry.description.trim()) {
    return entry.description.trim();
  }
  return entry.name.trim();
}

function buildInstallation(entry: AwesomeEntry): string {
  const blocks: string[] = [];
  const fullDescription = entry.description?.trim();
  if (fullDescription) {
    blocks.push(`## Overview\n\n${fullDescription}`);
  }
  const instructions = entry.installation?.trim();
  if (instructions) {
    blocks.push(instructions);
  }
  if (blocks.length === 0) {
    const fallbackUrl = entry.homepage ?? entry.repo;
    blocks.push(`See ${fallbackUrl} for installation instructions.`);
  }
  return blocks.join("\n\n");
}

function resolveAwesomeRepo(args: string[]): string {
  const repoFlagIndex = args.findIndex((arg) => arg === "--repo");
  if (repoFlagIndex !== -1 && args[repoFlagIndex + 1]) {
    return args[repoFlagIndex + 1];
  }
  if (process.env.AWESOME_OPENCODE_REPO) {
    return process.env.AWESOME_OPENCODE_REPO;
  }
  return DEFAULT_AWESOME_REPO;
}

function resolveAwesomeRef(args: string[]): string {
  const refFlagIndex = args.findIndex((arg) => arg === "--ref");
  if (refFlagIndex !== -1 && args[refFlagIndex + 1]) {
    return args[refFlagIndex + 1];
  }
  if (process.env.AWESOME_OPENCODE_REF) {
    return process.env.AWESOME_OPENCODE_REF;
  }
  return DEFAULT_AWESOME_REF;
}

function resolveCategoryFromPath(filePath: string): AwesomeCategory | null {
  for (const category of DATA_DIRECTORIES) {
    if (filePath.startsWith(`data/${category}/`)) {
      return category;
    }
  }
  return null;
}

async function fetchJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status}`);
  }
  return response.json() as Promise<T>;
}

async function listYamlPaths(repo: string, ref: string): Promise<string[]> {
  const headers = buildHeaders();
  const treeUrl = `${AWESOME_GITHUB_API}/repos/${repo}/git/trees/${ref}?recursive=1`;
  const tree = await fetchJson<GitTreeResponse>(treeUrl, headers);

  if (tree.truncated) {
    console.warn("GitHub tree response truncated; results may be incomplete.");
  }

  return tree.tree
    .filter((item) => item.type === "blob" && item.path.endsWith(".yaml"))
    .filter((item) => resolveCategoryFromPath(item.path))
    .map((item) => item.path)
    .sort();
}

function dedupeEntries(entries: ParsedEntry[]): {
  uniqueEntries: ParsedEntry[];
  duplicates: DuplicateRepoEntry[];
} {
  const uniqueEntries: ParsedEntry[] = [];
  const duplicates: DuplicateRepoEntry[] = [];
  const seen = new Map<string, ParsedEntry>();

  for (const entry of entries) {
    const repoKey = normalizeRepoKey(entry.data.repo);
    const existing = seen.get(repoKey);
    if (existing) {
      duplicates.push({ repoKey, first: existing, duplicate: entry });
      continue;
    }
    seen.set(repoKey, entry);
    uniqueEntries.push(entry);
  }

  return { uniqueEntries, duplicates };
}

async function loadYamlEntries(repo: string, ref: string): Promise<ParsedEntry[]> {
  const yamlPaths = await listYamlPaths(repo, ref);
  const headers = buildHeaders();

  const entries = await Promise.all(
    yamlPaths.map(async (filePath) => {
      const category = resolveCategoryFromPath(filePath);
      if (!category) {
        return null;
      }

      const rawUrl = `${AWESOME_GITHUB_RAW}/${repo}/${ref}/${filePath}`;
      const response = await fetch(rawUrl, { headers });
      if (!response.ok) {
        console.warn(`Skipping ${filePath}: ${response.status}`);
        return null;
      }

      const raw = await response.text();
      const data = parse(raw) as AwesomeEntry;
      if (!data?.name || !data?.repo || !data?.tagline || !data?.description) {
        console.warn(`Skipping invalid entry at ${filePath}`);
        return null;
      }

      return { category, sourcePath: filePath, data } satisfies ParsedEntry;
    })
  );

  return entries.filter((entry): entry is ParsedEntry => Boolean(entry));
}

function toImportable(entry: ParsedEntry): ImportableExtension | null {
  const repoName = extractRepoName(entry.data.repo);
  const productIdSource = repoName ?? entry.data.name;
  const productId = generateProductId(productIdSource);
  if (!productId) {
    return null;
  }

  return {
    productId,
    type: CATEGORY_TO_TYPE[entry.category],
    displayName: entry.data.name.trim(),
    description: buildDescription(entry.data),
    repoUrl: entry.data.repo.trim(),
    homepageUrl: entry.data.homepage?.trim() || undefined,
    tags: buildTags(entry.data, entry.category),
    installation: buildInstallation(entry.data),
  };
}

function buildConvexDocument(
  extension: ImportableExtension,
  status: ConvexExtensionDocument["status"],
  uniqueSuffix: number,
): ConvexExtensionDocument {
  const timestamp = Date.now();
  const authorId = process.env.AWESOME_IMPORT_AUTHOR_ID ?? "awesome-opencode";
  const authorName = process.env.AWESOME_IMPORT_AUTHOR_NAME ?? "awesome-opencode";
  const authorEmail = process.env.AWESOME_IMPORT_AUTHOR_EMAIL ?? "imports@opencode.cafe";

  return {
    ...extension,
    author: {
      userId: authorId,
      name: authorName,
      email: authorEmail,
    },
    status,
    createdAt: timestamp + uniqueSuffix,
    updatedAt: timestamp + uniqueSuffix,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outputFlagIndex = args.findIndex((arg) => arg === "--output");
  const outputPath = outputFlagIndex !== -1 && args[outputFlagIndex + 1]
    ? args[outputFlagIndex + 1]
    : "./scripts/awesome-opencode-parsed.json";
  const isConvexOutput = args.includes("--convex");
  const statusFlagIndex = args.findIndex((arg) => arg === "--status");
  const statusValue = statusFlagIndex !== -1 && args[statusFlagIndex + 1]
    ? args[statusFlagIndex + 1]
    : "approved";
  const status = statusValue === "pending" || statusValue === "rejected"
    ? statusValue
    : "approved";

  try {
    const repo = resolveAwesomeRepo(args);
    const ref = resolveAwesomeRef(args);
    console.log(`Loading YAML entries from ${repo}@${ref}`);

    const entries = await loadYamlEntries(repo, ref);
    const { uniqueEntries, duplicates } = dedupeEntries(entries);
    if (duplicates.length > 0) {
      console.warn(`Rejected ${duplicates.length} duplicate entries sharing the same repo URL.`);
      for (const duplicate of duplicates) {
        console.warn(
          `Duplicate repo ${duplicate.repoKey}: kept ${duplicate.first.sourcePath}, rejected ${duplicate.duplicate.sourcePath}`
        );
      }
    }

    const importable = uniqueEntries
      .map((entry) => toImportable(entry))
      .filter((entry): entry is ImportableExtension => Boolean(entry));

    const output = isConvexOutput
      ? importable.map((extension, index) => buildConvexDocument(extension, status, index + 1))
      : importable;

    console.log(`Parsed ${entries.length} YAML entries`);
    console.log(`Prepared ${importable.length} importable extensions`);

    await fs.writeFile(outputPath, JSON.stringify(output, null, 2));
    console.log(`Saved import data to ${outputPath}`);
  } catch (error) {
    console.error("Error:", error);
    process.exit(1);
  }
}

main();
