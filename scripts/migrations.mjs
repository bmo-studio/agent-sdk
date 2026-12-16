import { writeFileSync } from "node:fs";
import { URL } from "node:url";
import { migrationFiles } from "../dist/store-sql/migrations.js";

for (const file of migrationFiles()) writeFileSync(new URL(`../migrations/${file.name}`, import.meta.url), file.sql);
