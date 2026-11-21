import { Effect, type Req } from "#effect";
import {
  CodewarperConfigService,
  DEFAULT_CONFIG_FILENAME,
  parseConfigModule,
  type CodewarperCommand,
} from "../config/load-codewarper.ts";
import {
  codewarperConfigExists,
  getInitialCodewarperTemplateConfig,
  INITIAL_CODEWARPER_STARTER_OPTIONS,
  type InitialCodewarperStarter,
  writeInitialCodewarperConfigIfMissing,
} from "../config/write-initial-codewarper.ts";
import {
  createAiConfigSessionTools,
  AI_CONFIG_SYSTEM_PROMPT,
  AI_CONFIG_USER_PROMPT,
} from "../config/ai-config-session.ts";
import { PreferencesStoreService } from "../persistence/preferences-service.ts";
import type {
  PreferencesStore,
  ProviderSelectionPreference,
} from "../persistence/preferences-store.ts";
import type {
  Message,
  Provider,
  ProviderOption,
  ProviderOptionChoice,
  ProviderR,
  ProviderSelection,
} from "../providers/index.ts";
import { ModelProvidersService } from "../providers/index.ts";
import {
  EnvironmentService,
  ProviderAuthStoreService,
  TerminalService,
  type SelectOption,
  type Terminal,
} from "../providers/services.ts";
import { scrubLoginEnv } from "../providers/login-env.ts";
import { step } from "../step/index.ts";
import type { SessionConfiguration } from "../step/index.ts";
import type { StepR } from "../step/services.ts";
import type { LoadedTool } from "../tools/loaded-tool.ts";
import { appendToolGuidanceToSystemPrompt } from "../tools/tool-system-prompt.ts";
import { appendSkillGuidanceToSystemPrompt } from "../skills/skill-system-prompt.ts";
import {
  createSkillTools,
  formatSkillForModel,
  READ_SKILL_TOOL_NAME,
} from "../skills/skill-tools.ts";
import type { CodewarperSkill } from "../skills/types.ts";
import { parseUserInput } from "./input.ts";
import type { App, LoopResult, UserInput } from "./types.ts";
import { bannerContent } from "./banner-content.ts";

const SYSTEM_PROMPT = [
  "You are Codewarper, a concise coding assistant working in the user's current project.",
  "Focus on this repository's code, conventions, and existing architecture when helping with code, debugging, design, or implementation details.",
  "Use tools to gather context, proactively use them to inspect before replying.",
  "Be practical and direct.",
].join("\n");

const AUTH_STATUS_KEY = "codewarperAuthStatus";

const PROVIDER_ENV_VAR = "CODEWARPER_PROVIDER";
const PROVIDER_OPTIONS_ENV_VAR = "CODEWARPER_PROVIDER_OPTIONS";

// -- R type definitions --------------------------------------------------

type AppR = Req<
  | typeof TerminalService
  | typeof PreferencesStoreService
  | typeof ModelProvidersService
  | typeof CodewarperConfigService
> &
  ProviderR;

type PromptR = StepR;

type InitialCodewarperInitMode = "templates" | "ai";

type SessionSelection = {
  provider: SessionConfiguration["provider"];
  auth: SessionConfiguration["auth"];
  selection: SessionConfiguration["selection"];
};

type StartupConfigChoice =
  | "continue_without_tools"
  | "create_config"
  | "load_without_creating";

// -- Entry point ---------------------------------------------------------

export type RunOptions = {
  prompt?: string;
};

export const run = (options: RunOptions = {}): Effect<void, Error, AppR> =>
  Effect.gen(function* () {
    const app = yield* initializeApp({ nonInteractive: options.prompt !== undefined });
    if (options.prompt !== undefined) {
      yield* runPromptOnce(app, options.prompt);
      return;
    }
    const terminal = yield* TerminalService;
    yield* loop(app, terminal);
  });

// -- Main loop -----------------------------------------------------------

