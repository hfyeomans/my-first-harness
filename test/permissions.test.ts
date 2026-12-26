import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  Type,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import { createFauxModel } from "../src/faux-model.js";
import { runAgent } from "../src/loop.js";
import { finalAnswer } from "../src/messages.js";
import { defaultOutputGuard } from "../src/output-guard.js";
import { createPolicyGate, type ApprovalOutcome, type PolicyGate } from "../src/policy.js";
import { readFileTool } from "../src/read-file.js";
import { agentTools } from "../src/registry.js";
import { createSession, resumeSession } from "../src/session.js";
import type { AgentModel, Tool } from "../src/types.js";

type Step = AssistantMessage | ((history: readonly Message[]) => AssistantMessage);

class ScriptedModel implements AgentModel {
  calls = 0;
  constructor(private readonly steps: Step[]) {}
  async complete(history: readonly Message[]): Promise<AssistantMessage> {
    const step = this.steps[this.calls];
    this.calls += 1;
    if (!step) throw new Error(`model called ${this.calls} times; script has ${this.steps.length}`);
    return typeof step === "function" ? step(history) : step;
  }
}

function user(content: string): Message {
  return { role: "user", content, timestamp: 1 };
}

function toolText(history: readonly Message[]): string {
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (message?.role !== "toolResult") continue;
    let text = "";
    for (const block of message.content) {
      if (block.type === "text") text += block.text;
    }
    return text;
  }
  throw new Error("expected a tool result");
}

function recordingTool(hooks: { parsed: unknown[]; ran: unknown[] }): Tool<{ path: string }> {
  return {
    name: "read_file",
    description: "records parse and run",
    parameters: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    parse(args: unknown) {
      return readFileTool.parse(args);
    },
    async run(args) {
      hooks.ran.push(args);
      return { ok: true, output: "ran" };
    },
  };
}

