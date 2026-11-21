import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { Effect, Layer } from "#effect";
import {
  CODEWARPER_LOGIN_ENV_VAR,
  readLoginRaw,
  scrubLoginEnv,
  unsupportedLoginError,
} from "./login-env.ts";
import {
  EnvironmentService,
  type Environment,
} from "./services.ts";
import { openCodeAuthFromLogin } from "./opencode-zen.ts";
import { providers } from "./index.ts";

function envWith(values: Record<string, string>): Environment {
  return { get: (name) => values[name] };
}

test("readLoginRaw returns null when unset", () => {
  assert.equal(readLoginRaw(envWith({})), null);
});

test("readLoginRaw returns null when blank", () => {
  assert.equal(readLoginRaw(envWith({ [CODEWARPER_LOGIN_ENV_VAR]: "" })), null);
  assert.equal(readLoginRaw(envWith({ [CODEWARPER_LOGIN_ENV_VAR]: "   " })), null);
});

test("readLoginRaw trims the value", () => {
  assert.equal(
    readLoginRaw(envWith({ [CODEWARPER_LOGIN_ENV_VAR]: "  sk-abc  " })),
    "sk-abc",
  );
});

test("unsupportedLoginError names the provider and the env var", () => {
  const error = unsupportedLoginError("OpenRouter");
  assert.match(error.message, /not supported for OpenRouter/);
  assert.ok(error.message.includes(CODEWARPER_LOGIN_ENV_VAR));
});

test("scrubLoginEnv removes the variable from the process environment", () => {
  const previous = process.env[CODEWARPER_LOGIN_ENV_VAR];
  process.env[CODEWARPER_LOGIN_ENV_VAR] = "secret";
  try {
    scrubLoginEnv();
    assert.equal(process.env[CODEWARPER_LOGIN_ENV_VAR], undefined);
  } finally {
    if (previous === undefined) delete process.env[CODEWARPER_LOGIN_ENV_VAR];
    else process.env[CODEWARPER_LOGIN_ENV_VAR] = previous;
  }
});

test("openCodeAuthFromLogin maps an API key into ProviderAuth", () => {
  const auth = openCodeAuthFromLogin("  sk-zen  ", "codewarper_session");
  assert.equal(auth.access, "sk-zen");
  assert.equal(auth.accountId, "opencode");
  assert.equal(auth.expires, Number.MAX_SAFE_INTEGER);
  assert.equal(auth.codewarperOpenCodeSessionId, "codewarper_session");
});

test("openCodeAuthFromLogin rejects an empty key", () => {
  assert.throws(() => openCodeAuthFromLogin("   ", "s"), /is empty/);
});

const loginEnvLayer = Layer.succeed(
  EnvironmentService,
  envWith({ [CODEWARPER_LOGIN_ENV_VAR]: "secret" }),
);

for (const provider of providers) {
  if (provider.id === "opencode") continue;

  test(`provider "${provider.id}" rejects ${CODEWARPER_LOGIN_ENV_VAR} as unsupported`, async () => {
    await assert.rejects(
      () =>
        Effect.runPromise(
          Effect.provide(provider.ensureAuthenticated(false), loginEnvLayer),
        ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes("not supported for"));
        assert.ok(error.message.includes(provider.name));
        return true;
      },
    );
  });
}