const loop = (app: App, terminal: Terminal): Effect<void, Error, AppR> =>
  Effect.gen(function* () {
    terminal.show({ type: "separator" });

    // Show any keystrokes typed silently during the previous step
    // as an informational message, then always prompt.
    const buffered = terminal.flushSilentInput();
    if (buffered.trim()) {
      terminal.show({
        type: "info",
        text: `[buffered: ${buffered.replace(/\n/g, "\\n")}]`,
      });
    }

    const rawInput = yield* promptText(terminal, "you> ", {
      allowEmpty: true,
      signal: null,
    });
    const result = yield* handleUserInputReturningToPromptOnAbort(
      app,
      parseUserInput(rawInput),
    );
    if (result.type === "stop") return;
    return yield* loop(result.app, terminal);
  });

function handleUserInputReturningToPromptOnAbort(
  app: App,
  userInput: UserInput,
): Effect<LoopResult, Error, AppR> {
  return Effect.gen(function* () {
    const handled = yield* Effect.either(handleUserInput(app, userInput));
    if (handled._tag === "Right") return handled.right;
    if (isAbortError(handled.left)) return { type: "continue" as const, app };
    return yield* Effect.fail(handled.left);
  });
}

// -- App initialization --------------------------------------------------

const initializeApp = (options: { nonInteractive: boolean }): Effect<App, Error, AppR> => Effect.gen(function* () {
  const terminal = yield* TerminalService;
  const preferences = yield* PreferencesStoreService;
  const config = yield* CodewarperConfigService;
  const configPath = config.path();
  terminal.show({ type: "banner", title: bannerContent });

  let loadedConfig = yield* config.load();
  const configExists = yield* Effect.tryPromise({
    try: () => codewarperConfigExists(configPath),
    catch: toError,
  });
  let configOrigin = configExists ? configPath : "(no config file)";

  if (!configExists && options.nonInteractive) {
    return yield* Effect.fail(
      new Error(
        "No Codewarper config found. Run codewarper interactively once to create a config before using -p/--prompt.",
      ),
    );
  }

  if (!configExists) {
    const choice = yield* promptForMissingConfigChoice();
    switch (choice) {
      case "create_config": {
        const mode = yield* promptForInitialCodewarperInitMode();
        if (mode === "ai") {
          const aiTools = createAiConfigSessionTools();
          yield* Effect.tryPromise({
            try: () =>
              writeInitialCodewarperConfigIfMissing(
                configPath,
                "local_files_with_websearch",
              ),
            catch: toError,
          });
          loadedConfig = yield* config.load();
          configOrigin = configPath;
          terminal.show({
            type: "system",
            text: `Created ${configPath} from template. Starting AI config session...`,
          });

          const savedSelection = preferences.getProviderSelection();
          const restoredSession = yield* restoreSavedSession(savedSelection);
          const aiSelection =
            restoredSession ?? (yield* promptForSessionSelection(false));
          saveProviderSelection(preferences, aiSelection.selection);

          const aiSessionConfig: SessionConfiguration = {
            provider: aiSelection.provider,
            auth: aiSelection.auth,
            selection: aiSelection.selection,
            systemPrompt: AI_CONFIG_SYSTEM_PROMPT,
            loadedTools: aiTools,
          };

          const aiHistory: Message[] = [
            { type: "user", text: AI_CONFIG_USER_PROMPT },
          ];
          const aiResult = yield* terminal.runWithStepAbortSignal(
            (signal: AbortSignal) =>
              Effect.either(
                step({ history: aiHistory }, aiSessionConfig, signal),
              ),
          );

          if (aiResult._tag === "Right") {
            terminal.show({
              type: "assistant",
              text: aiResult.right.newMessage.text,
            });
          } else {
            terminal.show({
              type: "error",
              text: `AI config session failed: ${aiResult.left.message}`,
            });
          }

          loadedConfig = yield* config.load();
          terminal.show({
            type: "system",
            text: `AI config session complete. Run /reload to activate any new tools.`,
          });
          break;
        }
        const starter = yield* promptForInitialCodewarperStarter();
        yield* Effect.tryPromise({
          try: () => writeInitialCodewarperConfigIfMissing(configPath, starter),
          catch: toError,
        });
        loadedConfig = yield* config.load();
        configOrigin = configPath;
        terminal.show({
          type: "system",
          text: `Created ${configPath}.`,
        });
        break;
      }
      case "load_without_creating": {
        const starter = yield* promptForInitialCodewarperStarter();
        const templateMod = getInitialCodewarperTemplateConfig(starter);
        loadedConfig = parseConfigModule(templateMod, `template:${starter}`);
        config.setCurrent(loadedConfig);
        configOrigin = `built-in template (${starterLabel(starter)})`;
        terminal.show({
          type: "system",
          text: `Loaded "${starterLabel(starter)}" configuration (not saved to disk).`,
        });
        break;
      }
      case "continue_without_tools": {
        configOrigin = "(no config file)";
        terminal.show({
          type: "system",
          text: `No config file found. Continuing without tools. Run /reload after creating a ${DEFAULT_CONFIG_FILENAME} to load tools.`,
        });
        break;
      }
    }
  }

  const loadedTools = withSkillTools(loadedConfig.tools, loadedConfig.skills);
  const commands = loadedConfig.commands;
  const skills = loadedConfig.skills;
  const baseSystemPrompt = loadedConfig.systemPrompt ?? SYSTEM_PROMPT;

  const envSession = yield* resolveEnvSessionSelection();
  const savedSelection = preferences.getProviderSelection();
  const restoredSession =
    envSession === null ? yield* restoreSavedSession(savedSelection) : null;

  if (envSession === null && options.nonInteractive && restoredSession === null) {
    return yield* Effect.fail(
      new Error(
        `No provider configured. Set ${PROVIDER_ENV_VAR} (and CODEWARPER_LOGIN) for non-interactive use, or run codewarper interactively once to log in and pick a model.`,
      ),
    );
  }

  const selection =
    envSession ?? restoredSession ?? (yield* promptForSessionSelection(false));
  if (envSession === null) {
    saveProviderSelection(preferences, selection.selection);
  }

  // Credentials are resolved; drop the secret so tool subprocesses cannot inherit it.
  scrubLoginEnv();

  const sessionConfiguration: SessionConfiguration = {
    provider: selection.provider,
    auth: selection.auth,
    selection: selection.selection,
    systemPrompt: buildSessionSystemPrompt(
      baseSystemPrompt,
      loadedTools,
      skills,
    ),
    loadedTools,
  };

  terminal.show({
    type: "system",
    text: [
      authStatusFromAuth(sessionConfiguration.auth),
      `Loaded ${loadedTools.length} tool(s), ${commands.length} command(s), and ${skills.length} skill(s) from ${configOrigin}.`,
      `Provider: ${sessionConfiguration.provider.name}, ${formatSelectionOptions(sessionConfiguration.selection)}`,
      `Loaded commands: ${commands.map((command: CodewarperCommand) => `/${command.name}`).join(", ") || "(none)"}`,
      "Type /help to see all commands.",
    ]
      .filter(isNonEmptyString)
      .join("\n"),
  });

  // Run the user's onStartup hook (e.g. login to a remote environment).
  const hooks = loadedConfig.hooks;
  if (hooks?.onStartup) {
    yield* Effect.tryPromise({
      try: () => hooks.onStartup!(),
      catch: toError,
    });
    terminal.show({ type: "system", text: "Startup hook completed." });
  }

  return {
    sessionConfiguration,
    conversation: { history: [] },
    commands,
    skills,
  };
});

