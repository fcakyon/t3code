import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import {
  readAntigravityBoundedFile,
  readAntigravityPlugins,
  resolveAntigravityUserHome,
} from "../provider/Drivers/AntigravitySkills.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const ANTIGRAVITY_PROVIDER_THREAD_PREFIX = "provider-thread:provider:antigravity:";
const DEFAULT_HOOK_TIMEOUT_SECONDS = 30;
const MIN_HOOK_TIMEOUT_SECONDS = 1;
const MAX_HOOK_TIMEOUT_SECONDS = 300;
const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const BLOCKING_DECISIONS: ReadonlySet<string> = new Set(["deny", "ask", "block"]);

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

interface PreToolUseCommandHook {
  readonly command: string;
  readonly timeoutSeconds: number;
}

interface PreToolUseRule {
  /** `null` matches every tool name (from omitted, empty, or `*` matchers). */
  readonly pattern: RegExp | null;
  readonly hooks: ReadonlyArray<PreToolUseCommandHook>;
}

const stripUtf8Bom = (text: string): string => (text.startsWith("\uFEFF") ? text.slice(1) : text);

const decodeJsonText = (raw: string): unknown =>
  Option.getOrUndefined(decodeJsonOption(stripUtf8Bom(raw)));

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

const safeDecodeURIComponent = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const isAntigravityProviderThreadId = (
  activeProviderThreadId: string | null | undefined,
  depth = 0,
): boolean => {
  if (!activeProviderThreadId || depth > 3) {
    return false;
  }
  if (activeProviderThreadId.startsWith(ANTIGRAVITY_PROVIDER_THREAD_PREFIX)) {
    return true;
  }
  const parts = activeProviderThreadId.split(":");
  if (parts[0] === "provider-thread" && parts[1] === "reimport" && parts[3]) {
    return isAntigravityProviderThreadId(safeDecodeURIComponent(parts[3]), depth + 1);
  }
  return false;
};

const extractNativeThreadId = (
  activeProviderThreadId: string | null | undefined,
  depth = 0,
): string | undefined => {
  if (!activeProviderThreadId || depth > 3) {
    return undefined;
  }
  const parts = activeProviderThreadId.split(":");
  if (parts[0] === "provider-thread" && parts[1] === "reimport" && parts[3]) {
    return extractNativeThreadId(safeDecodeURIComponent(parts[3]), depth + 1);
  }
  const markerIndex = parts.indexOf("native-thread");
  if (markerIndex >= 0 && parts[markerIndex + 1]) {
    return safeDecodeURIComponent(parts[markerIndex + 1]!);
  }
  const decoded = safeDecodeURIComponent(activeProviderThreadId);
  const fallbackMatch = /(?:^|:)native-thread:([^:]+)/.exec(decoded);
  return fallbackMatch?.[1] ? safeDecodeURIComponent(fallbackMatch[1]) : undefined;
};

const extractConversationId = (
  activeProviderThreadId: string | null | undefined,
  providerSessionId: string,
): string => extractNativeThreadId(activeProviderThreadId) ?? providerSessionId;

const clampHookTimeoutSeconds = (timeout: unknown): number => {
  if (typeof timeout !== "number" || !Number.isFinite(timeout)) {
    return DEFAULT_HOOK_TIMEOUT_SECONDS;
  }
  return Math.min(MAX_HOOK_TIMEOUT_SECONDS, Math.max(MIN_HOOK_TIMEOUT_SECONDS, timeout));
};

const compileMatcherPattern = (matcher: unknown): RegExp | null | undefined => {
  if (matcher === undefined || matcher === "" || matcher === "*") {
    return null;
  }
  if (typeof matcher !== "string") {
    return undefined;
  }
  const inlineFlags = /^\(\?([ims]+)\)(.*)$/s.exec(matcher);
  const flags = inlineFlags?.[1] ?? "";
  const body = inlineFlags?.[2] ?? matcher;
  try {
    return new RegExp(`^(?:${body})$`, flags);
  } catch {
    return undefined;
  }
};

const parseCommandHook = (candidate: unknown): PreToolUseCommandHook | undefined => {
  if (
    !isPlainObject(candidate) ||
    candidate.type !== "command" ||
    typeof candidate.command !== "string" ||
    candidate.command.trim().length === 0
  ) {
    return undefined;
  }
  return {
    command: candidate.command,
    timeoutSeconds: clampHookTimeoutSeconds(candidate.timeout),
  };
};

