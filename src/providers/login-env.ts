import process from "node:process";
import type { Environment } from "./services.ts";

export const CODEWARPER_LOGIN_ENV_VAR = "CODEWARPER_LOGIN";

export function readLoginRaw(env: Environment): string | null {
  const raw = env.get(CODEWARPER_LOGIN_ENV_VAR);
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

export function unsupportedLoginError(providerName: string): Error {
  return new Error(
    `${CODEWARPER_LOGIN_ENV_VAR} is set but logging in via environment is not supported for ${providerName} yet. ` +
      `Use /login interactively (or saved credentials) and unset ${CODEWARPER_LOGIN_ENV_VAR}.`,
  );
}

// Tool subprocesses inherit process.env; drop the secret once resolved.
export function scrubLoginEnv(): void {
  delete process.env[CODEWARPER_LOGIN_ENV_VAR];
}