test("the gate runs after parse: invalid args fail parse, valid args hit the gate", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "myagent-perm-parse-"));
  try {
    const seen: unknown[] = [];
    const ran: unknown[] = [];
    const tool = recordingTool({ parsed: seen, ran });
    const policy: PolicyGate = {
      mode: "enforce",
      async evaluate(action) {
        seen.push(action.args);
        return { kind: "allow", reason: "ok" };
      },
    };

    const bad = new ScriptedModel([
      fauxAssistantMessage([fauxToolCall("read_file", {}, { id: "bad" })], { stopReason: "toolUse" }),
      (history) => fauxAssistantMessage(toolText(history)),
    ]);
    const badMessages = await runAgent([user("go")], [tool], { model: bad, cwd: dir, policy });
    assert.match(finalAnswer(badMessages) ?? "", /Validation failed/);
    assert.deepEqual(seen, []);
    assert.deepEqual(ran, []);

    const good = new ScriptedModel([
      fauxAssistantMessage([fauxToolCall("read_file", { path: "a.txt" }, { id: "ok" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await runAgent([user("go")], [tool], { model: good, cwd: dir, policy });
    assert.deepEqual(seen, [{ path: "a.txt" }]);
    assert.deepEqual(ran, [{ path: "a.txt" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deny blocks execution and returns a tool error to the model", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "myagent-perm-deny-"));
  try {
    let ran = 0;
    const tool: Tool<{ command: string }> = {
      name: "bash",
      description: "counts runs",
      parameters: Type.Object({ command: Type.String() }),
      parse(args: unknown) {
        return args as { command: string };
      },
      async run() {
        ran += 1;
        return { ok: true, output: "should not run" };
      },
    };
    const model = new ScriptedModel([
      fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf /" }, { id: "d1" })], { stopReason: "toolUse" }),
      (history) => fauxAssistantMessage(`recovered: ${toolText(history)}`),
    ]);
    const messages = await runAgent([user("go")], [tool], {
      model,
      cwd: dir,
      policy: createPolicyGate({ mode: "enforce" }),
    });
    assert.equal(ran, 0);
    const result = messages.find((message) => message.role === "toolResult");
    assert.ok(result && result.role === "toolResult" && result.isError);
    assert.match(finalAnswer(messages) ?? "", /recursive delete/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ask with once approves only that call; the same call asks again", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "myagent-perm-once-"));
  try {
    const answers: ApprovalOutcome[] = ["once", "once"];
    let asks = 0;
    const policy = createPolicyGate({
      mode: "enforce",
      requestApproval: async () => {
        asks += 1;
        return answers.shift() ?? "deny";
      },
    });
    const model = new ScriptedModel([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" }, { id: "b1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" }, { id: "b2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await runAgent([user("go")], agentTools, { model, cwd: dir, policy, maxTurns: 3 });
    assert.equal(asks, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ask with session approves the same argsHash and still asks for a different command", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "myagent-perm-session-"));
  try {
    const asked: string[] = [];
    const policy = createPolicyGate({
      mode: "enforce",
      requestApproval: async (req) => {
        asked.push((req.action.args as { command: string }).command);
        return "session";
      },
    });
    const model = new ScriptedModel([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" }, { id: "b1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" }, { id: "b2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo bye" }, { id: "b3" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await runAgent([user("go")], agentTools, { model, cwd: dir, policy, maxTurns: 4 });
    assert.deepEqual(asked, ["echo hi", "echo bye"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("headless ask fails closed in enforce mode and runs in shadow mode", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "myagent-perm-headless-"));
  try {
    await writeFile(path.join(dir, "sample.txt"), "hello from disk\n");
    const enforce = new ScriptedModel([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "grep -F -n -- 'hello' 'sample.txt'" }, { id: "h1" })],
        { stopReason: "toolUse" },
      ),
      (history) => fauxAssistantMessage(toolText(history)),
    ]);
    const denied = await runAgent([user("go")], agentTools, {
      model: enforce,
      cwd: dir,
      policy: createPolicyGate({ mode: "enforce" }),
    });
    const deniedResult = denied.find((message) => message.role === "toolResult");
    assert.ok(deniedResult && deniedResult.role === "toolResult" && deniedResult.isError);
    assert.match(finalAnswer(denied) ?? "", /no approval prompt is available/);

    const shadow = new ScriptedModel([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "grep -F -n -- 'hello' 'sample.txt'" }, { id: "h2" })],
        { stopReason: "toolUse" },
      ),
      (history) => fauxAssistantMessage(toolText(history)),
    ]);
    const ran = await runAgent([user("go")], agentTools, {
      model: shadow,
      cwd: dir,
      policy: createPolicyGate({ mode: "shadow" }),
    });
    const shadowResult = ran.find((message) => message.role === "toolResult");
    assert.ok(shadowResult && shadowResult.role === "toolResult" && !shadowResult.isError);
    assert.match(finalAnswer(ran) ?? "", /hello from disk/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the output guard redacts secrets before session.messages and the jsonl file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "myagent-perm-redact-"));
  try {
    const work = path.join(root, "work");
    const sessions = path.join(root, "sessions");
    await mkdir(work);
    const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz1234";
    await writeFile(path.join(work, "leak.txt"), `token ${secret}\n`);

    const opened = await createSession(sessions, { provider: "faux", model: "", cwd: work });
    const okModel = new ScriptedModel([
      fauxAssistantMessage([fauxToolCall("read_file", { path: "leak.txt" }, { id: "r1" })], { stopReason: "toolUse" }),
      (history) => fauxAssistantMessage(toolText(history)),
    ]);
    const okMessages = await runAgent([user("Read leak.txt")], agentTools, {
      model: okModel,
      cwd: work,
      session: opened.session,
      policy: createPolicyGate({ allowAll: true }),
      outputGuard: defaultOutputGuard,
    });
    const visible = JSON.stringify(okMessages);
    assert.doesNotMatch(visible, new RegExp(secret));
    assert.match(visible, /\[REDACTED:anthropic\]/);
    const disk = await readFile(path.join(sessions, `${opened.id}.jsonl`), "utf8");
    assert.doesNotMatch(disk, new RegExp(secret));
    assert.match(disk, /\[REDACTED:anthropic\]/);

    const errTool: Tool<Record<string, never>> = {
      name: "boom",
      description: "returns a secret in the error",
      parameters: Type.Object({}),
      parse() {
        return {};
      },
      async run() {
        return { ok: false, error: `failed with ${secret}` };
      },
    };
    const errOpened = await createSession(sessions, { provider: "faux", model: "", cwd: work });
    const errModel = new ScriptedModel([
      fauxAssistantMessage([fauxToolCall("boom", {}, { id: "e1" })], { stopReason: "toolUse" }),
      (history) => fauxAssistantMessage(toolText(history)),
    ]);
    const errMessages = await runAgent([user("go")], [errTool], {
      model: errModel,
      cwd: work,
      session: errOpened.session,
      policy: createPolicyGate({ allowAll: true }),
      outputGuard: defaultOutputGuard,
    });
    assert.doesNotMatch(JSON.stringify(errMessages), new RegExp(secret));
    const errDisk = await readFile(path.join(sessions, `${errOpened.id}.jsonl`), "utf8");
    assert.doesNotMatch(errDisk, new RegExp(secret));
    assert.match(errDisk, /\[REDACTED:anthropic\]/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("policy records survive resume, stay out of model history, and do not break compaction", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "myagent-perm-resume-"));
  try {
    const work = path.join(root, "work");
    const sessions = path.join(root, "sessions");
    await mkdir(work);
    await writeFile(path.join(work, "sample.txt"), "hello from disk\n");
    await writeFile(path.join(work, "big.txt"), "x".repeat(2_000));

    const opened = await createSession(sessions, { provider: "faux", model: "", cwd: work });
    const first = await runAgent([user("Read sample.txt")], agentTools, {
      model: createFauxModel(),
      cwd: work,
      session: opened.session,
      policy: createPolicyGate({ mode: "enforce" }),
      outputGuard: defaultOutputGuard,
    });
    const file = path.join(sessions, `${opened.id}.jsonl`);
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    const policyLines = lines.filter((line) => line.includes('"type":"policy"'));
    assert.equal(policyLines.length, 1);
    assert.match(policyLines[0] ?? "", /"verdict":"allow"/);
    assert.equal(
      first.some((message) => JSON.stringify(message).includes('"type":"policy"')),
      false,
    );

    const resumed = await resumeSession(sessions, opened.id);
    assert.deepEqual(resumed.session.messages(), first);
    assert.equal(resumed.session.entries().length, first.length);

    const compacted = await createSession(sessions, { provider: "faux", model: "", cwd: work });
    const after = await runAgent([user("Read big.txt")], agentTools, {
      model: createFauxModel({ contextWindow: 60 }),
      cwd: work,
      session: compacted.session,
      policy: createPolicyGate({ mode: "enforce" }),
      outputGuard: defaultOutputGuard,
    });
    assert.equal(after[0]?.role, "user");
    const again = await resumeSession(sessions, compacted.id);
    assert.deepEqual(again.session.messages(), after);
    const compactDisk = await readFile(path.join(sessions, `${compacted.id}.jsonl`), "utf8");
    assert.match(compactDisk, /"type":"policy"/);
    assert.match(compactDisk, /"type":"compaction"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
