import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { UsageError } from "./usage-error.ts";

export function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

export interface Choice<Value> {
  readonly value: Value;
  readonly label: string;
}

type Parse<Value> = (text: string) => Value | Promise<Value>;

export interface Terminal {
  /** Asks again until `parse` takes the answer. An empty answer means `fallback`. */
  ask<Value>(
    question: string,
    parse: Parse<Value>,
    fallback?: string,
  ): Promise<Value>;
  /** The answer is not shown while it is typed. */
  askSecret<Value>(question: string, parse: Parse<Value>): Promise<Value>;
  choose<Value>(
    question: string,
    choices: readonly Choice<Value>[],
  ): Promise<Value>;
  close(): void;
}

export function openTerminal(): Terminal {
  let isHidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!isHidden) process.stdout.write(chunk);
      done();
    },
  });
  const lines = createInterface({
    input: process.stdin,
    output,
    terminal: true,
    historySize: 0,
  });
  const ended = new AbortController();
  lines.once("close", () => ended.abort());

  async function read(question: string): Promise<string> {
    try {
      const { signal } = ended;
      return (await lines.question(question, { signal })).trim();
    } catch {
      throw new UsageError("\nStopped. Nothing was changed.");
    }
  }

  async function readHidden(question: string): Promise<string> {
    process.stdout.write(question);
    isHidden = true;
    try {
      return await read("");
    } finally {
      isHidden = false;
      print("");
    }
  }

  async function untilTaken<Value>(
    next: () => Promise<string>,
    parse: Parse<Value>,
  ): Promise<Value> {
    while (true) {
      const answer = await next();
      try {
        return await parse(answer);
      } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        print(error.message);
      }
    }
  }

  const ask: Terminal["ask"] = (question, parse, fallback = "") => {
    const hint = fallback === "" ? "" : ` [${fallback}]`;
    const next = () => read(`${question}${hint}: `);
    return untilTaken(next, (answer) => parse(answer || fallback));
  };

  const askSecret: Terminal["askSecret"] = (question, parse) =>
    untilTaken(() => readHidden(`${question}: `), parse);

  const choose: Terminal["choose"] = (question, choices) => {
    print(question);
    choices.forEach(({ label }, index) => {
      print(`  ${index + 1}. ${label}`);
    });
    const parse = (text: string) => {
      const choice = choices.find((_, index) => String(index + 1) === text);
      if (choice !== undefined) return choice.value;
      throw new UsageError(`Type a number from 1 to ${choices.length}.`);
    };
    return ask("Number", parse, "1");
  };

  return { ask, askSecret, choose, close: () => lines.close() };
}
