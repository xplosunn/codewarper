import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Layer, type Req } from "#effect";
import type {
  CodewarperConfig,
  CodewarperConfigLoader,
} from "../src/config/load-codewarper.ts";
import { createAuthStore } from "../src/persistence/auth-store.ts";
import { createPreferencesStore } from "../src/persistence/preferences-store.ts";
import type { ProviderSelection } from "../src/providers/index.ts";
import { opencodeZenProvider } from "../src/providers/opencode-zen.ts";
import { CODEWARPER_LOGIN_ENV_VAR } from "../src/providers/login-env.ts";
import {
  ClockService,
  CryptoService,
  EnvironmentService,
  HttpClientService,
  OAuthService,
  ProviderAuthStoreService,
  SystemInfoService,
  TerminalService,
  type Environment,
  type OAuth,
  type ProviderAuth,
  type Terminal,
} from "../src/providers/services.ts";
import { createClock, createSystemInfo } from "../src/layers/platform.ts";
import { createCrypto } from "../src/layers/crypto-impl.ts";
import { createHttpClient } from "../src/layers/http-client.ts";
import { createPersistenceRuntime } from "../src/layers/persistence-runtime.ts";

const PROVIDER_TIMEOUT_MS = 120_000;
const PROMPT = "Reply exactly: OK";
const SYSTEM_PROMPT = "Return only the exact text requested by the user.";

const emptyConfig: CodewarperConfig = {
  tools: [],
  commands: [],
  systemPrompt: null,
  hooks: null,
  skills: [],
  skillDirectories: [],
};

const configLoader: CodewarperConfigLoader = {
  path: () => "codewarper.ts",
  current: () => emptyConfig,
  load: () => Effect.succeed(emptyConfig),
  setCurrent: () => {},
};

// Replay the saved OpenCode key (auth.json) and model (preferences.json) via CODEWARPER_LOGIN.
const runtime = createPersistenceRuntime();
const authStore = createAuthStore<ProviderAuth>(runtime);
const preferences = createPreferencesStore(runtime);

const savedKey = authStore.get("opencode")?.access.trim() ?? "";
const savedSelection = preferences.getProviderSelection();
const selection: ProviderSelection | null =
  savedSelection !== null && savedSelection.providerId === "opencode"
    ? savedSelection
    : null;

type Requirements = Req<
  | typeof TerminalService
  | typeof HttpClientService
  | typeof SystemInfoService
  | typeof ClockService
  | typeof OAuthService
  | typeof CryptoService
  | typeof ProviderAuthStoreService
  | typeof EnvironmentService
>;

// Any interactive path must be unreachable in a non-interactive env-login run.
const terminal: Terminal = {
  show: () => {},
  showFatalError: () => {},
  runWithStepAbortSignal: (run) => run(new AbortController().signal),
  promptText: async () => {
    throw new Error("Interactive login must not be used when CODEWARPER_LOGIN is set.");
  },
  promptSelect: async () => {
    throw new Error("Interactive selection must not be used when CODEWARPER_LOGIN is set.");
  },
  flushSilentInput: () => "",
};

const disabledOAuth: OAuth = {
  openUrl: () => {
    throw new Error("OAuth must not be used when CODEWARPER_LOGIN is set.");
  },
  startCallbackServer: async () => {
    throw new Error("OAuth must not be used when CODEWARPER_LOGIN is set.");
  },
};

const loginEnv: Environment = {
  get: (name) => (name === CODEWARPER_LOGIN_ENV_VAR ? savedKey : undefined),
};

const IntegrationLive = Layer.mergeAll(
  Layer.succeed(TerminalService, terminal),
  Layer.succeed(HttpClientService, createHttpClient(configLoader)),
  Layer.succeed(SystemInfoService, createSystemInfo()),
  Layer.succeed(ClockService, createClock()),
  Layer.succeed(CryptoService, createCrypto()),
  Layer.succeed(OAuthService, disabledOAuth),
  Layer.succeed(EnvironmentService, loginEnv),
  Layer.succeed(ProviderAuthStoreService, authStore),
);

const skip = skipReason();

function skipReason(): string | false {
  if (savedKey === "") {
    return "Log in to OpenCode (/login) once so ~/.codewarper/auth.json has an OpenCode key, then re-run.";
  }
  if (selection === null || selection.options.model === undefined) {
    return "Select OpenCode and a model in codewarper first so ~/.codewarper/preferences.json stores it, then re-run.";
  }
  return false;
}

test(
  "OpenCode logs in from CODEWARPER_LOGIN and completes a request",
  { skip, timeout: PROVIDER_TIMEOUT_MS },
  async (t) => {
    assert.ok(selection !== null, "Selection should exist when the test is not skipped.");

    t.diagnostic(
      `Using saved key as CODEWARPER_LOGIN and model ${selection.options.model} from preferences.json.`,
    );

    const auth = await run(opencodeZenProvider.ensureAuthenticated(false));
    assert.equal(
      auth.access,
      savedKey,
      "ensureAuthenticated should use the CODEWARPER_LOGIN key, not the saved credential directly.",
    );
    assert.equal(auth.accountId, "opencode");
    const sessionId = auth.codewarperOpenCodeSessionId;
    assert.ok(
      typeof sessionId === "string" && sessionId.length > 0,
      "Expected an OpenCode session id from the env-login path.",
    );

    const completion = await run(
      opencodeZenProvider.complete(
        auth,
        selection,
        [{ type: "user", text: PROMPT }],
        SYSTEM_PROMPT,
        [],
      ),
    );

    assert.deepEqual(
      completion.toolCalls,
      [],
      "Provider returned tool calls even though no tools were supplied.",
    );
    assert.ok(
      completion.text.trim().includes("OK"),
      `Expected provider response to contain "OK". Raw response: ${JSON.stringify(completion.text)}`,
    );
  },
);

function run<A, E>(effect: Effect<A, E, Requirements>): Promise<A> {
  return Effect.runPromise(Effect.provide(effect, IntegrationLive));
}
