// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpWireSchema from "effect-acp/schema-v1";

import {
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  antigravityApprovalOptions,
  antigravityCommandApproval,
  antigravityNormalizePermissionRequest,
  antigravitySubagentOutput,
  antigravityToolOutlivesPrompt,
  classifyAntigravitySubagentToolCall,
  isAntigravityUserInputRequest,
  makeAntigravityUserInputResponse,
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
  sanitizeAntigravityToolPayload,
  makeAntigravityReadRepair,
} from "./AntigravityProtocol.ts";
import {
  mergeToolCallState,
  parseSessionUpdateEvent,
} from "@t3tools/provider-acp/server/runtimeModel";
import { acpToolCallDiffPatch, acpToolCallSnippetEdit } from "@t3tools/provider-acp/server/adapter";
import { acpChangedPathsOfToolCall } from "@t3tools/provider-acp/server/clientPolicy";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";

const isSessionNotification = Schema.is(AcpWireSchema.SessionNotification);

describe("native Antigravity subagent tools", () => {
  it("recognizes only native invocation titles and excludes MCP tools", () => {
    const toolCall = { toolCallId: "trajectory:4", kind: "other", data: {} };
    for (const title of [
      "Running start_subagent",
      "Run start_subagent",
      "Run start_subagent?",
      "Running invoke_subagent",
      "Run invoke_subagent",
      "Run invoke_subagent?",
    ]) {
      expect(classifyAntigravitySubagentToolCall({ ...toolCall, title }, {})).toBe("subagent");
      expect(
        classifyAntigravitySubagentToolCall(
          { ...toolCall, title },
          { update: { _meta: { is_mcp_tool_call: true } } },
        ),
      ).toBe("mcp");
    }
    for (const title of [
      "Running subagent",
      "start_subagent",
      "Run command",
      "Running manage_task",
    ]) {
      expect(classifyAntigravitySubagentToolCall({ ...toolCall, title }, {})).toBeUndefined();
    }
    expect(
      classifyAntigravitySubagentToolCall(
        { ...toolCall, title: "Running start_subagent", kind: "execute" },
        {},
      ),
    ).toBeUndefined();
  });

  it("recognizes history starts and bounds the launch output", () => {
    expect(
      antigravitySubagentOutput({
        toolCallId: "trajectory:4",
        data: { rawOutput: "  Finished review.  " },
      }),
    ).toBe("Finished review.");
    const result = antigravitySubagentOutput({
      toolCallId: "trajectory:4",
      data: { rawOutput: `${"x".repeat(16_000)}The result.` },
    });
    expect(result?.length).toBeLessThan(8_100);
    expect(result?.endsWith("The result.")).toBe(true);
    expect(
      antigravitySubagentOutput({ toolCallId: "trajectory:4", data: { rawOutput: {} } }),
    ).toBeUndefined();
  });

  it("classifies swarm worker launches and formats legacy swarm board tools cleanly", () => {
    const addCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-add-1",
      title: "Run swarm",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { action: "add", name: "parser", brief: "Audit parser module" },
        rawOutput: { status: "added", name: "parser", conversation_id: "child-1" },
      },
    });
    expect(addCall.title).toBe("Add swarm worker @parser");
    expect(classifyAntigravitySubagentToolCall(addCall, {})).toBe("subagent");
    expect(
      classifyAntigravitySubagentToolCall(
        {
          toolCallId: "swarm-mcp",
          title: "Run swarm",
          kind: "other",
          data: { rawInput: { action: "add", name: "parser" } },
        },
        { update: { _meta: { is_mcp_tool_call: true } } },
      ),
    ).toBe("mcp");

    const killCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-kill-1",
      title: "Run swarm",
      kind: "other",
      data: { rawInput: { action: "kill", name: "parser" } },
    });
    expect(killCall.title).toBe("Stop swarm worker @parser");
    expect(classifyAntigravitySubagentToolCall(killCall, {})).toBeUndefined();

    const postCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-post-1",
      title: "Run post_message",
      kind: "other",
      data: { rawInput: { channel: "backend", text: "@coordinator done" } },
    });
    expect(postCall.title).toBe("Post to #backend");
    expect(classifyAntigravitySubagentToolCall(postCall, {})).toBeUndefined();

    const readCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-read-1",
      title: "Run read_board",
      kind: "other",
      data: { rawInput: { since: 1 } },
    });
    expect(readCall.title).toBe("Read swarm board");
    expect(readCall.kind).toBe("other");

    const waitCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-wait-1",
      title: "Run swarm_wait",
      kind: "other",
      data: { rawInput: { since: 2, wake_on: "mentions" } },
    });
    expect(waitCall.title).toBe("Wait for swarm board");
    expect(waitCall.kind).toBe("think");
  });
});

const questionRequest = {
  sessionId: "session-1",
  toolCall: {
    toolCallId: "interaction_9960062f",
    status: "pending",
    title: "Which result label should be used for the verification?",
    rawInput: {},
  },
  options: [
    { optionId: "1", name: "Verified", kind: "allow_once" },
    { optionId: "2", name: "Needs review", kind: "allow_once" },
  ],
} satisfies EffectAcpSchema.RequestPermissionRequest;

const commandStarted = {
  sessionId: "session-1",
  update: {
    sessionUpdate: "tool_call",
    toolCallId: "fc28d0af6ad14be8bbba20f4258d4d3e",
    title: "run_command",
    kind: "execute",
    status: "in_progress",
    rawInput: { CommandLine: "cat probe.txt", Cwd: "/workspace" },
  },
} satisfies EffectAcpSchema.SessionNotification;

const commandCompleted = {
  sessionId: "session-1",
  update: {
    toolCallId: commandStarted.update.toolCallId,
    status: "completed",
    rawOutput: {
      commandLine: "cat probe.txt",
      workingDir: "/workspace",
      exitCode: 0,
      exit_code: 0,
      combinedOutput: "after\n",
      formatted_output: "after\n",
    },
    sessionUpdate: "tool_call_update",
  },
} satisfies EffectAcpSchema.SessionNotification;