function sessionWithReloadedConfig(
  session: SessionConfiguration,
  loadedTools: LoadedTool[],
  skills: CodewarperSkill[],
  systemPromptOverride: string | null,
): SessionConfiguration {
  const baseSystemPrompt = systemPromptOverride ?? SYSTEM_PROMPT;
  return {
    ...session,
    loadedTools,
    systemPrompt: buildSessionSystemPrompt(
      baseSystemPrompt,
      loadedTools,
      skills,
    ),
  };
}

function withSkillTools(
  loadedTools: LoadedTool[],
  skills: CodewarperSkill[],
): LoadedTool[] {
  const skillTools = createSkillTools(skills);
  if (
    skillTools.length > 0 &&
    loadedTools.some((loaded) => loaded.tool.name === READ_SKILL_TOOL_NAME)
  ) {
    throw new Error(
      `Tool name "${READ_SKILL_TOOL_NAME}" is reserved for Codewarper skills.`,
    );
  }
  return [...loadedTools, ...skillTools];
}

function buildSessionSystemPrompt(
  baseSystemPrompt: string,
  loadedTools: readonly LoadedTool[],
  skills: readonly CodewarperSkill[],
): string {
  return appendToolGuidanceToSystemPrompt(
    appendSkillGuidanceToSystemPrompt(baseSystemPrompt, skills),
    loadedTools,
  );
}

