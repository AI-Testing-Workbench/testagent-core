import { existsSync } from "node:fs"

export function isCloudMode(): boolean {
  return process.env.TESTAGENT_CLOUD_MODE === "1" || existsSync("/etc/tscode-cloud-mode")
}
