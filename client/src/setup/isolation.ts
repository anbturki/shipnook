import { ISOLATIONS, type Isolation } from "../closed-sets.ts";
import type { Answers } from "./settings.ts";
import { print } from "./terminal.ts";
import { UsageError } from "./usage-error.ts";

const LABELS = {
  gvisor: "gVisor, a kernel of its own for each",
  container: "Plain containers, for a try",
} as const satisfies Record<Isolation, string>;

export async function askIsolation(
  answers: Answers,
  hasGvisor: boolean,
): Promise<Isolation> {
  if (hasGvisor) {
    const choices = ISOLATIONS.map((value) => ({
      value,
      label: LABELS[value],
    }));
    return answers.choose("isolation", "What keeps programs apart?", choices);
  }
  const wanted = answers.given("isolation") ?? "container";
  if (!ISOLATIONS.some((known) => known === wanted)) {
    throw new UsageError(`--isolation is one of ${ISOLATIONS.join(", ")}.`);
  }
  if (wanted === "gvisor") {
    throw new UsageError(
      "This Docker has no gVisor (runsc). Install it from https://gvisor.dev/docs/user_guide/install/ or use --isolation container.",
    );
  }
  print(
    "This Docker has no gVisor (runsc), so programs will share its kernel.",
  );
  print("That is fine for a try. Do not let others use it this way.\n");
  return "container";
}
