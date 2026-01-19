#!/usr/bin/env bun
/**
 * Script to import extensions from the awesome-opencode YAML data source.
 * Run with: bun run scripts/import-awesome-list.ts
 */

import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const DEFAULT_AWESOME_ROOT = "/home/shuv/repos/forks/awesome-opencode";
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

async function resolveAwesomeRoot(args: string[]): Promise<string> {
  const rootFlagIndex = args.findIndex((arg) => arg === "--root");
  if (rootFlagIndex !== -1 && args[rootFlagIndex + 1]) {
    return args[rootFlagIndex + 1];
  }
  if (process.env.AWESOME_OPENCODE_DIR) {
    return process.env.AWESOME_OPENCODE_DIR;
  }
  return DEFAULT_AWESOME_ROOT;
}

async function loadYamlEntries(rootDir: string): Promise<ParsedEntry[]> {
  const parsed: ParsedEntry[] = [];
  for (const category of DATA_DIRECTORIES) {
    const categoryDir = path.join(rootDir, "data", category);
    const files = await fs.readdir(categoryDir);
    const yamlFiles = files.filter((file) => file.endsWith(".yaml"));
    for (const file of yamlFiles) {
      const filePath = path.join(categoryDir, file);
      const raw = await fs.readFile(filePath, "utf-8");
      const data = parse(raw) as AwesomeEntry;
      if (!data?.name || !data?.repo || !data?.tagline || !data?.description) {
        console.warn(`Skipping invalid entry at ${filePath}`);
        continue;
      }
      parsed.push({ category, sourcePath: filePath, data });
    }
  }
  return parsed;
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

async function main() {
  const args = process.argv.slice(2);
  const outputFlagIndex = args.findIndex((arg) => arg === "--output");
  const outputPath = outputFlagIndex !== -1 && args[outputFlagIndex + 1]
    ? args[outputFlagIndex + 1]
    : "./scripts/awesome-opencode-parsed.json";

  try {
    const awesomeRoot = await resolveAwesomeRoot(args);
    console.log(`Loading YAML entries from ${awesomeRoot}`);

    const entries = await loadYamlEntries(awesomeRoot);
    const importable = entries
      .map((entry) => toImportable(entry))
      .filter((entry): entry is ImportableExtension => Boolean(entry));

    console.log(`Parsed ${entries.length} YAML entries`);
    console.log(`Prepared ${importable.length} importable extensions`);

    await fs.writeFile(outputPath, JSON.stringify(importable, null, 2));
    console.log(`Saved import data to ${outputPath}`);
  } catch (error) {
    console.error("Error:", error);
    process.exit(1);
  }
}

main();