function parseToolUpdate(notification: EffectAcpSchema.SessionNotification) {
  const result = parseSessionUpdateEvent(normalizeAntigravitySessionUpdate(notification));
  const event = result.events[0];
  if (event?._tag !== "ToolCallUpdated") {
    throw new Error("Expected a tool update.");
  }
  return event;
}

describe("Antigravity permissions and questions", () => {
  const permissionRequest = {
    sessionId: "session-1",
    toolCall: { toolCallId: "command-1", kind: "execute", title: "Run command" },
    options: [
      { optionId: "remember-this-command", name: "Allow always", kind: "allow_always" },
      { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
      { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
    ],
  } satisfies EffectAcpSchema.RequestPermissionRequest;

  it.each([undefined, "\u200b", "test\u202erepo", "x".repeat(513)])(
    "keeps the command visible when the native summary cannot serve as a heading",
    (toolSummary) => {
      expect(
        antigravityCommandApproval({
          ...permissionRequest,
          toolCall: {
            ...permissionRequest.toolCall,
            rawInput: { CommandLine: "git status", toolSummary },
          },
        }),
      ).toEqual({ prompt: "git status" });
    },
  );

  it("surfaces the agent's prompt injection warning on the remembered approval", () => {
    const risky = {
      ...permissionRequest,
      options: [
        {
          optionId: "remember-this-command",
          name: "Allow Always (risky)",
          kind: "allow_always",
          _meta: {
            "agy.security.warning": {
              severity: "high",
              risk: "prompt_injection",
              title: "Allowing always can be risky",
              message: "Untrusted files could re-run this action without asking.",
            },
          },
        },
        { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
        { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
      ],
    } satisfies EffectAcpSchema.RequestPermissionRequest;
    expect(antigravityApprovalOptions(risky)).toEqual([
      { decision: "accept", label: "Allow once" },
      {
        decision: "acceptForSession",
        label: "Allow for this thread",
        warning: "Untrusted files could re-run this action without asking.",
      },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
    expect(antigravityApprovalOptions(permissionRequest)[1]).not.toHaveProperty("warning");
  });

  it("routes the captured native question to single-choice input, not approval", () => {
    expect(isAntigravityUserInputRequest(questionRequest)).toBe(true);
    expect(extractAntigravityUserInputQuestion(questionRequest)).toEqual({
      id: "interaction_9960062f",
      header: "Question",
      question: "Which result label should be used for the verification?",
      multiSelect: false,
      allowCustomAnswer: false,
      options: [
        { value: "1", label: "Verified", description: "Verified" },
        { value: "2", label: "Needs review", description: "Needs review" },
      ],
    });
    expect(extractAntigravityUserInputQuestion(permissionRequest)).toBeUndefined();
  });

  it("returns exact opaque IDs and accepts a unique label from an older client", () => {
    for (const answer of ["1", ["1"], "Verified"]) {
      expect(
        makeAntigravityUserInputResponse(questionRequest, { interaction_9960062f: answer }),
      ).toEqual({
        outcome: { outcome: "selected", optionId: "1" },
      });
    }
    const request = {
      ...questionRequest,
      options: [{ optionId: " choice: opaque ", name: "Keep", kind: "allow_once" as const }],
    };
    expect(
      makeAntigravityUserInputResponse(request, { interaction_9960062f: " choice: opaque " }),
    ).toEqual({
      outcome: { outcome: "selected", optionId: " choice: opaque " },
    });
  });

  it("does not treat a question's reject choice as cancellation", () => {
    const request = {
      ...questionRequest,
      options: [{ optionId: "deny", name: "Do not trust", kind: "reject_once" as const }],
    };
    expect(makeAntigravityUserInputResponse(request, { interaction_9960062f: "deny" })).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
  });

  it("preserves duplicate labels and rejects ambiguous label answers", () => {
    const request = {
      ...questionRequest,
      options: questionRequest.options.map((option) => ({ ...option, name: "Same label" })),
    };
    expect(
      extractAntigravityUserInputQuestion(request)?.options.map((option) => option.value),
    ).toEqual(["1", "2"]);
    expect(
      makeAntigravityUserInputResponse(request, { interaction_9960062f: "Same label" }),
    ).toBeUndefined();
    expect(makeAntigravityUserInputResponse(request, { interaction_9960062f: "2" })).toEqual({
      outcome: { outcome: "selected", optionId: "2" },
    });
  });

  it.each([undefined, null, "", "arbitrary answer", [], ["1", "2"], { answer: "1" }, 1])(
    "keeps the question open for an unsupported answer: %j",
    (answer) => {
      expect(
        makeAntigravityUserInputResponse(questionRequest, { interaction_9960062f: answer }),
      ).toBeUndefined();
    },
  );

  it("rejects missing or duplicate native option IDs", () => {
    for (const optionId of ["", "1"]) {
      const request = {
        ...questionRequest,
        options: [questionRequest.options[0]!, { ...questionRequest.options[1]!, optionId }],
      };
      expect(extractAntigravityUserInputQuestion(request)).toBeUndefined();
      expect(
        makeAntigravityUserInputResponse(request, { interaction_9960062f: "1" }),
      ).toBeUndefined();
    }
  });

  it("bounds question text without changing choice IDs", () => {
    const title = "Q".repeat(7_994) + "🧪";
    const label = "O".repeat(506) + "🧪";
    const request = {
      ...questionRequest,
      toolCall: { ...questionRequest.toolCall, title: title + "🚀 continued" },
      options: [
        { optionId: "stable-choice", name: label + "🚀 continued", kind: "allow_once" as const },
      ],
    };
    const question = extractAntigravityUserInputQuestion(request);
    expect(question?.question).toBe(title + "...");
    expect(question?.options).toEqual([
      { value: "stable-choice", label: label + "...", description: label + "..." },
    ]);
    expect(
      makeAntigravityUserInputResponse(request, { interaction_9960062f: label + "..." }),
    ).toEqual({
      outcome: { outcome: "selected", optionId: "stable-choice" },
    });
  });

  // The ask_question form agy sends: `qN` choices, each with a `qN_other` "Other" field.
  const singleChoiceField = {
    type: "string",
    title: "Which deploy target should we use?",
    oneOf: [
      { const: "1", title: "staging" },
      { const: "2", title: "production" },
    ],
  };
  const multiChoiceField = {
    type: "array",
    title: "Which verification stages should run automatically?",
    items: {
      anyOf: [
        { const: "1", title: "Type checking" },
        { const: "2", title: "Unit tests" },
        { const: "3", title: "Fuzzing" },
      ],
    },
  };
  const otherField = { type: "string", title: "Other", description: "Optional free-form answer" };
  const askQuestion = (properties: Record<string, unknown>) =>
    extractAntigravityElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 3 questions.",
      requestedSchema: { type: "object", properties },
    } as EffectAcpSchema.CreateElicitationRequest);

  it("asks each ask_question question once, in numeric order, with typed text to qN_other", () => {
    const form = askQuestion({
      q1: singleChoiceField,
      q1_other: otherField,
      q10: { type: "string", title: "Ship it?", oneOf: [{ const: "1", title: "Yes" }] },
      q10_other: otherField,
      q2: multiChoiceField,
      q2_other: otherField,
    });

    expect(
      form?.questions.map(({ id, header, question, allowCustomAnswer }) => ({
        id,
        header,
        question,
        allowCustomAnswer,
      })),
    ).toEqual([
      { id: "q1", header: "Question 1", question: singleChoiceField.title },
      {
        id: "q2",
        header: "Question 2",
        question: multiChoiceField.title,
        allowCustomAnswer: true,
      },
      { id: "q10", header: "Question 3", question: "Ship it?" },
    ]);
    expect(form?.respond({ q1: "2", q2: ["1", "3"], q10: "1" })).toEqual({
      action: "accept",
      content: { q1: "2", q2: ["1", "3"], q10: "1" },
    });
    // q10 is optional in agy's schema, so skipping it still sends the other answers.
    expect(form?.respond({ q1: "Use canary", q2: "Only integration checks" })).toEqual({
      action: "accept",
      content: { q1_other: "Use canary", q2_other: "Only integration checks" },
    });
    const fileRef = 'Attached file "spec.txt": "/tmp/spec.txt"';
    expect(form?.respond({ q2: ["1", "3", fileRef] })).toEqual({
      action: "accept",
      content: { q2: ["1", "3"], q2_other: fileRef },
    });
  });
});

describe("Antigravity tool results", () => {
  it("normalizes the captured command and completed output for the existing clients", () => {
    const initial = parseToolUpdate(commandStarted).toolCall;
    const completed = parseToolUpdate(commandCompleted).toolCall;
    const toolCall = normalizeAntigravityToolCall(mergeToolCallState(initial, completed));

    expect(toolCall).toMatchObject({
      kind: "execute",
      status: "completed",
      command: "cat probe.txt",
      detail: "cat probe.txt",
      data: {
        command: "cat probe.txt",
        cwd: "/workspace",
        item: {
          command: "cat probe.txt",
          cwd: "/workspace",
          aggregatedOutput: "after\n",
          exitCode: 0,
        },
      },
    });
    expect(toolCall.data.rawOutput).not.toHaveProperty("formatted_output");
    expect(commandCompleted.update.rawOutput.formatted_output).toBe("after\n");
  });

  it("keeps the captured edit location through approval and completion", () => {
    const path = "/workspace/app.ts";
    const replace = {
      TargetContent: "const target = 10;",
      ReplacementContent: "const target = 100;",
      TargetFile: path,
    };
    const frame = (rawInput: Record<string, unknown>, line?: number) =>
      ({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-1",
          title: "Run edit_file?",
          kind: "edit",
          status: "pending",
          content: [
            {
              type: "diff",
              path,
              oldText: replace.TargetContent,
              newText: replace.ReplacementContent,
            },
          ],
          locations: [line === undefined ? { path } : { path, line }],
          rawInput,
        },
      }) satisfies EffectAcpSchema.SessionNotification;
    const running = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        kind: "edit",
        status: "in_progress",
        title: "Running edit_file",
        locations: [{ path }],
        rawInput: { file_path: path },
      },
    }).toolCall;
    const completed = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        status: "completed",
        rawOutput: "Tool execution",
      },
    }).toolCall;
    const preEdit = Array.from({ length: 12 }, (_, i) =>
      i === 9 ? replace.TargetContent : `line ${i + 1}`,
    ).join("\n");
    const postEdit = preEdit.replace(replace.TargetContent, replace.ReplacementContent);
    for (const [pending, readFile] of [
      [frame({ ...replace, StartLine: 5, EndLine: 12 }, 5), () => preEdit],
      [frame(replace), () => preEdit],
    ] as const) {
      let toolCall = normalizeAntigravityToolCall(parseToolUpdate(pending).toolCall, readFile);
      for (const next of [running, completed]) {
        toolCall = normalizeAntigravityToolCall(mergeToolCallState(toolCall, next), () => postEdit);
      }
      expect(toolCall.status).toBe("completed");
      expect(acpToolCallDiffPatch(toolCall.data.content)).toBe(
        `--- ${path}\n+++ ${path}\n@@ -10,1 +10,1 @@\n-const target = 10;\n+const target = 100;\n`,
      );
    }
    // Full-access edits arrive path-only; no hunk is offered instead of the tool's status text.
    let pathOnly = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-2",
          kind: "edit",
          status: "in_progress",
          title: "Running edit_file",
          locations: [{ path }],
          rawInput: { file_path: path },
        },
      }).toolCall,
    );
    pathOnly = normalizeAntigravityToolCall(mergeToolCallState(pathOnly, completed));
    expect(pathOnly.data.content).toEqual([{ type: "diff", patch: { format: "omitted" } }]);
    expect(acpToolCallDiffPatch(pathOnly.data.content)).toBeUndefined();
    // A captured patch that a later update's shared text budget cut or dropped is omitted.
    for (const patch of [{ text: "[Earlier output truncated]\n\n@@ -80,1 +80,1 @@" }, {}]) {
      const kept = normalizeAntigravityToolCall({
        toolCallId: "edit-cut",
        kind: "edit",
        status: "completed",
        data: { content: [{ type: "diff", path, patch }] },
      });
      expect(kept.data.content).toEqual([{ type: "diff", path, patch: { format: "omitted" } }]);
    }
    // A whole-file write whose old text was cut to its tail must not show the cut as deletions.
    const overwrite = normalizeAntigravityToolCall({
      toolCallId: "edit-overwrite",
      kind: "edit",
      status: "completed",
      data: {
        rawInput: { TargetFile: path, CodeContent: "one line\n" },
        content: [
          {
            type: "diff",
            path,
            oldText: "[Earlier output truncated]\n\nrow 999\n",
            newText: "one line\n",
          },
        ],
      },
    });
    expect(acpToolCallDiffPatch(overwrite.data.content)).toBeUndefined();
    // A patch too long to keep, or input cut to its tail, must not fall back to line-1 snippets.
    for (const width of [60, 120]) {
      const block = (value: string) =>
        Array.from({ length: 120 }, (_, i) => `${value} ${i} `.padEnd(width, "x")).join("\n");
      const long = {
        TargetContent: block("old"),
        ReplacementContent: block("new"),
        TargetFile: path,
      };
      const toolCall = normalizeAntigravityToolCall(
        parseToolUpdate(frame({ ...long, StartLine: 80, EndLine: 199 }, 80)).toolCall,
      );
      expect(toolCall.data.content).toMatchObject([{ patch: { format: "omitted" } }]);
      expect(acpToolCallDiffPatch(toolCall.data.content)).toBeUndefined();
    }
    // Older runtimes send the edit's snippets as the diff. Over 8 KB they are cut, and a patch
    // made from them would number the hunk from the snippet's first line instead of the file's.
    const rows = (changed: string) =>
      Array.from({ length: 150 }, (_, i) =>
        (i === 75 ? changed : `row ${i + 1} `).padEnd(82, "x"),
      ).join("\n");
    const snippets = {
      TargetContent: rows("old "),
      ReplacementContent: rows("new "),
      TargetFile: path,
      StartLine: 201,
      EndLine: 350,
    };
    const pending = frame(snippets, 201);
    const snippetDiff = normalizeAntigravityToolCall(
      parseToolUpdate({
        ...pending,
        update: {
          ...pending.update,
          content: [
            {
              type: "diff",
              path,
              oldText: snippets.TargetContent,
              newText: snippets.ReplacementContent,
            },
          ],
        },
      }).toolCall,
    );
    expect(snippetDiff.data.content).toMatchObject([{ patch: { format: "omitted" } }]);
  });

  it("places a 1.5 edit_file edit while it runs and from the completion's whole-file texts", () => {
    const path = "/workspace/app.ts";
    // An insert above its anchor: the target still matches once in the written file, a line late.
    const rawInput = {
      Path: path,
      Target: "import x from 'x';",
      Replacement: "import w from 'w';\nimport x from 'x';",
    };
    const fileOf = (lines: number, anchor: string) =>
      Array.from({ length: lines }, (_, i) =>
        i === lines - 3 ? anchor : `const line${i + 1} = ${i + 1}; // padding`,
      ).join("\n") + "\n";
    // agy 1.5.11 announces in progress with no content, then completes with the whole file.
    const frame = (lines: number, status: "in_progress" | "completed") =>
      ({
        sessionId: "session-1",
        update: {
          sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
          toolCallId: `edit-${lines}`,
          kind: "edit",
          status,
          title: "File app.ts",
          locations: [{ path }],
          rawInput,
          ...(status === "completed"
            ? {
                content: [
                  {
                    type: "diff",
                    path,
                    oldText: fileOf(lines, rawInput.Target),
                    newText: fileOf(lines, rawInput.Replacement),
                  },
                ],
              }
            : {}),
        },
      }) satisfies EffectAcpSchema.SessionNotification;
    // Whole-file texts over 8 KB are cut to their tails, which no longer hold the line.
    // The runtime does not wait for T3, so the file may or may not be written when T3 reads it.
    for (const [lines, written] of [
      [5, false],
      [5, true],
      [400, true],
    ] as const) {
      const readFile = () => fileOf(lines, written ? rawInput.Replacement : rawInput.Target);
      let toolCall = normalizeAntigravityToolCall(
        parseToolUpdate(frame(lines, "in_progress")).toolCall,
        readFile,
      );
      expect(acpToolCallDiffPatch(toolCall.data.content)).toBe(
        `--- ${path}\n+++ ${path}\n@@ -${lines - 2},1 +${lines - 2},2 @@\n+import w from 'w';\n import x from 'x';\n`,
      );
      toolCall = normalizeAntigravityToolCall(
        mergeToolCallState(toolCall, parseToolUpdate(frame(lines, "completed")).toolCall),
        readFile,
      );
      expect(acpToolCallSnippetEdit(toolCall.data.content)).toBeUndefined();
      const context = Math.min(3, lines - 3);
      expect(acpToolCallDiffPatch(toolCall.data.content)).toContain(
        `@@ -${lines - 2 - context},${context + 3} +${lines - 2 - context},${context + 4} @@\n`,
      );
      expect(acpToolCallDiffPatch(toolCall.data.content)).toContain(
        `\n+import w from 'w';\n import x from 'x';\n`,
      );
    }
    const running = frame(5, "in_progress");
    for (const content of [
      [],
      [{ type: "diff" as const, path, oldText: "a\nb\n", newText: "b\na\n" }],
    ]) {
      const update = {
        ...running.update,
        rawInput: { path, target: "a\nb\n", replacement: "b\na\n" },
        content,
      };
      const preview = (file: string) =>
        normalizeAntigravityToolCall(
          parseToolUpdate({ ...running, update: { ...update, status: "pending" } }).toolCall,
          () => file,
        ).data.content;
      expect(acpToolCallDiffPatch(preview("h\na\nb\nb\nf\n"))).toContain("@@ -2,2 +2,2 @@");
      expect(acpToolCallDiffPatch(preview("h\nb\na\nb\nf\n"))).toBeUndefined();
    }
    // A file that does not say whether the edit was written leaves the edit unplaced.
    const twoAnchors = `${rawInput.Target}\nconst between = 1;\n${rawInput.Replacement}\n`;
    for (const readFile of [() => undefined, () => twoAnchors]) {
      const unplaced = normalizeAntigravityToolCall(
        parseToolUpdate(frame(5, "in_progress")).toolCall,
        readFile,
      );
      expect(acpToolCallSnippetEdit(unplaced.data.content)).toEqual({
        oldStr: rawInput.Target,
        newStr: rawInput.Replacement,
      });
    }
  });

  it.each([
    { CommandLine: "pwd", Cwd: "/one" },
    { CommandLine: "pwd", WorkingDirectory: "/one" },
    { command_line: "pwd", working_dir: "/one" },
    { commandLine: "pwd", workingDir: "/one" },
    { command: "pwd", cwd: "/one" },
  ])("handles native command input aliases: %j", (rawInput) => {
    const event = parseToolUpdate({
      ...commandStarted,
      update: { ...commandStarted.update, rawInput },
    });
    expect(normalizeAntigravityToolCall(event.toolCall)).toMatchObject({
      command: "pwd",
      detail: "pwd",
      data: { item: { command: "pwd", cwd: "/one" } },
    });
  });

  it.each([
    { field: "exit_code", code: 1 },
    { field: "exitCode", code: 2 },
  ])(
    "recovers command fields from history and marks nonzero $field as failed",
    ({ field, code }) => {
      const event = parseToolUpdate({
        ...commandCompleted,
        update: {
          ...commandCompleted.update,
          rawOutput: {
            command_line: "test -f missing.txt",
            working_dir: "/workspace",
            combined_output: "",
            [field]: code,
          },
        },
      });
      const failed = normalizeAntigravityToolCall(event.toolCall);
      expect(failed).toMatchObject({
        kind: "execute",
        status: "failed",
        command: "test -f missing.txt",
        data: { item: { cwd: "/workspace", aggregatedOutput: "", exitCode: code } },
      });
      const followUp = parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: commandCompleted.update.toolCallId,
        },
      });
      expect(
        normalizeAntigravityToolCall(mergeToolCallState(failed, followUp.toolCall)),
      ).toMatchObject({ status: "failed", data: { item: { exitCode: code } } });
    },
  );

  it("keeps zero, missing, in-progress, and non-execute exit codes from failing", () => {
    const noExitCode = parseToolUpdate({
      ...commandCompleted,
      update: {
        ...commandCompleted.update,
        rawOutput: { combined_output: "done" },
      },
    });
    expect(normalizeAntigravityToolCall(noExitCode.toolCall).status).toBe("completed");

    const inProgressNonZero = parseToolUpdate({
      ...commandStarted,
      update: {
        ...commandStarted.update,
        rawOutput: { exit_code: 1 },
      },
    });
    expect(normalizeAntigravityToolCall(inProgressNonZero.toolCall).status).toBe("inProgress");

    const nonExecuteNonZero = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-other-1",
        kind: "other",
        status: "completed",
        rawOutput: { exit_code: 1 },
      },
    });
    expect(normalizeAntigravityToolCall(nonExecuteNonZero.toolCall).status).toBe("completed");
  });

  it.each([
    { name: "ASCII", boundary: "x", kept: "x", field: "combinedOutput" },
    { name: "split emoji", boundary: "🚀", kept: "", field: "combinedOutput" },
    { name: "split emoji (snake case)", boundary: "🚀", kept: "", field: "combined_output" },
  ])("bounds both canonical and retained raw output at $name", ({ boundary, kept, field }) => {
    const tail = `${"x".repeat(7_989)}last line\n`;
    const output = `${"output line\n".repeat(20_000)}${boundary}${tail}`;
    const expected = `[Earlier output truncated]\n\n${kept}${tail}`;
    const { combinedOutput: _combinedOutput, ...rawOutput } = commandCompleted.update.rawOutput;
    const event = parseToolUpdate({
      ...commandCompleted,
      update: {
        ...commandCompleted.update,
        rawOutput: {
          ...rawOutput,
          [field]: output,
          formatted_output: output,
        },
      },
    });
    const toolCall = normalizeAntigravityToolCall(event.toolCall);
    expect(toolCall.data).toMatchObject({
      item: { aggregatedOutput: expected },
      rawOutput: { [field]: expected },
    });
    expect(event.toolCall.data.rawOutput).toMatchObject({ [field]: expected });
    expect(JSON.stringify(toolCall).length).toBeLessThan(20_000);
    expect(JSON.stringify(event.rawPayload).length).toBeLessThan(10_000);
    expect(JSON.stringify(event.rawPayload)).not.toContain("formatted_output");
  });

  it.each([
    { name: "a command", update: commandStarted.update, outlives: true },
    {
      name: "a daemon",
      update: { ...commandStarted.update, rawInput: { CommandLine: "serve", IsDaemon: true } },
      outlives: false,
    },
    // agy 1.5.13 keeps this call in progress until the wake fires.
    {
      name: "a scheduled wake",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_4902666363527503248",
        status: "in_progress",
        kind: "other",
        title: "Run schedule",
        rawInput: { DurationSeconds: 30, Prompt: "Reply only with the word DONE." },
      },
      outlives: true,
    },
    {
      name: "another native tool",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_other",
        status: "in_progress",
        kind: "other",
        title: "Run list_dir",
        rawInput: { DirectoryPath: "/workspace" },
      },
      outlives: false,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    update: EffectAcpSchema.SessionNotification["update"];
    outlives: boolean;
  }>)("knows whether $name outlives the prompt", ({ update, outlives }) => {
    const event = parseToolUpdate({ sessionId: "session-1", update });
    expect(antigravityToolOutlivesPrompt(normalizeAntigravityToolCall(event.toolCall))).toBe(
      outlives,
    );
  });

  it("keeps the start of a long command line, where the program and target are", () => {
    const head = "cat > notes.md <<'EOF'";
    const commandLine = `${head}\n${"note line\n".repeat(1_000)}EOF`;
    const toolCall = normalizeAntigravityToolCall(
      parseToolUpdate({
        ...commandStarted,
        update: { ...commandStarted.update, rawInput: { CommandLine: commandLine } },
      }).toolCall,
    );
    expect(toolCall.command?.startsWith(head)).toBe(true);
    expect(toolCall.command).not.toContain("[Earlier output truncated]");
    expect((toolCall.data.rawInput as { CommandLine: string }).CommandLine.startsWith(head)).toBe(
      true,
    );
  });

  it("keeps 1.5 command input and output valid Unicode when cut", () => {
    const tail = `${"x".repeat(7_982)}build completed\r\n`;
    const output = `Command output:\nprefix\r\n🚀${tail}`;
    const expected = `[Earlier output truncated]\n\n${tail}`;
    const head = "x".repeat(3_988);
    const commandTail = "y".repeat(3_986) + "!";
    const expectedCommand = `${head}\n\n[Command truncated]\n\n${commandTail}`;
    const toolCall = normalizeAntigravityToolCall(
      parseToolUpdate({
        ...commandCompleted,
        update: {
          ...commandCompleted.update,
          rawInput: { CommandLine: `${head}🚀 omitted command arguments 🚀${commandTail}` },
          rawOutput: { output, exit_code: 0 },
          content: [{ type: "content", content: { type: "text", text: output } }],
        },
      }).toolCall,
    );
    expect(toolCall.command).toBe(expectedCommand);
    expect(toolCall.data).toMatchObject({
      rawInput: { CommandLine: expectedCommand },
      rawOutput: { output: expected },
      content: [{ content: { text: expected.trimEnd() } }],
    });
  });

  it("removes inline images while preserving valid tool content and the local image path", () => {
    const inlineImage = "inline-image-bytes".repeat(50_000);
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "image-1",
        status: "completed",
        rawOutput: { imageName: "result", imagePath: "file:///workspace/brain/result%20image.png" },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: inlineImage } },
          { type: "content", content: { type: "text", text: "Saved the image." } },
          { type: "diff", path: "/workspace/note.txt", oldText: "old", newText: "new" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification;
    const normalized = normalizeAntigravitySessionUpdate(notification);
    expect(isSessionNotification(normalized)).toBe(true);
    expect(JSON.stringify(normalized)).not.toContain("inline-image-bytes");
    expect(normalized.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "Saved the image." } },
        { type: "diff", path: "/workspace/note.txt", oldText: "old", newText: "new" },
      ],
    });
    expect(normalizeAntigravityToolCall(parseToolUpdate(normalized).toolCall).data.imagePath).toBe(
      "/workspace/brain/result image.png",
    );
  });

  it("keeps bounded screenshot bytes from T3 MCP tool results", () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    const tooLarge = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shot-1",
        status: "completed",
        rawOutput: {
          content: [
            { type: "image", mimeType: "image/png", data: png },
            { type: "image", mimeType: "image/png", data: tooLarge },
            { type: "text", text: JSON.stringify({ url: "https://example.test/" }) },
          ],
        },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: png } },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification;
    const normalized = normalizeAntigravitySessionUpdate(notification);
    expect(isSessionNotification(normalized)).toBe(true);
    const update = parseToolUpdate(normalized).toolCall.data;
    expect(toolOutputImages(update.rawOutput)).toEqual([
      { mimeType: "image/png", data: png },
      { mimeType: "image/png" },
    ]);
    expect(normalized.update).toMatchObject({
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: png } }],
    });
  });

  const changesBeyondSizeLimits: ReadonlyArray<{
    readonly part: string;
    readonly update: Pick<EffectAcpSchema.ToolCallUpdate, "content" | "rawInput">;
  }> = [
    {
      part: "a diff after others whose text uses up the size limit",
      update: {
        content: [
          ...Array.from({ length: 5 }, (_, index) => ({
            type: "diff" as const,
            path: `/workspace/a${index}.ts`,
            newText: "a".repeat(9_000),
          })),
          { type: "diff", path: "/elsewhere/b.ts", newText: "b" },
        ],
      },
    },
    {
      part: "a diff whose path is longer than the size limit",
      update: {
        content: [{ type: "diff", path: `/elsewhere/${"d".repeat(9_000)}/b.ts`, newText: "b" }],
      },
    },
    {
      part: "a raw input path after text that uses up the size limit",
      update: {
        rawInput: {
          first: "a".repeat(8_000),
          parts: Array.from({ length: 8 }, () => "a".repeat(8_000)),
          file_path: "/elsewhere/b.ts",
        },
      },
    },
    {
      part: "a raw input path longer than the size limit",
      update: { rawInput: { path: `/elsewhere/${"d".repeat(9_000)}/b.ts` } },
    },
  ];
  it.each(changesBeyondSizeLimits)(
    "keeps every path a file change names, or none: $part",
    ({ update }) => {
      const notification: EffectAcpSchema.SessionNotification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "edit-1",
          title: "Edit files",
          kind: "edit",
          status: "pending",
          ...update,
        },
      };
      const sent = acpChangedPathsOfToolCall(update);
      const normalized = normalizeAntigravitySessionUpdate(notification).update;
      if (normalized.sessionUpdate !== "tool_call_update") {
        return expect.unreachable("a tool call update stays one");
      }
      const kept = acpChangedPathsOfToolCall(normalized);
      expect(sent).not.toBe("unknown");
      if (kept !== "unknown") expect(kept).toEqual(sent);
    },
  );

  it.each([
    ["/workspace/result.png", "/workspace/result.png"],
    ["C:\\work\\result.png", "C:\\work\\result.png"],
    ["file:///C:/work/result.png", "C:/work/result.png"],
    ["https://example.com/result.png", undefined],
    ["file://another-host/result.png", undefined],
    ["data:image/png;base64,AAAA", undefined],
  ])("only promotes local image references: %s", (imagePath, expected) => {
    const toolCall = normalizeAntigravityToolCall({
      toolCallId: "image-1",
      data: { rawOutput: { imagePath } },
    });
    expect(toolCall.data.imagePath).toBe(expected);
  });

  it("bounds nested tool data and drops image blobs and data URLs", () => {
    const payload = sanitizeAntigravityToolPayload({
      rawOutput: {
        text: "a".repeat(100_000),
        result: { mimeType: "image/png", blob: "image-blob".repeat(100_000) },
        image: { type: "image", data: "inline-image".repeat(100_000) },
        uri: "data:image/png;base64,inline-data-url",
      },
    });
    const serialized = JSON.stringify(payload);
    expect(serialized.length).toBeLessThan(9_000);
    expect(serialized).not.toContain("image-blob");
    expect(serialized).not.toContain("inline-image");
    expect(serialized).not.toContain("inline-data-url");

    // Leave three UTF-16 units for the retained output.
    const padding = Object.fromEntries(
      Array.from({ length: 7 }, (_, index) => [index, "x".repeat(8_000)]),
    );
    expect(
      sanitizeAntigravityToolPayload({
        rawOutput: { ...padding, tail: "x".repeat(7_997) },
        item: { aggregatedOutput: "🚀ok" },
      }),
    ).toMatchObject({ item: { aggregatedOutput: "[Earlier output truncated]\n\nok" } });
  });
});