function refreshToolsFromDisk(app: App): Effect<App, never, AppR> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    const config = yield* CodewarperConfigService;
    const configPath = config.path();
    const result = yield* Effect.either(config.load());
    if (result._tag === "Left") {
      terminal.show({
        type: "error",
        text: `Reload failed: ${result.left.message}`,
      });
      return app;
    }
    const loadedTools = withSkillTools(result.right.tools, result.right.skills);
    const commands = result.right.commands;
    const skills = result.right.skills;
    terminal.show({
      type: "system",
      text: `Reloaded ${loadedTools.length} tool(s), ${commands.length} command(s), and ${skills.length} skill(s) from ${configPath}.`,
    });
    return {
      ...app,
      commands,
      skills,
      sessionConfiguration: sessionWithReloadedConfig(
        app.sessionConfiguration,
        loadedTools,
        skills,
        result.right.systemPrompt,
      ),
    };
  });
}

// -- User input handling -------------------------------------------------

function handleUserInput(
  app: App,
  userInput: UserInput,
): Effect<LoopResult, Error, AppR> {
  switch (userInput.type) {
    case "empty":
      return Effect.succeed({ type: "continue", app });
    case "quit":
      return Effect.succeed({ type: "stop" });
    case "switch_model":
      return Effect.gen(function* () {
        const terminal = yield* TerminalService;
        const preferences = yield* PreferencesStoreService;
        const selection = yield* selectProviderOptions(
          app.sessionConfiguration.provider,
          app.sessionConfiguration.auth,
        );
        saveProviderSelection(preferences, selection);
        terminal.show({
          type: "system",
          text: `Switched options: ${formatSelectionOptions(selection)}.`,
        });
        return {
          type: "continue" as const,
          app: {
            ...app,
            sessionConfiguration: {
              ...app.sessionConfiguration,
              selection,
            },
          },
        };
      });
    case "login":
      return Effect.gen(function* () {
        const terminal = yield* TerminalService;
        const preferences = yield* PreferencesStoreService;
        const selection = yield* promptForLoginSessionSelection(
          app.sessionConfiguration.provider.id,
        );
        saveProviderSelection(preferences, selection.selection);
        terminal.show({
          type: "system",
          text: `Switched to ${selection.provider.name} with options ${formatSelectionOptions(selection.selection)}.`,
        });
        return {
          type: "continue" as const,
          app: {
            ...app,
            sessionConfiguration: {
              ...app.sessionConfiguration,
              provider: selection.provider,
              auth: selection.auth,
              selection: selection.selection,
            },
          },
        };
      });
    case "reload":
      return Effect.gen(function* () {
        const nextApp = yield* refreshToolsFromDisk(app);
        return { type: "continue" as const, app: nextApp };
      });
    case "help":
      return Effect.gen(function* () {
        const terminal = yield* TerminalService;
        terminal.show({
          type: "system",
          text: [
            "Available commands:",
            "  /help   Show this help message",
            "  /quit   Exit the app",
            "  /exit   Exit the app",
            "  /model  Switch provider options",
            "  /login  Switch provider; picking the current provider forces re-login",
            "  /reload Reload tools, commands, and skills from the configured Codewarper config",
            "  /skill <name> [args...] Load a skill by name and run it with optional arguments",
            ...app.commands.map(
              (command) => `  /${command.name} ${command.description}`,
            ),
            "",
            "Environment variables:",
            `  CODEWARPER_CONFIG Use a custom config path instead of the default './${DEFAULT_CONFIG_FILENAME}'. Relative paths are resolved from the working directory.`,
            `  ${PROVIDER_ENV_VAR} Select the provider id for non-interactive runs (e.g. "opencode").`,
            `  ${PROVIDER_OPTIONS_ENV_VAR} JSON provider options, e.g. {"model":"zen:gpt-5"}.`,
            "  CODEWARPER_LOGIN Provider login secret for non-interactive runs (OpenCode: an API key).",
          ].join("\n"),
        });
        return { type: "continue" as const, app };
      });
    case "skill_command":
      return runSkillCommand(app, userInput.name, userInput.args);
    case "custom_command":
      return runCustomCommand(app, userInput.name, userInput.args);
    case "unknown_command":
      return Effect.gen(function* () {
        const terminal = yield* TerminalService;
        terminal.show({
          type: "system",
          text: `Unknown command: ${userInput.command}`,
        });
        return { type: "continue" as const, app };
      });
    case "prompt":
      return Effect.map(runPrompt(app, userInput.text), (nextApp) => ({
        type: "continue",
        app: nextApp,
      }));
  }
}

