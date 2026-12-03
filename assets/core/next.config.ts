import type { NextConfig } from "next";
const basePath = process.env.NEXT_BASE_PATH || undefined;
const config: NextConfig = {
  basePath,
  serverExternalPackages: ["better-sqlite3"],
};
export default config;
