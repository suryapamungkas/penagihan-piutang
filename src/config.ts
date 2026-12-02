import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { OwnerPolicy } from "./types.ts";

export function loadPolicy(rootDir: string = process.cwd()): OwnerPolicy {
  const configPath = path.join(rootDir, "config.yaml");
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = YAML.parse(raw) as Omit<OwnerPolicy, "frasa_terlarang">;

  const phrasesPath = path.resolve(rootDir, parsed.kepatuhan.frasa_terlarang_file);
  const frasa_terlarang = fs.existsSync(phrasesPath)
    ? fs
        .readFileSync(phrasesPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
    : [];

  return {
    ...parsed,
    frasa_terlarang,
  };
}