const parsePreToolUseRulesFromSection = (section: unknown): ReadonlyArray<PreToolUseRule> => {
  if (!Array.isArray(section)) {
    return [];
  }
  return section.flatMap((entry): ReadonlyArray<PreToolUseRule> => {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
      return [];
    }
    const pattern = compileMatcherPattern(entry.matcher);
    if (pattern === undefined) {
      return [];
    }
    const hooks = entry.hooks.flatMap((candidate) => {
      const parsed = parseCommandHook(candidate);
      return parsed === undefined ? [] : [parsed];
    });
    return hooks.length > 0 ? [{ pattern, hooks }] : [];
  });
};

const extractPreToolUseRules = (rawJson: string): ReadonlyArray<PreToolUseRule> => {
  const parsed = decodeJsonText(rawJson);
  if (!isPlainObject(parsed)) {
    return [];
  }
  return [
    ...parsePreToolUseRulesFromSection(parsed.PreToolUse),
    ...Object.entries(parsed).flatMap(([key, value]) =>
      key !== "PreToolUse" && isPlainObject(value)
        ? parsePreToolUseRulesFromSection(value.PreToolUse)
        : [],
    ),
  ];
};

const ruleMatchesTool = (pattern: RegExp | null, candidates: ReadonlyArray<string>): boolean =>
  pattern === null || candidates.some((candidate) => pattern.test(candidate));

const nonEmptyTrimmed = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const decodeHookStdoutObject = (stdout: string): Record<string, unknown> | undefined => {
  const trimmed = stripUtf8Bom(stdout).trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const full = decodeJsonText(trimmed);
  if (isPlainObject(full)) {
    return full;
  }
  if (!trimmed.includes("\n")) {
    return undefined;
  }
  const lines = trimmed.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    const parsedLine = decodeJsonText(line);
    if (isPlainObject(parsedLine)) {
      return parsedLine;
    }
  }
  return undefined;
};

const parseBlockedHookReason = (stdout: string, pluginName: string): string | undefined => {
  const parsed = decodeHookStdoutObject(stdout);
  if (parsed === undefined) {
    return undefined;
  }
  const specific = isPlainObject(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : undefined;
  const rawDecision = specific?.permissionDecision ?? parsed.decision;
  const rawReason = specific?.permissionDecisionReason ?? parsed.stopReason ?? parsed.reason;
  const isDecisionBlocked =
    typeof rawDecision === "string" && BLOCKING_DECISIONS.has(rawDecision.trim().toLowerCase());
  if (!isDecisionBlocked && parsed.continue !== false) {
    return undefined;
  }
  return nonEmptyTrimmed(rawReason) ?? `Blocked by PreToolUse hook in plugin '${pluginName}'.`;
};

const shellCommandForHook = (command: string, platform: NodeJS.Platform) =>
  platform === "win32"
    ? { command: "cmd.exe", args: ["/d", "/s", "/c", command] as const }
    : { command: "sh", args: ["-c", command] as const };

const catchNonInterrupt = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fallback: A,
  warningMessage?: string,
): Effect.Effect<A, never, R> => {
  const recovered =
    warningMessage === undefined
      ? effect.pipe(Effect.orElseSucceed(() => fallback))
      : effect.pipe(
          Effect.tapError((error) => Effect.logWarning(warningMessage, { error })),
          Effect.orElseSucceed(() => fallback),
        );
  return recovered.pipe(
    Effect.catchDefect((defect) =>
      warningMessage === undefined
        ? Effect.succeed(fallback)
        : Effect.logWarning(warningMessage, { defect }).pipe(Effect.as(fallback)),
    ),
  );
};

const catchNonInterruptUndefined = <A, E, R>(
  effect: Effect.Effect<A | undefined, E, R>,
  warningMessage?: string,
): Effect.Effect<A | undefined, never, R> => {
  const recovered =
    warningMessage === undefined
      ? effect.pipe(Effect.orElseSucceed(() => undefined))
      : effect.pipe(
          Effect.tapError((error) => Effect.logWarning(warningMessage, { error })),
          Effect.orElseSucceed(() => undefined),
        );
  return recovered.pipe(
    Effect.catchDefect((defect) =>
      warningMessage === undefined
        ? Effect.undefined
        : Effect.logWarning(warningMessage, { defect }).pipe(Effect.as(undefined)),
    ),
  );
};

