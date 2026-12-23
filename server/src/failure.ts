import type { DeploymentFailure } from "shipnook";

/** Ends a deployment as `failed`. The message goes to its build log. */
export class Failure extends Error {
  readonly reason: DeploymentFailure;

  constructor(reason: DeploymentFailure, message: string) {
    super(message);
    this.name = "Failure";
    this.reason = reason;
  }
}