function runSkillCommand(
  app: App,
  name: string,
  args: string[],
): Effect<LoopResult, Error, AppR> {
  const skill = app.skills.find((candidate) => candidate.name === name);
  if (!skill) {
    return Effect.gen(function* () {
      const terminal = yield* TerminalService;
      terminal.show({ type: "system", text: `Unknown skill: ${name}` });
      return { type: "continue" as const, app };
    });
  }

  const prompt = [
    `Use the ${skill.name} skill.`,
    "",
    formatSkillForModel(skill),
    ...(args.length > 0 ? ["", "User arguments:", args.join(" ")] : []),
  ].join("\n");

  return Effect.map(runPrompt(app, prompt), (nextApp) => ({
    type: "continue" as const,
    app: nextApp,
  }));
}

function runCustomCommand(
  app: App,
  name: string,
  args: string[],
): Effect<LoopResult, Error, AppR> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    const command = app.commands.find((candidate) => candidate.name === name);
    if (!command) {
      terminal.show({
        type: "system",
        text: `Unknown command: /${name}`,
      });
      return { type: "continue" as const, app };
    }
    const result = yield* Effect.either(
      Effect.tryPromise({
        try: async () => await command.run(args),
        catch: toError,
      }),
    );
    if (result._tag === "Left")
      terminal.show({ type: "error", text: result.left.message });
    else if (result.right.trim())
      terminal.show({ type: "system", text: result.right });
    return { type: "continue" as const, app };
  });
}

function runPromptOnce(app: App, text: string): Effect<void, Error, PromptR> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    const nextConversation = {
      history: [...app.conversation.history, { type: "user" as const, text }],
    };

    const startedAt = Date.now();
    const result = yield* terminal.runWithStepAbortSignal(
      (signal: AbortSignal) =>
        Effect.either(step(nextConversation, app.sessionConfiguration, signal)),
    );
    const elapsedMs = Date.now() - startedAt;

    if (result._tag === "Left") return yield* Effect.fail(result.left);

    terminal.show({
      type: "assistant",
      text: result.right.newMessage.text,
    });
    terminal.show({
      type: "timeInfo",
      text: `⏱️ ${formatElapsedTime(elapsedMs)}`,
    });
  });
}