describe("Antigravity served reads", () => {
  const flush = (reads: ReturnType<typeof makeAntigravityReadRepair>, toolCallId: string) =>
    reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        rawOutput: "Tool execution failed",
      },
    }).update;

  it("credits a read T3 served before the agent announced it", () => {
    const reads = makeAntigravityReadRepair();
    reads.attempted("/repo/a.ts", true);
    const announced = reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_late",
        title: "Running client_view_file",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/repo/a.ts" }],
      },
    });
    expect(announced.update).toMatchObject({ status: "completed" });
    expect(flush(reads, "call_late")).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_late",
      status: "completed",
    });
  });

  it("forgets an earlier turn's unannounced served read", () => {
    const reads = makeAntigravityReadRepair();
    reads.attempted("/repo/a.ts", true);
    reads.reset();
    reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_refused",
        title: "Running client_view_file",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/repo/a.ts" }],
      },
    });
    reads.attempted("/repo/a.ts", false);
    expect(flush(reads, "call_refused")).toMatchObject({ status: "failed" });
  });

  it("drops an earlier turn's unanswered read so a new turn's served read gets the credit", () => {
    const reads = makeAntigravityReadRepair();
    const announce = (toolCallId: string) =>
      reads.repair({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Running client_view_file",
          kind: "read",
          status: "in_progress",
          locations: [{ path: "/repo/a.ts" }],
        },
      });
    announce("call_abandoned");
    reads.reset();
    announce("call_current");
    reads.attempted("/repo/a.ts", true);
    expect(flush(reads, "call_current")).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_current",
      status: "completed",
    });
  });

  it("drops agy's toolSummary from T3 MCP call arguments only", () => {
    const t3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_send",
            title: "Run mcp_t3-code_send_to_user",
            kind: "other",
            status: "in_progress",
            rawInput: { message: "Hello", toolSummary: "Send greeting" },
          },
        }),
      ).toolCall,
    );
    expect(t3Call.data.rawInput).toEqual({ message: "Hello" });

    const proxiedT3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_proxy_send",
            title: "Run mcp_t3-code_tool_call",
            kind: "other",
            status: "in_progress",
            rawInput: {
              name: "send_to_user",
              arguments: { message: "Hello", toolSummary: "Nested summary" },
              toolSummary: "Outer summary",
            },
          },
        }),
      ).toolCall,
    );
    expect(proxiedT3Call.data.rawInput).toEqual({
      name: "send_to_user",
      arguments: { message: "Hello" },
    });

    const callMcpProxiedT3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_call_mcp_proxy_send",
            title: "MCP Tool tool_call",
            kind: "execute",
            status: "in_progress",
            rawInput: {
              ServerName: "t3-code",
              ToolName: "tool_call",
              Arguments: {
                name: "send_to_user",
                arguments: { message: "Hello", toolSummary: "Nested summary" },
                toolSummary: "Outer summary",
              },
            },
          },
        }),
      ).toolCall,
    );
    expect(callMcpProxiedT3Call.data.rawInput).toEqual({
      ServerName: "t3-code",
      ToolName: "tool_call",
      Arguments: {
        name: "send_to_user",
        arguments: { message: "Hello" },
      },
    });

    const foreignCall = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_other",
          title: "Run mcp_other_send_to_user",
          kind: "other",
          status: "in_progress",
          rawInput: { message: "Hello", toolSummary: "Send greeting" },
        },
      }).toolCall,
    );
    expect(foreignCall.data.rawInput).toEqual({ message: "Hello", toolSummary: "Send greeting" });
  });
});

