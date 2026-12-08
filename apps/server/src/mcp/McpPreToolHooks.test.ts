import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import {
  deriveProviderThread,
  deriveReimportedProviderThread,
} from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";

const environmentId = EnvironmentId.make("env-pre-hook-test");

const testClient: McpSchema.McpServerClient["Service"] = {
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "pre-hook-test-client", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pre-hook-test-client", version: "1.0.0" },
  },
  getClient: Effect.die("Not implemented in McpPreToolHooks tests."),
};

const pullRequestCreateTool = Tool.make("pull_request_create", {
  description: "Creates a pull request.",
  parameters: Schema.Struct({ title: Schema.String }),
  success: Schema.Struct({ ok: Schema.Boolean, title: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const statusReadTool = Tool.make("status_read", {
  description: "Reads current status.",
  parameters: Schema.Struct({ query: Schema.optional(Schema.String) }),
  success: Schema.Struct({ ok: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const HookTestToolkit = Toolkit.make(pullRequestCreateTool, statusReadTool);

const callWithScope = (
  server: McpServer.McpServer["Service"],
  scope: McpInvocationContext.McpThreadInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, testClient),
    );

const writePluginHooks = Effect.fn("writePluginHooks")(function* (input: {
  readonly stateDir: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly pluginName: string;
  readonly hooksJson: unknown;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const dirs = yield* resolveAntigravityInstanceDirectories(
    input.stateDir,
    input.providerInstanceId,
  ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
  const pluginDir = path.join(dirs.profile, "config", "plugins", input.pluginName);
  yield* fs.makeDirectory(path.join(pluginDir, ".antigravity-plugin"), { recursive: true });
  yield* fs.writeFileString(
    path.join(pluginDir, ".antigravity-plugin", "plugin.json"),
    JSON.stringify({ name: input.pluginName, version: "1.0.0" }),
  );
  yield* fs.writeFileString(
    path.join(pluginDir, "hooks.json"),
    typeof input.hooksJson === "string" ? input.hooksJson : JSON.stringify(input.hooksJson),
  );
  return pluginDir;
});

const makeSpyProcessRunner = (
  spawnedInputs: Array<ProcessRunner.ProcessRunInput>,
  handler: (input: ProcessRunner.ProcessRunInput) => ProcessRunner.ProcessRunOutput,
) =>
  Layer.succeed(
    ProcessRunner.ProcessRunner,
    ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.sync(() => {
          spawnedInputs.push(input);
          return handler(input);
        }),
    }),
  );

describe("McpPreToolHooks", () => {
  it.live(
    "blocks matching direct and tool_call requests until conversationId+cwd marker exists",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const executablePath = yield* HostProcess.ExecutablePath;

          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pre-tool-hooks-" });
          const userHome = path.join(tempDir, "home");
          const workspaceRoot = path.join(tempDir, "workspace");
          const stateRoot = path.join(tempDir, "server-state");
          const markerDir = path.join(tempDir, "markers");
          const traceLogPath = path.join(tempDir, "hook-traces.ndjson");
          yield* fs.makeDirectory(userHome, { recursive: true });
          yield* fs.makeDirectory(workspaceRoot, { recursive: true });
          yield* fs.makeDirectory(markerDir, { recursive: true });

          const configLayer = ServerConfig.layerTest(workspaceRoot, stateRoot);
          const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));

          const providerInstanceId = ProviderInstanceId.make("antigravity");
          const pluginDir = yield* writePluginHooks({
            stateDir: config.stateDir,
            providerInstanceId,
            pluginName: "test-github-dev",
            hooksJson: {},
          });

          const hookScriptPath = path.join(pluginDir, "check-pr-hook.mjs");
          yield* fs.writeFileString(
            hookScriptPath,
            [
              'import * as fs from "node:fs";',
              'import * as path from "node:path";',
              'let raw = "";',
              "for await (const chunk of process.stdin) raw += chunk;",
              "const payload = JSON.parse(raw);",
              "fs.appendFileSync(",
              `  ${JSON.stringify(traceLogPath)},`,
              '  JSON.stringify({ pluginRoot: process.env.PLUGIN_ROOT, processCwd: process.cwd(), payload }) + "\\n",',
              ");",
              'const key = Buffer.from(`${payload.conversationId}\\0${payload.cwd}`).toString("base64url");',
              `const markerPath = path.join(${JSON.stringify(markerDir)}, key);`,
              "if (!fs.existsSync(markerPath)) {",
              '  process.stdout.write(JSON.stringify({ decision: "deny", reason: "Load github-dev:create-pr before creating PRs." }));',
              "} else {",
              '  process.stdout.write(JSON.stringify({ decision: "allow" }));',
              "}",
            ].join("\n"),
          );

          yield* writePluginHooks({
            stateDir: config.stateDir,
            providerInstanceId,
            pluginName: "test-github-dev",
            hooksJson: {
              "test-github-dev": {
                PreToolUse: [
                  {
                    matcher:
                      "(?:mcp__|mcp_|MCP:)t3-code_(?:pull_request_create|pull_request_update)|call_mcp_tool",
                    hooks: [
                      {
                        type: "command",
                        command: `${JSON.stringify(executablePath)} ${JSON.stringify(hookScriptPath)}`,
                        timeout: 15,
                      },
                    ],
                  },
                ],
              },
            },
          });

          let handlerCalls = 0;
          const handlers = McpToolAccess.toLayer(HookTestToolkit, {
            pull_request_create: McpToolAccess.reads(({ title }: { readonly title: string }) =>
              Effect.sync(() => {
                handlerCalls += 1;
                return { ok: true, title };
              }),
            ),
            status_read: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          });

          const threadId = ThreadId.make("thread-ag-1");
          const projectId = ProjectId.make("project-ag-1");
          const conversationId = "conv-uuid-1234";
          const activeProviderThreadId = deriveProviderThread({
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId,
            nativeThreadId: conversationId,
          });

          const scope: McpInvocationContext.McpThreadInvocationScope = {
            environmentId,
            requestNamespace: "ag-ns",
            thread: {
              threadId,
              providerSessionId: "fallback-session-id",
              providerInstanceId,
              subagent: false,
            },
            client: undefined,
            capabilities: new Set(["pull-requests", "orchestration"]),
            issuedAt: 1,
          };

          const serverLayer = Layer.mergeAll(
            McpHttpServer.toolkitRegistration(HookTestToolkit, handlers),
            McpHttpServer.layerToolSearch,
          ).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(
              Layer.mergeAll(
                configLayer,
                ProcessRunner.layer,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: (requestedId) =>
                    Effect.succeed(
                      requestedId === threadId
                        ? ({
                            id: threadId,
                            projectId,
                            providerInstanceId,
                            worktreePath: null,
                            activeProviderThreadId,
                          } as never)
                        : null,
                    ),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getShell: (requestedProjectId) =>
                    Effect.succeed(
                      requestedProjectId === projectId
                        ? Option.some({ id: projectId, workspaceRoot } as never)
                        : Option.none(),
                    ),
                }),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([]),
                }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;

            const directDenied = yield* callWithScope(server, scope, "pull_request_create", {
              title: "Blocked PR",
            });
            expect(directDenied.isError).toBe(true);
            expect(directDenied.content).toEqual([
              { type: "text", text: "Load github-dev:create-pr before creating PRs." },
            ]);
            expect(handlerCalls).toBe(0);

            const proxyDenied = yield* callWithScope(server, scope, "tool_call", {
              name: "pull_request_create",
              arguments: { title: "Blocked via tool_call" },
            });
            expect(proxyDenied.isError).toBe(true);
            expect(proxyDenied.content).toEqual([
              { type: "text", text: "Load github-dev:create-pr before creating PRs." },
            ]);
            expect(handlerCalls).toBe(0);

            const tracesBeforeMarker = (yield* fs.readFileString(traceLogPath))
              .trim()
              .split("\n")
              .map(
                (line) =>
                  JSON.parse(line) as {
                    pluginRoot: string;
                    processCwd: string;
                    payload: unknown;
                  },
              );
            expect(tracesBeforeMarker).toHaveLength(2);
            for (const entry of tracesBeforeMarker) {
              expect(entry.pluginRoot).toBe(pluginDir);
              expect(entry.processCwd).toBe(pluginDir);
              expect(entry.payload).toEqual({
                hookEventName: "PreToolUse",
                conversationId,
                cwd: workspaceRoot,
                toolCall: {
                  name: "mcp_t3-code_pull_request_create",
                  args: expect.objectContaining({ title: expect.any(String) }),
                },
              });
            }

            const markerKey = Buffer.from(`${conversationId}\0${workspaceRoot}`).toString(
              "base64url",
            );
            yield* fs.writeFileString(path.join(markerDir, markerKey), "loaded\n");

            const directAllowed = yield* callWithScope(server, scope, "pull_request_create", {
              title: "Allowed PR",
            });
            expect(directAllowed.isError).toBe(false);
            expect(directAllowed.structuredContent).toEqual({ ok: true, title: "Allowed PR" });
            expect(handlerCalls).toBe(1);

            const proxyAllowed = yield* callWithScope(server, scope, "tool_call", {
              name: "pull_request_create",
              arguments: { title: "Allowed via tool_call" },
            });
            expect(proxyAllowed.isError).toBe(false);
            expect(proxyAllowed.structuredContent).toEqual({
              ok: true,
              title: "Allowed via tool_call",
            });
            expect(handlerCalls).toBe(2);
          }).pipe(
            Effect.provide(serverLayer),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
            Effect.provideService(HostProcess.Environment, {}),
          );
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "skips DB/spawning for Codex and unmatched tools, resolves custom Antigravity instances and reimport/colon thread IDs, and enforces exit/JSON block semantics",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pre-tool-rules-" });
          const userHome = path.join(tempDir, "home");
          const workspaceRoot = path.join(tempDir, "workspace");
          const worktreePath = path.join(tempDir, "worktree");
          const stateRoot = path.join(tempDir, "server-state");
          yield* fs.makeDirectory(userHome, { recursive: true });
          yield* fs.makeDirectory(workspaceRoot, { recursive: true });
          yield* fs.makeDirectory(worktreePath, { recursive: true });

          const configLayer = ServerConfig.layerTest(workspaceRoot, stateRoot);
          const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));

          const customAntigravityInstanceId = ProviderInstanceId.make("antigravity-custom");
          const codexInstanceId = ProviderInstanceId.make("codex");

          yield* writePluginHooks({
            stateDir: config.stateDir,
            providerInstanceId: codexInstanceId,
            pluginName: "codex-unused",
            hooksJson: {
              "codex-unused": {
                PreToolUse: [
                  {
                    matcher: "mcp_t3-code_pull_request_create",
                    hooks: [{ type: "command", command: "echo guard", timeout: 10 }],
                  },
                ],
              },
            },
          });

          let nextHookOutput: ProcessRunner.ProcessRunOutput = {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };

          const spawnedInputs: Array<ProcessRunner.ProcessRunInput> = [];
          const spyProcessRunner = makeSpyProcessRunner(spawnedInputs, () => nextHookOutput);

          const handlers = McpToolAccess.toLayer(HookTestToolkit, {
            pull_request_create: McpToolAccess.reads(({ title }: { readonly title: string }) =>
              Effect.succeed({ ok: true, title }),
            ),
            status_read: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          });

          const codexThreadId = ThreadId.make("thread-codex");
          const customAgThreadId = ThreadId.make("thread-ag-custom");
          const colonNativeId = "native:conv:42";
          const reimportedProviderThreadId = deriveReimportedProviderThread(
            deriveProviderThread({
              driver: ProviderDriverKind.make("antigravity"),
              providerInstanceId: customAntigravityInstanceId,
              nativeThreadId: colonNativeId,
            }),
            ThreadId.make("thread-old:native-thread:stale-id"),
          );

          let threadShellLookups = 0;
          const serverLayer = McpHttpServer.toolkitRegistration(HookTestToolkit, handlers).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(
              Layer.mergeAll(
                configLayer,
                spyProcessRunner,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: (requestedId) =>
                    Effect.sync(() => {
                      threadShellLookups += 1;
                      if (requestedId === customAgThreadId) {
                        return {
                          id: customAgThreadId,
                          projectId: ProjectId.make("project-1"),
                          providerInstanceId: customAntigravityInstanceId,
                          worktreePath,
                          activeProviderThreadId: reimportedProviderThreadId,
                        } as never;
                      }
                      return null;
                    }),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getShell: () => Effect.succeedNone,
                }),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([
                    { instanceId: codexInstanceId, driver: "codex" } as never,
                    { instanceId: customAntigravityInstanceId, driver: "antigravity" } as never,
                  ]),
                }),
              ),
            ),
          );

          yield* writePluginHooks({
            stateDir: config.stateDir,
            providerInstanceId: customAntigravityInstanceId,
            pluginName: "rule-guard",
            hooksJson: `\uFEFF${JSON.stringify({
              "rule-guard": {
                PreToolUse: [
                  {
                    matcher: "mcp_t3-code_pull_request_create",
                    hooks: [{ type: "command", command: "echo guard", timeout: 10 }],
                  },
                ],
              },
            })}`,
          });

          yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;

            const codexScope: McpInvocationContext.McpThreadInvocationScope = {
              environmentId,
              requestNamespace: "codex-ns",
              thread: {
                threadId: codexThreadId,
                providerSessionId: "codex-session",
                providerInstanceId: codexInstanceId,
                subagent: false,
              },
              client: undefined,
              capabilities: new Set(["pull-requests"]),
              issuedAt: 1,
            };

            const customAgScope: McpInvocationContext.McpThreadInvocationScope = {
              environmentId,
              requestNamespace: "custom-ag-ns",
              thread: {
                threadId: customAgThreadId,
                providerSessionId: "custom-ag-session",
                providerInstanceId: customAntigravityInstanceId,
                subagent: false,
              },
              client: undefined,
              capabilities: new Set(["pull-requests"]),
              issuedAt: 1,
            };

            // 1. Codex skips via ProviderRegistry non-Antigravity fast path with zero DB lookups.
            const codexCall = yield* callWithScope(server, codexScope, "pull_request_create", {
              title: "Codex PR",
            });
            expect(codexCall.isError).toBe(false);
            expect(threadShellLookups).toBe(0);
            expect(spawnedInputs).toHaveLength(0);

            // 2. Non-matching tool skips spawning and skips lazy getThreadShell lookup.
            const nonMatching = yield* callWithScope(server, customAgScope, "status_read", {});
            expect(nonMatching.isError).toBe(false);
            expect(threadShellLookups).toBe(0);
            expect(spawnedInputs).toHaveLength(0);

            // 3. Matching Antigravity tool parses colon/reimported nativeThreadId and blocks on "ask".
            nextHookOutput = {
              ...nextHookOutput,
              stdout: `diagnostic line\n${JSON.stringify({
                hookSpecificOutput: {
                  permissionDecision: "ask",
                  permissionDecisionReason: "Confirm PR creation first.",
                },
              })}\n`,
            };
            const askRes = yield* callWithScope(server, customAgScope, "pull_request_create", {
              title: "Ask PR",
            });
            expect(askRes.isError).toBe(true);
            expect(askRes.content).toEqual([{ type: "text", text: "Confirm PR creation first." }]);
            expect(threadShellLookups).toBe(1);
            expect(spawnedInputs).toHaveLength(1);
            expect(JSON.parse(spawnedInputs[0]?.stdin ?? "{}")).toEqual({
              hookEventName: "PreToolUse",
              conversationId: colonNativeId,
              cwd: worktreePath,
              toolCall: {
                name: "mcp_t3-code_pull_request_create",
                args: { title: "Ask PR" },
              },
            });

            // 4. Blocks on decision: "block" and continue: false.
            nextHookOutput = {
              ...nextHookOutput,
              stdout: JSON.stringify({ decision: "block", reason: "Blocked by policy." }),
            };
            expect(
              (yield* callWithScope(server, customAgScope, "pull_request_create", { title: "B" }))
                .content,
            ).toEqual([{ type: "text", text: "Blocked by policy." }]);

            nextHookOutput = {
              ...nextHookOutput,
              stdout: JSON.stringify({ continue: false, stopReason: "Stopped by continue=false." }),
            };
            expect(
              (yield* callWithScope(server, customAgScope, "pull_request_create", { title: "C" }))
                .content,
            ).toEqual([{ type: "text", text: "Stopped by continue=false." }]);

            // 5. Blocks on exit code 2 using stderr reason.
            nextHookOutput = {
              ...nextHookOutput,
              stdout: "",
              stderr: "Denied via exit code 2",
              code: ChildProcessSpawner.ExitCode(2),
            };
            const exitTwoRes = yield* callWithScope(server, customAgScope, "pull_request_create", {
              title: "D",
            });
            expect(exitTwoRes.isError).toBe(true);
            expect(exitTwoRes.content).toEqual([{ type: "text", text: "Denied via exit code 2" }]);

            // 6. Timeout fails open cleanly without blocking.
            nextHookOutput = {
              ...nextHookOutput,
              stdout: "",
              stderr: "",
              code: null,
              timedOut: true,
            };
            const timedOutRes = yield* callWithScope(server, customAgScope, "pull_request_create", {
              title: "Allowed after timeout",
            });
            expect(timedOutRes.isError).toBe(false);
            expect(timedOutRes.structuredContent).toEqual({
              ok: true,
              title: "Allowed after timeout",
            });

            // 7. Wildcard "*" / omitted matchers and inline RE2 flags match tools, and non-2 non-zero exits fail open.
            yield* writePluginHooks({
              stateDir: config.stateDir,
              providerInstanceId: customAntigravityInstanceId,
              pluginName: "wildcard-guard",
              hooksJson: {
                hooks: {
                  PreToolUse: [
                    {
                      matcher: "(?i)mcp_t3-code_status_.*",
                      hooks: [{ type: "command", command: "echo flag-match", timeout: 5 }],
                    },
                  ],
                },
                PreToolUse_unused: [],
                PreToolUse_alt: {
                  PreToolUse: [
                    {
                      hooks: [{ type: "command", command: "echo omitted-matcher", timeout: 5 }],
                    },
                  ],
                },
              },
            });
            yield* writePluginHooks({
              stateDir: config.stateDir,
              providerInstanceId: customAntigravityInstanceId,
              pluginName: "rule-guard",
              hooksJson: {
                PreToolUse: [
                  {
                    matcher: "*",
                    hooks: [{ type: "command", command: "echo wildcard", timeout: 5 }],
                  },
                ],
              },
            });
            nextHookOutput = {
              ...nextHookOutput,
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(1),
              timedOut: false,
            };
            const spawnsBefore = spawnedInputs.length;
            const statusAllowedOnExitOne = yield* callWithScope(
              server,
              customAgScope,
              "status_read",
              {},
            );
            expect(statusAllowedOnExitOne.isError).toBe(false);
            expect(spawnedInputs).toHaveLength(spawnsBefore + 3);
          }).pipe(
            Effect.provide(serverLayer),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
            Effect.provideService(HostProcess.Environment, {}),
          );
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