function runPrompt(app: App, text: string): Effect<App, never, PromptR> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    const nextConversation = {
      history: [...app.conversation.history, { type: "user" as const, text }],
    };

    // Run the step inside the abort-signal scope so Ctrl+C aborts the step
    const startedAt = Date.now();
    const result = yield* terminal.runWithStepAbortSignal(
      (signal: AbortSignal) =>
        Effect.either(step(nextConversation, app.sessionConfiguration, signal)),
    );
    const elapsedMs = Date.now() - startedAt;

    if (result._tag === "Right") {
      terminal.show({
        type: "assistant",
        text: result.right.newMessage.text,
      });
      terminal.show({
        type: "timeInfo",
        text: `⏱️ ${formatElapsedTime(elapsedMs)}`,
      });
      return {
        ...app,
        conversation: result.right.conversation,
      };
    }

    if (result.left.message !== "Interrupted.") {
      terminal.show({ type: "error", text: result.left.message });
      return app;
    }

    // --- Ctrl+C: offer steering menu (outside abort scope, SIGINT back to normal) ---
    terminal.show({ type: "separator" });

    const choice = yield* Effect.either(
      promptSelect(terminal, "The response was interrupted.", [
        { label: "Discard - return to prompt", value: "discard" as const },
        {
          label: "Steer - redirect the conversation",
          value: "steer" as const,
        },
      ]),
    );

    if (choice._tag === "Left" || choice.right === "discard") return app;

    // Steer: ask for the new direction (empty input = cancel)
    const steerText = yield* Effect.either(
      promptText(terminal, "steer> ", { allowEmpty: true, signal: null }),
    );

    if (steerText._tag === "Left" || !steerText.right.trim()) return app;

    // Append steering message to history and re-run
    const steeredConversation = {
      history: [
        ...nextConversation.history,
        { type: "user" as const, text: steerText.right },
      ],
    };

    const steerResult = yield* terminal.runWithStepAbortSignal(
      (signal: AbortSignal) =>
        Effect.either(
          step(steeredConversation, app.sessionConfiguration, signal),
        ),
    );

    if (steerResult._tag === "Right") {
      terminal.show({
        type: "assistant",
        text: steerResult.right.newMessage.text,
      });
      return { ...app, conversation: steerResult.right.conversation };
    }
    if (steerResult.left.message !== "Interrupted.")
      terminal.show({ type: "error", text: steerResult.left.message });
    return app;
  });
}

// -- Startup config prompt -----------------------------------------------

function promptForMissingConfigChoice(): Effect<
  StartupConfigChoice,
  Error,
  PromptR
> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    return yield* promptSelect<StartupConfigChoice>(
      terminal,
      `No ${DEFAULT_CONFIG_FILENAME} found in this directory. What would you like to do?`,
      [
        { label: "Continue without tools", value: "continue_without_tools" },
        {
          label: `Create a ${DEFAULT_CONFIG_FILENAME} config file`,
          value: "create_config",
        },
        {
          label: "Load a configuration without creating a file",
          value: "load_without_creating",
        },
      ],
    );
  });
}

// -- Session & provider helpers ------------------------------------------

function resolveEnvSessionSelection(): Effect<SessionSelection | null, Error, AppR> {
  return Effect.gen(function* () {
    const env = yield* EnvironmentService;
    const providerId = env.get(PROVIDER_ENV_VAR)?.trim() ?? "";
    if (providerId === "") return null;

    const modelProviders = yield* ModelProvidersService;
    const provider = modelProviders.findById(providerId);
    if (provider === undefined) {
      const known = modelProviders.all.map((p: Provider) => p.id).join(", ");
      return yield* Effect.fail(
        new Error(`${PROVIDER_ENV_VAR}="${providerId}" is unknown. Known: ${known}.`),
      );
    }

    const options = yield* Effect.try({
      try: () => parseProviderOptions(env.get(PROVIDER_OPTIONS_ENV_VAR) ?? ""),
      catch: toError,
    });
    const auth = yield* provider.ensureAuthenticated(false);

    return { provider, auth, selection: { providerId: provider.id, options } };
  });
}