describe("antigravity approval normalization and presentation", () => {
  it("infers execute/edit kinds, fills locations, and keeps non-file content untouched", () => {
    const execReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "exec-1",
        kind: "other",
        rawInput: { CommandLine: "git status" },
      },
    });
    expect(execReq.toolCall.kind).toBe("execute");

    const editReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "edit-1",
        rawInput: {
          TargetFile: "/etc/hosts",
          Target: "127.0.0.1 localhost",
          Replacement: "127.0.0.1 dev.local",
        },
      },
    });
    expect(editReq.toolCall.kind).toBe("edit");
    expect(editReq.toolCall.locations).toEqual([{ path: "/etc/hosts" }]);

    const nonFileReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "mcp-1",
        kind: "other",
        rawInput: { message: "hello", content: "body text" },
      },
    });
    expect(nonFileReq.toolCall.kind).toBe("other");
    expect(nonFileReq.toolCall.locations).toBeUndefined();
  });

  it("extracts edit diffs, write previews, and keeps prompt alongside non-execute toolSummary", () => {
    const diffApproval = antigravityCommandApproval({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "edit-diff-1",
        kind: "edit",
        title: "Edit file",
        locations: [{ path: "/tmp/a.ts" }],
        content: [{ type: "diff", path: "/tmp/a.ts", oldText: "one\n", newText: "two\n" }],
        rawInput: { toolSummary: "Update greeting" },
      },
    });
    expect(diffApproval?.commandSummary).toBe("Update greeting");
    expect(diffApproval?.prompt).toContain("-one");
    expect(diffApproval?.prompt).toContain("+two");

    const writeApproval = antigravityCommandApproval({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "write-1",
        kind: "edit",
        locations: [{ path: "/tmp/nonexistent-antigravity-write.ts" }],
        rawInput: {
          TargetFile: "/tmp/nonexistent-antigravity-write.ts",
          CodeContent: "export const x = 1;\n",
        },
      },
    });
    expect(writeApproval?.prompt).toBe(
      "Write replaces /tmp/nonexistent-antigravity-write.ts with:\nexport const x = 1;\n",
    );

    const readApproval = antigravityCommandApproval({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "read-1",
        kind: "read",
        locations: [{ path: "/etc/hosts" }],
        rawInput: { toolSummary: "Inspect hosts file" },
      },
    });
    expect(readApproval).toEqual({
      commandSummary: "Inspect hosts file",
      prompt: "Read /etc/hosts",
    });
  });

  it("does not reclassify MCP or generic path-content calls and merges partial locations fail-closed", () => {
    const mcpWriteReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      _meta: { is_mcp_tool_call: true },
      toolCall: {
        toolCallId: "mcp-write-1",
        kind: "other",
        title: "MCP write",
        rawInput: { server: "fs", tool: "write_file", path: "/remote/a.ts", content: "hi" },
      },
    });
    expect(mcpWriteReq.toolCall.kind).toBe("other");
    expect(mcpWriteReq.toolCall.locations).toBeUndefined();

    const genericReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "generic-1",
        kind: "other",
        rawInput: { path: "/tmp/a.ts", content: "hello" },
      },
    });
    expect(genericReq.toolCall.kind).toBe("other");

    const targetFileReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "target-file-1",
        kind: "other",
        rawInput: { target_file: "/tmp/written.ts", content: "export const a = 1;" },
      },
    });
    expect(targetFileReq.toolCall.kind).toBe("edit");
    expect(targetFileReq.toolCall.locations).toEqual([{ path: "/tmp/written.ts" }]);

    const partialLocsReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "partial-1",
        kind: "edit",
        locations: [{ path: "/ws/a.ts" }],
        rawInput: { DestinationPath: "/outside/b.ts" },
      },
    });
    expect(partialLocsReq.toolCall.locations).toEqual([
      { path: "/ws/a.ts" },
      { path: "/outside/b.ts" },
    ]);

    const nonStringRawPathReq = antigravityNormalizePermissionRequest({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "bad-path-1",
        kind: "edit",
        locations: [{ path: "/ws/a.ts" }],
        rawInput: { DestinationPath: 123 },
      },
    });
    expect(acpChangedPathsOfToolCall(nonStringRawPathReq.toolCall)).toBe("unknown");
  });

  it("bounds oversized Write previews once and falls back when a whole-file patch has no hunks", () => {
    const oversizedWrite = antigravityCommandApproval({
      sessionId: "session-1",
      options: [],
      toolCall: {
        toolCallId: "write-huge",
        kind: "edit",
        title: "Write file",
        locations: [{ path: "/tmp/nonexistent-huge-file.ts" }],
        rawInput: {
          TargetFile: "/tmp/nonexistent-huge-file.ts",
          CodeContent: "x".repeat(40_000),
          toolSummary: "Write large file",
        },
      },
    });
    expect(oversizedWrite?.prompt.length).toBeLessThanOrEqual(32_768);
    expect(oversizedWrite?.prompt.match(/more characters are not shown/g)?.length).toBe(1);

    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ag-write-fallback-"));
    try {
      const filePath = NodePath.join(tempDir, "same.ts");
      const content = "export const unchanged = true;\n";
      NodeFS.writeFileSync(filePath, content, "utf8");
      const unchangedWrite = antigravityCommandApproval({
        sessionId: "session-1",
        options: [],
        toolCall: {
          toolCallId: "write-unchanged",
          kind: "edit",
          locations: [{ path: filePath }],
          rawInput: {
            TargetFile: filePath,
            CodeContent: content,
          },
        },
      });
      expect(unchangedWrite?.prompt).toBe(`Write replaces ${filePath} with:\n${content}`);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
