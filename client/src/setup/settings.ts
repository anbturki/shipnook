import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  SETTINGS,
  type SettingName,
  SWITCHES,
  type SwitchName,
} from "./options.ts";
import type { Choice, Terminal } from "./terminal.ts";
import { UsageError } from "./usage-error.ts";

const FILE = "settings";

interface Option {
  readonly type: "string" | "boolean";
  readonly short?: string;
}

const optionsOf = (names: readonly string[], option: Option) =>
  Object.fromEntries(names.map((name) => [name, option]));

const OPTIONS: Record<string, Option> = {
  ...optionsOf([...SETTINGS, FILE], { type: "string" }),
  ...optionsOf(SWITCHES, { type: "boolean" }),
  help: { type: "boolean", short: "h" },
};

export interface Given {
  readonly folder?: string;
  readonly settings: ReadonlyMap<SettingName, string>;
  readonly switches: ReadonlySet<SwitchName>;
}

const isSetting = (name: string): name is SettingName =>
  SETTINGS.some((known) => known === name);

async function readSettingsFile(
  path: string,
): Promise<Map<SettingName, string>> {
  const content = await readFile(path, "utf8").catch(() => {
    throw new UsageError(`Could not read ${path}.`);
  });
  let found: unknown;
  try {
    found = JSON.parse(content);
  } catch {
    throw new UsageError(`${path} is not JSON.`);
  }
  if (typeof found !== "object" || found === null || Array.isArray(found)) {
    throw new UsageError(`${path} has to hold one JSON object.`);
  }
  const settings = new Map<SettingName, string>();
  for (const [name, value] of Object.entries(found)) {
    if (!isSetting(name)) {
      throw new UsageError(
        `${path}: "${name}" is not a setting. Those are ${SETTINGS.join(", ")}.`,
      );
    }
    if (typeof value !== "string" && typeof value !== "number") {
      throw new UsageError(`${path}: "${name}" takes a text or a number.`);
    }
    settings.set(name, String(value));
  }
  return settings;
}

export async function readGiven(args: string[]): Promise<Given> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: OPTIONS,
  });
  if (positionals.length > 1) throw new UsageError("Name one folder.");
  const { [FILE]: file } = values;
  const settings =
    typeof file === "string"
      ? await readSettingsFile(file)
      : new Map<SettingName, string>();
  for (const name of SETTINGS) {
    const value = values[name];
    if (typeof value === "string") settings.set(name, value);
  }
  return {
    folder: positionals[0],
    settings,
    switches: new Set(SWITCHES.filter((name) => values[name] === true)),
  };
}

interface Question<Value> {
  readonly name: SettingName;
  readonly text: string;
  readonly parse: (text: string) => Value | Promise<Value>;
  readonly fallback?: string;
}

/** What was given wins, then the person's answer, then the default. */
export interface Answers {
  readonly terminal: Terminal | null;
  given(name: SettingName): string | undefined;
  read<Value>(question: Question<Value>): Promise<Value>;
  choose<Value extends string>(
    name: SettingName,
    question: string,
    choices: readonly Choice<Value>[],
  ): Promise<Value>;
}

export function answersFrom(
  { settings }: Given,
  terminal: Terminal | null,
): Answers {
  async function check<Value>(
    { name, parse: read }: Question<Value>,
    value: string,
  ): Promise<Value> {
    try {
      return await read(value);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      throw new UsageError(`--${name}: ${error.message}`);
    }
  }

  const read: Answers["read"] = (question) => {
    const { name, fallback = "" } = question;
    const value = settings.get(name);
    if (value !== undefined) return check(question, value);
    if (terminal === null) return check(question, fallback);
    return terminal.ask(question.text, question.parse, fallback);
  };

  const choose: Answers["choose"] = async (name, question, choices) => {
    const value = settings.get(name);
    if (value === undefined && terminal !== null) {
      return terminal.choose(question, choices);
    }
    const [first] = choices;
    const choice =
      value === undefined
        ? first
        : choices.find((known) => known.value === value);
    if (choice !== undefined) return choice.value;
    const known = choices.map((each) => each.value).join(", ");
    throw new UsageError(`--${name} is one of ${known}.`);
  };

  return { terminal, given: (name) => settings.get(name), read, choose };
}