function parseProviderOptions(raw: string): Record<string, string> {
  if (raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${PROVIDER_OPTIONS_ENV_VAR} must be valid JSON.`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Object.values(parsed).every((value) => typeof value === "string")
  ) {
    throw new Error(`${PROVIDER_OPTIONS_ENV_VAR} must be a JSON object of string values.`);
  }
  return parsed as Record<string, string>;
}

function restoreSavedSession(
  savedSelection: ProviderSelectionPreference | null,
): Effect<SessionSelection | null, Error, AppR> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    const modelProviders = yield* ModelProvidersService;
    if (savedSelection === null) return null;
    const provider = modelProviders.findById(savedSelection.providerId);
    if (!provider) {
      terminal.show({
        type: "system",
        text: "Saved provider preference is no longer available. Using provider picker.",
      });
      return null;
    }
    const authResult = yield* Effect.either(
      provider.ensureAuthenticated(false),
    );
    if (authResult._tag === "Left") {
      terminal.show({
        type: "system",
        text: `Could not restore saved provider ${provider.name}: ${authResult.left.message}`,
      });
      return null;
    }
    const optionsResult = yield* Effect.either(
      provider.listOptions(authResult.right),
    );
    if (optionsResult._tag === "Left") {
      terminal.show({
        type: "system",
        text: `Could not restore saved options for ${provider.name}: ${optionsResult.left.message}`,
      });
      return null;
    }
    if (!selectionMatchesOptions(savedSelection, optionsResult.right)) {
      terminal.show({
        type: "system",
        text: `Saved options are unavailable for ${provider.name}. Using provider picker.`,
      });
      return null;
    }
    return {
      provider,
      auth: authResult.right,
      selection: savedSelection,
    };
  });
}

function promptForSessionSelection(
  forceLogin: boolean,
): Effect<SessionSelection, Error, AppR> {
  return promptForSessionSelectionWithForceLogin((_) => forceLogin);
}

function promptForLoginSessionSelection(
  currentProviderId: string,
): Effect<SessionSelection, Error, AppR> {
  return promptForSessionSelectionWithForceLogin(
    (provider: Provider) => provider.id === currentProviderId,
  );
}

type LoginRecoveryChoice = "revoke" | "another_provider";

function promptForSessionSelectionWithForceLogin(
  shouldForceLogin: (provider: Provider) => boolean,
): Effect<SessionSelection, Error, AppR> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    const modelProviders = yield* ModelProvidersService;
    const authStore = yield* ProviderAuthStoreService;

    while (true) {
      const provider = yield* promptSelect(
        terminal,
        "Pick a provider:",
        modelProviders.all.map((provider: Provider) => ({
          label: provider.name,
          value: provider,
        })),
      );

      const result = yield* Effect.either(
        Effect.gen(function* () {
          const auth = yield* provider.ensureAuthenticated(
            shouldForceLogin(provider),
          );
          const selection = yield* selectProviderOptions(provider, auth);
          return { provider, auth, selection };
        }),
      );

      if (result._tag === "Right") return result.right;

      terminal.show({
        type: "error",
        text: `${provider.name} login failed: ${result.left.message}`,
      });

      const recovery = yield* promptSelect<LoginRecoveryChoice>(
        terminal,
        "What would you like to do?",
        [
          {
            label: `Revoke saved ${provider.name} credentials and try again`,
            value: "revoke",
          },
          { label: "Login to another provider", value: "another_provider" },
        ],
      );

      if (recovery === "revoke") {
        authStore.remove(provider.id);
        terminal.show({
          type: "system",
          text: `Revoked saved ${provider.name} credentials.`,
        });
      }
    }
  });
}

// -- Initial config creation helpers -------------------------------------

function promptForInitialCodewarperInitMode(): Effect<
  InitialCodewarperInitMode,
  Error,
  PromptR
> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    return yield* promptSelect<InitialCodewarperInitMode>(
      terminal,
      "How should Codewarper create the initial config?",
      [
        { label: "Use template", value: "templates" },
        {
          label:
            "Use the selected provider model to generate a config for this project",
          value: "ai",
        },
      ],
    );
  });
}

function promptForInitialCodewarperStarter(): Effect<
  InitialCodewarperStarter,
  Error,
  PromptR
> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    return yield* promptSelect(
      terminal,
      "Pick a starter for the Codewarper config:",
      INITIAL_CODEWARPER_STARTER_OPTIONS.map((starter) => ({
        label: starter.label,
        value: starter.id,
      })),
    );
  });
}

function starterLabel(starter: InitialCodewarperStarter): string {
  const option = INITIAL_CODEWARPER_STARTER_OPTIONS.find(
    (o) => o.id === starter,
  );
  return option?.label ?? starter;
}

function saveProviderSelection(
  preferences: PreferencesStore,
  selection: ProviderSelection,
): void {
  preferences.setProviderSelection(selection);
}

function selectProviderOptions(
  provider: SessionConfiguration["provider"],
  auth: SessionConfiguration["auth"],
): Effect<ProviderSelection, Error, PromptR> {
  return collectOptions(provider.id, provider.name, () =>
    provider.listOptions(auth),
  );
}

function collectOptions<R extends Record<string, unknown>>(
  providerId: string,
  providerName: string,
  listOptions: () => Effect<ProviderOption[], Error, R>,
): Effect<ProviderSelection, Error, PromptR & R> {
  return Effect.gen(function* () {
    const terminal = yield* TerminalService;
    const options: Record<string, string> = {};
    yield* collectOptionsLevel(terminal, options, listOptions(), providerName);
    return { providerId, options };
  });
}

function collectOptionsLevel<R extends Record<string, unknown>>(
  terminal: Terminal,
  collected: Record<string, string>,
  optionsEffect: Effect<ProviderOption[], Error, R>,
  providerName: string,
): Effect<void, Error, R> {
  return Effect.gen(function* () {
    const providerOptions = yield* optionsEffect;
    for (const option of providerOptions) {
      const choice = yield* promptSelect<ProviderOptionChoice>(
        terminal,
        `Pick ${option.name}:`,
        option.choices.map((c: ProviderOptionChoice) => ({
          label: c.name,
          value: c,
        })),
      );
      collected[option.id] = choice.id;
      if (choice.options) {
        yield* collectOptionsLevel(
          terminal,
          collected,
          Effect.succeed(choice.options),
          providerName,
        );
      }
    }
  });
}

function selectionMatchesOptions(
  selection: ProviderSelection,
  options: ProviderOption[],
): boolean {
  return checkOptionsMatch(selection.options, options);
}

function checkOptionsMatch(
  collected: Record<string, string>,
  options: ProviderOption[],
): boolean {
  return options.every((option) => {
    const selected = collected[option.id];
    if (typeof selected !== "string") return false;
    const match = option.choices.find((choice) => choice.id === selected);
    if (!match) return false;
    if (match.options) {
      return checkOptionsMatch(collected, match.options);
    }
    return true;
  });
}

function formatSelectionOptions(selection: ProviderSelection): string {
  return Object.entries(selection.options)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
}

function authStatusFromAuth(auth: SessionConfiguration["auth"]): string | null {
  const status = auth[AUTH_STATUS_KEY];
  return typeof status === "string" && status.trim() ? status : null;
}

function isNonEmptyString(value: string | null): value is string {
  return typeof value === "string" && value.length > 0;
}

// -- Low-level prompt helpers --------------------------------------------

function promptText(
  terminal: Terminal,
  message: string,
  options: { allowEmpty: boolean; signal: AbortSignal | null },
): Effect<string, Error> {
  return fromPromise(() => terminal.promptText(message, options));
}

function promptSelect<T>(
  terminal: Terminal,
  message: string,
  options: SelectOption<T>[],
): Effect<T, Error> {
  return fromPromise(() => terminal.promptSelect(message, options));
}

function fromPromise<A>(thunk: () => Promise<A>): Effect<A, Error> {
  return Effect.tryPromise({ try: thunk, catch: toError });
}

export function formatElapsedTime(elapsedMs: number): string {
  const totalSeconds = elapsedMs / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  const rounded = seconds.toFixed(1);
  if (rounded === "60.0") return `${minutes + 1}m 0.0s`;
  return `${minutes}m ${rounded}s`;
}

function isAbortError(error: Error): boolean {
  return error.name === "AbortError";
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