const runPreToolUseHook = Effect.fnUntraced(function* (input: {
  readonly processRunner: ProcessRunner.ProcessRunner["Service"];
  readonly pluginName: string;
  readonly pluginDirectory: string;
  readonly hook: PreToolUseCommandHook;
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
  readonly hookInput: string;
}): Effect.fn.Return<string | undefined> {
  const result = yield* catchNonInterruptUndefined(
    input.processRunner.run({
      ...shellCommandForHook(input.hook.command, input.platform),
      cwd: input.pluginDirectory,
      env: { ...input.environment, PLUGIN_ROOT: input.pluginDirectory },
      stdin: input.hookInput,
      timeout: Duration.seconds(input.hook.timeoutSeconds),
      timeoutBehavior: "timedOutResult",
      outputMode: "truncate",
      maxOutputBytes: MAX_HOOK_OUTPUT_BYTES,
    }),
    `Antigravity PreToolUse hook execution failed in plugin '${input.pluginName}'.`,
  );
  if (result === undefined) {
    return undefined;
  }
  if (result.timedOut) {
    yield* Effect.logWarning("Antigravity PreToolUse hook timed out.", {
      plugin: input.pluginName,
      timeoutSeconds: input.hook.timeoutSeconds,
    });
    return undefined;
  }
  const blockedReason = parseBlockedHookReason(result.stdout, input.pluginName);
  if (blockedReason !== undefined) {
    return blockedReason;
  }
  if (result.code === 2) {
    return (
      nonEmptyTrimmed(result.stderr) ??
      `Blocked by PreToolUse hook in plugin '${input.pluginName}'.`
    );
  }
  if (result.code !== null && result.code !== 0) {
    yield* Effect.logWarning("Antigravity PreToolUse hook exited with non-zero status.", {
      plugin: input.pluginName,
      code: result.code,
    });
    return undefined;
  }
  if (result.stdoutTruncated) {
    yield* Effect.logWarning(
      "Antigravity PreToolUse hook stdout exceeded output limit without a blocking decision.",
      {
        plugin: input.pluginName,
      },
    );
  }
  return undefined;
});

/**
 * Evaluates matching Antigravity plugin `PreToolUse` command hooks for an MCP tool call on an
 * Antigravity thread, returning the denial reason when blocked or `undefined` when allowed.
 */
export const evaluateAntigravityPreToolHooks = Effect.fnUntraced(function* (
  toolName: string,
  payload: unknown,
): Effect.fn.Return<string | undefined> {
  const scopeOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  const threadScope = Option.getOrUndefined(scopeOption)?.thread;
  if (threadScope === undefined) {
    return undefined;
  }

  const [providerRegistryOption, threadsOption] = yield* Effect.all([
    Effect.serviceOption(ProviderRegistry.ProviderRegistry),
    Effect.serviceOption(ThreadManagementService.ThreadManagementService),
  ]);

  let caller: OrchestrationV2ThreadShell | null | undefined;
  let isAntigravityThread = false;

  if (Option.isSome(providerRegistryOption)) {
    const providers = yield* catchNonInterrupt(
      providerRegistryOption.value.getProviders,
      undefined,
    );
    const matchedProvider = providers?.find(
      (provider) => provider.instanceId === threadScope.providerInstanceId,
    );
    if (matchedProvider !== undefined) {
      if (matchedProvider.driver !== "antigravity") {
        return undefined;
      }
      isAntigravityThread = true;
    }
  }

  if (!isAntigravityThread && threadScope.providerInstanceId === "antigravity") {
    isAntigravityThread = true;
  }

  if (!isAntigravityThread && Option.isSome(threadsOption)) {
    caller = yield* catchNonInterrupt(
      threadsOption.value.getThreadShell(threadScope.threadId),
      null,
    );
    isAntigravityThread = isAntigravityProviderThreadId(caller?.activeProviderThreadId);
  }

  if (!isAntigravityThread) {
    return undefined;
  }

  const [processRunnerOption, serverConfigOption, fileSystemOption, pathOption, digestOption] =
    yield* Effect.all([
      Effect.serviceOption(ProcessRunner.ProcessRunner),
      Effect.serviceOption(ServerConfig.ServerConfig),
      Effect.serviceOption(FileSystem.FileSystem),
      Effect.serviceOption(Path.Path),
      Effect.serviceOption(Digest.Digest),
    ]);

  if (
    Option.isNone(processRunnerOption) ||
    Option.isNone(serverConfigOption) ||
    Option.isNone(fileSystemOption) ||
    Option.isNone(pathOption) ||
    Option.isNone(digestOption)
  ) {
    yield* Effect.logWarning(
      "Skipping Antigravity PreToolUse hooks because required runtime services are unavailable.",
      { providerInstanceId: threadScope.providerInstanceId, toolName },
    );
    return undefined;
  }

  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const dirs = yield* resolveAntigravityInstanceDirectories(
    serverConfigOption.value.stateDir,
    threadScope.providerInstanceId,
  ).pipe(
    Effect.provideService(Digest.Digest, digestOption.value),
    Effect.provideService(Path.Path, pathOption.value),
  );
  const userHome = resolveAntigravityUserHome(platform, environment, homeDirectory);
  const plugins = yield* catchNonInterrupt(
    readAntigravityPlugins({
      profileDirectory: dirs.profile,
      userHome,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystemOption.value),
      Effect.provideService(Path.Path, pathOption.value),
    ),
    [] as const,
    "Failed to discover Antigravity plugins for PreToolUse hooks.",
  );

  if (plugins.length === 0) {
    return undefined;
  }

  const acpToolName = `mcp_t3-code_${toolName}`;
  const candidateNames = [acpToolName, `mcp__t3-code__${toolName}`] as const;

  const pluginHookMatches = yield* Effect.forEach(
    plugins,
    (plugin) =>
      catchNonInterruptUndefined(
        readAntigravityBoundedFile(pathOption.value.join(plugin.directory, "hooks.json")).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystemOption.value),
        ),
      ).pipe(
        Effect.map((rawHooks) => {
          if (rawHooks === undefined) {
            return undefined;
          }
          const matchingHooks = extractPreToolUseRules(rawHooks).flatMap((rule) =>
            ruleMatchesTool(rule.pattern, candidateNames) ? rule.hooks : [],
          );
          return matchingHooks.length === 0 ? undefined : { plugin, hooks: matchingHooks };
        }),
      ),
    { concurrency: 8 },
  );

  const activePluginHooks = pluginHookMatches.filter((entry) => entry !== undefined);
  if (activePluginHooks.length === 0) {
    return undefined;
  }

  if (caller === undefined && Option.isSome(threadsOption)) {
    caller = yield* catchNonInterrupt(
      threadsOption.value.getThreadShell(threadScope.threadId),
      null,
    );
  }

  let workspaceCwd: string | undefined = caller?.worktreePath ?? undefined;
  if (workspaceCwd === undefined && caller?.projectId) {
    const projectsOption = yield* Effect.serviceOption(ProjectService.ProjectService);
    if (Option.isSome(projectsOption)) {
      const projectShell = yield* catchNonInterruptUndefined(
        projectsOption.value.getShell(caller.projectId).pipe(Effect.map(Option.getOrUndefined)),
      );
      workspaceCwd = projectShell?.workspaceRoot;
    }
  }
  const cwd = workspaceCwd ?? serverConfigOption.value.cwd;
  const conversationId = extractConversationId(
    caller?.activeProviderThreadId,
    threadScope.providerSessionId,
  );
  const hookInput = encodeJsonText({
    hookEventName: "PreToolUse",
    conversationId,
    cwd,
    toolCall: {
      name: acpToolName,
      args: payload ?? {},
    },
  });

  for (const { plugin, hooks } of activePluginHooks) {
    for (const hook of hooks) {
      const blockedReason = yield* runPreToolUseHook({
        processRunner: processRunnerOption.value,
        pluginName: plugin.name,
        pluginDirectory: plugin.directory,
        hook,
        platform,
        environment,
        hookInput,
      });
      if (blockedReason !== undefined) {
        return blockedReason;
      }
    }
  }

  return undefined;
});
